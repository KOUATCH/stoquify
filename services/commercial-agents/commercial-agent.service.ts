import { Prisma, type LocationType } from "@prisma/client"
import type { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { postCommercialAgentDispatchStock, postCommercialAgentSettlementStock } from "./commercial-agent-stock"
import { assertSettlementTrace } from "./commercial-agent-trace"
import { organizationBusinessDate } from "./commercial-agent-calendar"
import type { commercialAgentAssignmentSchema, commercialAgentRecallSchema, commercialAgentActivitySchema, commercialAgentCarryoverSchema, commercialAgentResolutionSchema, commercialAgentSchema, commercialDispatchSchema, commercialReviewSchema, commercialSettlementSchema } from "./commercial-agent.schemas"

import {
  assertCommercialAgentAuthorityInTx as authorize, assertCommercialAgentSettlementSite, assertCommercialAgentSite,
  commercialAgentSettlementScope, type CommercialAgentActor as Actor,
} from "./commercial-agent-access"
import { hasRbacPermission, expandPermissions } from "@/lib/security/rbac-permissions"
type Transaction = Prisma.TransactionClient
type SettlementLine = z.output<typeof commercialSettlementSchema>["lines"][number]
const decimal = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value)
const warehouseTypes: LocationType[] = ["WAREHOUSE", "MANUFACTURING", "DISTRIBUTION_CENTER", "STORE"]
export const commercialDispatchLocationFilter = { type: { in: warehouseTypes }, isActive: true, deletedAt: null } satisfies Prisma.LocationWhereInput
export const commercialDispatchItemFilter = {
  trackInventory: true, isActive: true, isDiscontinued: false, deletedAt: null,
} satisfies Prisma.ItemWhereInput

export { organizationBusinessDate }

async function assertBusinessDate(tx: Transaction, orgId: string, date: string) {
  const org = await tx.organization.findUniqueOrThrow({ where: { id: orgId }, select: { timezone: true, currency: true } })
  if (date > organizationBusinessDate(org.timezone)) throw new BusinessRuleError("The business date cannot be in the future.")
  return org
}

function uniqueLines<Line>(lines: Line[], getId: (line: Line) => string) {
  if (new Set(lines.map(getId)).size !== lines.length) throw new BusinessRuleError("Enter each document line once.")
  return [...lines].sort((a, b) => getId(a).localeCompare(getId(b)))
}

async function lockAgent(tx: Transaction, orgId: string, agentId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "commercial_agents" WHERE "organizationId" = ${orgId} AND "id" = ${agentId} FOR UPDATE`
  if (!rows.length) throw new NotFoundError("Commercial agent not found.")
  return tx.commercialAgent.findUniqueOrThrow({ where: { id: agentId } })
}

async function lockStockUnits(tx: Transaction, orgId: string, itemIds: string[]) {
  await tx.$queryRaw`SELECT id FROM items WHERE "organizationId" = ${orgId}
    AND id IN (${Prisma.join(itemIds)}) ORDER BY id FOR SHARE`
  await tx.$queryRaw`SELECT id FROM units WHERE "organizationId" = ${orgId}
    AND id IN (SELECT "unitId" FROM items WHERE "organizationId" = ${orgId} AND id IN (${Prisma.join(itemIds)}))
    ORDER BY id FOR SHARE`
}

function compareReplay(existing: { id: string; payloadHash: string }, hash: string) {
  if (existing.payloadHash !== hash) throw new IdempotencyConflictError("This reference already belongs to a different submission.")
  return { id: existing.id }
}

export async function createAgent(actor: Actor, input: z.output<typeof commercialAgentSchema>, client = db) {
  const key = { organizationId: actor.orgId, code: input.code }
  async function authorizedExistingAgent(tx: Transaction) {
    const sites = await authorize(tx, actor, "createAgent")
    const existing = await tx.commercialAgent.findUnique({ where: { organizationId_code: key }, select: { id: true, name: true } })
    if (existing && sites) {
      await lockAgent(tx, actor.orgId, existing.id)
      await assertAgentSites(tx, { organizationId: actor.orgId, agentId: existing.id }, sites)
    }
    return existing
  }
  try {
    return await client.$transaction(async (tx) => {
      const existing = await authorizedExistingAgent(tx)
      if (existing) {
        if (existing.name !== input.name) throw new ConflictError("This agent code is already in use.")
        return { id: existing.id }
      }
      await assertModuleNewWorkInTx(tx, { organizationId: actor.orgId, moduleSlug: "commercial_agents", operation: "createAgent" })
      const custody = await tx.location.create({ data: {
        organizationId: actor.orgId, name: `${input.name} — Custody`, code: `AGENT-CUSTODY:${input.code}`, type: "VIRTUAL", isActive: false,
      } })
      const quarantine = await tx.location.create({ data: {
        organizationId: actor.orgId, name: `${input.name} — Quarantine`, code: `AGENT-HOLD:${input.code}`, type: "QUARANTINE", isActive: false,
      } })
      const agent = await tx.commercialAgent.create({ data: {
        ...key, name: input.name, createdById: actor.userId, custodyLocationId: custody.id, quarantineLocationId: quarantine.id,
      }, select: { id: true } })
      return agent
    })
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error
    const existing = await client.$transaction(authorizedExistingAgent)
    if (existing?.name === input.name) return { id: existing.id }
    throw new ConflictError("This agent code or its inventory location is already in use.")
  }
}

export async function dispatchAgentStock(actor: Actor, input: z.output<typeof commercialDispatchSchema>, client = db) {
  const lines = uniqueLines(input.lines, (line) =>
    line.serialNumber || line.batchNumber || line.expiryDate
      ? JSON.stringify([line.itemId, line.serialNumber, line.batchNumber, line.expiryDate]) : line.itemId)
  const payloadHash = hashBusinessPayload({ ...input, lines, userId: actor.userId })
  const key = { organizationId: actor.orgId, reference: input.reference }
  try {
    return await client.$transaction(async (tx) => {
      await authorize(tx, actor, "dispatch", input.sourceLocationId)
      const agent = await lockAgent(tx, actor.orgId, input.agentId)
      const existing = await tx.commercialAgentDispatch.findUnique({ where: { organizationId_reference: key } })
      if (existing) return compareReplay(existing, payloadHash)
      if (!input.acknowledgement) throw new BusinessRuleError("Record the signed issue or handover reference.")
      await assertAgentAssignment(tx, actor.orgId, agent.id, "sourceLocationId", input.sourceLocationId)
      if (!agent.isActive) throw new BusinessRuleError("This commercial agent cannot receive new stock.")
      await assertModuleNewWorkInTx(tx, { organizationId: actor.orgId, moduleSlug: "commercial_agents", operation: "dispatchAgentStock" })
      await assertNoOpenHold(tx, actor.orgId, agent.id)
      const org = await assertBusinessDate(tx, actor.orgId, input.businessDate)
      await assertCustodyDayOpen(tx, actor.orgId, input.agentId, input.businessDate)
      const location = await tx.location.findFirst({ where: { ...commercialDispatchLocationFilter, id: input.sourceLocationId, organizationId: actor.orgId } })
      if (!location) throw new NotFoundError("Dispatch site is unavailable.")
      // A pre-existing warehouse movement cannot safely be adopted as new agent custody.
      const used = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM stock_transfers WHERE "organizationId"=${actor.orgId}
          AND upper(btrim("transferNumber"))=${input.reference}
        UNION ALL
        SELECT id FROM inventory_transactions WHERE "organizationId"=${actor.orgId} AND "locationId"=${location.id}
          AND quantity<0 AND upper(btrim("referenceNumber"))=${input.reference}
        LIMIT 1`
      if (used.length) throw new ConflictError("This warehouse issue already exists. Verify the original stock movement before proceeding.")
      const itemIds = [...new Set(lines.map(line => line.itemId))]
      await lockStockUnits(tx, actor.orgId, itemIds)
      const items = await tx.item.findMany({
        where: { ...commercialDispatchItemFilter, organizationId: actor.orgId, id: { in: lines.map(({ itemId }) => itemId) } },
        select: { id: true, nameEn: true, sku: true, sellingPrice: true, unit: {
          select: { id: true, organizationId: true, symbol: true, isActive: true, baseUnit: true, conversionRate: true },
        } },
      })
      const byId = new Map(items.map((item) => [item.id, item]))
      const dispatchLines = lines.map(({ itemId, quantity, batchNumber, expiryDate, serialNumber }) => {
        const item = byId.get(itemId)
        if (!item) throw new BusinessRuleError("Select an active inventory item eligible for dispatch.")
        if (item.unit && (item.unit.organizationId !== actor.orgId || !item.unit.isActive ||
            (item.unit.conversionRate && (!item.unit.conversionRate.gt(0) || !item.unit.baseUnit?.trim())))) {
          throw new BusinessRuleError("Check the product's stock unit and conversion before dispatch.")
        }
        const qty = decimal(quantity)
        if (!qty.gt(0) || (serialNumber && !qty.eq(1))) throw new BusinessRuleError("Enter a positive quantity, with one unit per serial number.")
        return { itemId, itemName: item.nameEn, sku: item.sku, unitLabel: item.unit?.symbol ?? "", quantity: qty, remainingQuantity: qty, unitPrice: item.sellingPrice,
          stockUnitId: item.unit?.id ?? null, baseUnit: item.unit?.baseUnit ?? null, conversionRate: item.unit?.conversionRate ?? null,
          batchNumber: batchNumber ?? null, expiryDate: expiryDate ? new Date(expiryDate) : null, serialNumber: serialNumber ?? null }
      })
      await assertNoRecalls(tx, actor.orgId, dispatchLines)
      const dispatch = await tx.commercialAgentDispatch.create({ data: {
        notes: input.notes, acknowledgement: input.acknowledgement, currency: org.currency,
        ...key, agentId: agent.id, sourceLocationId: location.id, businessDate: new Date(input.businessDate), payloadHash, actorId: actor.userId,
        lines: { createMany: { data: dispatchLines } },
      } })
      const stock = await postCommercialAgentDispatchStock(tx, {
        organizationId: actor.orgId, actorId: actor.userId, documentId: dispatch.id, sourceLocationId: location.id,
        custodyLocationId: agent.custodyLocationId, lines: dispatchLines, occurredAt: new Date(),
        businessDate: dispatch.businessDate, currentBusinessDate: organizationBusinessDate(org.timezone),
      })
      await tx.commercialAgentDispatch.update({ where: { id: dispatch.id }, data: { stockEventId: stock.eventId } })
      return { id: dispatch.id }
    }, { timeout: 30000 })
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error
    return client.$transaction(async tx => {
      await authorize(tx, actor, "dispatch", input.sourceLocationId)
      const existing = await tx.commercialAgentDispatch.findUnique({ where: { organizationId_reference: key } })
      if (existing) return compareReplay(existing, payloadHash)
      throw error
    })
  }
}

type Dispositions = { [K in "soldQuantity" | "saleableQuantity" | "damagedQuantity" | "missingQuantity"]: Prisma.Decimal.Value }

export function dispositionTotal(line: Dispositions) {
  return decimal(line.soldQuantity).plus(line.saleableQuantity).plus(line.damagedQuantity).plus(line.missingQuantity)
}

export async function submitAgentSettlement(actor: Actor, input: z.output<typeof commercialSettlementSchema>, client = db) {
  const entered = uniqueLines(input.lines, (line) => line.dispatchLineId)
  const payloadHash = hashBusinessPayload({ ...input, lines: entered, userId: actor.userId })
  // Cashiers count damaged and expired separately. Persist one held quantity for the stock kernel.
  const lines = entered.map(line => ({ ...line, damagedQuantity: decimal(line.damagedQuantity).plus(line.expiredQuantity ?? 0).plus(line.qualityQuantity ?? 0).plus(line.awaitingQuantity ?? 0).toString() }))
  return client.$transaction(async (tx) => {
    const sites = await authorize(tx, actor, "intake")
    await lockAgent(tx, actor.orgId, input.agentId)
    const session = await tx.pOSSession.findFirst({
      where: { id: input.posSessionId, organizationId: actor.orgId, userId: actor.userId, location: { organizationId: actor.orgId } },
      select: { id: true, locationId: true, terminalId: true },
    })
    if (!session) throw new ForbiddenError("Use your sales-point shift for this settlement.")
    assertCommercialAgentSite(sites, session.locationId)
    const key = { organizationId: actor.orgId, locationId: session.locationId, reference: input.reference }
    const existing = await tx.commercialAgentSettlement.findUnique({ where: { organizationId_locationId_reference: key } })
    if (existing) {
      await assertCommercialAgentSettlementSite(tx, actor.orgId, sites, existing.id)
      return compareReplay(existing, payloadHash)
    }
    await assertAgentAssignment(tx, actor.orgId, input.agentId, "locationId", session.locationId)
    if (lines.some(line => decimal(line.qualityQuantity ?? 0).plus(line.awaitingQuantity ?? 0).gt(0)) && !input.evidenceReference) {
      throw new BusinessRuleError("Provide inspection or hold evidence for the returned products.")
    }
    if (!input.inspected && lines.some(line => decimal(line.saleableQuantity).plus(line.damagedQuantity).gt(line.awaitingQuantity ?? 0))) {
      throw new BusinessRuleError("Inspect and confirm physical returns before submitting.")
    }

    // A close and a new submission must not race on the same active cashier shift.
    const active = await tx.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM "pos_sessions" s
      JOIN "pos_terminals" p ON p."id" = s."terminalId" AND p."currentSessionId" = s."id"
      JOIN "locations" l ON l."id" = s."locationId"
      WHERE s."id" = ${session.id} AND s."status" = 'ACTIVE' AND s."userId" = ${actor.userId}
        AND s."locationId" = ${session.locationId} AND s."terminalId" = ${session.terminalId}
        AND s."organizationId" = ${actor.orgId} AND p."organizationId" = ${actor.orgId}
        AND p."locationId" = l."id" AND p."isActive" AND l."organizationId" = ${actor.orgId}
        AND l."isActive" AND l."deletedAt" IS NULL FOR SHARE OF s, p, l`
    if (!active.length) throw new ConflictError("Open an active sales-point shift before recording a new settlement.")

    const { currency, timezone } = await assertBusinessDate(tx, actor.orgId, input.businessDate)
    await assertCustodyDayOpen(tx, actor.orgId, input.agentId, input.businessDate)
    const countedCash = decimal(input.countedCash)
    const declaredCash = decimal(input.declaredCash)
    if (countedCash.gt(0) !== Boolean(input.cashReceiptReference)) {
      throw new BusinessRuleError("Enter the existing receipt reference when cash was counted.")
    }
    let replacesId = input.replacesId
    if (input.cashReceiptReference) {
      const receiptScope = { organizationId: actor.orgId, locationId: session.locationId, cashReceiptReference: input.cashReceiptReference }
      if (await tx.commercialAgentSettlement.findFirst({ where: { ...receiptScope, OR: [
        { status: { not: "REJECTED" } }, { agentId: { not: input.agentId } }, { countedCash: { not: countedCash } },
      ] }, select: { id: true } })) {
        throw new ConflictError("This cash receipt already has incompatible settlement evidence at this sales point.")
      }
      const original = await tx.commercialAgentSettlement.findFirst({ where: {
        ...receiptScope, status: "REJECTED", isCancelled: false, replacement: null,
      }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } })
      replacesId ??= original?.id
    }
    if (replacesId) await assertCommercialAgentSettlementSite(tx, actor.orgId, sites, replacesId)
    const previous = replacesId ? await tx.commercialAgentSettlement.findFirst({ where: {
      id: replacesId, organizationId: actor.orgId, agentId: input.agentId, locationId: session.locationId, status: "REJECTED",
      cashReceiptReference: input.cashReceiptReference ?? null, countedCash, isCancelled: false, replacement: null,
    }, include: { lines: true } }) : null
    if (replacesId && !previous) throw new ConflictError("This correction does not match an unreplaced, rejected settlement.")
    if (previous) {
      if (previous.countedCash.gt(0) && previous.businessDate.toISOString().slice(0, 10) !== input.businessDate) {
        throw new ConflictError("Keep the business date of the original cash handover.")
      }
      const corrected = new Map(lines.map(line => [line.dispatchLineId, line]))
      const originalIds = new Set(previous.lines.map(line => line.dispatchLineId))
      if (lines.some(line => !originalIds.has(line.dispatchLineId))) throw new ConflictError("Correct only the original dispatch lines.")
      for (const original of previous.lines) {
        const correction = corrected.get(original.dispatchLineId)
        const returned = original.saleableQuantity.plus(original.damagedQuantity)
        const received = correction ? decimal(correction.saleableQuantity).plus(correction.damagedQuantity) : decimal(0)
        if (!received.eq(returned)) {
          throw new ConflictError("A correction must preserve each physical return. Escalate a disputed count for independent review.")
        }
        if (correction && dispositionTotal(correction).gt(dispositionTotal(original))) {
          throw new ConflictError("A correction cannot exceed the quantity reserved on each original dispatch line.")
        }
      }
    }

    const ids = lines.map((line) => line.dispatchLineId)
    const allocations = await tx.commercialAgentDispatchLine.findMany({ where: {
      organizationId: actor.orgId, id: { in: ids }, dispatch: { organizationId: actor.orgId, agentId: input.agentId,
        ...(sites ? { sourceLocationId: { in: sites } } : {}) },
    }, include: { dispatch: { select: { businessDate: true, currency: true } } } })
    if (allocations.some(a => a.dispatch.currency && a.dispatch.currency !== currency)) {
      throw new ConflictError("Review the currency change before settling these dispatches.")
    }
    const byId = new Map(allocations.map((allocation) => [allocation.id, allocation]))
    const pending = await tx.commercialAgentSettlementLine.findMany({ where: {
      organizationId: actor.orgId, dispatchLineId: { in: ids },
      settlement: { ...heldSettlementFilter, ...(replacesId ? { id: { not: replacesId } } : {}) },
    } })
    const held = new Map<string, Prisma.Decimal>()
    for (const line of pending) held.set(line.dispatchLineId, (held.get(line.dispatchLineId) ?? decimal(0)).plus(dispositionTotal(line)))

    const summary = summarizeSettlement(lines, byId, held, input.businessDate, declaredCash, countedCash)
    const today = organizationBusinessDate(timezone)
    await assertNoRecalls(tx, actor.orgId, lines.filter(line => decimal(line.soldQuantity).plus(line.saleableQuantity).gt(0))
      .map(line => byId.get(line.dispatchLineId)!))
    const timelySales = previous && previous.businessDate.toISOString().slice(0, 10) === input.businessDate
      ? await retainedTimelySales(tx, sites, previous, lines, byId, timezone, today)
      : new Set<string>()
    for (const line of lines) {
      assertSettlementTrace(line, byId.get(line.dispatchLineId)!, input.businessDate, today, timelySales.has(line.dispatchLineId))
    }
    if (summary.hasException && !input.exceptionNote) throw new BusinessRuleError("Describe the price, cash, damage or quantity discrepancy before submitting.")
    // This reference records evidence of the physical handover. The existing cash
    // receipt remains the only source for posting to the register.
    const settlement = await tx.commercialAgentSettlement.create({ data: {
      ...key, agentId: input.agentId, posSessionId: session.id, businessDate: new Date(input.businessDate), payloadHash,
      cashReceiptReference: input.cashReceiptReference, currency, declaredCash, countedCash, salesTotal: summary.salesTotal,
      referenceTotal: summary.referenceTotal, exceptionNote: input.exceptionNote, submittedById: actor.userId,
      evidenceReference: input.evidenceReference, replacesId, returnsInspected: input.inspected === true,
      lines: { createMany: { data: lines } },
    }, select: { id: true } })
    return settlement
  }).catch(async (error: unknown) => {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error
    return client.$transaction(async tx => {
      const sites = await authorize(tx, actor, "intake")
      const session = await tx.pOSSession.findFirst({ where: { id: input.posSessionId, organizationId: actor.orgId, userId: actor.userId }, select: { locationId: true } })
      if (!session) throw error
      assertCommercialAgentSite(sites, session.locationId)
      const existing = await tx.commercialAgentSettlement.findUnique({ where: { organizationId_locationId_reference: {
        organizationId: actor.orgId, locationId: session.locationId, reference: input.reference,
      } } })
      if (!existing) throw new ConflictError("This cash receipt is already linked to a settlement at this sales point.")
      await assertCommercialAgentSettlementSite(tx, actor.orgId, sites, existing.id)
      return compareReplay(existing, payloadHash)
    })
  })
}

// A second inspection may happen after expiry. Follow only unchanged sales back
// to a timely declaration, checking all still-unproven lots together per slip.
async function retainedTimelySales(
  tx: Transaction, sites: string[] | null,
  previous: Prisma.CommercialAgentSettlementGetPayload<{ include: { lines: true } }>,
  lines: SettlementLine[], allocations: ReadonlyMap<string, { expiryDate: Date | null }>, timezone: string, today: string,
) {
  const retained = new Set<string>()
  const pending = new Map<string, { line: SettlementLine; expiry: string }>()
  for (const line of lines) {
    const expiry = allocations.get(line.dispatchLineId)?.expiryDate?.toISOString().slice(0, 10)
    if (expiry && expiry < today && decimal(line.soldQuantity).gt(0)) pending.set(line.dispatchLineId, { line, expiry })
  }
  const visited = new Set<string>()
  let slip: typeof previous | null = previous
  while (slip && pending.size && !visited.has(slip.id)) {
    visited.add(slip.id)
    const day = organizationBusinessDate(timezone, slip.createdAt)
    const records = new Map(slip.lines.map(row => [row.dispatchLineId, row]))
    for (const [id, { line, expiry }] of pending) {
      const record = records.get(id)
      if (!record || !record.soldQuantity.eq(line.soldQuantity) || !record.lineAmount.eq(line.lineAmount)) {
        pending.delete(id)
      } else if (day <= expiry) {
        retained.add(id)
        pending.delete(id)
      }
    }
    if (!pending.size || !slip.replacesId) break
    slip = await tx.commercialAgentSettlement.findFirst({ where: {
      id: slip.replacesId, organizationId: previous.organizationId, agentId: previous.agentId, locationId: previous.locationId,
      status: "REJECTED", isCancelled: false, businessDate: previous.businessDate, currency: previous.currency,
      cashReceiptReference: previous.cashReceiptReference, countedCash: previous.countedCash, AND: commercialAgentSettlementScope(sites),
    }, include: { lines: { where: { dispatchLineId: { in: [...pending.keys()] } } } } })
  }
  return retained
}

function summarizeSettlement(
  lines: SettlementLine[],
  allocations: Map<string, { remainingQuantity: Prisma.Decimal; unitPrice: Prisma.Decimal; dispatch: { businessDate: Date } }>,
  held: Map<string, Prisma.Decimal>,
  date: string,
  declared: Prisma.Decimal,
  counted: Prisma.Decimal,
) {
  let salesTotal = decimal(0)
  let referenceTotal = decimal(0)
  let hasException = false
  for (const line of lines) {
    const allocation = allocations.get(line.dispatchLineId)
    if (!allocation) throw new NotFoundError("An issued product line is unavailable for this agent.")
    if (allocation.dispatch.businessDate > new Date(date)) throw new BusinessRuleError("The settlement date precedes a dispatch.")
    const quantity = dispositionTotal(line)
    if (!quantity.gt(0)) throw new BusinessRuleError("Enter a quantity for each selected dispatch line.")
    if (quantity.plus(held.get(line.dispatchLineId) ?? 0).gt(allocation.remainingQuantity)) {
      throw new ConflictError("A quantity exceeds stock still available on the dispatch after pending settlements.")
    }
    const sold = decimal(line.soldQuantity)
    const amount = decimal(line.lineAmount)
    if (sold.isZero() && !amount.isZero()) throw new BusinessRuleError("A line without a sold quantity cannot have a sales amount.")
    const expected = sold.times(allocation.unitPrice).toDecimalPlaces(2)
    salesTotal = salesTotal.plus(amount)
    referenceTotal = referenceTotal.plus(expected)
    hasException ||= !amount.eq(expected) || (sold.gt(0) && amount.isZero()) || decimal(line.damagedQuantity).gt(0) || decimal(line.missingQuantity).gt(0)
  }
  if (salesTotal.gt("999999999999.99") || referenceTotal.gt("999999999999.99")) throw new BusinessRuleError("Settlement totals exceed the supported amount.")
  return { salesTotal, referenceTotal, hasException: hasException || !salesTotal.eq(declared) || !declared.eq(counted) }
}

export async function reviewAgentSettlement(actor: Actor, input: z.output<typeof commercialReviewSchema>, client = db) {
  return client.$transaction(async (tx) => {
    const scope = await tx.commercialAgentSettlement.findFirst({ where: { id: input.settlementId, organizationId: actor.orgId }, select: { agentId: true } })
    if (!scope) throw new NotFoundError("Commercial agent settlement not found.")
    const sites = await authorize(tx, actor, "review")
    const agent = await lockAgent(tx, actor.orgId, scope.agentId)
    await assertCommercialAgentSettlementSite(tx, actor.orgId, sites, input.settlementId)
    const record = await tx.commercialAgentSettlement.findUniqueOrThrow({
      where: { id: input.settlementId, organizationId: actor.orgId }, include: { lines: { include: { dispatchLine: true } } },
    })
    assertCommercialAgentSite(sites, record.locationId)
    if (record.status !== "SUBMITTED") {
      if (record.status === input.decision && record.isCancelled === Boolean(input.cancel) && record.reviewedById === actor.userId && record.reviewNote === (input.note ?? null)) return { id: record.id }
      throw new ConflictError("This settlement has already been reviewed.")
    }
    if (record.submittedById === actor.userId) throw new ForbiddenError("Another authorized staff member must review this settlement.")
    if ((input.decision === "REJECTED" || record.exceptionNote) && !input.note) {
      throw new BusinessRuleError("Record a review reason for a rejection or exception.")
    }

    if (input.cancel && (input.decision !== "REJECTED" || record.countedCash.gt(0) ||
        record.lines.some(line => line.saleableQuantity.plus(line.damagedQuantity).gt(0)))) {
      throw new BusinessRuleError("A cancellation cannot release goods or money already handed over.")
    }
    let stockEventId: string | undefined
    if (input.decision === "APPROVED") {
      await assertNoOpenHold(tx, actor.orgId, scope.agentId)
      if (record.lines.some(line => line.awaitingQuantity.gt(0) || (!record.returnsInspected && line.saleableQuantity.plus(line.damagedQuantity).gt(0)))) {
        throw new BusinessRuleError("Reject for correction and complete the return inspection before approval.")
      }
      await assertNoRecalls(tx, actor.orgId, record.lines.filter(line => line.soldQuantity.plus(line.saleableQuantity).gt(0)).map(line => line.dispatchLine))
      const org = await tx.organization.findUniqueOrThrow({ where: { id: actor.orgId }, select: { timezone: true, currency: true } })
      if (org.currency !== record.currency) throw new ConflictError("Review the currency change before approval.")
      const itemIds = [...new Set(record.lines.map(line => line.dispatchLine.itemId))]
      await lockStockUnits(tx, actor.orgId, itemIds)
      const products = await tx.item.findMany({ where: { id: { in: itemIds }, organizationId: actor.orgId },
        select: { id: true, unit: { select: { id: true, symbol: true, organizationId: true, conversionRate: true, baseUnit: true } } } })
      const units = new Map(products.map(p => [p.id, p.unit]))
      for (const { dispatchLine: line } of record.lines) {
        const unit = units.get(line.itemId)
        if ((unit && unit.organizationId !== actor.orgId) || (unit?.symbol ?? "") !== line.unitLabel ||
          (line.stockUnitId && (line.stockUnitId !== unit?.id || line.baseUnit !== unit.baseUnit || String(line.conversionRate) !== String(unit.conversionRate)))) {
          throw new ConflictError("The stock unit changed during custody. Restore the issued unit before approval.")
        }
      }
      if (!await tx.location.findFirst({ where: { id: record.locationId, organizationId: actor.orgId, isActive: true, deletedAt: null }, select: { id: true } })) {
        throw new ConflictError("The receiving sales point is no longer available.")
      }
      const stockLines = record.lines.map((line) => ({ itemId: line.dispatchLine.itemId, ...line }))
      for (const line of record.lines) {
        const quantity = dispositionTotal(line)
        const updated = await tx.commercialAgentDispatchLine.updateMany({ where: {
          id: line.dispatchLineId, organizationId: actor.orgId, remainingQuantity: { gte: quantity }, dispatch: { agentId: agent.id },
        }, data: { remainingQuantity: { decrement: quantity } } })
        if (updated.count !== 1) throw new ConflictError("Dispatch quantities changed before approval. Review the evidence again.")
      }
      const stock = await postCommercialAgentSettlementStock(tx, {
        organizationId: actor.orgId, actorId: actor.userId, documentId: record.id, custodyLocationId: agent.custodyLocationId,
        quarantineLocationId: agent.quarantineLocationId, returnLocationId: record.locationId, lines: stockLines, occurredAt: new Date(),
        businessDate: record.businessDate, currentBusinessDate: organizationBusinessDate(org.timezone),
      })
      stockEventId = stock.eventId
    }

    await tx.commercialAgentSettlement.update({ where: { id: record.id }, data: {
      isCancelled: Boolean(input.cancel), status: input.decision, reviewedById: actor.userId, reviewedAt: new Date(), reviewNote: input.note, stockEventId,
    } })
    return { id: record.id }
  }, { timeout: 30000 })
}

async function assertCustodyDayOpen(tx: Transaction, organizationId: string, agentId: string, businessDate: string) {
  const closed = await tx.commercialAgentCarryover.findFirst({
    where: { organizationId, agentId, businessDate: { gte: new Date(businessDate) } }, select: { id: true },
  })
  if (closed) throw new ConflictError("This day has a confirmed overnight balance. Use the next open business date.")
}

export async function approveAgentCarryover(actor: Actor, input: z.output<typeof commercialAgentCarryoverSchema>, client = db) {
  const lines = uniqueLines(input.lines, line => line.dispatchLineId)
  const payloadHash = hashBusinessPayload({ ...input, lines, userId: actor.userId })
  const scope = { organizationId: actor.orgId, agentId: input.agentId }
  const key = { ...scope, businessDate: new Date(input.businessDate) }
  return client.$transaction(async tx => {
    const sites = await authorize(tx, actor, "carry")
    await lockAgent(tx, actor.orgId, input.agentId)
    await assertAgentSites(tx, scope, sites)
    const existing = await tx.commercialAgentCarryover.findUnique({ where: { organizationId_agentId_businessDate: key } })
    if (existing) {
      // Fully settled lines no longer appear in the outstanding dispatch check above.
      if (sites && await tx.commercialAgentCarryoverLine.findFirst({
        where: { organizationId: actor.orgId, carryoverId: existing.id, dispatchLine: { dispatch: { sourceLocationId: { notIn: sites } } } },
        select: { dispatchLineId: true },
      })) throw new ForbiddenError("This carryover includes stock outside your assigned sites.")
      return compareReplay(existing, payloadHash)
    }
    await assertBusinessDate(tx, actor.orgId, input.businessDate)
    await assertCustodyDayOpen(tx, actor.orgId, input.agentId, input.businessDate)
    await assertNoOpenHold(tx, actor.orgId, input.agentId)
    const blocking = await tx.commercialAgentSettlement.findFirst({ where: {
      ...scope, OR: [...heldSettlementFilter.OR, { businessDate: { gt: key.businessDate } }],
    }, select: { id: true } })
    if (blocking || await tx.commercialAgentDispatch.findFirst({ where: {
      ...scope, businessDate: { gt: key.businessDate },
    }, select: { id: true } })) throw new ConflictError("Complete pending reviews and confirm the latest day before carrying stock.")
    const remaining = await tx.commercialAgentDispatchLine.findMany({
      where: { organizationId: actor.orgId, dispatch: scope, remainingQuantity: { gt: 0 } },
      select: { id: true, itemId: true, batchNumber: true, remainingQuantity: true, expiryDate: true, dispatch: { select: { actorId: true } } },
    })
    await assertNoRecalls(tx, actor.orgId, remaining)
    const outstanding = new Map(remaining.map(line => [line.id, line.remainingQuantity]))
    if (!lines.length || remaining.length !== lines.length || lines.some(line => !outstanding.get(line.dispatchLineId)?.eq(line.quantity))) {
      throw new ConflictError("Review every outstanding dispatch quantity before confirming overnight custody.")
    }
    if (remaining.some(line => line.dispatch.actorId === actor.userId) || await tx.commercialAgentSettlement.findFirst({
      where: { ...key, submittedById: actor.userId }, select: { id: true },
    })) throw new ForbiddenError("An independent supervisor must confirm overnight custody.")
    const nextDay = new Date(key.businessDate.getTime() + 86400000)
    if (remaining.some(line => line.expiryDate && line.expiryDate < nextDay)) {
      throw new BusinessRuleError("Inspect and return short-dated units before approving overnight custody.")
    }
    // No stock movement. The next day reuses the same valued dispatch balances.
    return tx.commercialAgentCarryover.create({ data: {
      ...key, payloadHash, reason: input.reason, approvedById: actor.userId, lines: { createMany: { data: lines } },
    }, select: { id: true } })
  })
}

export async function setAgentActivity(actor: Actor, input: z.output<typeof commercialAgentActivitySchema>, client = db) {
  return client.$transaction(async tx => {
    const agent = await lockAgent(tx, actor.orgId, input.agentId)
    const scope = { organizationId: actor.orgId, agentId: agent.id }
    await assertAgentSites(tx, scope, await authorize(tx, actor, "updateAgent"))
    const previous = await tx.commercialAgentActivity.findFirst({
      where: scope, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    })
    if (agent.isActive === input.isActive && previous?.actorId === actor.userId && previous.reason === input.reason) return { id: agent.id }
    if (agent.isActive === input.isActive || input.previousActivityId !== (previous?.id ?? null)) {
      throw new ConflictError("The agent status changed. Refresh and review the latest decision.")
    }
    await tx.commercialAgentActivity.create({ data: { ...scope, isActive: input.isActive, actorId: actor.userId, reason: input.reason } })
    return tx.commercialAgent.update({ where: { id: agent.id }, data: { isActive: input.isActive }, select: { id: true } })
  })
}

export async function resolveAgentException(actor: Actor, input: z.output<typeof commercialAgentResolutionSchema>, client = db) {
  const where = { organizationId: actor.orgId, id: input.settlementId }
  return client.$transaction(async tx => {
    const scope = await tx.commercialAgentSettlement.findFirst({ where, select: { agentId: true } })
    if (!scope) throw new NotFoundError("Settlement unavailable.")
    await lockAgent(tx, actor.orgId, scope.agentId)
    const sites = await authorize(tx, actor, "resolve")
    await assertCommercialAgentSettlementSite(tx, actor.orgId, sites, input.settlementId)
    const record = await tx.commercialAgentSettlement.findFirstOrThrow({ where })
    if (record.submittedById === actor.userId) throw new ForbiddenError("A different reviewer must resolve the exception.")
    if (record.resolvedById === actor.userId && record.resolutionNote === input.reason) return { id: record.id }
    if (record.status !== "APPROVED" || !record.exceptionNote || record.resolvedAt) throw new ConflictError("This exception is not open.")
    return tx.commercialAgentSettlement.update({
      where, data: { resolvedById: actor.userId, resolvedAt: new Date(), resolutionNote: input.reason }, select: { id: true },
    })
  })
}

export const heldSettlementFilter = {
  OR: [{ status: "SUBMITTED" }, { status: "REJECTED", isCancelled: false, replacement: null }],
} satisfies Prisma.CommercialAgentSettlementWhereInput

async function assertNoOpenHold(tx: Transaction, organizationId: string, agentId: string) {
  const hold = await tx.commercialAgentCase.findFirst({ where: {
    organizationId, agentId, resolvedAt: null, category: { in: ["EXCESS", "UNKNOWN_BATCH", "LOSS", "UNSUPPORTED_PAYMENT", "RECEIPT_ISSUE"] },
  }, select: { id: true } })
  if (hold) throw new ConflictError("An outstanding custody or receipt incident requires review before dispatch or approval.")
}

type AgentScope = { organizationId: string; agentId: string }
const newestAssignment = [{ effectiveAt: "desc" }, { id: "desc" }] satisfies Prisma.CommercialAgentAssignmentOrderByWithRelationInput[]

async function assertAgentAssignment(tx: Transaction, organizationId: string, agentId: string, field: "locationId" | "sourceLocationId", siteId: string) {
  const assignment = await tx.commercialAgentAssignment.findFirst({ where: { organizationId, agentId }, orderBy: newestAssignment })
  if (assignment?.[field] && assignment[field] !== siteId) throw new ForbiddenError("This site is outside the agent's current assignment.")
}

async function assertAgentSites(tx: Transaction, scope: AgentScope, siteIds: string[] | null) {
  if (siteIds === null) return
  const other = await tx.commercialAgentDispatch.findFirst({ where: { ...scope, sourceLocationId: { notIn: siteIds },
    lines: { some: { remainingQuantity: { gt: 0 } } },
  }, select: { id: true } })
  if (other) throw new ForbiddenError("An outstanding dispatch requires oversight across multiple sites.")
  const prior = await tx.commercialAgentAssignment.findFirst({ where: scope, orderBy: newestAssignment })
  if (prior?.sourceLocationId) assertCommercialAgentSite(siteIds, prior.sourceLocationId)
  if (prior?.locationId) assertCommercialAgentSite(siteIds, prior.locationId)
}

export async function saveAgentAssignment(actor: Actor, input: z.output<typeof commercialAgentAssignmentSchema>, client = db) {
  return client.$transaction(async tx => {
    const sites = await authorize(tx, actor, "updateAgent")
    const scope = { organizationId: actor.orgId, agentId: input.agentId }
    await lockAgent(tx, actor.orgId, input.agentId)
    await assertAgentSites(tx, scope, sites)
    const previous = await tx.commercialAgentAssignment.findFirst({ where: scope, orderBy: newestAssignment })
    const fields = {
      contact: input.contact ?? null, supervisorId: input.supervisorId ?? null,
      sourceLocationId: input.sourceLocationId ?? null, locationId: input.locationId ?? null,
    }
    if (previous && previous.assignedById === actor.userId &&
      (Object.keys(fields) as (keyof typeof fields)[]).every(field => fields[field] === previous[field])) return { id: previous.id }
    if ((previous?.id ?? null) !== input.previousAssignmentId) throw new ConflictError("The agent assignment changed.")
    if (sites && (!fields.sourceLocationId || !fields.locationId)) throw new ForbiddenError("A site manager must assign both sites.")
    for (const field of ["sourceLocationId", "locationId"] as const) {
      const id = fields[field]
      if (!id) continue
      assertCommercialAgentSite(sites, id)
      const site = await tx.location.findFirst({ where: { organizationId: actor.orgId, id,
        ...(field === "sourceLocationId" ? commercialDispatchLocationFilter : { isActive: true, deletedAt: null, posStations: { some: { organizationId: actor.orgId, isActive: true } } }),
      }, select: { id: true } })
      if (!site) throw new BusinessRuleError("Choose an active issue site and an operating sales point.")
    }
    if (fields.supervisorId) {
      const supervisor = await tx.user.findFirst({ where: { id: fields.supervisorId, organizationId: actor.orgId, isActive: true, isLocked: false,
        OR: [{ isVerified: true }, { emailVerified: true }] },
        select: { roles: { where: { organizationId: actor.orgId }, select: { permissions: true } } } })
      const permissions = expandPermissions(supervisor?.roles.flatMap(role => role.permissions) ?? [])
      if (!hasRbacPermission(permissions, "AGENT_TRANSACTIONS_RECONCILE") || !hasRbacPermission(permissions, "COMMERCIAL_AGENTS_READ")) {
        throw new BusinessRuleError("Choose an authorized supervisor in this organization.")
      }
    }
    const blocked = await tx.commercialAgentSettlement.findFirst({ where: { ...scope, ...heldSettlementFilter,
      ...(fields.locationId ? { locationId: { not: fields.locationId } } : {}),
    }, select: { id: true } })
    if (fields.locationId && blocked) throw new ConflictError("Finish the handover at the original sales point before reassignment.")
    return tx.commercialAgentAssignment.create({ data: { ...scope, ...fields, assignedById: actor.userId }, select: { id: true } })
  })
}

// Item locks serialize batch holds with dispatch and approval, including recall after submission.
async function assertNoRecalls(tx: Transaction, organizationId: string, lines: { itemId: string; batchNumber: string | null }[]) {
  const batches = lines.flatMap(line => line.batchNumber ? [{ itemId: line.itemId, batchNumber: line.batchNumber }] : [])
  if (!batches.length) return
  await tx.$queryRaw`SELECT id FROM items WHERE "organizationId" = ${organizationId}
    AND id IN (${Prisma.join(batches.map(b => b.itemId))}) ORDER BY id FOR SHARE`
  if (await tx.commercialAgentRecall.findFirst({ where: { organizationId, OR: batches }, select: { id: true } })) {
    throw new ConflictError("A recalled batch must be held for inspection. It cannot be issued, sold, restocked or carried overnight.")
  }
}

export async function registerAgentRecall(actor: Actor, input: z.output<typeof commercialAgentRecallSchema>, client = db) {
  return client.$transaction(async tx => {
    const sites = await authorize(tx, actor, "review")
    const line = await tx.commercialAgentDispatchLine.findFirst({ where: { id: input.dispatchLineId, organizationId: actor.orgId },
      include: { dispatch: { select: { sourceLocationId: true } } } })
    if (!line?.batchNumber) throw new BusinessRuleError("Choose a recorded manufacturing batch.")
    assertCommercialAgentSite(sites, line.dispatch.sourceLocationId)
    await tx.$queryRaw`SELECT id FROM items WHERE id = ${line.itemId} AND "organizationId" = ${actor.orgId} FOR UPDATE`
    const scope = { organizationId: actor.orgId, itemId: line.itemId, batchNumber: line.batchNumber }
    const prior = await tx.commercialAgentRecall.findUnique({ where: { organizationId_itemId_batchNumber: scope } })
    if (prior) {
      if (prior.reference === input.reference && prior.reason === input.reason && prior.createdById === actor.userId) return { id: prior.id }
      throw new ConflictError("This manufacturing batch already has a recall hold.")
    }
    return tx.commercialAgentRecall.create({ data: {
      ...scope, reference: input.reference, reason: input.reason, createdById: actor.userId,
    }, select: { id: true } })
  })
}
