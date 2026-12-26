import { Prisma } from "@prisma/client"

import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { postCommercialAgentStockEventInTx, type InventoryStockEventResult } from "@/services/inventory/inventory-stock-event.service"
import { readRetainedTransferItemIds, type TransferItemPolicy } from "@/services/inventory/transfer-item-custody-policy"
import {
  assertAgentCustodyEvidence, assertSettlementTrace, hasTrace, moveAgentSerial, traceKey, validateAgentDispatchTraces,
  type CommercialAgentTrace,
} from "./commercial-agent-trace"

type StockOperation = {
  organizationId: string
  actorId: string
  documentId: string
  custodyLocationId: string
  occurredAt: Date
  businessDate: Date
  currentBusinessDate: string
}

type DispatchStockInput = StockOperation & {
  sourceLocationId: string
  lines: Array<CommercialAgentTrace & { itemId: string; quantity: Prisma.Decimal }>
}

type SettlementStockInput = StockOperation & {
  quarantineLocationId: string
  returnLocationId: string
  lines: Array<{
    itemId: string
    soldQuantity: Prisma.Decimal
    saleableQuantity: Prisma.Decimal
    damagedQuantity: Prisma.Decimal
    expiredQuantity: Prisma.Decimal
    missingQuantity: Prisma.Decimal
    dispatchLine: CommercialAgentTrace & { itemId: string; dispatchId: string; quantity: Prisma.Decimal }
  }>
}

type StockPool = {
  locationId: string
  itemId: string
  quantityOnHand: Prisma.Decimal
  quantityAvailable: Prisma.Decimal
  totalValue: Prisma.Decimal
}

type ItemMovement = CommercialAgentTrace & {
  itemId: string
  locationId: string
  quantity: Prisma.Decimal
  carryingValue: Prisma.Decimal
  movementType: "SALE" | "TRANSFER_OUT" | "TRANSFER_IN"
}

function checkedQuantity(value: Prisma.Decimal) {
  if (!value.isFinite() || value.lt(0) || value.decimalPlaces() > 3) {
    throw new BusinessRuleError("Commercial agent stock quantities must be non-negative with at most three decimal places.")
  }
  return value
}

function stockEventIdentity(operation: "dispatch" | "settlement", document: StockOperation, payload: unknown) {
  return {
    operation,
    idempotencyKey: `commercial-agent-${operation}-stock:${document.documentId}`,
    documentHash: `sha256:${hashBusinessPayload({ operation, document: {
      id: document.documentId,
      organizationId: document.organizationId,
      custodyLocationId: document.custodyLocationId,
      actorId: document.actorId,
      occurredAt: document.occurredAt.toISOString(),
    }, payload })}`,
  }
}

async function getPreviousStockEvent(
  tx: Prisma.TransactionClient,
  document: StockOperation,
  identity: ReturnType<typeof stockEventIdentity>,
): Promise<InventoryStockEventResult | null> {
  const { documentHash, idempotencyKey, operation } = identity
  const previous = await tx.businessEvent.findUnique({
    where: { organizationId_eventSource_idempotencyKey: { organizationId: document.organizationId, eventSource: "INTERNAL", idempotencyKey } },
    select: { id: true, documentHash: true, eventType: true, sourceId: true, status: true },
  })
  if (!previous) return null
  if (previous.documentHash !== documentHash || previous.eventType !== `stock.commercial_agent.${operation}` ||
      previous.sourceId !== document.documentId || previous.status !== "APPLIED") {
    throw new ConflictError("The commercial agent stock event conflicts with its retained record.")
  }

  const movements = await tx.inventoryTransaction.findMany({
    where: { organizationId: document.organizationId, referenceId: document.documentId, referenceNumber: idempotencyKey },
    select: { id: true, totalCost: true },
    orderBy: { id: "asc" },
  })
  if (!movements.length) throw new ConflictError("The commercial agent stock movements could not be recovered.")
  return {
    eventId: previous.id,
    idempotencyKey,
    documentHash,
    movementTransactionIds: movements.map((movement) => movement.id),
    totalCost: movements.reduce((total, movement) => total.plus(movement.totalCost), new Prisma.Decimal(0)),
    replayed: true,
  }
}

async function lockStockPools(
  tx: Prisma.TransactionClient,
  input: StockOperation,
  itemIds: string[],
  locationIds: string[],
) {
  await getOpenPeriodForDate(input.organizationId, input.occurredAt, tx)
  const policies = await tx.$queryRaw<TransferItemPolicy[]>`
    SELECT id, sku, "trackInventory", "trackBatches", "trackExpiry", "trackSerialNumbers" FROM items
    WHERE id IN (${Prisma.join(itemIds)}) AND "organizationId" = ${input.organizationId}
      AND "isActive" AND NOT "isDiscontinued" AND "deletedAt" IS NULL
      AND "trackInventory"
    ORDER BY id FOR SHARE`
  if (policies.length !== itemIds.length) {
    throw new BusinessRuleError("Use active stock items in this organization.")
  }

  const pools = await tx.$queryRaw<StockPool[]>`
    SELECT stock."itemId", stock."locationId", stock."quantityOnHand", stock."quantityAvailable", stock."totalValue"
    FROM inventory_levels stock
    JOIN locations location ON location.id = stock."locationId" AND location."organizationId" = ${input.organizationId}
    WHERE stock."itemId" IN (${Prisma.join(itemIds)}) AND stock."locationId" IN (${Prisma.join(locationIds)})
    ORDER BY stock."itemId", stock."locationId" FOR UPDATE OF stock`
  const untracked = policies.filter(p => !p.trackBatches && !p.trackExpiry && !p.trackSerialNumbers).map(p => p.id)
  for (const fromLocationId of new Set(locationIds)) {
    const traced = await readRetainedTransferItemIds(tx, { id: input.documentId, organizationId: input.organizationId, fromLocationId }, untracked)
    if (traced.size) throw new BusinessRuleError("These items still have serial, lot, or expiry stock evidence at a movement location.")
  }
  return { pools, policies }
}

function carryFromPool(pool: StockPool | undefined, quantity: Prisma.Decimal, locationIsCustody: boolean) {
  if (!pool || pool.quantityOnHand.lt(quantity) || (!locationIsCustody && pool.quantityAvailable.lt(quantity))) {
    throw new BusinessRuleError("There is insufficient stock in the commercial agent movement's source location.")
  }
  if (pool.totalValue.lt(0)) throw new ConflictError("The source carrying value must be reconciled before moving stock.")

  // Carry the entire residual on the final unit and distribute exact cents across partial movements.
  const value = pool.quantityOnHand.eq(quantity)
    ? pool.totalValue
    : pool.totalValue.times(quantity).div(pool.quantityOnHand).toDecimalPlaces(2)
  pool.quantityOnHand = pool.quantityOnHand.minus(quantity)
  pool.quantityAvailable = locationIsCustody ? pool.quantityAvailable : pool.quantityAvailable.minus(quantity)
  pool.totalValue = pool.totalValue.minus(value)
  return value
}

/** Allocate each SKU/disposition once. Splitting across lots must not change its valuation by a cent. */
export function valueAgentAllocations(
  pool: StockPool | undefined, parts: (CommercialAgentTrace & { quantity: Prisma.Decimal })[], inCustody: boolean,
) {
  const quantity = parts.reduce((sum, part) => sum.plus(part.quantity), new Prisma.Decimal(0))
  if (!quantity.gt(0)) return []
  const value = carryFromPool(pool, quantity, inCustody)
  let issued = new Prisma.Decimal(0)
  let allocated = new Prisma.Decimal(0)
  return parts.map(({ quantity: units, batchNumber, expiryDate, serialNumber }) => {
    issued = issued.plus(units)
    const cumulative = issued.eq(quantity) ? value : value.times(issued).div(quantity).toDecimalPlaces(2)
    const carryingValue = cumulative.minus(allocated)
    allocated = cumulative
    return { quantity: units, carryingValue, batchNumber, expiryDate, serialNumber }
  })
}

function tracePayload(line: CommercialAgentTrace) {
  return hasTrace(line) ? { batchNumber: line.batchNumber, expiryDate: line.expiryDate?.toISOString() ?? null, serialNumber: line.serialNumber } : {}
}

export async function postCommercialAgentDispatchStock(
  tx: Prisma.TransactionClient,
  input: DispatchStockInput,
): Promise<InventoryStockEventResult> {
  const requested = [...input.lines].sort((a, b) => traceKey(a).localeCompare(traceKey(b)))
  const itemIds = [...new Set(requested.map(line => line.itemId))].sort()
  if (!itemIds.length || requested.some(line => !checkedQuantity(line.quantity).gt(0))) {
    throw new BusinessRuleError("A commercial agent dispatch requires a positive stock quantity for each item.")
  }
  if (new Set(requested.map(traceKey)).size !== requested.length) {
    throw new BusinessRuleError("Combine repeated stock identities on one dispatch line.")
  }
  const identity = stockEventIdentity("dispatch", input, {
    sourceLocationId: input.sourceLocationId,
    lines: requested.map(line => ({ itemId: line.itemId, quantity: line.quantity.toFixed(3), ...tracePayload(line) })),
  })
  const previous = await getPreviousStockEvent(tx, input, identity)
  if (previous) return previous

  const { pools, policies } = await lockStockPools(tx, input, itemIds, [input.sourceLocationId, input.custodyLocationId])
  const concurrent = await getPreviousStockEvent(tx, input, identity)
  if (concurrent) return concurrent
  await validateAgentDispatchTraces(tx, input, policies)
  const sourcePools = new Map(pools.filter(pool => pool.locationId === input.sourceLocationId).map(pool => [pool.itemId, pool]))
  const lines: ItemMovement[] = []
  for (const itemId of itemIds) {
    const parts = requested.filter(line => line.itemId === itemId)
    for (const part of valueAgentAllocations(sourcePools.get(itemId), parts, false)) {
      await moveAgentSerial(tx, input.organizationId, { ...part, itemId },
        { locationId: input.sourceLocationId, status: "AVAILABLE" }, { locationId: input.custodyLocationId, status: "RESERVED" })
      lines.push(
        { ...part, itemId, locationId: input.sourceLocationId, quantity: part.quantity.negated(), movementType: "TRANSFER_OUT" },
        { ...part, itemId, locationId: input.custodyLocationId, movementType: "TRANSFER_IN" },
      )
    }
  }
  return postCommercialAgentStockEventInTx(tx, { ...input, ...identity, siteLocationId: input.sourceLocationId, lines })
}

export async function postCommercialAgentSettlementStock(
  tx: Prisma.TransactionClient,
  input: SettlementStockInput,
): Promise<InventoryStockEventResult> {
  // Multiple top-ups of the same identity share one sale issue. Distinct lots and serials must remain separate.
  const groups = new Map<string, SettlementStockInput["lines"][number]>()
  for (const line of input.lines) {
    const key = traceKey(line.dispatchLine)
    const prior = groups.get(key)
    if (line.itemId !== line.dispatchLine.itemId || (line.dispatchLine.serialNumber && prior)) {
      throw new ConflictError("The settlement contains duplicate or inconsistent stock identities.")
    }
    assertSettlementTrace(line, line.dispatchLine, input.businessDate.toISOString().slice(0, 10), input.currentBusinessDate, true)
    groups.set(key, {
      itemId: line.itemId, dispatchLine: line.dispatchLine,
      soldQuantity: checkedQuantity(line.soldQuantity).plus(prior?.soldQuantity ?? 0),
      saleableQuantity: checkedQuantity(line.saleableQuantity).plus(prior?.saleableQuantity ?? 0),
      damagedQuantity: checkedQuantity(line.damagedQuantity).plus(prior?.damagedQuantity ?? 0),
      expiredQuantity: checkedQuantity(line.expiredQuantity).plus(prior?.expiredQuantity ?? 0),
      missingQuantity: checkedQuantity(line.missingQuantity).plus(prior?.missingQuantity ?? 0),
    })
  }
  const requested = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, line]) => line)
  const itemIds = [...new Set(requested.map(line => line.itemId))].sort()
  if (!itemIds.length) throw new BusinessRuleError("A commercial agent settlement requires at least one disposition.")
  const identity = stockEventIdentity("settlement", input, {
    returnLocationId: input.returnLocationId,
    quarantineLocationId: input.quarantineLocationId,
    lines: requested.map(line => ({
      itemId: line.itemId, sold: line.soldQuantity.toFixed(3), saleable: line.saleableQuantity.toFixed(3),
      damaged: line.damagedQuantity.toFixed(3), ...tracePayload(line.dispatchLine),
      ...(line.expiredQuantity.gt(0) ? { expired: line.expiredQuantity.toFixed(3) } : {}),
      ...(line.missingQuantity.gt(0) ? { missing: line.missingQuantity.toFixed(3) } : {}),
    })),
  })
  const previous = await getPreviousStockEvent(tx, input, identity)
  if (previous) return previous

  const { pools, policies } = await lockStockPools(tx, input, itemIds, [input.custodyLocationId, input.returnLocationId, input.quarantineLocationId])
  const concurrent = await getPreviousStockEvent(tx, input, identity)
  if (concurrent) return concurrent
  await assertAgentCustodyEvidence(tx, input.organizationId, input.custodyLocationId, input.lines.map(line => line.dispatchLine))
  const custodyPools = new Map(pools.filter(pool => pool.locationId === input.custodyLocationId).map(pool => [pool.itemId, pool]))
  const lines: ItemMovement[] = []
  for (const policy of policies) {
    const itemId = policy.id
    const allocations = requested.filter(line => line.itemId === itemId)
    const pool = custodyPools.get(itemId)
    // Missing units have no outbound movement. They must still be backed by unavailable custody stock.
    const accounted = allocations.reduce((sum, line) => sum.plus(line.soldQuantity).plus(line.saleableQuantity)
      .plus(line.damagedQuantity).plus(line.missingQuantity), new Prisma.Decimal(0))
    if (!pool || !pool.quantityAvailable.isZero() || pool.quantityOnHand.lt(accounted) || pool.totalValue.lt(0)) {
      throw new ConflictError("Reconcile the agent's custody balance before approving these quantities.")
    }
    for (const line of allocations) {
      const trace = line.dispatchLine
      if ((policy.trackBatches && !trace.batchNumber) || (policy.trackExpiry && !trace.expiryDate) || (policy.trackSerialNumbers && !trace.serialNumber)) {
        throw new ConflictError("The required item identities have changed since dispatch. Review the custody evidence.")
      }
      const from = { locationId: input.custodyLocationId, status: "RESERVED" as const }
      await moveAgentSerial(tx, input.organizationId, trace, from,
        line.soldQuantity.gt(0) ? { locationId: null, status: "SOLD" }
          : line.saleableQuantity.gt(0) ? { locationId: input.returnLocationId, status: "AVAILABLE" }
          : line.damagedQuantity.gt(0) ? { locationId: input.quarantineLocationId, status: line.expiredQuantity.gt(0) ? "EXPIRED" : "DAMAGED" }
          : from) // Missing identities remain in unavailable, valued custody pending investigation.
    }
    for (const [field, destination] of [
      ["soldQuantity", null], ["saleableQuantity", input.returnLocationId], ["damagedQuantity", input.quarantineLocationId],
    ] as const) {
      const parts = allocations.filter(line => line[field].gt(0)).map(line => ({ ...line.dispatchLine, quantity: line[field] }))
      for (const part of valueAgentAllocations(pool, parts, true)) {
        lines.push({ ...part, itemId, locationId: input.custodyLocationId, quantity: part.quantity.negated(), movementType: destination ? "TRANSFER_OUT" : "SALE" })
        if (destination) lines.push({ ...part, itemId, locationId: destination, movementType: "TRANSFER_IN" })
      }
    }
  }
  if (!lines.length) return { ...identity, movementTransactionIds: [], totalCost: new Prisma.Decimal(0), replayed: false }
  return postCommercialAgentStockEventInTx(tx, { ...input, ...identity, siteLocationId: input.returnLocationId, lines })
}
