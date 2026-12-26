import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ConflictError, ForbiddenError, IdempotencyConflictError } from "@/services/_shared/action-errors"
import { enforceSensitiveAction } from "@/services/controls/sensitive-action.service"
import { lockJournalPostingCatalogInTx } from "@/services/accounting/journal-posting-order.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { assertCommercialAgentAuthorityInTx, assertCommercialAgentSite, type CommercialAgentActor } from "./commercial-agent-access"
import { reversalRequestSchema, reversalReviewSchema } from "./commercial-agent.schemas"
import { canReadCharge } from "./commercial-agent-shortage-read"
import { debt, financial, hasReversalAuthority, isChange, missingSource, reversalInclude, reversalState } from "./commercial-agent-reversal-read"
import { reverseAgentStockInTx } from "./commercial-agent-reversal-stock"
import { reverseAgentJournalInTx } from "./commercial-agent-control-journal"

export { listAgentReversals } from "./commercial-agent-reversal-read"
type Tx = Prisma.TransactionClient
type Actor = CommercialAgentActor
const denied = () => new ForbiddenError("Independent stock and accounting reversal authority is required.")
const stale = () => new ConflictError("The decision or its dependencies changed. Reload the reversal queue.")

async function lockSource(tx: Tx, actor: Actor, sourceId: string, operation: string, pendingId?: string) {
  const { orgId: organizationId, userId, sessionId, sessionToken } = actor
  const where = { id: sourceId, organizationId, operation, status: "APPROVED" }
  const select = { settlement: { select: { id: true, locationId: true, agentId: true } } }
  const found = isChange(operation) ? await tx.commercialAgentChange.findFirst({ where, select })
    : await tx.commercialAgentShortage.findFirst({ where, select })
  if (!found) throw missingSource()
  const { id, locationId, agentId } = found.settlement
  const sites = await assertCommercialAgentAuthorityInTx(tx, actor, pendingId ? "review" : "requestChange", locationId)
  // All source decisions, including supplemental holds, share the same agent lock.
  await tx.$queryRaw`SELECT id FROM commercial_agents WHERE "organizationId"=${organizationId} AND id=${agentId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM commercial_agent_settlements WHERE "organizationId"=${organizationId} AND id=${id} FOR UPDATE`
  if (pendingId) await tx.$queryRaw`SELECT id FROM commercial_agent_reversals WHERE "organizationId"=${organizationId} AND id=${pendingId} FOR UPDATE`
  const s = await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id, agentId, locationId, status: "APPROVED", isCancelled: false }, include: reversalInclude })
  if (!s?.reviewedById) throw missingSource()
  for (const l of s.lines) assertCommercialAgentSite(sites, l.dispatchLine.dispatch.sourceLocationId)
  const roles = await tx.role.findMany({ where: { organizationId, users: { some: { id: userId } } }, select: { permissions: true } })
  const permissions = expandPermissions(roles.flatMap(r => r.permissions))
  if (s.submittedById !== userId && !hasRbacPermission(permissions, "AGENT_TRANSACTIONS_RECONCILE")) throw missingSource()
  if (pendingId && !hasReversalAuthority(permissions, operation)) throw denied()
  const moduleAllowed = async (moduleSlug: "accounting" | "inventory") => (await evaluateModuleAccessInTx(tx, {
    organizationId, userId, actorPermissions: permissions, moduleSlug, surfaceType: "action",
    surface: "commercial-agents.reversals", mode: "enforce", accessIntent: pendingId ? "write" : "read",
  })).allowed
  if (operation !== "REPAY" && !await moduleAllowed("inventory")) throw denied()
  if ((debt(operation) || (pendingId && financial(operation))) && (!canReadCharge(permissions) || !await moduleAllowed("accounting"))) throw denied()
  const now = new Date()
  const session = await tx.session.findFirst({ where: { id: sessionId, userId, token: sessionToken, expiresAt: { gt: now } },
    select: { assuranceVerifiedAt: true } })
  const lastAuth = session?.assuranceVerifiedAt
  if (!lastAuth || lastAuth > now || now.getTime() - lastAuth.getTime() > 300000) throw new ForbiddenError("Confirm your identity before reversing a decision.")
  return { s, now, permissions, lastAuth, ...reversalState(s, sourceId, operation, pendingId) }
}

function checkVersion(state: Awaited<ReturnType<typeof lockSource>>, version: string) {
  if (state.blocked === "REPAYMENTS") throw new ConflictError("Reverse the applied repayments before reversing this charge.")
  if (state.blocked === "DEPENDENCY") throw new ConflictError("Resolve dependent stock decisions before reversing this handover.")
  if (state.blocked || state.version !== version) throw stale()
}

export async function requestAgentReversal(actor: Actor, raw: unknown, client = db) {
  const input = reversalRequestSchema.parse(raw)
  const { orgId: organizationId, userId: requestedById } = actor
  const { sourceId, operation, reference, version, reason, evidenceReference } = input
  const payloadHash = hashBusinessPayload({ ...input, requestedById })
  return client.$transaction(async tx => {
    const state = await lockSource(tx, actor, sourceId, operation)
    const existing = await tx.commercialAgentReversal.findUnique({ where: { organizationId_reference: { organizationId, reference } } })
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new IdempotencyConflictError("This reversal reference is already in use.")
      return { id: existing.id }
    }
    checkVersion(state, version)
    return tx.commercialAgentReversal.create({ data: {
      organizationId, settlementId: state.s.id, operation, requestedById, reference, version, payloadHash, reason, evidenceReference,
      ...(isChange(operation) ? { changeId: sourceId } : { shortageId: sourceId }),
    }, select: { id: true } })
  }, { timeout: 45000 }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw stale()
    throw error
  })
}

export async function reviewAgentReversal(actor: Actor, raw: unknown, client = db) {
  const { reversalId, decision: status, reason: reviewNote, evidenceReference: reviewEvidence } = reversalReviewSchema.parse(raw)
  const { orgId: organizationId, userId: actorId } = actor
  return client.$transaction(async tx => {
    const scope = await tx.commercialAgentReversal.findFirst({ where: { organizationId, id: reversalId },
      select: { operation: true, changeId: true, shortageId: true } })
    if (!scope) throw missingSource()
    const { operation, changeId, shortageId } = scope
    const state = await lockSource(tx, actor, changeId ?? shortageId!, operation, reversalId)
    const r = state.history.find(row => row.id === reversalId)
    if (!r || r.operation !== operation) throw missingSource()
    if (actorId === r.requestedById || !state.independent(actorId)) throw denied()
    if (r.status !== "PENDING") {
      if (r.status === status && r.reviewedById === actorId && r.reviewNote === reviewNote && r.reviewEvidence === reviewEvidence) return { id: r.id }
      throw new IdempotencyConflictError("This reversal already has a retained decision.")
    }
    const { s, now } = state
    const { reference, settlementId } = r
    let stockEventId: string | null = null
    let journalEntryId: string | null = null
    let postingBatchId: string | null = null
    if (status === "APPROVED") {
      checkVersion(state, r.version)
      const input = { ...scope, organizationId, agentId: s.agentId, actorId, reversalId, settlementId, now, reference, reason: reviewNote }
      if (financial(operation)) {
        await lockJournalPostingCatalogInTx(tx, organizationId)
        await enforceSensitiveAction(tx, {
          action: "accounting.journal.reverse", actorId, organizationId, actorPermissions: state.permissions, lastAuthAt: state.lastAuth,
          resourceType: "CommercialAgentReversal", resourceId: reversalId, subjectActorId: r.requestedById,
          amount: operation === "REPAY" && "amount" in state.source ? state.source.amount : state.source.carryingValue,
          currency: s.currency, metadata: { operation, settlementId, reasonProvided: true },
        })
      }
      if (operation !== "REPAY") stockEventId = (await reverseAgentStockInTx(tx, input)).stockEventId
      if (financial(operation)) journalEntryId = (await reverseAgentJournalInTx(tx, input)).journalEntryId
      if (journalEntryId) {
        const journal = await tx.journalEntry.findFirst({ where: { organizationId, id: journalEntryId, status: "POSTED" }, select: { postingBatchId: true } })
        if (!journal?.postingBatchId) throw stale()
        postingBatchId = journal.postingBatchId
        if (stockEventId) {
          const linked = await tx.$executeRaw`UPDATE business_events SET "postingBatchId"=${postingBatchId},
            metadata=coalesce(metadata,'{}'::jsonb)||'{"ledgerStatus":"POSTED"}'::jsonb, "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
            WHERE id=${stockEventId} AND "organizationId"=${organizationId} AND "sourceId"=${reversalId}
              AND "postingBatchId" IS NULL AND status='APPLIED'`
          if (linked !== 1) throw stale()
        }
      }
    }
    await tx.ledgerAuditEvent.create({ data: { organizationId, actorId, resourceType: "CommercialAgentReversal", resourceId: reversalId,
      action: "AGENT_REVERSAL_" + status, journalEntryId, postingBatchId,
      metadata: { ...scope, settlementId, agentId: s.agentId, reference, stockEventId, originalStockEventId: state.source.stockEventId,
        originalReference: state.source.reference, requestedById: r.requestedById, version: r.version } } })
    return tx.commercialAgentReversal.update({ where: { organizationId, id: reversalId, status: "PENDING" },
      data: { status, reviewedById: actorId, reviewedAt: now, reviewNote, reviewEvidence, stockEventId, journalEntryId }, select: { id: true } })
  }, { timeout: 45000 })
}
