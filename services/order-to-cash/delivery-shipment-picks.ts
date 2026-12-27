import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { ConflictError } from "@/services/_shared/action-errors"
import { readDeliveryPicks, reserveTradePicks, resolveTradeSelections } from "./delivery-tracked-picks"
import { postDeliveryOrderReservation } from "@/services/inventory/inventory-stock-event.service"
import type { DispatchDeliveryShipment } from "./delivery-shipment.schemas"
import type { GovernedDeliveryOrder } from "./delivery-order.service"

type Tx = Prisma.TransactionClient
export type ShipmentPick = Awaited<ReturnType<typeof readDeliveryPicks>>[number]
const D = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value)

export async function selectReservedShipmentPicks(
  tx: Tx,
  order: GovernedDeliveryOrder,
  eventId: string,
  lineId: string,
  selections: { pickId: string; quantity: string }[] = [],
) {
  const picks = await readDeliveryPicks(tx, order)
  const selected: ShipmentPick[] = []
  if (new Set(selections.map((s) => s.pickId)).size !== selections.length)
    throw new ConflictError("Select each pick once.")
  for (const choice of selections) {
    const pick = picks.find(
      (p) => p.id === choice.pickId && p.salesOrderLineId === lineId && p.state === "RESERVED",
    )
    const amount = D(choice.quantity)
    if (!pick || amount.lte(0) || amount.gt(pick.quantity) || (pick.serialId && !amount.eq(1)))
      throw new ConflictError("The selected pick exceeds the reserved identity.")
    if (amount.eq(pick.quantity)) {
      selected.push(pick)
      continue
    }
    const usedId = randomUUID(),
      remainingId = randomUUID()
    const changed =
      await tx.$executeRaw`UPDATE delivery_tracked_picks SET state='RELEASED' WHERE id=${pick.id} AND state='RESERVED'`
    if (changed !== 1) throw new ConflictError("The reserved lot has already moved.")
    for (const [id, qty] of [
      [usedId, amount.toFixed(3)],
      [remainingId, D(pick.quantity).minus(amount).toFixed(3)],
    ]) {
      await tx.$executeRaw`INSERT INTO delivery_tracked_picks (id,"organizationId","itemId","locationId","salesOrderLineId","reservationLineId","batchNumber","expiryDate",quantity)
        SELECT ${id},"organizationId","itemId","locationId","salesOrderLineId","reservationLineId","batchNumber","expiryDate",${qty}::numeric FROM delivery_tracked_picks WHERE id=${pick.id}`
    }
    await tx.$executeRaw`INSERT INTO delivery_shipment_pick_splits("originalPickId","selectedPickId","remainingPickId","eventId") VALUES(${pick.id},${usedId},${remainingId},${eventId})`
    selected.push({ ...pick, id: usedId, quantity: amount.toFixed(3) })
  }
  return selected
}

export async function prepareShipmentPicks(
  tx: Tx,
  order: GovernedDeliveryOrder,
  eventId: string,
  reservationId: string,
  input: DispatchDeliveryShipment["lines"][number],
  actorId: string,
  now: Date,
) {
  const line = order.lines.find((l) => l.id === input.salesOrderLineId)!
  const quantity = D(input.quantity)
  const scope = {
    id: order.id,
    organizationId: order.organizationId,
    locationId: order.locationId,
    lines: [{ id: line.id, itemId: line.itemId, quantity }],
  }
  if (input.replacementForLineId) {
    if (input.picks)
      throw new ConflictError("A replacement must reserve new stock and preserve the other order commitments.")
    const resolved = await resolveTradeSelections(
      tx,
      scope,
      input.replacementAllocations
        ? [
            {
              lineId: line.id,
              quantity: quantity.toNumber(),
              allocations: input.replacementAllocations,
            },
          ]
        : undefined,
      undefined,
      now,
    )
    const prior = new Set((await readDeliveryPicks(tx, order)).map((p) => p.id))
    await reserveTradePicks(tx, scope, reservationId, resolved)
    await postDeliveryOrderReservation(
      {
        organizationId: order.organizationId,
        salesOrderId: order.id,
        orderNumber: order.orderNumber,
        locationId: order.locationId,
        actorId,
        idempotencyKey: "replacement-reserve:" + eventId + ":" + line.id,
        lines: [{ salesOrderLineId: line.id, itemId: line.itemId, quantity, unitCost: line.item.costPrice,
          replacement: { eventId, replacementForLineId: input.replacementForLineId } }],
      },
      tx,
    )
    return (await readDeliveryPicks(tx, order)).filter((p) => !prior.has(p.id))
  }
  if (input.replacementAllocations)
    throw new ConflictError("Replacement scans require the original refused shipment line.")
  const picks = await selectReservedShipmentPicks(tx, order, eventId, line.id, input.picks)
  const confirmation = picks.length
    ? [
        {
          lineId: line.id,
          quantity: quantity.toNumber(),
          allocations: picks.map((p) => ({
            quantity: D(p.quantity).toNumber(),
            ...(p.serialNumber ? { serialNumbers: [p.serialNumber] } : {}),
            ...(p.batchNumber ? { batchNumber: p.batchNumber } : {}),
            ...(p.expiry ? { expiryDate: p.expiry } : {}),
          })),
        },
      ]
    : undefined
  await resolveTradeSelections(tx, scope, confirmation, reservationId, now)
  if (picks.length && !picks.reduce((sum, p) => sum.plus(p.quantity), D(0)).eq(quantity))
    throw new ConflictError("The scanned picks must equal the shipment quantity.")
  return picks
}

export async function releaseShipmentPicks(
  tx: Tx,
  order: GovernedDeliveryOrder,
  eventId: string,
  lineId: string,
  quantity: Prisma.Decimal,
  picks?: { pickId: string; quantity: string }[],
) {
  const original = await readDeliveryPicks(tx, order)
  const selected = await selectReservedShipmentPicks(tx, order, eventId, lineId, picks)
  if (
    original.some((p) => p.salesOrderLineId === lineId && p.state === "RESERVED") &&
    !selected.reduce((sum, p) => sum.plus(p.quantity), D(0)).eq(quantity)
  )
    throw new ConflictError("Select the reserved identities being cancelled.")
  for (const row of selected) {
    if (row.serialId) {
      const changed = await tx.serialNumber.updateMany({
        where: {
          organizationId: order.organizationId,
          id: row.serialId,
          itemId: row.itemId,
          locationId: order.locationId,
          status: "RESERVED",
          inTransitTransferLineId: null,
        },
        data: { status: "AVAILABLE" },
      })
      if (changed.count !== 1) throw new ConflictError("The serial is no longer reserved for cancellation.")
    }
    if (
      (await tx.$executeRaw`UPDATE delivery_tracked_picks SET state='RELEASED' WHERE id=${row.id} AND state='RESERVED'`) !==
      1
    )
      throw new ConflictError("The pick was already released.")
  }
}
