import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import type { GovernedDeliveryOrder } from "./delivery-order.service"
import { lockTradeQuoteInTx } from "./trade-quote.service"
import {
  quoteDraftLine, revalidateAcceptedQuoteInTx, type ReadyConversion,
} from "./trade-quote-conversion.service"

type Tx = Prisma.TransactionClient
type Terms = ReadyConversion["terms"]
type Line = Parameters<typeof quoteDraftLine>[0]
type Binding = {
  quoteId: string; version: number; inviteHash: string; pricingHash: string; documentHash: string
  convertedById: string; priceTaxSnapshotHash: string; terms: Terms; accepted: boolean; approvedBy: string
}
type Order = Pick<GovernedDeliveryOrder, "organizationId" | "customerId" | "locationId" | "createdById" |
  "priceTaxSnapshotHash" | "shippingCost" | "discount" | "subtotal" | "taxAmount" | "total" |
  "dueDate" | "deliveryAddress"> & { organization: { currency: string }; lines: ReturnType<typeof quoteDraftLine>[] }

const changed = () => new BusinessRuleError(
  "The order differs from the accepted quotation. Obtain renewed approval and buyer acceptance before proceeding.",
  "REVIEW_REQUIRED",
)

export function assertApprovedOrder(order: Order, bound: {
  convertedById: string; priceTaxSnapshotHash: string
  terms: Pick<Terms, "organizationId" | "customerId" | "locationId" | "currency" | "subtotal" | "tax" | "total"> & { lines: Line[] }
}) {
  const { terms } = bound
  if (order.organizationId !== terms.organizationId || order.customerId !== terms.customerId ||
      order.locationId !== terms.locationId || order.organization.currency !== terms.currency ||
      order.createdById !== bound.convertedById || order.priceTaxSnapshotHash !== bound.priceTaxSnapshotHash ||
      !order.shippingCost.isZero() || !order.discount.isZero() || order.dueDate || order.deliveryAddress !== null ||
      !order.subtotal.eq(terms.subtotal) || !order.taxAmount.eq(terms.tax) || !order.total.eq(terms.total)) throw changed()
  const lines = new Map(order.lines.map(line => [line.itemId, line]))
  if (!lines.size || lines.size !== order.lines.length || lines.size !== terms.lines.length) throw changed()
  for (const approved of terms.lines) {
    const line = lines.get(approved.itemId)
    if (!line || !line.quantity.eq(approved.quantity) || !line.unitPrice.eq(approved.unitPrice) ||
        !line.discount.isZero() || !line.taxRate.eq(approved.taxRate) || !line.taxAmount.eq(approved.tax) ||
        !line.lineTotal.eq(approved.total)) throw changed()
  }
}

// A missing optional schema means pre-D05. An incomplete join on a converted order must fail closed.
export async function readBoundQuoteInTx(tx: Tx, organizationId: string, orderId: string) {
  const [schema] = await tx.$queryRaw<{ installed: boolean }[]>`SELECT to_regclass('trade_quote_conversions') IS NOT NULL AS installed`
  if (!schema?.installed) return
  const [bound] = await tx.$queryRaw<Binding[]>`
    SELECT c.*, a."approvedBy", v."pricingSnapshot" AS terms, (r.decision='ACCEPT' AND d."documentHash"=c."documentHash"
      AND d."pricingHash"=c."pricingHash" AND v."pricingHash"=c."pricingHash") AS accepted
    FROM trade_quote_conversions c
    LEFT JOIN trade_quote_versions v USING ("organizationId","quoteId",version)
    LEFT JOIN trade_quote_responses r USING ("organizationId","quoteId",version,"inviteHash")
    LEFT JOIN trade_quote_publications d USING ("organizationId","quoteId",version)
    LEFT JOIN trade_quote_approvals a USING ("organizationId","quoteId",version)
    WHERE c."organizationId"=${organizationId} AND c."salesOrderId"=${orderId}`
  if (!bound) return
  if (!bound.accepted || !bound.terms || bound.terms.organizationId !== organizationId ||
      bound.terms.quoteId !== bound.quoteId || bound.terms.version !== bound.version ||
      hashBusinessPayload(bound.terms) !== bound.pricingHash) throw changed()
  return bound
}

export async function requireShipmentProofPathInTx(tx: Tx, order: { organizationId: string; id: string }) {
  if (await readBoundQuoteInTx(tx, order.organizationId, order.id)) {
    throw new BusinessRuleError("Use shipments and invoice only the accepted proof for this quotation.", "REVIEW_REQUIRED")
  }
}

// The native order is already locked. Recheck current authority and stock at commitment.
// After dispatch, proof, settlement of accepted units and recovery must survive a release pause.
export async function reviewQuoteOrderInTx(
  tx: Tx, order: GovernedDeliveryOrder, step: "DISPATCH" | "PROOF" | "CANCEL" | "BILL" |
    { actorId: string; approvedChargePlanId?: string },
) {
  const { organizationId, locationId } = order
  const bound = await readBoundQuoteInTx(tx, organizationId, order.id)
  if (!bound) return
  const confirming = typeof step === "object"
  if (confirming && step.actorId !== bound.terms.actorId && step.actorId !== bound.approvedBy)
    throw new ForbiddenError("Quotation confirmation unavailable.")
  if (confirming && step.approvedChargePlanId) throw changed()
  assertApprovedOrder(order, bound)
  const locked = await tx.$queryRaw<Order["lines"]>`
    SELECT "itemId",quantity,"unitPrice",discount,"taxRate","taxAmount","lineTotal"
    FROM sales_order_lines WHERE "salesOrderId"=${order.id} ORDER BY id FOR UPDATE`
  assertApprovedOrder({ ...order, lines: locked }, bound)
  if (confirming || step === "DISPATCH") {
    const scope = { organizationId, locationId }
    const [path] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT
      to_regclass('delivery_shipments') IS NOT NULL AND to_regclass('delivery_shipment_proof_lines') IS NOT NULL
      AND to_regclass('delivery_shipment_pick_splits') IS NOT NULL AND to_regclass('delivery_shipment_credit_releases') IS NOT NULL
      AND to_regclass('delivery_shipment_invoice_lines') IS NOT NULL AND to_regclass('delivery_active_shipment_credit') IS NOT NULL
      AND to_regclass('delivery_invoice_origin_candidates') IS NOT NULL AND to_regprocedure('check_split_bill_acceptance()') IS NOT NULL AS ready`
    if (!path.ready || process.env.STOQUIFY_QUOTE_FULFILMENT_ENABLED !== "1" ||
        process.env.TRADE_PARTIAL_FULFILMENT_ENABLED !== "true" ||
        !await isTransformationEnabledInTx(tx, { ...scope, capability: "trade_quotes" }) ||
        !await isTransformationEnabledInTx(tx, { ...scope, capability: "stock_claims" })) {
      throw new BusinessRuleError("Quotation fulfilment requires review.", "REVIEW_REQUIRED")
    }
  }
  if (confirming) {
    const key = { organizationId, locationId, quoteId: bound.quoteId, version: bound.version }
    const head = await lockTradeQuoteInTx(tx, key)
    if (!head || head.version !== key.version || head.locationId !== locationId || head.customerId !== order.customerId) throw changed()
    const current = await revalidateAcceptedQuoteInTx(tx, key, head)
    if (current.approvedBy !== bound.approvedBy || head.actorId !== bound.terms.actorId) throw changed()
    if (current.inviteHash !== bound.inviteHash || current.evidence.documentHash !== bound.documentHash ||
        current.evidence.pricingHash !== bound.pricingHash) throw changed()
    return { ...bound, expiresAt: current.expiresAt }
  }
  return { ...bound, expiresAt: null }
}

// A split must leave enough approved value for each nonempty part to receive at
// least one cent, independently of which proof Finance processes first.
export function requireBillableQuoteSplit(line: Line, quantity: Prisma.Decimal, available: Prisma.Decimal) {
  const amount = new Prisma.Decimal(line.taxInclusive ? line.total : line.net)
  const minimum = new Prisma.Decimal(line.quantity).mul("0.01")
  if ([quantity, available.minus(quantity)].some(q => q.gt(0) && amount.mul(q).lt(minimum))) {
    throw new BusinessRuleError("Review the shipment quantity. A split is below the smallest billable amount.", "REVIEW_REQUIRED")
  }
}

// Round the cumulative agreed price basis and tax. For inclusive prices, derive net by
// subtraction so a simultaneous half-cent in both components cannot add a cent to gross.
export function allocateQuoteSlice(
  line: Line, used: { qty: Prisma.Decimal; net: Prisma.Decimal; tax: Prisma.Decimal; discount: Prisma.Decimal },
  quantity: Prisma.Decimal,
) {
  const next = used.qty.plus(quantity)
  if (used.qty.lt(0) || quantity.lte(0) || next.gt(line.quantity) || !used.discount.isZero()) throw changed()
  const part = (amount: string, qty: Prisma.Decimal) => new Prisma.Decimal(amount)
    .mul(qty).div(line.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
  const amount = line.taxInclusive ? line.total : line.net
  const previous = line.taxInclusive ? used.net.plus(used.tax) : used.net
  // Allocate inclusive tax from the rounded gross. A tiny increment can otherwise
  // increase tax while gross stays unchanged and make the partial net negative.
  const taxAt = (qty: Prisma.Decimal, gross: Prisma.Decimal) => line.taxInclusive
    ? new Prisma.Decimal(line.tax).mul(gross).div(line.total).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    : part(line.tax, qty)
  if (!part(amount, used.qty).eq(previous) || !taxAt(used.qty, previous).eq(used.tax)) throw changed()
  const cumulative = part(amount, next)
  const basis = cumulative.minus(previous)
  const tax = taxAt(next, cumulative).minus(used.tax)
  const net = line.taxInclusive ? basis.minus(tax) : basis
  if (net.lt(0)) throw changed()
  return { quantity, net, tax, discount: new Prisma.Decimal(0), gross: net.plus(tax), subtotal: net }
}
