import "server-only"

import { Prisma, type CommercialAgentDispatchLine } from "@prisma/client"
import { z } from "zod"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { lockJournalPostingCatalogInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { postCommercialAgentDispositionEventInTx } from "@/services/inventory/inventory-stock-event.service"
import { assertAgentDispositionItemInTx, assertAgentSerialSource } from "./commercial-agent-disposition-stock"
import { valueAgentAllocations } from "./commercial-agent-stock"
import { moveAgentSerial, traceKey } from "./commercial-agent-trace"

type Tx = Prisma.TransactionClient
type Input = {
  organizationId: string
  actorId: string
  shortageId: string
  settlementId: string
  dispatchLineId: string
  operation: "RECOVER" | "HOLD" | "SALE" | "WRITE_OFF" | "CHARGE"
  quantity: Prisma.Decimal
  now: Date
}
type Trace = CommercialAgentDispatchLine & {
  dispatch: { actorId: string; sourceLocationId: string; stockEventId: string | null }
}
const changed = () => new ConflictError("The missing quantity or custody evidence changed. Reconcile the original dispatch and stock movements.")
const dispatchEvent = z.object({
  sourceId: z.string(), eventType: z.literal("stock.commercial_agent.dispatch"),
  metadata: z.object({ commercialAgentId: z.string(), custodyLocationId: z.string(), siteLocationId: z.string() }),
  lines: z.array(z.object({
    itemId: z.string(), locationId: z.string(), referenceId: z.string(), referenceNumber: z.string(),
    quantity: z.string(), acquisitionValue: z.string(), movementType: z.string(),
    batchNumber: z.string().nullable(), expiryDate: z.string().nullable(), serialNumbers: z.array(z.string()).max(1),
  })),
})

// A missing-only settlement produces no movement. Its source is the original warehouse-to-custody pair.
export async function verifyDispatch(tx: Tx, trace: Trace, agentId: string, custodyLocationId: string, now: Date) {
  const { organizationId, dispatchId, itemId, dispatch, serialNumber, batchNumber, expiryDate } = trace
  const { actorId, sourceLocationId, stockEventId } = dispatch
  const referenceNumber = `commercial-agent-dispatch-stock:${dispatchId}`
  if (!stockEventId) throw changed()
  const event = await tx.businessEvent.findFirst({
    where: { organizationId, id: stockEventId, eventSource: "INTERNAL", status: "APPLIED", actorId,
      sourceId: dispatchId, eventType: "stock.commercial_agent.dispatch", idempotencyKey: referenceNumber },
    select: { payload: true, payloadHash: true },
  })
  const saved = dispatchEvent.safeParse(event?.payload)
  if (!event || hashBusinessPayload(event.payload) !== event.payloadHash || !saved.success ||
    saved.data.sourceId !== dispatchId || saved.data.metadata.commercialAgentId !== agentId ||
    saved.data.metadata.custodyLocationId !== custodyLocationId || saved.data.metadata.siteLocationId !== sourceLocationId) throw changed()
  const key = traceKey(trace)
  const legs = saved.data.lines.filter(l => traceKey(l) === key)
  await tx.$queryRaw`SELECT id FROM inventory_transactions WHERE "organizationId"=${organizationId}
    AND "itemId"=${itemId} AND "referenceId"=${dispatchId} ORDER BY id FOR UPDATE`
  const moves = await tx.inventoryTransaction.findMany({
    where: { organizationId, itemId, referenceId: dispatchId, batchNumber, expiryDate,
      serialNumbers: { equals: serialNumber ? [serialNumber] : [] } },
    include: { reversedByTransaction: { select: { id: true } } },
  })
  const inbound = moves.find(m => m.type === "TRANSFER_IN" && m.locationId === custodyLocationId)
  const outbound = moves.find(m => m.type === "TRANSFER_OUT" && m.locationId === sourceLocationId)
  if (legs.length !== 2 || moves.length !== 2 || !inbound || !outbound || inbound.totalCost.lt(0) ||
    !inbound.quantity.eq(trace.quantity) || !outbound.quantity.eq(trace.quantity.negated()) || !inbound.totalCost.eq(outbound.totalCost)) throw changed()
  for (const m of moves) {
    const proof = legs.find(l => l.locationId === m.locationId && l.movementType === m.type)
    const signedCost = m.quantity.gt(0) ? m.totalCost : m.totalCost.negated()
    if (!proof || proof.referenceId !== dispatchId || proof.referenceNumber !== referenceNumber ||
      !m.quantity.eq(proof.quantity) || !signedCost.eq(proof.acquisitionValue) || m.reversalOfTransactionId ||
      m.reversedByTransaction || m.effectiveAt > now || m.createdById !== actorId || m.referenceNumber !== referenceNumber) throw changed()
  }
  return inbound.id
}

type Balance = { onHand: Prisma.Decimal; value: Prisma.Decimal; matching: Prisma.Decimal; expected: Prisma.Decimal }
export async function verifyCustody(tx: Tx, trace: Trace, agentId: string, custodyLocationId: string, sourceTransactionId: string,
  quantity: Prisma.Decimal, restoring = false) {
  const { organizationId, itemId, batchNumber, expiryDate, serialNumber } = trace
  const required = restoring ? new Prisma.Decimal(0) : quantity
  const scope = { organizationId, itemId, locationId: custodyLocationId }
  const pool = await tx.inventoryLevel.findUnique({ where: { itemId_locationId: { itemId, locationId: custodyLocationId } } })
  if (!pool || !pool.quantityAvailable.eq(0) || !pool.quantityReserved.eq(0) || !pool.quantityQuarantined.eq(0) ||
    !pool.quantityInTransit.eq(0) || pool.quantityOnHand.lt(required) || pool.totalValue.lt(0) ||
    (pool.quantityOnHand.eq(0) && !pool.totalValue.eq(0))) throw changed()
  if (await tx.deliveryTrackedPick.findFirst({ where: { ...scope, state: "RESERVED" }, select: { id: true } })) throw changed()

  // A shortage already left the dispatch's open quantity at intake. It remains a physical claim
  // against its own lot until resolved. Another outstanding issue cannot cover a missing unit.
  const [balance] = await tx.$queryRaw<Balance[]>`WITH matching_lines AS (
    SELECT d.id, d."remainingQuantity" FROM commercial_agent_dispatch_lines d
    JOIN commercial_agent_dispatches p ON p.id=d."dispatchId" AND p."organizationId"=d."organizationId"
    WHERE d."organizationId"=${organizationId} AND p."agentId"=${agentId} AND d."itemId"=${itemId}
      AND d."batchNumber" IS NOT DISTINCT FROM ${batchNumber}::text
      AND d."expiryDate" IS NOT DISTINCT FROM ${expiryDate?.toISOString().slice(0, 10) ?? null}::date
      AND d."serialNumber" IS NOT DISTINCT FROM ${serialNumber}::text
  ), missing AS (
    SELECT l."settlementId", l."dispatchLineId", l."missingQuantity"
    FROM commercial_agent_settlement_lines l JOIN matching_lines d ON d.id=l."dispatchLineId"
    JOIN commercial_agent_settlements s ON s.id=l."settlementId" AND s."organizationId"=l."organizationId"
    WHERE l."organizationId"=${organizationId} AND s."agentId"=${agentId} AND s.status='APPROVED' AND l."missingQuantity">0
  ), resolved AS (
    SELECT c.quantity FROM commercial_agent_shortages c JOIN missing m USING ("settlementId", "dispatchLineId")
    WHERE c."organizationId"=${organizationId} AND c.status='APPROVED'
      AND c.operation IN ('RECOVER','HOLD','SALE','WRITE_OFF','CHARGE')
      AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals r WHERE r."organizationId"=c."organizationId"
        AND r."shortageId"=c.id AND r.status='APPROVED')
  )
  SELECT SUM(quantity) AS "onHand", SUM(sign(quantity)*"totalCost") AS value,
    SUM(quantity) FILTER (WHERE "batchNumber" IS NOT DISTINCT FROM ${batchNumber}::text
      AND "expiryDate" IS NOT DISTINCT FROM ${expiryDate?.toISOString().slice(0, 10) ?? null}::date
      AND "serialNumbers"=${serialNumber ? Prisma.sql`ARRAY[${serialNumber}]::text[]` : Prisma.sql`'{}'::text[]`}) AS matching,
    (SELECT SUM("remainingQuantity") FROM matching_lines) + (SELECT SUM("missingQuantity") FROM missing)
      - COALESCE((SELECT SUM(quantity) FROM resolved), 0) AS expected
  FROM inventory_transactions WHERE "organizationId"=${organizationId} AND "itemId"=${itemId} AND "locationId"=${custodyLocationId}`
  if (!balance?.onHand?.eq(pool.quantityOnHand) || !balance.value.eq(pool.totalValue) || !balance.matching?.gte(required) ||
    !balance.expected?.eq(balance.matching) || balance.matching.gt(pool.quantityOnHand)) throw changed()
  if (serialNumber) {
    if (!quantity.eq(1) || !balance.matching.eq(required)) throw changed()
    if (!restoring) await assertAgentSerialSource(tx, trace, custodyLocationId, sourceTransactionId, "VIRTUAL")
  }
  return pool
}

/** Call under the original agent and settlement locks before any supplemental settlement or loss. */
export async function assertMissingStockInTx(tx: Tx, input: Input) {
  const { organizationId, actorId, shortageId, settlementId, dispatchLineId, operation, quantity, now } = input
  if (!quantity.isFinite() || !quantity.gt(0) || quantity.decimalPlaces() > 3) {
    throw new BusinessRuleError("Enter a positive missing stock quantity with up to three decimal places.")
  }
  const [request] = await tx.$queryRaw<{ requestedById: string; reference: string; reason: string; evidenceReference: string }[]>`
    SELECT "requestedById", reference, reason, "evidenceReference" FROM commercial_agent_shortages
    WHERE "organizationId"=${organizationId} AND id=${shortageId} AND "settlementId"=${settlementId}
      AND "dispatchLineId"=${dispatchLineId} AND operation=${operation} AND quantity=${quantity} AND status='PENDING' FOR UPDATE`
  const settlement = await tx.commercialAgentSettlement.findFirst({
    where: { id: settlementId, organizationId, status: "APPROVED", isCancelled: false },
    include: {
      agent: { select: { custodyLocationId: true, quarantineLocationId: true } },
      lines: { where: { organizationId, dispatchLineId }, include: { dispatchLine: { include: { dispatch: true } } } },
    },
  })
  const line = settlement?.lines[0]
  if (!request || !settlement?.reviewedById || !line || line.dispatchLine.dispatch.agentId !== settlement.agentId) throw changed()
  if (request.requestedById === actorId || settlement.submittedById === actorId) throw new ForbiddenError("An independent reviewer is required.")
  const trace = line.dispatchLine
  const used = await tx.commercialAgentShortage.aggregate({ where: {
    organizationId, settlementId, dispatchLineId, status: "APPROVED", operation: { in: ["RECOVER", "HOLD", "SALE", "WRITE_OFF", "CHARGE"] },
    reversals: { none: { status: "APPROVED" } },
  }, _sum: { quantity: true } })
  if (line.missingQuantity.minus(used._sum.quantity ?? 0).lt(quantity)) throw changed()

  const period = await getOpenPeriodForDate(organizationId, now, tx)
  const { custodyLocationId, quarantineLocationId } = settlement.agent
  await assertAgentDispositionItemInTx(tx, { organizationId, occurredAt: now, saleable: operation === "RECOVER" || operation === "SALE" },
    trace, settlement.currency)
  const locations = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM locations
    WHERE "organizationId"=${organizationId} AND "deletedAt" IS NULL AND (
      (id=${custodyLocationId} AND type='VIRTUAL' AND NOT "isActive" AND NOT "allowNegativeStock")
      OR (id=${quarantineLocationId} AND type='QUARANTINE' AND NOT "isActive" AND NOT "allowNegativeStock")
      OR (id=${settlement.locationId} AND "isActive")
    ) ORDER BY id FOR SHARE`
  if (locations.length !== 3) throw changed()
  await tx.$queryRaw`SELECT id FROM inventory_levels WHERE "itemId"=${trace.itemId}
    AND "locationId" IN (${Prisma.join(locations.map(site => site.id))}) ORDER BY "locationId" FOR UPDATE`
  const sourceTransactionId = await verifyDispatch(tx, trace, settlement.agentId, custodyLocationId, now)
  const pool = await verifyCustody(tx, trace, settlement.agentId, custodyLocationId, sourceTransactionId, quantity)
  return { request, trace, settlement, sourceTransactionId, pool, periodId: period.id }
}

export async function postMissingStockLoss(tx: Tx, input: Input & {
  actorPermissions: readonly string[]; operation: "WRITE_OFF" | "CHARGE"
}) {
  const { organizationId, actorId, shortageId, settlementId, dispatchLineId, quantity, operation, now } = input
  if (!hasRbacPermission(input.actorPermissions, "accounting.journal.post")) throw new ForbiddenError("Stock losses require journal posting authority.")
  await lockJournalPostingCatalogInTx(tx, organizationId)
  const { request, trace, settlement, sourceTransactionId, pool, periodId } = await assertMissingStockInTx(tx, input)
  const { itemId, batchNumber, expiryDate, serialNumber } = trace
  const { custodyLocationId } = settlement.agent
  // Match normal agent settlement valuation. Allocate the remaining cents only when the pool is depleted.
  const [{ carryingValue }] = valueAgentAllocations({ ...pool }, [{ batchNumber, expiryDate, serialNumber, quantity }], true)
  await moveAgentSerial(tx, organizationId, trace, { locationId: custodyLocationId, status: "RESERVED" },
    { locationId: null, status: "WRITTEN_OFF" })
  const metadata = {
    source: "COMMERCIAL_AGENT_SHORTAGE", operation, shortageId, settlementId, dispatchLineId, sourceTransactionId,
    commercialAgentId: settlement.agentId, custodyLocationId, siteLocationId: settlement.locationId,
    currency: settlement.currency, reference: request.reference, quantity: quantity.toFixed(3), carryingValue: carryingValue.toFixed(2),
  }
  const evidenceHash = hashBusinessPayload({ ...metadata, actorId, request, itemId, batchNumber, expiryDate, serialNumber })
  const adjustment = await tx.stockAdjustment.create({ data: {
    organizationId, locationId: custodyLocationId, adjustmentNumber: "AGENT-SHORTAGE-" + shortageId,
    type: "WRITE_OFF", status: "COMPLETED", adjustmentDate: now, reason: request.reason,
    createdById: request.requestedById, approvedById: actorId, approvedAt: now,
    evidenceHash, documentHash: evidenceHash, metadata,
    lines: { create: {
      itemId, systemQuantity: pool.quantityOnHand, actualQuantity: pool.quantityOnHand.minus(quantity),
      adjustedQuantity: quantity.negated(), unitCost: carryingValue.div(quantity).toDecimalPlaces(2),
      totalCost: carryingValue, evidenceHash, metadata,
    } },
  }, select: { id: true } })
  const stock = await postCommercialAgentDispositionEventInTx(tx, {
    organizationId, actorId, operation: "SHORTAGE", shortageId, occurredAt: now, documentHash: evidenceHash, metadata,
    itemId, custodyLocationId, quantity, carryingValue, batchNumber, expiryDate, serialNumber, adjustmentId: adjustment.id, periodId,
  })
  if (!stock.eventId || stock.replayed || stock.movementTransactionIds.length !== 1 || !stock.totalCost.eq(carryingValue)) throw changed()
  await tx.stockAdjustment.update({
    where: { id: adjustment.id, organizationId }, data: { postedBusinessEventId: stock.eventId },
  })
  return { stockEventId: stock.eventId, adjustmentId: adjustment.id, carryingValue, sourceTransactionId }
}
