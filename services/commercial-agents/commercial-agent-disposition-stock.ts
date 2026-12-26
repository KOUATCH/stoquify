import "server-only"

import { Prisma, type CommercialAgentDispatchLine, type InventoryLevel } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { lockJournalPostingCatalogInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { postCommercialAgentDispositionEventInTx } from "@/services/inventory/inventory-stock-event.service"
import { remainingTransferShare } from "@/services/inventory/transfer-tracking-posting"
import { valueAgentAllocations } from "./commercial-agent-stock"
import { traceKey } from "./commercial-agent-trace"
import { organizationBusinessDate } from "./commercial-agent.service"

type Tx = Prisma.TransactionClient
type Input = {
  organizationId: string
  actorId: string
  documentId: string
  settlementId: string
  dispatchLineId: string
  operation: "RELEASE" | "DISPOSE"
  quantity: Prisma.Decimal
  occurredAt: Date
}
type Request = {
  requestedById: string
  reference: string
  reason: string
  evidenceReference: string
  condition: "DAMAGED" | "QUALITY" | "EXPIRED"
}
const D = Prisma.Decimal
const changed = () => new ConflictError("The retained quarantine evidence or balance changed. Reconcile the original stock movements.")

const originalEvent = z.object({
  sourceId: z.string(), eventType: z.literal("stock.commercial_agent.settlement"),
  metadata: z.object({ commercialAgentId: z.string(), quarantineLocationId: z.string(), siteLocationId: z.string() }),
  lines: z.array(z.object({
    itemId: z.string(), locationId: z.string(), referenceId: z.string(), referenceNumber: z.string(),
    movementType: z.string(), quantity: z.string(), acquisitionValue: z.string(),
    serialNumbers: z.array(z.string()).max(1), batchNumber: z.string().nullable(), expiryDate: z.string().nullable(),
  })),
})

export async function readQuarantineSource(tx: Tx, input: Pick<Input, "organizationId" | "settlementId" | "dispatchLineId" | "actorId" | "occurredAt">) {
  const { organizationId, settlementId, dispatchLineId } = input
  const settlement = await tx.commercialAgentSettlement.findFirst({
    where: { id: settlementId, organizationId, status: "APPROVED", isCancelled: false },
    select: {
      currency: true, locationId: true, stockEventId: true, reviewedById: true, submittedById: true, agentId: true,
      agent: { select: { quarantineLocationId: true } },
      lines: {
        where: { organizationId, damagedQuantity: { gt: 0 } }, orderBy: { dispatchLineId: "asc" },
        include: { dispatchLine: { include: { dispatch: { select: { agentId: true } } } } },
      },
    },
  })
  const line = settlement?.lines.find(row => row.dispatchLineId === dispatchLineId)
  if (!settlement?.stockEventId || !settlement.reviewedById || !line || line.awaitingQuantity.gt(0) ||
    line.dispatchLine.dispatch.agentId !== settlement.agentId) throw changed()
  if (settlement.submittedById === input.actorId) throw new ForbiddenError("An independent review is required.")

  const { quarantineLocationId } = settlement.agent
  const trace = line.dispatchLine
  const referenceNumber = `commercial-agent-settlement-stock:${settlementId}`
  const event = await tx.businessEvent.findFirst({ where: {
    id: settlement.stockEventId, organizationId, sourceId: settlementId, status: "APPLIED", eventSource: "INTERNAL",
    eventType: "stock.commercial_agent.settlement", actorId: settlement.reviewedById, idempotencyKey: referenceNumber,
  }, select: { payload: true, payloadHash: true } })
  const evidence = originalEvent.safeParse(event?.payload)
  if (!event || hashBusinessPayload(event.payload) !== event.payloadHash || !evidence.success ||
    evidence.data.sourceId !== settlementId || evidence.data.metadata.commercialAgentId !== settlement.agentId ||
    evidence.data.metadata.siteLocationId !== settlement.locationId ||
    evidence.data.metadata.quarantineLocationId !== quarantineLocationId) throw changed()
  const key = traceKey(trace)
  const entries = evidence.data.lines.filter(row => row.locationId === quarantineLocationId && traceKey(row) === key)
  const [entry] = entries
  if (entries.length !== 1 || entry.movementType !== "TRANSFER_IN" ||
    entry.referenceNumber !== referenceNumber || entry.referenceId !== settlementId) throw changed()

  // A concurrent reversal needs a key-share lock on its source. Hold the source until commit.
  await tx.$queryRaw`SELECT id FROM inventory_transactions WHERE "organizationId"=${organizationId}
    AND "locationId"=${quarantineLocationId} AND "itemId"=${trace.itemId} AND "referenceId"=${settlementId}
    ORDER BY id FOR UPDATE`
  const receipts = await tx.inventoryTransaction.findMany({ where: {
    organizationId, locationId: quarantineLocationId, itemId: trace.itemId, referenceId: settlementId,
    batchNumber: trace.batchNumber, expiryDate: trace.expiryDate, serialNumbers: { equals: entry.serialNumbers },
  }, include: { reversedByTransaction: { select: { id: true } } } })
  const [source] = receipts
  const lines = settlement.lines.filter(row => traceKey(row.dispatchLine) === key)
  const held = lines.reduce((total, row) => total.plus(row.damagedQuantity), new D(0))
  if (receipts.length !== 1 || source.referenceNumber !== referenceNumber || source.type !== "TRANSFER_IN" ||
    source.reversalOfTransactionId || source.reversedByTransaction || source.createdById !== settlement.reviewedById ||
    source.effectiveAt > input.occurredAt || !source.quantity.eq(held) || !held.eq(entry.quantity) ||
    source.totalCost.lt(0) || !source.totalCost.eq(entry.acquisitionValue)) throw changed()

  // Same-identity top-ups shared a single receipt. Allocate its cents in stable original line order.
  const shares = valueAgentAllocations({
    itemId: trace.itemId, locationId: quarantineLocationId, quantityOnHand: held, quantityAvailable: new D(0), totalValue: source.totalCost,
  }, lines.map(row => ({ ...row.dispatchLine, quantity: row.damagedQuantity })), true)
  const lineValue = shares[lines.indexOf(line)].carryingValue
  return { settlement, source, line, lineValue, trace, quarantineLocationId }
}

type Source = Awaited<ReturnType<typeof readQuarantineSource>>

async function valueDisposition(tx: Tx, input: Input, request: Request, { source, line, lineValue }: Source) {
  const approved = await tx.$queryRaw<{
    condition: string; quantity: Prisma.Decimal; carryingValue: Prisma.Decimal; sourceTransactionId: string
  }[]>`SELECT condition, quantity, "carryingValue", "sourceTransactionId" FROM commercial_agent_changes
    WHERE "organizationId"=${input.organizationId} AND "settlementId"=${input.settlementId}
      AND "dispatchLineId"=${input.dispatchLineId} AND operation IN ('RELEASE','DISPOSE') AND status='APPROVED'
      AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals r WHERE r."organizationId"=${input.organizationId}
        AND r."changeId"=commercial_agent_changes.id AND r.status='APPROVED')`
  const remaining = {
    DAMAGED: line.damagedQuantity.minus(line.expiredQuantity).minus(line.qualityQuantity),
    QUALITY: line.qualityQuantity,
    EXPIRED: line.expiredQuantity,
  }
  let used = new D(0), allocated = new D(0)
  for (const row of approved) {
    if (row.sourceTransactionId !== source.id || !row.carryingValue || !row.quantity.gt(0) ||
      (row.condition !== "DAMAGED" && row.condition !== "QUALITY" && row.condition !== "EXPIRED")) throw changed()
    remaining[row.condition] = remaining[row.condition].minus(row.quantity)
    used = used.plus(row.quantity)
    allocated = allocated.plus(row.carryingValue)
  }
  if (Object.values(remaining).some(q => q.lt(0)) || !remaining[request.condition]?.gte(input.quantity)) {
    throw new ConflictError("The requested quantity exceeds the remaining quarantine balance for this condition.")
  }
  return remainingTransferShare({
    dispatchedQuantity: line.damagedQuantity, dispatchedValue: lineValue, receivedQuantity: new D(0), receivedValue: new D(0),
    disposedQuantity: used, disposedValue: allocated,
  }, input.quantity)
}

export async function assertAgentDispositionItemInTx(tx: Tx, input: {
  organizationId: string; occurredAt: Date; saleable: boolean; expired?: boolean
}, trace: CommercialAgentDispatchLine, currency: string) {
  const { organizationId } = input
  const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { currency: true, timezone: true } })
  if (currency !== org.currency) throw new ConflictError("The settlement currency must match the organization currency.")
  const [item] = await tx.$queryRaw<{
    unitId: string | null; trackSerialNumbers: boolean; trackBatches: boolean; trackExpiry: boolean
  }[]>`SELECT "unitId", "trackSerialNumbers", "trackBatches", "trackExpiry" FROM items
    WHERE "organizationId"=${organizationId} AND id=${trace.itemId} AND "trackInventory"
      AND "isActive" AND NOT "isDiscontinued" AND "deletedAt" IS NULL FOR SHARE`
  if (!item || item.trackSerialNumbers !== Boolean(trace.serialNumber) ||
    item.trackBatches !== Boolean(trace.batchNumber) || item.trackExpiry !== Boolean(trace.expiryDate)) {
    throw new BusinessRuleError("Check the product and its tracking policy before moving held goods.")
  }
  if (item.unitId) {
    const [unit] = await tx.$queryRaw<{ symbol: string; baseUnit: string | null; conversionRate: Prisma.Decimal | null }[]>`
      SELECT symbol, "baseUnit", "conversionRate" FROM units WHERE "organizationId"=${organizationId}
      AND id=${item.unitId} AND "isActive" FOR SHARE`
    if (!unit || trace.stockUnitId !== item.unitId || unit.symbol !== trace.unitLabel || unit.baseUnit !== trace.baseUnit ||
      String(unit.conversionRate) !== String(trace.conversionRate)) {
      throw new ConflictError("Restore the issued stock unit and conversion before disposition.")
    }
  } else if (trace.stockUnitId || trace.unitLabel) throw new ConflictError("Restore the issued stock unit before disposition.")
  if (!input.saleable) return

  // registerAgentRecall takes the conflicting item lock, including for recalls after a request.
  const today = organizationBusinessDate(org.timezone, input.occurredAt)
  if (input.expired || trace.expiryDate && trace.expiryDate.toISOString().slice(0, 10) < today) {
    throw new BusinessRuleError("Expired goods cannot be sold or released for sale.")
  }
  if (trace.batchNumber && await tx.commercialAgentRecall.findFirst({
    where: { organizationId, itemId: trace.itemId, batchNumber: trace.batchNumber }, select: { id: true },
  })) throw new ConflictError("A recalled batch cannot be sold or released for sale.")
}

// A prior approved reversal restores the original receipt's eligibility. Never
// accept a different inbound movement simply because it carries the same serial.
export async function assertAgentSerialSource(tx: Tx, trace: CommercialAgentDispatchLine, locationId: string,
  sourceTransactionId: string, custody: "VIRTUAL" | "QUARANTINE") {
  const { organizationId, serialNumber } = trace
  if (!serialNumber) return
  const latest = await tx.inventoryTransaction.findFirst({ where: { organizationId, serialNumbers: { has: serialNumber } },
    orderBy: [{ effectiveAt: "desc" }, { recordedAt: "desc" }, { id: "desc" }],
    include: { reversalOfTransaction: true, reversedByTransaction: { select: { id: true } } } })
  if (latest?.id === sourceTransactionId) return
  const original = latest?.reversalOfTransaction
  if (!latest?.referenceId || !original || latest.reversedByTransaction || latest.locationId !== locationId ||
    !latest.quantity.eq(1) || traceKey(latest) !== traceKey(trace) ||
    latest.referenceNumber !== `commercial-agent-reversal-stock:${latest.referenceId}` ||
    original.organizationId !== organizationId || original.locationId !== locationId || !original.quantity.eq(-1) ||
    traceKey(original) !== traceKey(trace) || !original.totalCost.eq(latest.totalCost)) throw changed()
  const owner = { organizationId, dispatchLineId: trace.id, sourceTransactionId, status: "APPROVED" }
  if (!await tx.commercialAgentReversal.findFirst({ where: {
    id: latest.referenceId, organizationId, status: "APPROVED", stockEventId: { not: null },
    ...(custody === "VIRTUAL" ? { shortage: owner } : { change: owner }),
  }, select: { id: true } })) throw changed()
}

async function lockBalance(tx: Tx, input: Input, { trace, settlement, quarantineLocationId, source, line }: Source, carryingValue: Prisma.Decimal) {
  const { organizationId, quantity } = input
  const { itemId, serialNumber, batchNumber, expiryDate } = trace
  const locations = [quarantineLocationId, settlement.locationId]
  const sites = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM locations WHERE "organizationId"=${organizationId}
    AND "deletedAt" IS NULL AND ((id=${quarantineLocationId} AND type='QUARANTINE' AND NOT "isActive" AND NOT "allowNegativeStock")
      OR (id=${settlement.locationId} AND "isActive")) ORDER BY id FOR SHARE`
  if (sites.length !== 2) throw changed()
  await tx.$queryRaw`SELECT id FROM inventory_levels WHERE "itemId"=${itemId}
    AND "locationId" IN (${Prisma.join(locations)}) ORDER BY "locationId" FOR UPDATE`
  const levels = await tx.inventoryLevel.findMany({ where: { itemId, locationId: { in: locations } } })
  const level = levels.find(row => row.locationId === quarantineLocationId)
  const destination = levels.find(row => row.locationId === settlement.locationId)
  if (!level || !level.quantityReserved.eq(0) || !level.quantityAvailable.eq(0) || !level.quantityQuarantined.eq(0) ||
    level.quantityOnHand.lt(quantity) || level.totalValue.lt(carryingValue) ||
    (input.operation === "RELEASE" && destination && (destination.quantityOnHand.lt(0) || destination.totalValue.lt(0)))) throw changed()

  const { held, heldValue } = await verifyAgentQuarantine(tx, trace, level)
  if (held.lt(quantity) || heldValue.lt(carryingValue) || (held.eq(quantity) && !heldValue.eq(carryingValue))) throw changed()
  if (serialNumber) {
    if (!quantity.eq(1) || !held.eq(1) || !source.quantity.eq(1)) throw changed()
    await assertAgentSerialSource(tx, trace, quarantineLocationId, source.id, "QUARANTINE")
    const moved = await tx.serialNumber.updateMany({
      where: { organizationId, locationId: quarantineLocationId, itemId, serialNumber, batchNumber, expiryDate, inTransitTransferLineId: null,
        status: line.expiredQuantity.eq(1) ? "EXPIRED" : "DAMAGED",
        deliveryTrackedPicks: { none: { state: "RESERVED" } } },
      data: input.operation === "RELEASE" ? { status: "AVAILABLE", locationId: settlement.locationId }
        : { status: "WRITTEN_OFF", locationId: null },
    })
    if (moved.count !== 1) throw changed()
  }
  return level.quantityOnHand
}

export async function verifyAgentQuarantine(tx: Tx, trace: CommercialAgentDispatchLine, level: InventoryLevel) {
  const { organizationId, itemId, batchNumber, expiryDate, serialNumber } = trace
  const quarantineLocationId = level.locationId
  if (level.itemId !== itemId || !level.quantityReserved.eq(0) || !level.quantityAvailable.eq(0) ||
    !level.quantityQuarantined.eq(0) || !level.quantityInTransit.eq(0)) throw changed()
  if (await tx.deliveryTrackedPick.findFirst({ where: { organizationId, itemId, locationId: quarantineLocationId, state: "RESERVED" },
    select: { id: true } })) throw changed()
  // Native movements carry signed quantities and absolute costs. Verify the whole
  // quarantine pool and the selected identity, so another lot cannot cover a deficit.
  const [balance] = await tx.$queryRaw<{
    onHand: Prisma.Decimal; value: Prisma.Decimal; held: Prisma.Decimal; heldValue: Prisma.Decimal
  }[]>`WITH history AS (
    SELECT quantity, sign(quantity) * "totalCost" AS amount,
      ("batchNumber" IS NOT DISTINCT FROM ${batchNumber}::text
       AND "expiryDate" IS NOT DISTINCT FROM ${expiryDate?.toISOString().slice(0, 10) ?? null}::date::timestamp
       AND "serialNumbers" = ${serialNumber ? Prisma.sql`ARRAY[${serialNumber}]::text[]` : Prisma.sql`'{}'::text[]`}) AS matches
    FROM inventory_transactions WHERE "organizationId"=${organizationId} AND "locationId"=${quarantineLocationId}
      AND "itemId"=${itemId}
  ) SELECT SUM(quantity) AS "onHand", SUM(amount) AS value,
    COALESCE(SUM(quantity) FILTER (WHERE matches),0) AS held,
    COALESCE(SUM(amount) FILTER (WHERE matches),0) AS "heldValue" FROM history`
  if (!balance?.onHand?.eq(level.quantityOnHand) || !balance.value.eq(level.totalValue)) throw changed()
  const { held, heldValue } = balance
  if (held.lt(0) || heldValue.lt(0) || held.gt(level.quantityOnHand) || heldValue.gt(level.totalValue) ||
    (held.eq(0) && !heldValue.eq(0))) throw changed()
  return { held, heldValue }
}

/** Called only by the independent review owner holding the agent and settlement locks.
 * Stock, approval, and any disposal journal must all commit in that same transaction. */
export async function postAgentDispositionStock(tx: Tx, input: Input) {
  const { organizationId, settlementId, dispatchLineId, documentId, quantity, actorId, operation, occurredAt } = input
  if (!quantity.isFinite() || quantity.decimalPlaces() > 3 || !quantity.gt(0)) {
    throw new BusinessRuleError("Choose a positive stock quantity with up to three decimal places.")
  }
  const [request] = await tx.$queryRaw<Request[]>`SELECT "requestedById", reference, reason, "evidenceReference", condition
    FROM commercial_agent_changes WHERE "organizationId"=${organizationId} AND id=${documentId}
      AND "settlementId"=${settlementId} AND "dispatchLineId"=${dispatchLineId} AND operation::text=${operation}
      AND quantity=${quantity} AND status='PENDING' FOR UPDATE`
  if (!request) throw changed()
  if (actorId === request.requestedById) throw new ForbiddenError("An independent review is required.")
  if (operation === "DISPOSE") await lockJournalPostingCatalogInTx(tx, organizationId)
  const period = await getOpenPeriodForDate(organizationId, occurredAt, tx)
  const evidence = await readQuarantineSource(tx, input)
  const { trace, settlement, source, quarantineLocationId } = evidence
  const { itemId, batchNumber, expiryDate, serialNumber } = trace
  await assertAgentDispositionItemInTx(tx, {
    organizationId, occurredAt, saleable: operation === "RELEASE", expired: request.condition === "EXPIRED",
  }, trace, settlement.currency)
  const carryingValue = await valueDisposition(tx, input, request, evidence)
  const systemQuantity = await lockBalance(tx, input, evidence, carryingValue)
  const metadata = {
    source: operation === "DISPOSE" ? "COMMERCIAL_AGENT_DISPOSAL" : "COMMERCIAL_AGENT_RELEASE",
    changeId: documentId, settlementId, dispatchLineId, sourceTransactionId: source.id,
    commercialAgentId: settlement.agentId, quarantineLocationId, siteLocationId: settlement.locationId,
    condition: request.condition, reference: request.reference, currency: settlement.currency,
    quantity: quantity.toFixed(3), carryingValue: carryingValue.toFixed(2),
  }
  const evidenceHash = hashBusinessPayload({ ...metadata, actorId, request, itemId, batchNumber, expiryDate, serialNumber })
  const adjustment = operation === "DISPOSE" ? await tx.stockAdjustment.create({
    data: {
      organizationId, locationId: quarantineLocationId, adjustmentNumber: "AGENT-DISPOSE-" + documentId,
      type: "WRITE_OFF", status: "COMPLETED", adjustmentDate: occurredAt, reason: request.reason,
      createdById: request.requestedById, approvedById: actorId, approvedAt: occurredAt,
      evidenceHash, documentHash: evidenceHash, metadata,
      lines: { create: {
        itemId, systemQuantity, actualQuantity: systemQuantity.minus(quantity), adjustedQuantity: quantity.negated(),
        unitCost: carryingValue.div(quantity).toDecimalPlaces(2), totalCost: carryingValue, evidenceHash, metadata,
      } },
    }, select: { id: true },
  }) : null
  const stock = await postCommercialAgentDispositionEventInTx(tx, {
    organizationId, actorId, occurredAt, changeId: documentId, documentHash: evidenceHash, metadata,
    itemId, quarantineLocationId, quantity, carryingValue, batchNumber, expiryDate, serialNumber,
    ...(adjustment ? { operation: "DISPOSE", adjustmentId: adjustment.id, periodId: period.id } as const
      : { operation: "RELEASE", siteLocationId: settlement.locationId } as const),
  })
  const legs = adjustment ? 1 : 2
  if (!stock.eventId || stock.replayed || stock.movementTransactionIds.length !== legs ||
    !stock.totalCost.eq(carryingValue.times(legs))) throw changed()
  if (adjustment) await tx.stockAdjustment.update({
    where: { id: adjustment.id, organizationId }, data: { postedBusinessEventId: stock.eventId },
  })
  return { eventId: stock.eventId, sourceTransactionId: source.id, carryingValue, adjustmentId: adjustment?.id,
    movementTransactionIds: stock.movementTransactionIds }
}
