import "server-only"

import { Prisma, type InventoryLevel, type InventoryTransaction } from "@prisma/client"
import { ConflictError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { postCommercialAgentReversalEventInTx } from "@/services/inventory/inventory-stock-event.service"
import {
  assertAgentDispositionItemInTx, assertAgentSerialSource, readQuarantineSource, verifyAgentQuarantine,
} from "./commercial-agent-disposition-stock"
import { verifyCustody, verifyDispatch } from "./commercial-agent-shortage-stock"
import { hasTrace, traceKey } from "./commercial-agent-trace"

type Tx = Prisma.TransactionClient
type Input = {
  organizationId: string
  actorId: string
  reversalId: string
  settlementId: string
  changeId: string | null
  shortageId: string | null
  operation: string
  now: Date
  reference: string
  reason: string
}
const changed = () => new ConflictError("Reconcile the original agent stock evidence and current balances before reversing this decision.")

async function readSource(tx: Tx, input: Input) {
  const { organizationId, settlementId, changeId, shortageId, operation, actorId, now } = input
  const disposition = operation === "RELEASE" || operation === "DISPOSE"
  const supplement = operation === "RECOVER" || operation === "HOLD"
  const loss = operation === "DISPOSE" || operation === "WRITE_OFF" || operation === "CHARGE"
  if ((!disposition && !supplement && !loss) || Boolean(changeId) !== disposition || Boolean(shortageId) === disposition) throw changed()
  const request = await tx.commercialAgentReversal.findFirst({
    where: { organizationId, id: input.reversalId, settlementId, changeId, shortageId, operation,
      status: "PENDING", reference: input.reference, requestedById: { not: actorId } },
    include: {
      settlement: { include: { agent: { select: { custodyLocationId: true, quarantineLocationId: true } } } },
      change: true, shortage: { include: { supplementary: { include: { lines: true } } } },
    },
  })
  if (!request || request.stockEventId) throw changed()
  const { settlement, change, shortage } = request
  const decision = change ?? shortage
  const receipt = shortage?.supplementary
  if (!decision?.dispatchLineId || !decision.stockEventId || !decision.sourceTransactionId || !decision.quantity?.gt(0) ||
    !decision.reviewedById || !decision.reviewedAt || decision.reviewedAt > now || decision.operation !== operation ||
    decision.organizationId !== organizationId || decision.settlementId !== settlementId || decision.status !== "APPROVED" ||
    Boolean(decision.adjustmentId) !== loss || Boolean(receipt) !== supplement || settlement.status !== "APPROVED" ||
    settlement.isCancelled || !settlement.reviewedById || !settlement.reviewedAt || settlement.reviewedAt > decision.reviewedAt) throw changed()
  const { dispatchLineId, quantity, stockEventId, sourceTransactionId, reviewedById, reviewedAt } = decision
  const { custodyLocationId, quarantineLocationId } = settlement.agent
  const { locationId: siteLocationId, agentId, currency } = settlement
  const original = await tx.commercialAgentSettlementLine.findFirst({
    where: { organizationId, settlementId, dispatchLineId }, include: { dispatchLine: { include: { dispatch: true } } },
  })
  const trace = original?.dispatchLine
  if (!original || !trace || trace.dispatch.agentId !== agentId || (trace.serialNumber && !quantity.eq(1)) ||
    (disposition ? original.damagedQuantity : original.missingQuantity).lt(quantity)) throw changed()
  const extra = receipt?.lines[0]
  if (receipt && (!extra || receipt.lines.length !== 1 || receipt.organizationId !== organizationId ||
    receipt.agentId !== agentId || receipt.currency !== currency || receipt.locationId !== siteLocationId ||
    receipt.status !== "APPROVED" || receipt.isCancelled || receipt.stockEventId !== stockEventId ||
    receipt.reviewedById !== reviewedById || receipt.reviewedAt?.getTime() !== reviewedAt.getTime() ||
    receipt.submittedById !== decision.requestedById || !receipt.returnsInspected || !receipt.salesTotal.eq(0) ||
    extra.dispatchLineId !== dispatchLineId || !extra.soldQuantity.eq(0) || !extra.missingQuantity.eq(0) ||
    !extra.saleableQuantity.eq(operation === "RECOVER" ? quantity : 0) ||
    !extra.damagedQuantity.eq(operation === "HOLD" ? quantity : 0))) throw changed()
  const expired = (extra ?? original).expiredQuantity.gt(0)
  const sourceId = decision.adjustmentId ?? receipt?.id ?? decision.id
  const kind = receipt ? "settlement" : change ? operation.toLowerCase() : "shortage"
  return { decision, condition: change?.condition, disposition, loss, expired, sourceId, kind, trace, quantity, stockEventId,
    sourceTransactionId, reviewedById, reviewedAt, custodyLocationId, quarantineLocationId, siteLocationId, agentId, currency,
    debitLocation: disposition ? quarantineLocationId : custodyLocationId,
    creditLocation: loss ? null : operation === "HOLD" ? quarantineLocationId : siteLocationId }
}
type Source = Awaited<ReturnType<typeof readSource>>

// Reconstruct the retained event from the locked native transactions and the
// approved decision. Supplements carry the exact value only on the movement.
async function readMovements(tx: Tx, input: Input, source: Source) {
  const { organizationId, operation, settlementId } = input
  const { decision, trace, sourceId, stockEventId, kind, quantity, reviewedById, reviewedAt, creditLocation,
    debitLocation, siteLocationId, custodyLocationId, quarantineLocationId, loss, agentId, sourceTransactionId } = source
  const { itemId, batchNumber, expiryDate, serialNumber } = trace
  const eventType = "stock.commercial_agent." + kind
  const referenceNumber = `commercial-agent-${kind}-stock:${kind === "settlement" ? sourceId : decision.id}`
  const sourceType = loss ? "STOCK_ADJUSTMENT" : null
  const event = await tx.businessEvent.findFirst({
    where: { organizationId, id: stockEventId, eventSource: "INTERNAL", eventType, sourceId, sourceType,
      status: "APPLIED", actorId: reviewedById, occurredAt: reviewedAt, idempotencyKey: referenceNumber },
    select: { payloadHash: true, payload: true, documentHash: true },
  })
  if (!event?.documentHash || hashBusinessPayload(event.payload) !== event.payloadHash) throw changed()
  await tx.$queryRaw`SELECT id FROM inventory_transactions WHERE "organizationId"=${organizationId}
    AND "referenceId"=${sourceId} ORDER BY id FOR UPDATE`
  const moves = await tx.inventoryTransaction.findMany({ where: { organizationId, referenceId: sourceId },
    include: { reversedByTransaction: { select: { id: true } } } })
  const debit = moves.find(m => m.locationId === debitLocation)
  const credit = moves.find(m => m.locationId === creditLocation)
  if (!debit || !debit.quantity.eq(quantity.negated()) || debit.totalCost.lt(0) || debit.type !== (loss ? "ADJUSTMENT_OUT" : "TRANSFER_OUT") ||
    moves.length !== (loss ? 1 : 2) || (!loss && (!credit || !credit.quantity.eq(quantity) || credit.type !== "TRANSFER_IN")) ||
    (kind !== "settlement" && !decision.carryingValue?.eq(debit.totalCost))) throw changed()
  const unitCost = debit.totalCost.div(quantity).toDecimalPlaces(2)
  const lines = (credit ? [debit, credit] : [debit]).map(m => {
    if (m.referenceNumber !== referenceNumber || m.referenceType !== sourceType || m.createdById !== reviewedById ||
      m.effectiveAt.getTime() !== reviewedAt.getTime() || traceKey(m) !== traceKey(trace) || !m.totalCost.eq(debit.totalCost) ||
      !m.unitCost.eq(unitCost) || m.reversalOfTransactionId || m.reversedByTransaction) throw changed()
    return {
      itemId, locationId: m.locationId, quantity: m.quantity.toFixed(3), unitCost: unitCost.toFixed(2), movementType: m.type,
      reservedQuantityToConsume: null, referenceType: sourceType, referenceId: sourceId, referenceNumber, reversalOfTransactionId: null,
      batchNumber, serialNumbers: m.serialNumbers, expiryDate: expiryDate?.toISOString() ?? null,
      acquisitionValue: (m.quantity.lt(0) ? m.totalCost.negated() : m.totalCost).toFixed(2),
    }
  })
  const metadata = kind === "settlement" ? { commercialAgentId: agentId, custodyLocationId, quarantineLocationId, siteLocationId }
    : {
      ...(source.disposition
        ? { source: loss ? "COMMERCIAL_AGENT_DISPOSAL" : "COMMERCIAL_AGENT_RELEASE",
          changeId: decision.id, quarantineLocationId, condition: source.condition }
        : { source: "COMMERCIAL_AGENT_SHORTAGE", operation, shortageId: decision.id, custodyLocationId }),
      settlementId, dispatchLineId: trace.id, sourceTransactionId, commercialAgentId: agentId, siteLocationId,
      currency: source.currency, reference: decision.reference, quantity: quantity.toFixed(3), carryingValue: debit.totalCost.toFixed(2),
    }
  const { requestedById, reference, reason, evidenceReference } = decision
  const request = { requestedById, reference, reason, evidenceReference, ...(source.disposition ? { condition: source.condition } : {}) }
  const documentHash = kind === "settlement" ? "sha256:" + hashBusinessPayload({
    operation: "settlement", document: { id: sourceId, organizationId, custodyLocationId, actorId: reviewedById, occurredAt: reviewedAt.toISOString() },
    payload: { returnLocationId: siteLocationId, quarantineLocationId, lines: [{
      itemId, sold: "0.000", saleable: operation === "RECOVER" ? quantity.toFixed(3) : "0.000",
      damaged: operation === "HOLD" ? quantity.toFixed(3) : "0.000",
      ...(hasTrace(trace) ? { batchNumber, expiryDate: expiryDate?.toISOString() ?? null, serialNumber } : {}),
      ...(source.expired ? { expired: quantity.toFixed(3) } : {}),
    }] },
  }) : hashBusinessPayload({ ...metadata, actorId: reviewedById, request, itemId, batchNumber, expiryDate, serialNumber })
  if (documentHash !== event.documentHash || event.payloadHash !== hashBusinessPayload({
    eventType, sourceType, sourceId, documentHash, postingBatchId: null, valuationMethod: "WEIGHTED_AVERAGE", lines, metadata,
  })) throw changed()
  return { debit, credit, eventHash: event.payloadHash }
}

async function checkSaleable(tx: Tx, source: Source, credit: InventoryTransaction, site?: InventoryLevel) {
  const { quantity, siteLocationId } = source
  const { organizationId, itemId, serialNumber, batchNumber, expiryDate } = source.trace
  if (!site || site.quantityOnHand.lt(quantity) || site.quantityAvailable.lt(quantity) ||
    site.totalValue.lt(credit.totalCost) || !site.quantityReserved.eq(0) ||
    site.quantityOnHand.lt(site.quantityAvailable.plus(site.quantityQuarantined)) ||
    await tx.deliveryTrackedPick.findFirst({ where: { organizationId, itemId, locationId: siteLocationId, state: "RESERVED" },
      select: { id: true } })) throw changed()

  // Replenishment cannot prove the original units are still here. An issue
  // without lot/serial evidence is ambiguous, even if the total recovered.
  // The movement columns store UTC wall times. Bind ISO values as timestamp
  // without time zone so a non-UTC database cannot hide a recent issue.
  const expiry = expiryDate?.toISOString().slice(0, 10) ?? null
  const later = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM inventory_transactions t WHERE t."organizationId"=${organizationId}
      AND t."itemId"=${itemId} AND t."locationId"=${siteLocationId} AND t.quantity<0
      AND (t."recordedAt">=${credit.recordedAt.toISOString()}::timestamp
        OR t."effectiveAt">=${credit.effectiveAt.toISOString()}::timestamp)
      AND (t."batchNumber" IS NULL OR t."batchNumber"=${batchNumber} OR ${batchNumber}::text IS NULL)
      AND (t."expiryDate" IS NULL OR t."expiryDate"::date=${expiry}::date OR ${expiry}::date IS NULL)
      AND (COALESCE(cardinality(t."serialNumbers"),0)=0 OR ${serialNumber}::text IS NULL OR ${serialNumber}=ANY(t."serialNumbers"))
      AND NOT EXISTS (
        SELECT 1 FROM commercial_agent_reversals r JOIN inventory_transactions c ON c.id=t."reversalOfTransactionId"
        WHERE r."organizationId"=t."organizationId" AND r.id=t."referenceId" AND r.status='APPROVED'
          AND c."organizationId"=t."organizationId" AND c."locationId"=t."locationId" AND c."itemId"=t."itemId"
          AND c.quantity=-t.quantity AND c."totalCost"=t."totalCost" AND c.id<>${credit.id}
      ) LIMIT 1`
  if (later.length) throw new ConflictError("These goods have since moved. Reconcile the later stock issue before reversing this decision.")
}

async function restoreSerial(tx: Tx, source: Source, debit: InventoryTransaction, credit?: InventoryTransaction) {
  const { trace, debitLocation, creditLocation, disposition, quarantineLocationId, expired } = source
  const { organizationId, serialNumber, itemId, batchNumber, expiryDate } = trace
  if (!serialNumber) return
  if (credit && creditLocation === quarantineLocationId) {
    await assertAgentSerialSource(tx, trace, quarantineLocationId, credit.id, "QUARANTINE")
  } else {
    const latest = await tx.inventoryTransaction.findFirst({ where: { organizationId, serialNumbers: { has: serialNumber } },
      orderBy: [{ effectiveAt: "desc" }, { recordedAt: "desc" }, { id: "desc" }], select: { id: true } })
    if (latest?.id !== (credit ?? debit).id) throw changed()
  }
  const held = expired ? "EXPIRED" : "DAMAGED"
  const moved = await tx.serialNumber.updateMany({
    where: { organizationId, itemId, serialNumber, batchNumber, expiryDate, locationId: creditLocation,
      status: !credit ? "WRITTEN_OFF" : creditLocation === quarantineLocationId ? held : "AVAILABLE",
      inTransitTransferLineId: null, deliveryTrackedPicks: { none: { state: "RESERVED" } } },
    data: { locationId: debitLocation, status: disposition ? held : "RESERVED" },
  })
  if (moved.count !== 1) throw changed()
}

/** The approval owner holds the agent, settlement and decision locks. The
 * reversal, its journal and the final review must commit together. */
export async function reverseAgentStockInTx(tx: Tx, input: Input): Promise<{ stockEventId: string }> {
  const { organizationId, actorId, reversalId, settlementId, operation, now } = input
  const source = await readSource(tx, input)
  const { trace, quantity, currency, custodyLocationId, quarantineLocationId, siteLocationId,
    sourceTransactionId, agentId, disposition, reviewedAt } = source
  const { itemId } = trace
  await getOpenPeriodForDate(organizationId, reviewedAt, tx)
  await getOpenPeriodForDate(organizationId, now, tx)
  await assertAgentDispositionItemInTx(tx, { organizationId, occurredAt: now, saleable: false }, trace, currency)
  const sites = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM locations
    WHERE "organizationId"=${organizationId} AND "deletedAt" IS NULL AND (
      (id=${custodyLocationId} AND type='VIRTUAL' AND NOT "isActive" AND NOT "allowNegativeStock")
      OR (id=${quarantineLocationId} AND type='QUARANTINE' AND NOT "isActive" AND NOT "allowNegativeStock")
      OR (id=${siteLocationId} AND "isActive")
    ) ORDER BY id FOR SHARE`
  if (sites.length !== 3) throw changed()
  const locations = sites.map(site => site.id)
  await tx.$queryRaw`SELECT id FROM inventory_levels WHERE "itemId"=${itemId}
    AND "locationId" IN (${Prisma.join(locations)}) ORDER BY "locationId" FOR UPDATE`
  if (disposition) {
    const receipt = await readQuarantineSource(tx, { organizationId, actorId, settlementId, dispatchLineId: trace.id, occurredAt: reviewedAt })
    if (receipt.source.id !== sourceTransactionId || receipt.lineValue.lt(source.decision.carryingValue ?? 0)) throw changed()
  } else {
    if (await verifyDispatch(tx, trace, agentId, custodyLocationId, reviewedAt) !== sourceTransactionId) throw changed()
    await verifyCustody(tx, trace, agentId, custodyLocationId, sourceTransactionId, quantity, true)
  }
  const { debit, credit, eventHash } = await readMovements(tx, input, source)
  const levels = await tx.inventoryLevel.findMany({ where: { itemId, locationId: { in: locations } } })
  if (disposition || operation === "HOLD") {
    const level = levels.find(row => row.locationId === quarantineLocationId)
    if (!level) throw changed()
    const { held, heldValue } = await verifyAgentQuarantine(tx, trace, level)
    if (trace.serialNumber && !held.eq(disposition ? 0 : 1)) throw changed()
    if (!disposition && (held.lt(quantity) || heldValue.lt(debit.totalCost) ||
      (held.eq(quantity) && !heldValue.eq(debit.totalCost)))) throw changed()
  }
  if (credit?.locationId === siteLocationId) {
    await checkSaleable(tx, source, credit, levels.find(row => row.locationId === siteLocationId))
  }
  await restoreSerial(tx, source, debit, credit)
  const metadata = {
    source: "COMMERCIAL_AGENT_REVERSAL", operation, reversalId, settlementId, dispatchLineId: trace.id,
    changeId: input.changeId, shortageId: input.shortageId, commercialAgentId: agentId,
    sourceTransactionId, originalEventId: source.stockEventId, originalEventHash: eventHash,
    adjustmentId: source.decision.adjustmentId, custodyLocationId, quarantineLocationId, siteLocationId,
    currency, reference: input.reference, quantity: quantity.toFixed(3), carryingValue: debit.totalCost.toFixed(2),
  }
  const stock = await postCommercialAgentReversalEventInTx(tx, {
    organizationId, actorId, occurredAt: now, reversalId, metadata, custodyLocationId, quarantineLocationId, debit, credit,
    documentHash: hashBusinessPayload({ ...metadata, actorId, reason: input.reason, debitId: debit.id, creditId: credit?.id ?? null }),
  })
  const count = credit ? 2 : 1
  if (!stock.eventId || stock.replayed || stock.movementTransactionIds.length !== count ||
    !stock.totalCost.eq(debit.totalCost.times(count))) throw changed()
  return { stockEventId: stock.eventId }
}
