import { Prisma, type SerialStatus } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import type { TransferItemPolicy } from "@/services/inventory/transfer-item-custody-policy"
import { validateTransferSourceGroups, type SelectionGroup } from "@/services/inventory/transfer-tracking-selection"

const D = Prisma.Decimal
type Tx = Prisma.TransactionClient

export type CommercialAgentTrace = { serialNumber: string | null; batchNumber: string | null; expiryDate: Date | null }
type Allocation = CommercialAgentTrace & { itemId: string; quantity: Prisma.Decimal }
type Disposition = {
  soldQuantity: Prisma.Decimal.Value
  saleableQuantity: Prisma.Decimal.Value
  damagedQuantity: Prisma.Decimal.Value
  expiredQuantity?: Prisma.Decimal.Value
  qualityQuantity?: Prisma.Decimal.Value
  awaitingQuantity?: Prisma.Decimal.Value
  missingQuantity: Prisma.Decimal.Value
}

export function traceKey(row: {
  itemId: string
  batchNumber?: string | null
  expiryDate?: Date | string | null
  serialNumber?: string | null
  serialNumbers?: string[]
}) {
  const expiry = row.expiryDate instanceof Date ? row.expiryDate.toISOString() : row.expiryDate
  return JSON.stringify([row.itemId, row.batchNumber, expiry, row.serialNumbers ?? (row.serialNumber ? [row.serialNumber] : [])])
}

export function hasTrace(row: CommercialAgentTrace) {
  return Boolean(row.serialNumber || row.batchNumber || row.expiryDate)
}

export function assertSettlementTrace(
  line: Disposition, dispatchLine: CommercialAgentTrace, businessDate: string, currentBusinessDate: string,
  approving = false,
) {
  const sold = new D(line.soldQuantity)
  const saleable = new D(line.saleableQuantity)
  const held = new D(line.damagedQuantity)
  const expired = new D(line.expiredQuantity ?? 0)
  if (expired.lt(0) || expired.gt(held)) throw new BusinessRuleError("Expired units must be included in held returns.")
  if (dispatchLine.serialNumber) {
    const quality = new D(line.qualityQuantity ?? 0)
    const awaiting = new D(line.awaitingQuantity ?? 0)
    const damage = held.minus(expired).minus(quality).minus(awaiting)
    const dispositions = [sold, saleable, damage, expired, quality, awaiting, new D(line.missingQuantity)]
    if (!expired.isInteger() || !dispositions.every(q => q.eq(0) || q.eq(1)) || dispositions.filter(q => q.eq(1)).length !== 1) {
      throw new BusinessRuleError("A serial number requires exactly one unit in one disposition.")
    }
  }
  const expiry = dispatchLine.expiryDate?.toISOString().slice(0, 10)
  if (!expiry) return
  // A timely declaration may be reviewed later. Physical returns must still be safe on approval.
  if (sold.gt(0) && (expiry < businessDate || !approving && expiry < currentBusinessDate)) {
    throw new BusinessRuleError("Expired stock cannot be reported as sold.")
  }
  if (expiry < currentBusinessDate && (saleable.gt(0) || !held.eq(expired))) {
    throw new BusinessRuleError("Record all expired returns as expired and hold them for review.")
  }
  if (expiry >= currentBusinessDate && expired.gt(0)) throw new BusinessRuleError("The selected stock has not expired.")
}

/** Advisory FEFO choices. The write path rechecks the locked source, reservations and movement history. */
export async function readCommercialAgentTraceOptions(tx: Tx, input: {
  organizationId: string; locationId: string; itemId: string; currentBusinessDate: string
}) {
  const { organizationId, locationId, itemId, currentBusinessDate } = input
  const scope = { organizationId, locationId, itemId }
  const source = await tx.inventoryLevel.findFirst({
    where: { itemId, locationId, quantityAvailable: { gt: 0 },
      item: { organizationId, isActive: true, trackInventory: true, isDiscontinued: false, deletedAt: null },
      location: { organizationId, isActive: true, deletedAt: null, type: { in: ["WAREHOUSE", "MANUFACTURING", "DISTRIBUTION_CENTER", "STORE"] } },
    },
    select: { quantityAvailable: true, item: { select: { trackSerialNumbers: true, trackBatches: true, trackExpiry: true } } },
  })
  if (!source) return []
  const { trackSerialNumbers, trackBatches, trackExpiry } = source.item
  const today = new Date(currentBusinessDate)
  const recalled = await tx.commercialAgentRecall.findMany({ where: { organizationId, itemId }, select: { batchNumber: true } })
  const criteria = {
    ...scope,
    ...(recalled.length ? { AND: [{ OR: [{ batchNumber: null }, { batchNumber: { notIn: recalled.map(row => row.batchNumber) } }] }] } : {}),
    ...(trackBatches ? { batchNumber: { not: null } } : {}),
    ...(trackExpiry ? { expiryDate: { gte: today } } : { OR: [{ expiryDate: null }, { expiryDate: { gte: today } }] }),
  }
  if (trackSerialNumbers) {
    if (source.quantityAvailable.lt(1)) return []
    const rows = await tx.serialNumber.findMany({
      where: { ...criteria, status: "AVAILABLE", inTransitTransferLineId: null, deliveryTrackedPicks: { none: { state: "RESERVED" } } },
      select: { batchNumber: true, expiryDate: true, serialNumber: true },
      orderBy: [{ expiryDate: "asc" }, { batchNumber: "asc" }, { serialNumber: "asc" }],
    })
    return rows.map(row => ({ ...row, expiryDate: row.expiryDate?.toISOString().slice(0, 10) ?? null, quantity: "1" }))
  }
  if (!trackBatches && !trackExpiry) return []
  const [lots, reservations] = await Promise.all([
    tx.inventoryTransaction.groupBy({
      by: ["batchNumber", "expiryDate"], where: criteria, _sum: { quantity: true },
      orderBy: [{ expiryDate: "asc" }, { batchNumber: "asc" }],
    }),
    tx.deliveryTrackedPick.groupBy({ by: ["batchNumber", "expiryDate"], where: { ...scope, state: "RESERVED" }, _sum: { quantity: true } }),
  ])
  const held = new Map(reservations.map(row => [traceKey({ ...row, itemId }), row._sum.quantity]))
  return lots.flatMap(row => {
    const open = new D(row._sum.quantity ?? 0).minus(held.get(traceKey({ ...row, itemId })) ?? 0)
    if (!open.gt(0)) return []
    return [{ serialNumber: null, batchNumber: row.batchNumber, expiryDate: row.expiryDate?.toISOString().slice(0, 10) ?? null,
      quantity: D.min(open, source.quantityAvailable).toString() }]
  })
}

export async function moveAgentSerial(
  tx: Tx, organizationId: string, row: CommercialAgentTrace & { itemId: string },
  from: { locationId: string; status: "RESERVED" | "AVAILABLE" }, to: { locationId: string | null; status: SerialStatus },
) {
  if (!row.serialNumber) return
  const updated = await tx.serialNumber.updateMany({
    where: { organizationId, itemId: row.itemId, serialNumber: row.serialNumber, ...from,
      batchNumber: row.batchNumber, expiryDate: row.expiryDate, inTransitTransferLineId: null,
      deliveryTrackedPicks: { none: { state: "RESERVED" } },
    },
    data: to,
  })
  if (updated.count !== 1) throw new ConflictError("The serial number no longer matches the expected custody, lot or expiry.")
}

export async function validateAgentDispatchTraces(tx: Tx, input: {
  organizationId: string; sourceLocationId: string; custodyLocationId: string; documentId: string
  currentBusinessDate: string; lines: Allocation[]
}, policies: TransferItemPolicy[]) {
  const { documentId: id, organizationId, sourceLocationId: fromLocationId, custodyLocationId: toLocationId } = input
  const reserved = { lots: new Map<string, Prisma.Decimal>(), serials: new Set<string>() }
  for (const policy of policies) {
    const selected = input.lines.filter(line => line.itemId === policy.id)
    if (!policy.trackBatches && !policy.trackExpiry && !policy.trackSerialNumbers) {
      if (selected.some(hasTrace)) throw new BusinessRuleError("Check the item tracking settings before assigning stock identities.")
      continue
    }
    const groups = new Map<string, SelectionGroup>()
    let total = new D(0)
    for (const line of selected) {
      const { batchNumber, expiryDate, serialNumber, quantity } = line
      if (serialNumber && !quantity.eq(1)) throw new BusinessRuleError("Dispatch exactly one unit per serial number.")
      const key = JSON.stringify([batchNumber, expiryDate, Boolean(serialNumber)])
      const prior = groups.get(key)
      groups.set(key, {
        batchNumber: batchNumber ?? undefined, expiryDate: expiryDate?.toISOString().slice(0, 10),
        serialNumbers: serialNumber ? [...(prior?.serialNumbers ?? []), serialNumber] : undefined,
        quantity: quantity.plus(prior?.quantity ?? 0).toNumber(),
      })
      total = total.plus(quantity)
    }
    await validateTransferSourceGroups(tx, { id, organizationId, fromLocationId, toLocationId },
      { lineId: policy.id, quantity: total.toNumber(), allocations: [...groups.values()] },
      policy, new Date(input.currentBusinessDate), reserved)
  }
}

/** A held serial is RESERVED, never AVAILABLE. Match the original inbound identity before using that custody. */
export async function assertAgentCustodyEvidence(tx: Tx, organizationId: string, custodyLocationId: string,
  allocations: (Allocation & { dispatchId: string })[],
) {
  const traced = allocations.filter(hasTrace)
  if (!traced.length) return
  const movements = await tx.inventoryTransaction.findMany({
    where: { organizationId, locationId: custodyLocationId, referenceId: { in: [...new Set(traced.map(row => row.dispatchId))] },
      type: "TRANSFER_IN", reversalOfTransactionId: null, reversedByTransaction: null },
    select: { referenceId: true, referenceNumber: true, itemId: true, batchNumber: true, expiryDate: true, serialNumbers: true, quantity: true },
  })
  const evidence = new Map<string, Prisma.Decimal>()
  for (const row of movements) {
    if (row.referenceNumber !== `commercial-agent-dispatch-stock:${row.referenceId}`) continue
    const key = JSON.stringify([row.referenceId, traceKey(row)])
    if (evidence.has(key)) throw new ConflictError("The original dispatch contains ambiguous stock identity evidence.")
    evidence.set(key, row.quantity)
  }
  for (const line of traced) {
    if (!evidence.get(JSON.stringify([line.dispatchId, traceKey(line)]))?.eq(line.quantity)) {
      throw new ConflictError("The original dispatch movement does not confirm this stock identity.")
    }
  }
}
