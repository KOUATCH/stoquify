import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { allocateDeliveryCommercialSlice } from "./delivery-commercial-basis"
type Tx = Prisma.TransactionClient
type Scope = { organizationId: string; salesOrderId: string }
const review = (m: string) => new BusinessRuleError(m, "REVIEW_REQUIRED")
export const chargedDeliveryTrialEnabled = () => process.env.TRADE_CHARGED_BILLING_TEST_ENABLED === "true"
export async function activateChargePlanForConfirmationInTx(
  tx: Tx,
  scope: Scope & { actorId: string; planId: string },
) {
  if (!chargedDeliveryTrialEnabled()) throw review("Charged shipment confirmation is paused.")
  const [schema] = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('delivery_charge_activations') IS NOT NULL AS installed`
  if (!schema.installed) throw review("The charged shipment writer is unavailable.")
  const [plan] = await tx.$queryRaw<
    {
      id: string
      currency: string
      freight: Prisma.Decimal
      freightTax: Prisma.Decimal
      agreedTotal: Prisma.Decimal
      active: boolean
    }[]
  >`
    SELECT p.id,p.currency,p.freight,p."freightTax",p."agreedTotal",a."planId" IS NOT NULL AS active FROM delivery_order_charge_approvals approved
    JOIN delivery_order_charge_plans p ON p.id=approved."planId" LEFT JOIN delivery_charge_activations a ON a."planId"=p.id
    WHERE approved."organizationId"=${scope.organizationId} AND approved."salesOrderId"=${scope.salesOrderId}`
  if (!plan || plan.id !== scope.planId)
    throw review("Reload and select the original independently approved delivery charges.")
  if (plan.active) return
  if (process.env.TRADE_PARTIAL_FULFILMENT_ENABLED !== "true")
    throw review("Charged orders require accepted shipment billing.")
  const accounts = await tx.chartOfAccount.findMany({
    where: {
      organizationId: scope.organizationId,
      isActive: true,
      deletedAt: null,
      mappingKey: { in: ["FREIGHT_REVENUE", ...(plan.freightTax.gt(0) ? ["OUTPUT_FREIGHT_VAT"] : [])] },
    },
    select: { mappingKey: true, currency: true, _count: { select: { children: true } } },
  })
  if (
    accounts.length !== (plan.freightTax.gt(0) ? 2 : 1) ||
    accounts.some((a) => a.currency !== plan.currency || a._count.children)
  )
    throw review(
      "Configure the reviewed freight revenue and freight VAT posting accounts before releasing this order.",
    )
  await tx.$executeRaw`INSERT INTO delivery_charge_activations("planId","organizationId","salesOrderId","actorId")
    VALUES(${plan.id},${scope.organizationId},${scope.salesOrderId},${scope.actorId})`
  const changed = await tx.salesOrder.updateMany({
    where: { id: scope.salesOrderId, organizationId: scope.organizationId, status: "DRAFT", shippingCost: 0 },
    data: { shippingCost: plan.freight, taxAmount: { increment: plan.freightTax }, total: plan.agreedTotal },
  })
  if (changed.count !== 1) throw new ConflictError("The charged draft changed before confirmation.")
}

/** Recheck the original approved terms at every stock-writing dispatch, under the order lock. */
export async function requireChargedDispatchTermsInTx(tx: Tx, scope: Scope) {
  if (!chargedDeliveryTrialEnabled()) throw review("New dispatches of charged orders are paused.")
  const [schema] = await tx.$queryRaw<
    { ready: boolean }[]
  >`SELECT to_regclass('delivery_charge_activations') IS NOT NULL AS ready`
  if (!schema?.ready) throw review("Review the original shipping charges before dispatch.")
  const [basis] = await tx.$queryRaw<{ valid: boolean }[]>`SELECT EXISTS(
    SELECT FROM delivery_charge_activations a JOIN delivery_order_charge_plans p ON p.id=a."planId"
    JOIN sales_orders so ON so.id=a."salesOrderId" AND so."organizationId"=a."organizationId"
    JOIN organizations org ON org.id=so."organizationId"
    WHERE a."organizationId"=${scope.organizationId} AND a."salesOrderId"=${scope.salesOrderId}
      AND p.currency=org.currency AND so."locationId"=p."locationId"
      AND so."customerId"=p."originalBasis"->>'customerId' AND so."shippingCost"=p.freight
      AND so."priceTaxSnapshotHash"=p."originalBasis"->>'pricingHash'
      AND so.subtotal=(p."originalBasis"->>'subtotal')::numeric AND so.discount=(p."originalBasis"->>'discount')::numeric
      AND so."taxAmount"=(p."originalBasis"->>'merchandiseTax')::numeric+p."freightTax"
      AND so.total=p."agreedTotal" AND delivery_charge_original_basis(so.id)->'lines'=p."originalBasis"->'lines'
    ) AS valid`
  if (!basis?.valid)
    throw review("Shipment terms must reconcile to the original Finance-approved freight and tax.")
}

export async function getChargedShipmentSliceInTx(
  tx: Tx,
  scope: Scope & { salesOrderLineId: string; quantity: Prisma.Decimal },
) {
  const [row] = await tx.$queryRaw<
    {
      planId: string
      totalQuantity: string
      used: Prisma.Decimal
      merchandiseNet: string
      merchandiseTax: string
      discount: string
      freight: string
      freightTax: string
    }[]
  >`
    SELECT p.id AS "planId",l->>'quantity' AS "totalQuantity",l->>'merchandiseNet' AS "merchandiseNet",l->>'merchandiseTax' AS "merchandiseTax",
     l->>'discount' AS discount,c->>'freight' AS freight,c->>'freightTax' AS "freightTax",
     (SELECT coalesce(sum(h.quantity),0) FROM delivery_charge_allocations h WHERE h."planId"=p.id AND h."salesOrderLineId"=${scope.salesOrderLineId}) used
    FROM delivery_charge_activations a JOIN delivery_order_charge_plans p ON p.id=a."planId"
    CROSS JOIN LATERAL jsonb_array_elements(p."originalBasis"->'lines') l CROSS JOIN LATERAL jsonb_array_elements(p.charges) c
    WHERE a."organizationId"=${scope.organizationId} AND a."salesOrderId"=${scope.salesOrderId}
      AND l->>'salesOrderLineId'=${scope.salesOrderLineId} AND c->>'salesOrderLineId'=${scope.salesOrderLineId}`
  if (!row)
    throw review("A nonzero shipping charge requires explicit original line-level freight and tax approval.")
  return {
    planId: row.planId,
    ...allocateDeliveryCommercialSlice(row, row.totalQuantity, row.used, scope.quantity),
  }
}
export type ChargedSlice = Awaited<ReturnType<typeof getChargedShipmentSliceInTx>>
export async function retainChargedShipmentSliceInTx(
  tx: Tx,
  scope: Scope & { salesOrderLineId: string; quantity: Prisma.Decimal },
  amounts: ChargedSlice,
  reference:
    | { billingLineId: string; cancellationId?: never }
    | { billingLineId?: never; cancellationId: string },
) {
  await tx.$executeRaw`INSERT INTO delivery_charge_allocations(id,"organizationId","salesOrderId","salesOrderLineId","planId","billingLineId","cancellationId",
    quantity,"merchandiseNet","merchandiseTax",discount,freight,"freightTax") VALUES(${randomUUID()},${scope.organizationId},${scope.salesOrderId},${scope.salesOrderLineId},${amounts.planId},${reference.billingLineId ?? null},${reference.cancellationId ?? null},
    ${scope.quantity},${amounts.merchandiseNet},${amounts.merchandiseTax},${amounts.discount},${amounts.freight},${amounts.freightTax})`
}
export async function readChargedInvoiceLineInTx(tx: Tx, organizationId: string, billingLineId: string) {
  const [installed] = await tx.$queryRaw<
    { ok: boolean }[]
  >`SELECT to_regclass('delivery_charge_allocations') IS NOT NULL AS ok`
  if (!installed?.ok) return null
  const [row] = await tx.$queryRaw<
    {
      merchandiseNet: Prisma.Decimal
      merchandiseTax: Prisma.Decimal
      discount: Prisma.Decimal
      freight: Prisma.Decimal
      freightTax: Prisma.Decimal
    }[]
  >`
    SELECT a."merchandiseNet",a."merchandiseTax",a.discount,a.freight,a."freightTax" FROM delivery_charge_allocations a
    JOIN delivery_billing_lines l ON l.id=a."billingLineId" AND l."organizationId"=a."organizationId"
    WHERE a."organizationId"=${organizationId} AND a."billingLineId"=${billingLineId}`
  return row ?? null
}
export async function readInvoiceFreightInTx(tx: Tx, organizationId: string, billingOutcomeId: string) {
  const [installed] = await tx.$queryRaw<
    { ok: boolean }[]
  >`SELECT to_regclass('delivery_charge_allocations') IS NOT NULL AS ok`
  if (!installed?.ok) return new Prisma.Decimal(0)
  const [sum] = await tx.$queryRaw<
    { freight: Prisma.Decimal }[]
  >`SELECT coalesce(sum(a.freight),0) AS freight FROM delivery_charge_allocations a
    JOIN delivery_billing_lines l ON l.id=a."billingLineId" AND l."organizationId"=a."organizationId"
    WHERE l."organizationId"=${organizationId} AND l."billingOutcomeId"=${billingOutcomeId}`
  return sum.freight
}
