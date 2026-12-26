import { Prisma } from "@prisma/client"
import { hashBusinessPayload } from "@/services/events/business-event.service"

const person = {
  select: { organizationId: true, firstName: true, lastName: true },
} as const
export const custodyTransferSelect = {
  id: true,
  transferNumber: true,
  organizationId: true,
  status: true,
  updatedAt: true,
  approvedById: true,
  createdById: true,
  fromLocationId: true,
  toLocationId: true,
  fromLocation: {
    select: { organizationId: true, isActive: true, deletedAt: true },
  },
  toLocation: {
    select: {
      organizationId: true,
      isActive: true,
      deletedAt: true,
      managerId: true,
      manager: person,
    },
  },
  lines: {
    orderBy: { id: "asc" },
    select: {
      id: true,
      itemId: true,
      shippedQuantity: true,
      receivedQuantity: true,
      unitCost: true,
      item: {
        select: {
          sku: true,
          organizationId: true,
          trackInventory: true,
          trackSerialNumbers: true,
          trackBatches: true,
          trackExpiry: true,
        },
      },
    },
  },
} as const satisfies Prisma.StockTransferSelect
export const custodyEventSelect = {
  id: true,
  eventType: true,
  eventSource: true,
  status: true,
  actorId: true,
  locationId: true,
  sourceId: true,
  payload: true,
  payloadHash: true,
  occurredAt: true,
  idempotencyKey: true,
} as const
export const custodyMovementSelect = {
  id: true,
  referenceId: true,
  itemId: true,
  locationId: true,
  type: true,
  quantity: true,
  totalCost: true,
  unitCost: true,
  recordedAt: true,
  effectiveAt: true,
  createdById: true,
  notes: true,
  batchNumber: true,
  expiryDate: true,
  serialNumbers: true,
  reversalOfTransactionId: true,
  reversedByTransaction: { select: { id: true } },
} as const
export type CustodyTransfer = Prisma.StockTransferGetPayload<{
  select: typeof custodyTransferSelect
}>
export type CustodyMovement = Prisma.InventoryTransactionGetPayload<{
  select: typeof custodyMovementSelect
}>
export type CustodyEvent = Prisma.BusinessEventGetPayload<{
  select: typeof custodyEventSelect
}>
type Line = CustodyTransfer["lines"][number]
type Item = Line["item"]
export const custodyRequested = "stock.transfer.custody_review_requested"
export const custodyFinding = "stock.transfer.custody_finding"
export const custodyCompleted = "stock.transfer.custody_completed"
export const isTracked = (item: Item) => item.trackSerialNumbers || item.trackBatches || item.trackExpiry
export const candidateStatuses = ["IN_TRANSIT", "PARTIALLY_RECEIVED", "COMPLETED"] as const
export function payloadRecord(event?: CustodyEvent) {
  const data = event?.payload
  return data && !Array.isArray(data) && typeof data === "object" ? data : {}
}
export function verifiedEvent(event: CustodyEvent) {
  return (
    event.status === "APPLIED" &&
    event.eventSource === "INTERNAL" &&
    !!event.actorId &&
    event.payloadHash === hashBusinessPayload(event.payload)
  )
}

function dispatchBinding(event: CustodyEvent, transfer: CustodyTransfer) {
  const p = payloadRecord(event)
  return (
    p.transferId === transfer.id &&
    p.organizationId === transfer.organizationId &&
    p.actorId === event.actorId &&
    p.operation === "DISPATCH" &&
    p.locationId === transfer.fromLocationId &&
    Array.isArray(p.lines) &&
    p.lines.length === 0 &&
    event.idempotencyKey === `stock-transfer:${transfer.id}:command:${p.requestId}`
  )
}
function receiptBinding(event: CustodyEvent, transfer: CustodyTransfer, row: CustodyMovement, line: Line) {
  const p = payloadRecord(event)
  if (
    p.transferId !== transfer.id ||
    p.organizationId !== transfer.organizationId ||
    p.actorId !== event.actorId ||
    p.locationId !== transfer.toLocationId ||
    !Array.isArray(p.lines)
  )
    return false
  if (event.eventType === custodyCompleted ? p.operation !== "COMPLETE_VERIFIED_RECEIPT" : p.operation !== "RECEIVE")
    return false
  if (
    event.eventType !== custodyCompleted &&
    event.idempotencyKey !== `stock-transfer:${transfer.id}:command:${p.requestId}`
  )
    return false
  const entries = p.lines.filter((e) => e && typeof e === "object" && !Array.isArray(e) && e.lineId === line.id)
  return (
    entries.length === 1 &&
    entries.some(
      (e) =>
        e &&
        typeof e === "object" &&
        !Array.isArray(e) &&
        typeof e.quantity === "number" &&
        row.quantity.eq(e.quantity),
    )
  )
}

type LineProof = {
  line: Line
  outgoing: CustodyMovement
  outstanding: Prisma.Decimal
  outstandingValue: Prisma.Decimal
  serials: string[]
}

function lineProof(
  transfer: CustodyTransfer,
  line: Line,
  moves: CustodyMovement[],
  dispatch: CustodyEvent,
  events: CustodyEvent[],
): LineProof | null {
  const { item } = line
  const outbound = moves.filter((row) => row.type === "TRANSFER_OUT")
  const inbound = moves.filter((row) => row.type === "TRANSFER_IN")
  const out = outbound[0]
  if (
    !out ||
    outbound.length !== 1 ||
    moves.length !== inbound.length + 1 ||
    line.shippedQuantity.lte(0) ||
    line.receivedQuantity.lt(0) ||
    line.receivedQuantity.gt(line.shippedQuantity) ||
    !out.quantity.neg().eq(line.shippedQuantity) ||
    out.totalCost.lt(0) ||
    out.unitCost.lt(0) ||
    !line.unitCost?.eq(out.unitCost) ||
    out.createdById !== dispatch.actorId ||
    out.locationId !== transfer.fromLocationId ||
    out.notes !== `Transfer dispatch line:${line.id} event:${dispatch.id}` ||
    moves.some((row) => row.reversalOfTransactionId || row.reversedByTransaction || row.itemId !== line.itemId)
  )
    return null
  // The native writer rounds unit and extended carrying values independently to two decimal places.
  const extendedCost = out.unitCost.times(line.shippedQuantity)
  const roundingAllowance = line.shippedQuantity.plus(1).times("0.005")
  if (out.totalCost.minus(extendedCost).abs().gt(roundingAllowance)) return null
  const traces = item.trackSerialNumbers || out.serialNumbers.length > 0
  const all = new Set(out.serialNumbers)
  if (
    item.organizationId !== transfer.organizationId ||
    !item.trackInventory ||
    (item.trackBatches && !out.batchNumber?.trim()) ||
    (item.trackExpiry && !out.expiryDate) ||
    (traces &&
      (!line.shippedQuantity.eq(all.size) ||
        all.size !== out.serialNumbers.length ||
        out.serialNumbers.some((serial) => !serial.trim())))
  )
    return null

  const remaining = new Set(all)
  const receiptEvents = new Set<string>()
  let received = new Prisma.Decimal(0),
    value = new Prisma.Decimal(0)
  for (const row of inbound) {
    const event = events.find(
      (e) =>
        ["stock.transfer.received", custodyCompleted].includes(e.eventType) &&
        verifiedEvent(e) &&
        receiptBinding(e, transfer, row, line) &&
        e.actorId === row.createdById &&
        e.locationId === transfer.toLocationId &&
        row.notes === `Transfer receive line:${line.id} event:${e.id}`,
    )
    if (
      !event ||
      receiptEvents.has(event.id) ||
      row.locationId !== transfer.toLocationId ||
      !row.unitCost.eq(out.unitCost) ||
      row.quantity.lte(0) ||
      row.totalCost.lt(0) ||
      row.batchNumber !== out.batchNumber ||
      row.expiryDate?.getTime() !== out.expiryDate?.getTime() ||
      (traces && !row.quantity.eq(row.serialNumbers.length))
    )
      return null
    receiptEvents.add(event.id)
    for (const serial of row.serialNumbers) if (!remaining.delete(serial)) return null
    received = received.plus(row.quantity)
    value = value.plus(row.totalCost)
  }
  // A governed partial receipt books the cumulative dispatched value, including rounding.
  if (
    !received.eq(line.receivedQuantity) ||
    !value.eq(out.totalCost.times(received).div(line.shippedQuantity).toDecimalPlaces(2))
  )
    return null
  return {
    line,
    outgoing: out,
    outstanding: line.shippedQuantity.minus(received),
    outstandingValue: out.totalCost.minus(value),
    serials: [...remaining].sort(),
  }
}

export function analyzeTransferCustody(transfer: CustodyTransfer, moves: CustodyMovement[], events: CustodyEvent[]) {
  const dispatched = events.filter((e) => e.eventType === "stock.transfer.dispatched" && verifiedEvent(e))
  const dispatch = dispatched[0]
  const request = events.find((e) => e.eventType === custodyRequested && verifiedEvent(e))
  const completion = events.find((e) => e.eventType === custodyCompleted && verifiedEvent(e))
  const ids = new Set<string>()
  const assigned = new Set<string>()
  const proofs: LineProof[] = []
  if (
    dispatched.length === 1 &&
    dispatchBinding(dispatch, transfer) &&
    dispatch.locationId === transfer.fromLocationId &&
    transfer.createdById &&
    transfer.approvedById &&
    transfer.approvedById !== transfer.createdById &&
    transfer.lines.length > 0
  ) {
    for (const line of transfer.lines) {
      const lineMoves = moves.filter((m) => m.notes?.includes(` line:${line.id} event:`))
      const proof = lineProof(transfer, line, lineMoves, dispatch, events)
      if (!proof || proof.outgoing.serialNumbers.some((s) => ids.has(s))) break
      for (const s of proof.outgoing.serialNumbers) ids.add(s)
      for (const move of lineMoves) assigned.add(move.id)
      proofs.push(proof)
    }
  }
  const proven = proofs.length === transfer.lines.length && proofs.length > 0 && assigned.size === moves.length
  const tracked =
    transfer.lines.some((l) => isTracked(l.item)) ||
    moves.some((m) => m.serialNumbers.length || m.batchNumber || m.expiryDate)
  const eligible = candidateStatuses.some((status) => status === transfer.status) && tracked
  return { dispatch, request, completion, proofs, proven, eligible }
}
