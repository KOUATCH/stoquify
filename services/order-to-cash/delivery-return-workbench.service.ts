import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { authorizeDeliveryInTx, hasDeliveryModuleAccessInTx, type DeliveryActor } from "./delivery-authority"
import { tradeDeliveryReleasesPaused } from "./delivery-release-control"

type Tx = Prisma.TransactionClient
type Scope = { salesOrderId: string; locationId: string }
type ReturnLine = {
  proofId: string
  shipmentLineId: string
  billingOutcomeId: string
  invoiceNumber: string
  itemId: string
  itemSku: string
  itemNameEn: string
  itemNameFr: string | null
  serialNumber: string | null
  batchNumber: string | null
  expiryDate: string | null
  remainingQuantity: string
}
type Receipt = {
  returnId: string
  inspectionReference: string
  disposition: "RESTOCK" | "HOLD"
  quantity: string
  status: "AWAITING_FINANCE" | "HELD" | "CREDITED"
  creditId: string | null
  creditAmount: string | null
  currency: string | null
  canApprove: boolean
  originInvoiceNumber: string
  issuedAt: string
  receivedDate: string
  merchandiseNet: string | null
  merchandiseTax: string | null
  retainedFreight: string | null
  retainedFreightTax: string | null
}
type Plan = {
  planId: string
  reference: string
  currency: string
  freight: string
  freightTax: string
  agreedTotal: string
  approved: boolean
  canApprove: boolean
}
type Period = { id: string; startDate: string; endDate: string; name: string }

export async function readDeliveryReturnWorkbench(actor: DeliveryActor, scope: Scope, transaction?: Tx) {
  const run = async (tx: Tx) => {
    const { permissions } = await authorizeDeliveryInTx(
      tx,
      actor,
      "sales.orders.read",
      scope.locationId,
      "read",
    )
    // Sales read has already authorized the locked actor, site and Sales module in this transaction.
    const permitted = (permission: "inventory.levels.adjust" | "accounting.journal.post") =>
      hasRbacPermission(permissions, permission) && hasDeliveryModuleAccessInTx(tx, actor, permissions, permission, "read")
    const [order] = await tx.$queryRaw<
      { status: string }[]
    >`SELECT status::text FROM sales_orders WHERE id=${scope.salesOrderId} AND "organizationId"=${actor.organizationId}
      AND "locationId"=${scope.locationId} AND "deletedAt" IS NULL AND channel='DELIVERY'`
    if (!order) return null
    const [installed] = await tx.$queryRaw<
      { charges: boolean; chargedBilling: boolean; creditReady: boolean; returnRevisionReady: boolean; returns: boolean }[]
    >`SELECT to_regclass('delivery_order_charge_plans') IS NOT NULL AS charges, to_regclass('delivery_charge_activations') IS NOT NULL AS "chargedBilling", to_regclass('delivery_receivable_credit_evidence_v1') IS NOT NULL AS "creditReady",
      to_regclass('delivery_return_close_revision_links') IS NOT NULL AS "returnRevisionReady",
      to_regclass('delivery_return_close_scopes') IS NOT NULL AND to_regclass('delivery_customer_return_credits') IS NOT NULL AND to_regclass('delivery_shipment_invoice_lines') IS NOT NULL AS returns`
    const inventory = await permitted("inventory.levels.adjust"),
      finance = await permitted("accounting.journal.post")
    const chargeIntake =
      process.env.TRADE_CHARGE_PLAN_REVIEW_ENABLED === "true" && !tradeDeliveryReleasesPaused()
    const enabled = installed.returns && installed.returnRevisionReady && process.env.TRADE_CUSTOMER_RETURNS_TEST_ENABLED === "true"
    const canConfirm = order.status === "DRAFT" && hasRbacPermission(permissions, "sales.orders.update")
    const canPrepareCharges = installed.charges && chargeIntake && canConfirm
    const canApproveCharges = installed.charges && chargeIntake && order.status === "DRAFT" && finance
    const chargePlans =
      installed.charges && (finance || canPrepareCharges)
        ? await tx.$queryRaw<Plan[]>`SELECT p.id AS "planId",p.reference,p.currency,
      p.freight::text,p."freightTax"::text,p."agreedTotal"::text,a."planId" IS NOT NULL AS approved,
      (${canApproveCharges} AND p."preparedById"<>${actor.actorId} AND NOT EXISTS(SELECT FROM delivery_order_charge_approvals other WHERE other."salesOrderId"=p."salesOrderId")) AS "canApprove"
      FROM delivery_order_charge_plans p LEFT JOIN delivery_order_charge_approvals a ON a."planId"=p.id
      WHERE p."organizationId"=${actor.organizationId} AND p."salesOrderId"=${scope.salesOrderId} AND p."locationId"=${scope.locationId}
      ORDER BY p."preparedAt" DESC,p.id LIMIT 50`
        : []
    const [hold] = installed.charges
      ? await tx.$queryRaw<
          { id: string | null }[]
        >`SELECT (SELECT "planId" FROM delivery_order_charge_approvals
      WHERE "organizationId"=${actor.organizationId} AND "salesOrderId"=${scope.salesOrderId}) AS id`
      : [{ id: null }]
    const eligibleLines =
      installed.returns && (inventory || finance)
        ? await tx.$queryRaw<ReturnLine[]>`
      SELECT p."proofId",l."shipmentLineId",b.id AS "billingOutcomeId",b."invoiceNumber",s."itemId",it.sku AS "itemSku",it."nameEn" AS "itemNameEn",it."nameFr" AS "itemNameFr",pk."serialNumber",pk."batchNumber",
        to_char(pk."expiryDate",'YYYY-MM-DD') AS "expiryDate",(l."acceptedQuantity"-q.ret)::numeric(12,3)::text AS "remainingQuantity"
      FROM delivery_shipment_invoice_lines l JOIN delivery_billing_lines bl ON bl.id=l."billingLineId" AND bl."organizationId"=l."organizationId"
      JOIN delivery_billing_outcomes b ON b.id=bl."billingOutcomeId" AND b."organizationId"=l."organizationId" AND b.status='POSTED'
      JOIN delivery_invoice_origins origin ON origin."billingOutcomeId"=b.id AND origin."organizationId"=b."organizationId"
      JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=l."shipmentLineId" AND b."invoiceSourceKey"='delivery-proof:'||p."proofId"
      JOIN delivery_shipment_lines s ON s.id=l."shipmentLineId" AND s."salesOrderLineId"=bl."salesOrderLineId"
      JOIN delivery_shipments ship ON ship.id=s."shipmentId" AND ship."organizationId"=b."organizationId" AND ship."salesOrderId"=b."salesOrderId"
      JOIN items it ON it.id=s."itemId" AND it."organizationId"=b."organizationId"
      LEFT JOIN delivery_tracked_picks pk ON pk.id=s."trackedPickId" AND pk."organizationId"=b."organizationId"
      CROSS JOIN LATERAL (SELECT coalesce(sum(r.quantity),0) ret FROM delivery_customer_returns r WHERE r."organizationId"=l."organizationId" AND r."shipmentLineId"=l."shipmentLineId") q
      WHERE l."organizationId"=${actor.organizationId} AND b."salesOrderId"=${scope.salesOrderId} AND ship."locationId"=${scope.locationId} AND l."acceptedQuantity">q.ret
      ORDER BY b."postedAt" DESC,s.id LIMIT 100`
        : []
    const returns =
      installed.returns && (inventory || finance)
        ? await tx.$queryRaw<
            Receipt[]
          >`SELECT r.id AS "returnId",r."inspectionReference",r.disposition,r.quantity::text,
      CASE WHEN c.id IS NOT NULL THEN 'CREDITED' WHEN r.disposition='HOLD' THEN 'HELD' ELSE 'AWAITING_FINANCE' END AS status,
      CASE WHEN ${finance} THEN c.id END AS "creditId",CASE WHEN ${finance} THEN coalesce(c.amount,r."merchandiseNet"+r."merchandiseTax")::text END AS "creditAmount",
      CASE WHEN ${finance} THEN b.currency END AS currency, b."invoiceNumber" AS "originInvoiceNumber",to_char(b."postedAt",'YYYY-MM-DD') AS "issuedAt",
      to_char(r."receivedAt" AT TIME ZONE 'UTC','YYYY-MM-DD') AS "receivedDate",
      CASE WHEN ${finance} THEN r."merchandiseNet"::text END AS "merchandiseNet", CASE WHEN ${finance} THEN r."merchandiseTax"::text END AS "merchandiseTax",
      CASE WHEN ${finance} THEN r."retainedFreight"::text END AS "retainedFreight", CASE WHEN ${finance} THEN r."retainedFreightTax"::text END AS "retainedFreightTax",
      (${finance && enabled && installed.creditReady} AND c.id IS NULL AND r.disposition='RESTOCK' AND r."merchandiseNet" IS NOT NULL AND r."receivedById"<>${actor.actorId}
       AND b."fiscalDocumentId" IS NULL AND per.status='CLOSED') AS "canApprove"
      FROM delivery_customer_returns r JOIN delivery_billing_outcomes b ON b.id=r."billingOutcomeId" AND b."organizationId"=r."organizationId"
      JOIN journal_entries j ON j.id=b."journalEntryId" AND j."organizationId"=b."organizationId" JOIN accounting_periods per ON per.id=j."periodId"
      LEFT JOIN delivery_customer_return_credits c ON c."returnId"=r.id AND c."organizationId"=r."organizationId"
      WHERE r."organizationId"=${actor.organizationId} AND r."salesOrderId"=${scope.salesOrderId} AND r."locationId"=${scope.locationId}
      ORDER BY r."receivedAt" DESC,r.id LIMIT 100`
        : []
    const openPeriods =
      installed.returns && finance && enabled && returns.some((r) => r.canApprove)
        ? await tx.$queryRaw<
            Period[]
          >`SELECT p.id,p.name,to_char(p."startDate",'YYYY-MM-DD') AS "startDate",to_char(p."endDate",'YYYY-MM-DD') AS "endDate"
      FROM accounting_periods p WHERE p."organizationId"=${actor.organizationId} AND p.status='OPEN' AND p."startDate"<=(now() AT TIME ZONE 'UTC') AND EXISTS(
        SELECT FROM delivery_customer_returns r JOIN delivery_billing_outcomes b ON b.id=r."billingOutcomeId" JOIN journal_entries j ON j.id=b."journalEntryId"
        JOIN accounting_periods original ON original.id=j."periodId" WHERE r."organizationId"=p."organizationId" AND r."salesOrderId"=${scope.salesOrderId}
        AND r."locationId"=${scope.locationId} AND r.disposition='RESTOCK' AND r."receivedById"<>${actor.actorId} AND original.status='CLOSED' AND p."startDate">original."endDate"
        AND p."endDate">=(r."receivedAt" AT TIME ZONE 'UTC')::date AND NOT EXISTS(SELECT FROM delivery_customer_return_credits c WHERE c."returnId"=r.id))
      ORDER BY p."startDate" DESC LIMIT 16`
        : []
    return {
      enabled,
      canReceive: enabled && inventory,
      canRestock: enabled && inventory && hasRbacPermission(permissions, "inventory.adjust.approve"),
      canApproveCredit: enabled && finance && installed.creditReady,
      eligibleLines,
      returns,
      openPeriods,
      chargePlans,
      hasApprovedCharges: Boolean(hold.id),
      approvedChargePlanId: canConfirm ? hold.id : null,
      chargePlanHeld:
        Boolean(hold.id) &&
        (!installed.chargedBilling ||
          process.env.TRADE_CHARGED_BILLING_TEST_ENABLED !== "true" ||
          process.env.TRADE_PARTIAL_FULFILMENT_ENABLED !== "true"),
      canPrepareCharges,
      canApproveCharges,
    }
  }
  return transaction ? run(transaction) : db.$transaction(run, { timeout: 30000 })
}
