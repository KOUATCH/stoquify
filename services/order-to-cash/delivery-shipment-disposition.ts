import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { postInspectedDeliveryReturnAccounting } from "@/services/accounting/postings/post-delivery-order"
import {
  postInspectedDeliveryStockReturn,
  releaseDeliveryOrderReservation,
} from "@/services/inventory/inventory-stock-event.service"
import { releaseShipmentPicks } from "./delivery-shipment-picks"
import { releaseCancelledShipmentCreditInTx } from "./delivery-shipment-credit.service"
import { lockTransferItemPoliciesInTx } from "@/services/inventory/transfer-item-custody-policy"
import { readShipmentRowsInTx, readDeliveryShipmentBalanceInTx } from "./delivery-shipment-read.service"
import type { GovernedDeliveryOrder } from "./delivery-order.service"
import type {
  RecordDeliveryProof,
  ReceiveRefusedDelivery,
  CancelDeliveryBackorder,
} from "./delivery-shipment.schemas"

type Tx = Prisma.TransactionClient
const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n)
export async function retainRecipientProof(
  tx: Tx,
  order: GovernedDeliveryOrder,
  input: RecordDeliveryProof,
  eventId: string,
  proofId: string,
) {
  const rows = (
    await readShipmentRowsInTx(tx, { organizationId: order.organizationId, salesOrderId: order.id })
  ).filter((r) => r.shipmentId === input.shipmentId)
  if (
    !rows.length ||
    rows.some((r) => r.proofId) ||
    rows.length !== input.lines.length ||
    new Set(input.lines.map((l) => l.shipmentLineId)).size !== rows.length
  )
    throw new ConflictError("Record the complete outstanding shipment exactly once.")
  await tx.$executeRaw`INSERT INTO delivery_shipment_proofs(id,"shipmentId","eventId","recipientName","proofReference")
    VALUES(${proofId},${input.shipmentId},${eventId},${input.recipientName},${input.proofReference})`
  for (const line of input.lines) {
    const row = rows.find((r) => r.id === line.shipmentLineId)
    const accepted = D(line.acceptedQuantity),
      refused = D(line.refusedQuantity)
    if (
      !row ||
      !accepted.plus(refused).eq(row.quantity) ||
      (row.serialId && (!accepted.isInteger() || !refused.isInteger()))
    )
      throw new ConflictError("Accepted and refused units must account for each shipped identity.")
    if (refused.gt(0) !== Boolean(line.refusalReason))
      throw new BusinessRuleError("Give a reason for each refused quantity.")
    const acceptedCost = D(row.cost).mul(accepted).div(row.quantity).toDecimalPlaces(2)
    await tx.$executeRaw`INSERT INTO delivery_shipment_proof_lines("shipmentLineId","proofId","shipmentId","acceptedQuantity","refusedQuantity","acceptedCost","refusedCost","refusalReason")
      VALUES(${row.id},${proofId},${input.shipmentId},${accepted},${refused},${acceptedCost},${D(row.cost).minus(acceptedCost)},${line.refusalReason ?? null})`
    if (accepted.gt(0))
      await tx.salesOrderLine.update({
        where: { id: row.salesOrderLineId },
        data: { deliveredQuantity: { increment: accepted } },
      })
  }
}

export async function restockInspectedRefusal(
  tx: Tx,
  order: GovernedDeliveryOrder,
  input: ReceiveRefusedDelivery,
  eventId: string,
  id: string,
  now: Date,
) {
  const rows = await readShipmentRowsInTx(tx, { organizationId: order.organizationId, salesOrderId: order.id })
  const row = rows.find((r) => r.id === input.shipmentLineId),
    quantity = D(input.quantity)
  if (!row?.proofId || quantity.gt(row.returnDue))
    throw new ConflictError("The inspected quantity exceeds the outstanding refused quantity.")
  if (input.actorId === row.proofActor || input.actorId === row.dispatchedBy)
    throw new ForbiddenError("Another warehouse supervisor must inspect the returned goods.")
  const {
    policies: [item],
    traced,
  } = await lockTransferItemPoliciesInTx(
    tx,
    {
      id: order.id,
      organizationId: order.organizationId,
      fromLocationId: order.locationId,
      toLocationId: order.locationId,
    },
    [{ itemId: row.itemId }],
  )
  if (
    !item?.trackInventory ||
    item.trackSerialNumbers !== Boolean(row.serialId) ||
    (item.trackBatches && !row.batchNumber) ||
    (item.trackExpiry && !row.expiryDate) ||
    (traced.has(row.itemId) && !row.trackedPickId) ||
    (row.serialId && !quantity.eq(1))
  )
    throw new ConflictError("The original tracking identity and current item policy must match before restocking.")
  if (row.expiryDate && row.expiryDate <= now.toISOString().slice(0, 10))
    throw new ConflictError("Expired returned stock must remain held for review.")
  await getOpenPeriodForDate(order.organizationId, now, tx)
  if (row.serialId) {
    const expiry = row.expiryDate ? new Date(row.expiryDate + "T00:00:00Z") : null
    const serial = await tx.serialNumber.updateMany({
      where: {
        id: row.serialId,
        organizationId: order.organizationId,
        itemId: row.itemId,
        locationId: order.locationId,
        status: "SOLD",
        serialNumber: row.serialNumber!,
        batchNumber: row.batchNumber,
        expiryDate: expiry ? { gte: expiry, lt: new Date(+expiry + 86400000) } : null,
        inTransitTransferLineId: null,
      },
      data: { status: "AVAILABLE" },
    })
    if (serial.count !== 1)
      throw new ConflictError("The original issued serial is no longer eligible for restock.")
  }
  const cost = D(row.refusedCost)
    .mul(D(row.returned).plus(quantity))
    .div(row.refused)
    .toDecimalPlaces(2)
    .minus(row.returnedCost)
  const stock = await postInspectedDeliveryStockReturn(
    {
      organizationId: order.organizationId,
      salesOrderId: order.id,
      salesOrderLineId: row.salesOrderLineId,
      shipmentLineId: row.id,
      itemId: row.itemId,
      locationId: order.locationId,
      inspectionId: id,
      actorId: input.actorId,
      occurredAt: now,
      quantity,
      cost,
      serialNumber: row.serialNumber,
      batchNumber: row.batchNumber,
      expiryDate: row.expiryDate,
      idempotencyKey: "refused-restock:" + eventId,
    },
    tx,
  )
  if (stock.movementTransactionIds.length !== 1 || !stock.totalCost.eq(cost))
    throw new ConflictError("The inspected return value must equal the original refused cost.")
  const journal = cost.gt(0)
    ? await postInspectedDeliveryReturnAccounting(
        {
          organizationId: order.organizationId,
          salesOrderId: order.id,
          sourceId: id,
          sourceNumber: "RT-" + id,
          originalGoodsIssueId: row.goodsIssueId,
          actorId: input.actorId,
          postingDate: now,
          costAmount: cost,
          idempotencyKey: "refused-restock-ledger:" + eventId,
        },
        tx,
      )
    : null
  await tx.$executeRaw`INSERT INTO delivery_shipment_returns(id,"shipmentLineId","eventId",quantity,cost,"inspectionReference","inventoryTransactionId","journalEntryId")
    VALUES(${id},${row.id},${eventId},${quantity},${cost},${input.inspectionReference},${stock.movementTransactionIds[0]},${journal?.journalEntry.id ?? null})`
}

export async function cancelShipmentCommitments(
  tx: Tx,
  order: GovernedDeliveryOrder,
  input: CancelDeliveryBackorder,
  eventId: string,
) {
  const scope = { organizationId: order.organizationId, salesOrderId: order.id, customerId: order.customerId }
  const rows = await readShipmentRowsInTx(tx, scope),
    balances = await readDeliveryShipmentBalanceInTx(tx, scope, rows)
  if (!rows.length || new Set(input.lines.map((l) => l.salesOrderLineId)).size !== input.lines.length)
    throw new ConflictError("Select one current backorder obligation per line.")
  for (const entry of input.lines) {
    const line = order.lines.find((l) => l.id === entry.salesOrderLineId),
      balance = balances.find((b) => b.salesOrderLineId === entry.salesOrderLineId)
    if (!line || !balance) throw new ConflictError("Backorder line does not match the scoped order.")
    const quantity = D(entry.quantity)
    if (entry.replacementForLineId) {
      const refused = rows.find((r) => r.id === entry.replacementForLineId && r.salesOrderLineId === line.id)
      if (!refused || quantity.gt(refused.replacementDue) || entry.picks)
        throw new ConflictError("Replacement cancellation exceeds the refused obligation.")
    } else {
      if (quantity.gt(balance.unshipped) || quantity.gt(line.reservedQuantity))
        throw new ConflictError("Cancellation exceeds the unshipped reservation.")
      await releaseShipmentPicks(tx, order, eventId, line.id, quantity, entry.picks)
      await releaseDeliveryOrderReservation(
        {
          organizationId: order.organizationId,
          salesOrderId: order.id,
          orderNumber: order.orderNumber,
          locationId: order.locationId,
          actorId: input.actorId,
          idempotencyKey: "backorder-release:" + eventId + ":" + line.id,
          lines: [{ salesOrderLineId: line.id, itemId: line.itemId, quantity, unitCost: line.item.costPrice }],
        },
        tx,
      )
      await tx.salesOrderLine.update({
        where: { id: line.id },
        data: { reservedQuantity: { decrement: quantity } },
      })
    }
    await tx.$executeRaw`INSERT INTO delivery_shipment_cancellations(id,"eventId","salesOrderLineId","replacementForLineId",quantity,reason)
      VALUES(${randomUUID()},${eventId},${line.id},${entry.replacementForLineId ?? null},${quantity},${input.reason})`
  }
  await releaseCancelledShipmentCreditInTx(tx, { ...scope, cancellationEventId: eventId, lines: input.lines })
}
