import "server-only"
import { allocateQuoteSlice, readBoundQuoteInTx } from "./trade-quote-fulfilment.service"
import { Prisma } from "@prisma/client"
import { getChargedShipmentSliceInTx, retainChargedShipmentSliceInTx } from "./delivery-charged-shipment.service"
import { ConflictError } from "@/services/_shared/action-errors"
import { getDeliveryCreditSnapshotInTx, lockCustomerCreditInTx } from "./delivery-credit.service"

type Tx = Prisma.TransactionClient
type Scope = { organizationId: string; salesOrderId: string; customerId: string }
type Totals = { qty: Prisma.Decimal; net: Prisma.Decimal; tax: Prisma.Decimal; discount: Prisma.Decimal }

async function lockedOrder(tx: Tx, scope: Scope) {
  const [order] = await tx.$queryRaw<
    { currency: string; shippingCost: Prisma.Decimal }[]
  >`SELECT g.currency,o."shippingCost" FROM sales_orders o JOIN organizations g ON g.id=o."organizationId"
    WHERE o.id=${scope.salesOrderId} AND o."organizationId"=${scope.organizationId} AND o."customerId"=${scope.customerId}
    AND o.channel='DELIVERY' AND o."deletedAt" IS NULL FOR UPDATE OF o`
  if (!order) throw new ConflictError("The original customer and delivery must match the order.")
  await lockCustomerCreditInTx(tx, scope.organizationId, scope.customerId)
  return order
}

export async function readRemainingShipmentCreditInTx(tx: Tx, scope: Scope) {
  const order = await lockedOrder(tx, scope)
  const original = await getDeliveryCreditSnapshotInTx(tx, scope.organizationId, scope.salesOrderId)
  if (!original || original.currency !== order.currency)
    throw new ConflictError("Review the original trade credit and currency.")
  const [sums] = await tx.$queryRaw<{ billed: Prisma.Decimal; cancelled: Prisma.Decimal }[]>`SELECT
    (SELECT coalesce(sum("totalAmount"),0) FROM delivery_billing_outcomes WHERE "organizationId"=${scope.organizationId} AND "salesOrderId"=${scope.salesOrderId} AND status='POSTED') billed,
    (SELECT coalesce(sum(gross),0) FROM delivery_shipment_credit_releases WHERE "organizationId"=${scope.organizationId} AND "salesOrderId"=${scope.salesOrderId}) cancelled`
  const originalAmount = new Prisma.Decimal(original.amount)
  const remaining = originalAmount.minus(sums.billed).minus(sums.cancelled)
  if (remaining.lt(0)) throw new ConflictError("Billed and cancelled credit exceed the retained order value.")
  return {
    originalAmount,
    remaining,
    billed: sums.billed,
    cancelled: sums.cancelled,
    state: original.state,
    currency: order.currency,
  }
}

/** Allocate tax, net value and discount independently. The last accepted or cancelled unit receives the exact residual. */
export async function allocateShipmentCommercialBasisInTx(
  tx: Tx,
  scope: Scope & { salesOrderLineId: string; quantity: Prisma.Decimal.Value },
  quotation?: Parameters<typeof allocateQuoteSlice>[0][],
) {
  await lockedOrder(tx, scope)
  const line = await tx.salesOrderLine.findFirstOrThrow({
    where: { id: scope.salesOrderLineId, salesOrderId: scope.salesOrderId },
    select: { itemId: true, quantity: true, lineTotal: true, taxAmount: true, discount: true },
  })
  const [used] = await tx.$queryRaw<
    Totals[]
  >`SELECT coalesce(sum(x.qty),0) qty,coalesce(sum(x.net),0) net,coalesce(sum(x.tax),0) tax,coalesce(sum(x.discount),0) discount
    FROM (SELECT l."billedQuantity" qty,l."lineTotal"-l."taxAmount" net,l."taxAmount" tax,l."discountAmount" discount
      FROM delivery_billing_lines l JOIN delivery_billing_outcomes b ON b.id=l."billingOutcomeId" AND b."organizationId"=l."organizationId"
      WHERE l."organizationId"=${scope.organizationId} AND b."salesOrderId"=${scope.salesOrderId} AND l."salesOrderLineId"=${scope.salesOrderLineId} AND b.status='POSTED'
      UNION ALL SELECT quantity,net,tax,discount FROM delivery_shipment_credit_releases WHERE "organizationId"=${scope.organizationId}
        AND "salesOrderId"=${scope.salesOrderId} AND "salesOrderLineId"=${scope.salesOrderLineId}) x`
  if (quotation) {
    const approved = quotation.find(candidate => candidate.itemId === line.itemId)
    if (!approved) throw new ConflictError("Review the accepted quotation before allocating this line.")
    return allocateQuoteSlice(approved, used, new Prisma.Decimal(scope.quantity))
  }
  const qty = new Prisma.Decimal(scope.quantity),
    next = used.qty.plus(qty)
  if (qty.lte(0) || next.gt(line.quantity))
    throw new ConflictError("A commercial allocation exceeds the original unbilled, uncancelled line quantity.")
  const piece = (value: Prisma.Decimal, prior: Prisma.Decimal) =>
    value.times(next).div(line.quantity).toDecimalPlaces(2).minus(prior)
  const net = piece(line.lineTotal.minus(line.taxAmount), used.net),
    tax = piece(line.taxAmount, used.tax),
    discount = piece(line.discount, used.discount)
  if (net.lt(0) || discount.lt(0) || tax.lt(0))
    throw new ConflictError("Existing commercial amounts do not conserve the order terms.")
  return { quantity: qty, net, tax, discount, gross: net.plus(tax), subtotal: net.plus(discount) }
}

export async function releaseCancelledShipmentCreditInTx(
  tx: Tx,
  scope: Scope & {
    cancellationEventId: string
    lines: { salesOrderLineId: string; quantity: Prisma.Decimal.Value }[]
  },
) {
  const order = await lockedOrder(tx, scope)
  const cancellations = await tx.$queryRaw<{ id: string; salesOrderLineId: string; quantity: Prisma.Decimal }[]>`
    SELECT c.id,c."salesOrderLineId",c.quantity FROM delivery_shipment_cancellations c JOIN delivery_shipment_commands e ON e.id=c."eventId"
    WHERE e.id=${scope.cancellationEventId} AND e."organizationId"=${scope.organizationId} AND e."salesOrderId"=${scope.salesOrderId} AND e.operation='CANCEL'`
  if (cancellations.length !== scope.lines.length)
    throw new ConflictError("Commercial release requires matching retained cancellation decisions.")
  const quotation = await readBoundQuoteInTx(tx, scope.organizationId, scope.salesOrderId)
  for (const line of scope.lines) {
    const cancelled = cancellations.find(
      (c) => c.salesOrderLineId === line.salesOrderLineId && c.quantity.eq(line.quantity),
    )
    if (!cancelled)
      throw new ConflictError("Cancellation quantity or identity does not match the retained decision.")
    const [existing] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT "cancellationId" AS id FROM delivery_shipment_credit_releases WHERE "cancellationId"=${cancelled.id}`
    if (existing) continue
    const piece = { ...scope, salesOrderLineId: line.salesOrderLineId, quantity: cancelled.quantity }
    const charged = order.shippingCost.gt(0) ? await getChargedShipmentSliceInTx(tx, piece) : null
    const basis = charged
      ? {
          quantity: piece.quantity,
          net: charged.merchandiseNet.plus(charged.freight),
          tax: charged.merchandiseTax.plus(charged.freightTax),
          discount: charged.discount,
          gross: charged.total,
        }
      : await allocateShipmentCommercialBasisInTx(tx, piece, quotation?.terms.lines)
    await tx.$executeRaw`INSERT INTO delivery_shipment_credit_releases("cancellationId","organizationId","salesOrderId","salesOrderLineId","eventId",quantity,net,tax,discount,gross,currency)
      VALUES(${cancelled.id},${scope.organizationId},${scope.salesOrderId},${line.salesOrderLineId},${scope.cancellationEventId},${basis.quantity},${basis.net},${basis.tax},${basis.discount},${basis.gross},${order.currency})`
    if (charged) await retainChargedShipmentSliceInTx(tx, piece, charged, { cancellationId: cancelled.id })
  }
  return readRemainingShipmentCreditInTx(tx, scope)
}
