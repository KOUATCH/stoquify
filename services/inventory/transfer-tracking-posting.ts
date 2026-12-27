import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { validateSelectionLine, type SelectionGroup, type SelectionLine, type SourceGroup, type TrackingScope } from "./transfer-tracking-selection"

type Tx = Prisma.TransactionClient
type D = Prisma.Decimal
type Movement = {
  transfer: TrackingScope & { transferNumber: string }
  line: { id: string; itemId: string }
  actorId: string
  eventId: string
  now: Date
  unitCost: D
}
const zero = () => new Prisma.Decimal(0)
const asDate = (value?: string) => value ? new Date(value + "T00:00:00Z") : null
const share = (value: D, cumulativeQuantity: D, totalQuantity: D) =>
  value.times(cumulativeQuantity).div(totalQuantity).toDecimalPlaces(2)

type AllocationBalance = { dispatchedQuantity: D; dispatchedValue: D; receivedQuantity: D; receivedValue: D; disposedQuantity: D; disposedValue: D }
export function remainingTransferShare(a: AllocationBalance, quantity: D) {
  const settled = a.receivedQuantity.plus(a.disposedQuantity)
  const value = a.receivedValue.plus(a.disposedValue)
  if (!value.eq(share(a.dispatchedValue, settled, a.dispatchedQuantity))) {
    throw new BusinessRuleError("Reconcile the value already settled on this transfer allocation.")
  }
  if (!quantity.gt(0) || settled.plus(quantity).gt(a.dispatchedQuantity)) {
    throw new ConflictError("The selected quantity exceeds outstanding transfer custody.")
  }
  return share(a.dispatchedValue, settled.plus(quantity), a.dispatchedQuantity).minus(value)
}

async function move(tx: Tx, ctx: Movement, outbound: boolean, group: SelectionGroup, value: D, balance: D) {
  const { transfer, line } = ctx
  return tx.inventoryTransaction.create({ data: {
    organizationId: transfer.organizationId, itemId: line.itemId, createdById: ctx.actorId,
    locationId: outbound ? transfer.fromLocationId : transfer.toLocationId,
    type: outbound ? "TRANSFER_OUT" : "TRANSFER_IN", quantity: outbound ? -group.quantity : group.quantity,
    unitCost: ctx.unitCost, totalCost: value, balanceAfter: balance,
    referenceType: "STOCK_TRANSFER", referenceId: transfer.id, referenceNumber: transfer.transferNumber,
    batchNumber: group.batchNumber, expiryDate: asDate(group.expiryDate), serialNumbers: group.serialNumbers ?? [],
    notes: `Transfer ${outbound ? "dispatch" : "receive"} line:${line.id} event:${ctx.eventId}`,
    effectiveAt: ctx.now, recordedAt: ctx.now, timeProvenance: "EXPLICIT_SOURCE_TIME",
  }, select: { id: true } })
}

export async function postTrackedDispatch(
  tx: Tx, ctx: Movement, groups: SourceGroup[], currency: string, totalQuantity: D, totalValue: D, sourceBefore: D,
) {
  const { transfer, line } = ctx
  let allocated = zero()
  for (const { selection, serials } of groups) {
    const groupEnd = allocated.plus(selection.quantity)
    const value = share(totalValue, groupEnd, totalQuantity).minus(share(totalValue, allocated, totalQuantity))
    const movement = await move(tx, ctx, true, selection, value, sourceBefore.minus(groupEnd))
    const common = { organizationId: transfer.organizationId, transferId: transfer.id, transferLineId: line.id,
      itemId: line.itemId, dispatchMovementId: movement.id, currency, batchNumber: selection.batchNumber ?? null,
      expiryDate: asDate(selection.expiryDate) }
    if (serials.length) {
      const updated = await tx.serialNumber.updateMany({
        where: { organizationId: transfer.organizationId, itemId: line.itemId, id: { in: serials.map(row => row.id) },
          locationId: transfer.fromLocationId, status: "AVAILABLE", inTransitTransferLineId: null,
          batchNumber: common.batchNumber, expiryDate: common.expiryDate },
        data: { status: "IN_TRANSIT", locationId: null, inTransitTransferLineId: line.id },
      })
      if (updated.count !== serials.length) throw new ConflictError("A selected serial moved. Refresh the transfer.")
      await tx.stockTransferAllocation.createMany({ data: serials.map((serial, index) => ({
        ...common, serialId: serial.id, dispatchedQuantity: 1,
        dispatchedValue: share(totalValue, allocated.plus(index + 1), totalQuantity)
          .minus(share(totalValue, allocated.plus(index), totalQuantity)),
      })) })
    } else {
      await tx.stockTransferAllocation.create({ data: { ...common, dispatchedQuantity: selection.quantity, dispatchedValue: value } })
    }
    allocated = groupEnd
  }
}

type ReceiptPortion = { id: string; serialId: string | null; quantity: D; value: D; beforeQuantity: D; beforeValue: D }
type ReceiptGroup = { selection: SelectionGroup; portions: ReceiptPortion[]; value: D }
export async function planTrackedReceipt(tx: Tx, transfer: TrackingScope,
  line: { itemId: string; shippedQuantity: D; receivedQuantity: D; disposedQuantity: D }, entry: SelectionLine, now: Date) {
  const groups = validateSelectionLine(entry)
  const allocations = await tx.stockTransferAllocation.findMany({
    where: { organizationId: transfer.organizationId, transferId: transfer.id, transferLineId: entry.lineId, itemId: line.itemId },
    include: { serial: { select: { serialNumber: true, status: true, locationId: true, inTransitTransferLineId: true, batchNumber: true, expiryDate: true } } },
  })
  if (!allocations.length) throw new BusinessRuleError("Dispatch allocations are missing. Ask a supervisor to review the original shipment.")
  const org = await tx.organization.findUniqueOrThrow({ where: { id: transfer.organizationId }, select: { currency: true } })
  if (allocations.some(a => a.currency !== org.currency)) throw new BusinessRuleError("The shipment currency differs from the stock currency. Ask finance to review it.")
  if (!allocations.reduce((sum, a) => sum.plus(a.dispatchedQuantity), zero()).eq(line.shippedQuantity) ||
      !allocations.reduce((sum, a) => sum.plus(a.receivedQuantity), zero()).eq(line.receivedQuantity) ||
      !allocations.reduce((sum, a) => sum.plus(a.disposedQuantity), zero()).eq(line.disposedQuantity))
    throw new BusinessRuleError("Reconcile the transfer line with its dispatched and received allocations.")
  const bySerial = new Map(allocations.filter(a => a.serial).map(a => [a.serial!.serialNumber, a]))
  const planned: ReceiptGroup[] = []
  for (const selection of groups) {
    const batch = selection.batchNumber ?? null
    const expiry = asDate(selection.expiryDate)?.getTime() ?? null
    if (selection.expiryDate && selection.expiryDate < now.toISOString().slice(0, 10))
      throw new BusinessRuleError("Expired stock must remain in transit for review.")
    let picked = selection.serialNumbers?.map(sn => {
      const allocation = bySerial.get(sn)
      if (!allocation || allocation.serial?.status !== "IN_TRANSIT" || allocation.serial.inTransitTransferLineId !== entry.lineId ||
          allocation.serial.locationId !== null || allocation.serial.batchNumber !== batch ||
          (allocation.serial.expiryDate?.getTime() ?? null) !== expiry) throw new ConflictError("This serial is not in transit on this line with the selected lot and expiry.")
      return allocation
    })
    if (!picked) {
      picked = allocations.filter(a => !a.serialId && a.batchNumber === batch && (a.expiryDate?.getTime() ?? null) === expiry)
      if (picked.length !== 1) throw new BusinessRuleError("Select a lot and expiry present on the original dispatch.")
    }
    const portions = picked.map(a => {
      if (a.batchNumber !== batch || (a.expiryDate?.getTime() ?? null) !== expiry)
        throw new BusinessRuleError("Receipt identity does not match the dispatch.")
      const quantity = new Prisma.Decimal(a.serialId ? 1 : selection.quantity)
      const value = remainingTransferShare(a, quantity)
      return { id: a.id, serialId: a.serialId, quantity, value, beforeQuantity: a.receivedQuantity, beforeValue: a.receivedValue }
    })
    planned.push({ selection, portions, value: portions.reduce((sum, p) => sum.plus(p.value), zero()) })
  }
  return { groups: planned, value: planned.reduce((sum, group) => sum.plus(group.value), zero()) }
}

export async function postTrackedReceipt(tx: Tx, ctx: Movement, planned: ReceiptGroup[], destinationBefore: D) {
  const { transfer, line } = ctx
  let balance = destinationBefore
  for (const { selection, value, portions } of planned) {
    balance = balance.plus(selection.quantity)
    const movement = await move(tx, ctx, false, selection, value, balance)
    for (const portion of portions) {
      const changed = await tx.stockTransferAllocation.updateMany({
        where: { id: portion.id, organizationId: transfer.organizationId, transferLineId: line.id,
          receivedQuantity: portion.beforeQuantity, receivedValue: portion.beforeValue },
        data: { receivedQuantity: { increment: portion.quantity }, receivedValue: { increment: portion.value } },
      })
      if (changed.count !== 1) throw new ConflictError("Transfer custody changed. Refresh before receiving.")
    }
    const ids = portions.flatMap(p => p.serialId ? [p.serialId] : [])
    if (ids.length) {
      const changed = await tx.serialNumber.updateMany({
        where: { id: { in: ids }, organizationId: transfer.organizationId, itemId: line.itemId,
          locationId: null, status: "IN_TRANSIT", inTransitTransferLineId: line.id,
          batchNumber: selection.batchNumber ?? null, expiryDate: asDate(selection.expiryDate) },
        data: { status: "AVAILABLE", locationId: transfer.toLocationId, inTransitTransferLineId: null },
      })
      if (changed.count !== ids.length) throw new ConflictError("The received serials are no longer in this shipment.")
    }
    await tx.stockTransferAllocationReceipt.createMany({ data: portions.map(portion => ({
      allocationId: portion.id, movementId: movement.id, organizationId: transfer.organizationId, itemId: line.itemId,
      quantity: portion.quantity, value: portion.value,
    })) })
  }
}
