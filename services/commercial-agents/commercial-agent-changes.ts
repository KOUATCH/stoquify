import "server-only"
import { Prisma, type CommercialAgentChange } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { postCommercialAgentDisposalJournalInTx } from "@/services/inventory/transfer-loss-accounting.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { assertCommercialAgentAuthorityInTx, assertCommercialAgentSite, type CommercialAgentActor, type getCommercialAgentHistoryAccess } from "./commercial-agent-access"
import { organizationBusinessDate } from "./commercial-agent.service"
import { settlementInclude, settlementView } from "./commercial-agent-history"
import { effectiveSettlement } from "./commercial-agent-revisions"
import { postAgentDispositionStock } from "./commercial-agent-disposition-stock"
import { commercialChangeFilterSchema, commercialChangeReviewSchema, commercialChangeSchema } from "./commercial-agent.schemas"
import type { AgentChange, AgentChangePage, AgentChangeRow, AgentCondition } from "./commercial-agent-changes.contracts"

const D = Prisma.Decimal
const pageSize = 15
type Tx = Prisma.TransactionClient
type Actor = CommercialAgentActor
type Access = Awaited<ReturnType<typeof getCommercialAgentHistoryAccess>>
const include = {
  ...settlementInclude, changes: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] },
  salePosting: { select: { id: true } },
  reversals: { where: { status: { in: ["PENDING", "APPROVED"] } }, select: { id: true, changeId: true, reference: true, status: true }, orderBy: { id: "asc" } },
} satisfies Prisma.CommercialAgentSettlementInclude
type RecordWithChanges = Prisma.CommercialAgentSettlementGetPayload<{ include: typeof include }>
const unavailable = () => new NotFoundError("Approved settlement unavailable.")
const stale = () => new ConflictError("The settlement changed. Reload the original record and review the remaining balance.")
const approvalPermission = (operation: string) => operation === "DISPOSE" ? "accounting.journal.post" :
  operation === "RELEASE" ? "inventory.transfer.approve" : "AGENT_TRANSACTIONS_RECONCILE"

function snapshot(s: RecordWithChanges) {
  const decisions = s.changes.filter(c => c.status !== "PENDING")
  const reversed = s.reversals.filter(r => r.status === "APPROVED" && r.changeId)
  const version = hashBusinessPayload({ id: s.id, receipt: s.payloadHash, decisions: decisions.map(c => c.id),
    ...(reversed.length && { reversals: reversed.map(r => r.id) }) })
  const revised = { ...s, changes: decisions.filter(c => c.status === "APPROVED" && c.operation === "CORRECT") }
  return { version, revised }
}

function reversalLock(s: RecordWithChanges) {
  return s.reversals.some(r => r.status === "PENDING") || !!s.shortageSource?.reversals.length
}

function holds(s: RecordWithChanges, today: string, recalls: Set<string>): AgentChangeRow["holds"] {
  if (s.shortageSource?.reversals.some(r => r.status === "APPROVED")) return []
  return s.lines.flatMap(l => {
    const d = l.dispatchLine
    const values = { DAMAGED: l.damagedQuantity.minus(l.expiredQuantity).minus(l.qualityQuantity).minus(l.awaitingQuantity),
      EXPIRED: l.expiredQuantity, QUALITY: l.qualityQuantity }
    const canRelease = (!d.expiryDate || d.expiryDate.toISOString().slice(0, 10) >= today)
      && !recalls.has(JSON.stringify([d.itemId, d.batchNumber]))
    return (Object.keys(values) as AgentCondition[]).flatMap(condition => {
      const remaining = s.changes.reduce((q, change) => change.status === "APPROVED" && change.dispatchLineId === l.dispatchLineId &&
        change.condition === condition && !s.reversals.some(r => r.changeId === change.id && r.status === "APPROVED") ? q.minus(change.quantity!) : q, values[condition])
      if (remaining.lt(0)) throw stale()
      return remaining.gt(0) ? [{ dispatchLineId: l.dispatchLineId, condition, remaining: remaining.toString(),
        canRelease: canRelease && condition !== "EXPIRED" }] : []
    })
  })
}

function decisionView(c: CommercialAgentChange, independent: boolean, permissions: readonly string[]): AgentChange {
  return {
    id: c.id, operation: c.operation as AgentChange["operation"], reference: c.reference, status: c.status as AgentChange["status"],
    dispatchLineId: c.dispatchLineId, condition: c.condition as AgentCondition | null, quantity: c.quantity?.toString() ?? null,
    previousAmount: c.previousAmount?.toString() ?? null, lineAmount: c.lineAmount?.toString() ?? null,
    previousDeclared: c.previousDeclared?.toString() ?? null, declaredCash: c.declaredCash?.toString() ?? null,
    reason: c.reason, evidenceReference: c.evidenceReference, requestedById: c.requestedById, createdAt: c.createdAt.toISOString(),
    canReview: independent && c.status === "PENDING" && hasRbacPermission(permissions, approvalPermission(c.operation)),
    reviewedById: c.reviewedById, reviewedAt: c.reviewedAt?.toISOString() ?? null, reviewNote: c.reviewNote,
    reviewEvidence: c.reviewEvidence, stockEventId: c.stockEventId,
    journalEntryId: hasRbacPermission(permissions, "accounting.journal.post") ? c.journalEntryId : null,
    ...(hasRbacPermission(permissions, "accounting.journal.post")
      ? { adjustmentId: c.adjustmentId, carryingValue: c.carryingValue?.toFixed(2) ?? null } : {}),
  }
}

async function recallKeys(tx: Tx, organizationId: string, rows: RecordWithChanges[]) {
  const itemIds = [...new Set(rows.flatMap(s => s.lines.map(l => l.dispatchLine.itemId)))]
  const records = await tx.commercialAgentRecall.findMany({ where: { organizationId, itemId: { in: itemIds } } })
  return new Set(records.map(r => JSON.stringify([r.itemId, r.batchNumber])))
}

export async function listAgentChanges(access: Access, permissions: readonly string[], raw: unknown, client = db): Promise<AgentChangePage> {
  if (!access.readSettlements) throw new ForbiddenError("Settlement access is required.")
  const filter = commercialChangeFilterSchema.parse(raw)
  const { organizationId, siteIds, userId, review, readAllSettlements } = access
  const search = filter.search && { contains: filter.search, mode: "insensitive" as const }
  const where: Prisma.CommercialAgentSettlementWhereInput = {
    organizationId, status: "APPROVED", isCancelled: false, submittedById: readAllSettlements ? undefined : userId,
    ...(siteIds && { locationId: { in: siteIds }, lines: { every: { dispatchLine: { dispatch: { sourceLocationId: { in: siteIds } } } } } }),
    ...(filter.pendingOnly && { changes: { some: { status: "PENDING" } } }),
    ...(search && { OR: [{ reference: search }, { agent: { name: search } }, { agent: { code: search } },
      { changes: { some: { reference: search } } }, { lines: { some: { dispatchLine: { OR: [
        { sku: search }, { batchNumber: search }, { serialNumber: search }, { dispatch: { reference: search } },
      ] } } } }] }),
  }
  return client.$transaction(async tx => {
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
    const today = organizationBusinessDate(org.timezone)
    const count = await tx.commercialAgentSettlement.count({ where })
    const records = await tx.commercialAgentSettlement.findMany({ where, include, orderBy: [{ businessDate: "desc" }, { id: "desc" }],
      skip: filter.page * pageSize, take: pageSize })
    const recalls = await recallKeys(tx, organizationId, records)
    const rows = records.map(s => {
      const { version, revised } = snapshot(s)
      const canRequest = !reversalLock(s) && !s.changes.some(c => c.status === "PENDING") && (review || (s.submittedById === userId &&
        hasRbacPermission(permissions, "AGENT_SETTLEMENTS_CREATE") && hasRbacPermission(permissions, "pos.use")))
      return { ...settlementView(revised, access), version, canRequest, canCorrect: canRequest && !s.salePosting,
        hasFinancialLock: !!s.salePosting, holds: holds(s, today, recalls),
        changes: s.changes.map(c => ({ ...decisionView(c, review && s.submittedById !== userId && c.requestedById !== userId, permissions),
          reversalReference: s.reversals.find(r => r.changeId === c.id && r.status === "APPROVED")?.reference })) }
    })
    return { historyScope: hashBusinessPayload(access), rows, count, hasMore: (filter.page + 1) * pageSize < count }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

// Use the same lock order as sale posting, deposit allocation and settlement review.
async function lockSource(tx: Tx, actor: Actor, settlementId: string, review: boolean) {
  const { orgId: organizationId, userId } = actor
  const scope = await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id: settlementId, status: "APPROVED" },
    select: { agentId: true, locationId: true } })
  if (!scope) throw unavailable()
  const sites = await assertCommercialAgentAuthorityInTx(tx, actor, review ? "review" : "requestChange", scope.locationId)
  await tx.$queryRaw`SELECT id FROM commercial_agents WHERE "organizationId"=${organizationId} AND id=${scope.agentId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM commercial_agent_settlements WHERE "organizationId"=${organizationId} AND id=${settlementId} FOR UPDATE`
  const s = await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id: settlementId, ...scope, status: "APPROVED", isCancelled: false }, include })
  if (!s || !s.reviewedById) throw unavailable()
  for (const l of s.lines) assertCommercialAgentSite(sites, l.dispatchLine.dispatch.sourceLocationId)
  const roles = await tx.role.findMany({ where: { organizationId, users: { some: { id: userId } } }, select: { permissions: true } })
  const permissions = expandPermissions(roles.flatMap(r => r.permissions))
  if (!review && s.submittedById !== userId && !hasRbacPermission(permissions, "AGENT_TRANSACTIONS_RECONCILE")) throw unavailable()
  return { s, permissions }
}

async function validateAmount(tx: Tx, source: RecordWithChanges, lineId: string, lineAmount: Prisma.Decimal, declaredCash: Prisma.Decimal) {
  if (source.salePosting) throw new ConflictError("This sale has been posted. Use the coordinated finance review procedure.")
  const s = effectiveSettlement(snapshot(source).revised)
  const line = s.lines.find(l => l.dispatchLineId === lineId)
  if (!line || (line.soldQuantity.isZero() && !lineAmount.isZero())) throw new BusinessRuleError("Only sold goods can have a reported sale amount.")
  const salesDelta = lineAmount.minus(line.lineAmount)
  const declaredDelta = declaredCash.minus(s.declaredCash)
  if (salesDelta.isZero() && declaredDelta.isZero()) throw new BusinessRuleError("Enter a different reported amount or declaration.")
  if (s.salesTotal.plus(salesDelta).gt("999999999999.99")) throw new BusinessRuleError("The corrected settlement exceeds the supported sales total.")
  await getOpenPeriodForDate(s.organizationId, s.businessDate, tx)
  return { previousAmount: line.lineAmount, previousDeclared: s.declaredCash, lineAmount, declaredCash, salesDelta, declaredDelta }
}

export async function requestAgentChange(actor: Actor, raw: unknown, client = db) {
  const input = commercialChangeSchema.parse(raw)
  const { orgId: organizationId, userId: requestedById } = actor
  const { reference, version, settlementId, dispatchLineId, operation, reason, evidenceReference } = input
  const payloadHash = hashBusinessPayload({ ...input, requestedById })
  return client.$transaction(async tx => {
    const { s } = await lockSource(tx, actor, settlementId, false)
    const existing = await tx.commercialAgentChange.findUnique({ where: { organizationId_reference: { organizationId, reference } } })
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new IdempotencyConflictError("That change reference is already in use.")
      return { id: existing.id }
    }
    if (reversalLock(s) || snapshot(s).version !== version || s.changes.some(c => c.status === "PENDING") || !s.lines.some(l => l.dispatchLineId === dispatchLineId)) throw stale()
    const data = { organizationId, settlementId, dispatchLineId, operation, requestedById, reference, version, reason, evidenceReference, payloadHash }
    if (input.operation === "CORRECT") {
      const values = await validateAmount(tx, s, dispatchLineId, new D(input.lineAmount), new D(input.declaredCash))
      return tx.commercialAgentChange.create({ data: { ...data, ...values }, select: { id: true } })
    }
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
    const hold = holds(s, organizationBusinessDate(org.timezone), await recallKeys(tx, organizationId, [s]))
      .find(h => h.dispatchLineId === dispatchLineId && h.condition === input.condition)
    const quantity = new D(input.quantity)
    if (!hold || quantity.gt(hold.remaining)) throw new ConflictError("The requested quantity exceeds the remaining quarantine balance.")
    if (operation === "RELEASE" && !hold.canRelease) throw new BusinessRuleError("Expired or recalled goods cannot be released.")
    if (s.lines.find(l => l.dispatchLineId === dispatchLineId)?.dispatchLine.serialNumber && !quantity.eq(1)) {
      throw new BusinessRuleError("Process a serial number as one whole unit.")
    }
    return tx.commercialAgentChange.create({ data: { ...data, quantity, condition: input.condition }, select: { id: true } })
  }, { timeout: 30000 }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw stale()
    throw error
  })
}

export async function reviewAgentChange(actor: Actor, raw: unknown, client = db) {
  const input = commercialChangeReviewSchema.parse(raw)
  const { orgId: organizationId, userId: actorId } = actor
  return client.$transaction(async tx => {
    const scope = await tx.commercialAgentChange.findFirst({ where: { organizationId, id: input.changeId }, select: { settlementId: true } })
    if (!scope) throw unavailable()
    const { s, permissions } = await lockSource(tx, actor, scope.settlementId, true)
    const c = s.changes.find(change => change.id === input.changeId)
    if (!c) throw unavailable()
    if (actorId === s.submittedById || actorId === c.requestedById) throw new ForbiddenError("A different person must review this request.")
    if (!hasRbacPermission(permissions, approvalPermission(c.operation))) throw new ForbiddenError("Additional inventory or accounting authority is required.")
    const session = await tx.session.findFirst({ where: { id: actor.sessionId, userId: actorId, token: actor.sessionToken }, select: { assuranceVerifiedAt: true } })
    const now = new Date()
    const lastAuthAt = session?.assuranceVerifiedAt
    if (!lastAuthAt || lastAuthAt > now || now.getTime() - lastAuthAt.getTime() > 300000) throw new ForbiddenError("Confirm your identity before reviewing changes.")
    if (c.status !== "PENDING") {
      if (c.reviewedById === actorId && c.reviewNote === input.reason && c.reviewEvidence === input.evidenceReference && c.status === input.decision) return { id: c.id }
      throw new IdempotencyConflictError("The decision for this request has already been retained.")
    }
    if (c.version !== snapshot(s).version || (input.decision === "APPROVED" && reversalLock(s))) throw stale()
    const decision: Prisma.CommercialAgentChangeUncheckedUpdateInput = { status: input.decision, reviewedById: actorId,
      reviewedAt: now, reviewNote: input.reason, reviewEvidence: input.evidenceReference }
    if (input.decision === "APPROVED") {
      if (c.operation === "CORRECT") {
        await validateAmount(tx, s, c.dispatchLineId, c.lineAmount!, c.declaredCash!)
      } else {
        if (c.operation !== "RELEASE" && c.operation !== "DISPOSE") throw stale()
        const access = await evaluateModuleAccessInTx(tx, { organizationId, userId: actorId, actorPermissions: permissions, moduleSlug: "inventory",
          surfaceType: "action", surface: "commercial-agents.disposition", mode: "enforce", accessIntent: "write" })
        if (!access.allowed) throw new ForbiddenError("Inventory write access is required.")
        const stock = await postAgentDispositionStock(tx, { organizationId, actorId, documentId: c.id, settlementId: s.id,
          dispatchLineId: c.dispatchLineId, operation: c.operation, quantity: c.quantity!, occurredAt: now })
        Object.assign(decision, { stockEventId: stock.eventId, carryingValue: stock.carryingValue, sourceTransactionId: stock.sourceTransactionId })
        if (c.operation === "DISPOSE") {
          if (!stock.adjustmentId) throw stale()
          const journal = await postCommercialAgentDisposalJournalInTx(tx, { organizationId, actorId, actorPermissions: permissions,
            lastAuthAt, changeId: c.id, adjustmentId: stock.adjustmentId, sourceTransactionId: stock.sourceTransactionId, now })
          decision.adjustmentId = stock.adjustmentId
          decision.journalEntryId = journal.journalEntryId
        }
      }
    }
    return tx.commercialAgentChange.update({ where: { id: c.id, organizationId, status: "PENDING" }, data: decision, select: { id: true } })
  }, { timeout: 30000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
