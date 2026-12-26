import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { postDeliveryOrderStockIssue } from "@/services/inventory/inventory-stock-event.service"
import { postDeliveryGoodsIssueAccounting } from "@/services/accounting/postings/post-delivery-order"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { consumeTradePick } from "./delivery-tracked-picks"
import { prepareShipmentPicks, type ShipmentPick } from "./delivery-shipment-picks"
import { readDeliveryShipmentBalanceInTx, readShipmentRowsInTx } from "./delivery-shipment-read.service"
import type { DispatchDeliveryShipment } from "./delivery-shipment.schemas"
import type { GovernedDeliveryOrder } from "./delivery-order.service"

type Tx = Prisma.TransactionClient
const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n)
type Movement = {
  lineId: string
  itemId: string
  quantity: Prisma.Decimal
  cost: Prisma.Decimal
  pick: ShipmentPick | null
  replacementFor: string | null
}

export async function issueReviewedShipmentInTx(
  tx: Tx,
  order: GovernedDeliveryOrder,
  input: DispatchDeliveryShipment,
  eventId: string,
  shipmentId: string,
  now: Date,
) {
  if (!["CONFIRMED", "PROCESSING"].includes(order.status))
    throw new ConflictError("Select a confirmed order or one already in partial fulfilment.")
  const reservation = order.deliveryReservations[0]
  if (!reservation || !["ACTIVE", "CONSUMED"].includes(reservation.status))
    throw new ConflictError("An active or issued order reservation is required.")
  const scope = { organizationId: order.organizationId, salesOrderId: order.id }
  const issued = await readShipmentRowsInTx(tx, scope)
  const balances = await readDeliveryShipmentBalanceInTx(tx, scope, issued)
  if (new Set(input.lines.map((l) => l.salesOrderLineId)).size !== input.lines.length)
    throw new BusinessRuleError("Select one source for each order line in a shipment.")
  const issueId = randomUUID(),
    number =
      "GI-" +
      hashBusinessPayload({ organizationId: order.organizationId, commandId: input.commandId })
        .slice(0, 14)
        .toUpperCase()
  await tx.$executeRaw`INSERT INTO delivery_shipments(id,"organizationId","salesOrderId","locationId","goodsIssueId","eventId")
    VALUES(${shipmentId},${order.organizationId},${order.id},${order.locationId},${issueId},${eventId})`
  const movements: Movement[] = []
  for (const entry of [...input.lines].sort((a, b) => a.salesOrderLineId.localeCompare(b.salesOrderLineId))) {
    const line = order.lines.find((l) => l.id === entry.salesOrderLineId)
    const balance = balances.find((l) => l.salesOrderLineId === entry.salesOrderLineId)
    if (!line || !balance) throw new ConflictError("The selected line does not belong to this order.")
    const replacement =
      entry.replacementForLineId &&
      issued.find((s) => s.id === entry.replacementForLineId && s.salesOrderLineId === line.id)
    if (entry.replacementForLineId && !replacement)
      throw new ConflictError("The replacement must reference a refused line on this order.")
    const requested = D(entry.quantity),
      available = replacement ? D(replacement.replacementDue) : D(balance.unshipped)
    if (requested.gt(available) || (!replacement && line.reservedQuantity.lt(requested)))
      throw new ConflictError("Shipment quantity exceeds the remaining commitment.")
    const picks = await prepareShipmentPicks(tx, order, eventId, reservation.id, entry, input.actorId, now)
    const base = {
      lineId: line.id,
      itemId: line.itemId,
      cost: D(0),
      replacementFor: entry.replacementForLineId ?? null,
    }
    if (picks.length) movements.push(...picks.map((pick) => ({ ...base, pick, quantity: D(pick.quantity) })))
    else movements.push({ ...base, pick: null, quantity: requested })
  }
  if (movements.length > 500) throw new BusinessRuleError("A shipment can record at most 500 separate identities.")
  const itemIds = [...new Set(movements.map((m) => m.itemId))].sort()
  for (const itemId of itemIds) {
    const [level] = await tx.$queryRaw<
      { quantityOnHand: Prisma.Decimal; quantityReserved: Prisma.Decimal; totalValue: Prisma.Decimal }[]
    >`
      SELECT "quantityOnHand","quantityReserved","totalValue" FROM inventory_levels WHERE "itemId"=${itemId} AND "locationId"=${order.locationId} FOR UPDATE`
    const selected = movements.filter((m) => m.itemId === itemId)
    const ship = selected.reduce((n, m) => n.plus(m.quantity), D(0))
    if (!level || level.quantityOnHand.lt(ship) || level.quantityReserved.lt(ship) || level.totalValue.lt(0))
      throw new ConflictError("The selected site no longer holds the requested quantities and value.")
    let qty = D(0),
      value = D(0)
    for (const movement of selected) {
      qty = qty.plus(movement.quantity)
      const cumulative = level.totalValue.mul(qty).div(level.quantityOnHand).toDecimalPlaces(2)
      movement.cost = cumulative.minus(value)
      value = cumulative
    }
  }
  const totalCost = movements.reduce((n, m) => n.plus(m.cost), D(0))
  const lineRows = input.lines.map((entry) => {
    const selected = movements.filter((m) => m.lineId === entry.salesOrderLineId),
      quantity = D(entry.quantity)
    const cost = selected.reduce((n, m) => n.plus(m.cost), D(0))
    return {
      id: randomUUID(),
      organizationId: order.organizationId,
      salesOrderLineId: entry.salesOrderLineId,
      itemId: selected[0].itemId,
      locationId: order.locationId,
      quantity,
      unitCost: cost.div(quantity).toDecimalPlaces(2),
      totalCost: cost,
    }
  })
  await tx.deliveryGoodsIssue.create({
    data: {
      id: issueId,
      organizationId: order.organizationId,
      salesOrderId: order.id,
      locationId: order.locationId,
      issueNumber: number,
      issuedById: input.actorId,
      issuedAt: now,
      totalCost,
      commandEventId: eventId,
      documentHash: hashBusinessPayload({
        shipmentId,
        lines: lineRows.map((l) => [l.salesOrderLineId, l.quantity.toFixed(3), l.totalCost.toFixed(2)]),
      }),
      lines: { create: lineRows },
    },
  })
  const stock = await postDeliveryOrderStockIssue(
    {
      organizationId: order.organizationId,
      salesOrderId: order.id,
      goodsIssueId: issueId,
      issueNumber: number,
      locationId: order.locationId,
      actorId: input.actorId,
      occurredAt: now,
      idempotencyKey: "shipment-issue:" + eventId,
      lines: movements.map((m) => ({
        salesOrderLineId: m.lineId,
        ...(m.replacementFor ? { replacement: { eventId, replacementForLineId: m.replacementFor } } : {}),
        itemId: m.itemId,
        quantity: m.quantity,
        unitCost: m.cost.div(m.quantity).toDecimalPlaces(2),
        deliveryIssueValue: m.cost.toFixed(2),
        batchNumber: m.pick?.batchNumber ?? null,
        serialNumbers: m.pick?.serialNumber ? [m.pick.serialNumber] : [],
        expiryDate: m.pick?.expiry ? new Date(m.pick.expiry + "T00:00:00Z") : null,
      })),
    },
    tx,
  )
  if (stock.movementTransactionIds.length !== movements.length || !stock.totalCost.eq(totalCost))
    throw new ConflictError("Issue movements must reconcile to every shipped quantity and price.")
  if (totalCost.gt(0)) {
    const journal = await postDeliveryGoodsIssueAccounting(
      {
        organizationId: order.organizationId,
        salesOrderId: order.id,
        sourceId: issueId,
        sourceNumber: number,
        actorId: input.actorId,
        postingDate: now,
        costAmount: totalCost,
        idempotencyKey: "shipment-issue-ledger:" + eventId,
      },
      tx,
    )
    await tx.deliveryGoodsIssue.update({
      where: { id: issueId },
      data: { ledgerPostingBatchId: journal.postingBatch.id, journalEntryId: journal.journalEntry.id },
    })
  }
  for (const [i, m] of movements.entries()) {
    const line = lineRows.find((l) => l.salesOrderLineId === m.lineId)!,
      stockId = stock.movementTransactionIds[i]
    if (m.pick) await consumeTradePick(tx, order, { ...m.pick, value: m.cost }, stockId)
    await tx.$executeRaw`INSERT INTO delivery_shipment_lines(id,"shipmentId","goodsIssueLineId","salesOrderLineId","itemId","inventoryTransactionId",
      "trackedPickId","replacementForLineId",quantity,cost) VALUES(${randomUUID()},${shipmentId},${line.id},${m.lineId},${m.itemId},${stockId},
      ${m.pick?.id ?? null},${m.replacementFor},${m.quantity},${m.cost})`
  }
  for (const row of lineRows) {
    const index = movements.findIndex((m) => m.lineId === row.salesOrderLineId)
    await tx.deliveryGoodsIssueLine.update({
      where: { id: row.id },
      data: { inventoryTransactionId: stock.movementTransactionIds[index] },
    })
    if (movements[index].replacementFor) continue
    const original = reservation.lines.find((r) => r.salesOrderLineId === row.salesOrderLineId)
    if (!original || original.quantity.minus(original.consumedQuantity).lt(row.quantity))
      throw new ConflictError("The original reservation cannot cover this shipment.")
    await tx.deliveryReservationLine.update({
      where: { id: original.id },
      data: { consumedQuantity: { increment: row.quantity } },
    })
    await tx.salesOrderLine.update({
      where: { id: row.salesOrderLineId },
      data: { reservedQuantity: { decrement: row.quantity } },
    })
  }
}
