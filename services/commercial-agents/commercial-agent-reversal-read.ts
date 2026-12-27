import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasAllRbacPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import type { getCommercialAgentHistoryAccess } from "./commercial-agent-access"
import { settlementInclude } from "./commercial-agent-history"
import { reversalFilterSchema } from "./commercial-agent.schemas"
import { canReadCharge } from "./commercial-agent-shortage-read"
import type { ReversalPage, ReversalRow, ReversibleOperation } from "./commercial-agent-reversal.contracts"

type Tx = Prisma.TransactionClient
type Access = Awaited<ReturnType<typeof getCommercialAgentHistoryAccess>>
const pageSize = 15
export const reversalInclude = {
  lines: settlementInclude.lines,
  agent: { select: { name: true } }, location: { select: { name: true } },
  changes: { orderBy: { id: "asc" } },
  shortages: { orderBy: { id: "asc" }, include: { supplementary: { select: {
    changes: { where: { status: { in: ["APPROVED", "PENDING"] }, reversals: { none: { status: "APPROVED" } } }, select: { id: true } },
  } } } },
  reversals: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] },
} satisfies Prisma.CommercialAgentSettlementInclude
type Settlement = Prisma.CommercialAgentSettlementGetPayload<{ include: typeof reversalInclude }>
export const isChange = (op: string) => op === "RELEASE" || op === "DISPOSE"
export const financial = (op: string) => ["DISPOSE", "WRITE_OFF", "CHARGE", "REPAY"].includes(op)
export const debt = (op: string) => op === "CHARGE" || op === "REPAY"
export const missingSource = () => new NotFoundError("Approved decision unavailable.")

export function hasReversalAuthority(permissions: readonly string[], op: string) {
  return hasRbacPermission(permissions, "AGENT_TRANSACTIONS_RECONCILE")
    && (op === "REPAY" ? hasRbacPermission(permissions, "commercial-agents.finance.reconcile")
      : hasRbacPermission(permissions, "inventory.transfer.approve"))
    && (!financial(op) || hasAllRbacPermissions(permissions, ["accounting.journal.reverse", "accounting.journal.post"]))
}

// Both listing and approval derive the same proof from retained decisions.
// Exclude the pending request itself so replay never invalidates its own version.
export function reversalState(s: Settlement, sourceId: string, operation: string, pendingId?: string) {
  const change = isChange(operation)
  const source = change ? s.changes.find(c => c.id === sourceId) : s.shortages.find(q => q.id === sourceId)
  if (!source || source.status !== "APPROVED" || !source.reviewedById || source.operation !== operation) throw missingSource()
  const charge = "chargeId" in source && source.chargeId ? s.shortages.find(q => q.id === source.chargeId) : null
  const line = s.lines.find(l => l.dispatchLineId === (charge ?? source).dispatchLineId)
  if (!line) throw missingSource()
  const history = s.reversals.filter(r => change ? r.changeId === sourceId : r.shortageId === sourceId)
  const active = s.shortages.filter(q => q.status === "APPROVED" && !s.reversals.some(r => r.shortageId === q.id && r.status === "APPROVED"))
  const dispute = active.reduce((n, q) => n + (q.operation === "DISPUTE" ? 1 : q.operation === "RESUME" ? -1 : 0), 0)
  let blocked: ReversalRow["blocked"] = null
  if (history.some(r => r.status === "APPROVED")) blocked = "REVERSED"
  else if (s.reversals.some(r => r.status === "PENDING" && r.id !== pendingId)
    || [...s.shortages, ...s.changes].some(c => c.status === "PENDING")) blocked = "PENDING"
  else if (dispute) blocked = "DISPUTED"
  else if (operation === "CHARGE" && active.some(q => q.chargeId === sourceId)) blocked = "REPAYMENTS"
  else if (("supplementary" in source && source.supplementary?.changes.length)
    || (operation === "REPAY" && (!charge || !active.includes(charge)))) blocked = "DEPENDENCY"
  const version = hashBusinessPayload({ id: s.id, receipt: s.payloadHash, sourceId, operation, proof: source.payloadHash,
    changes: s.changes.map(c => c.id), shortages: s.shortages.map(q => q.id),
    reversals: s.reversals.filter(r => r.status !== "PENDING").map(r => r.id) })
  const independent = (userId: string) => ![s.submittedById, source.requestedById, source.reviewedById].includes(userId)
  return { source, charge, line: line.dispatchLine, version, blocked, independent, history }
}

async function pageIds(tx: Tx, access: Access, finance: boolean, filter: ReturnType<typeof reversalFilterSchema.parse>) {
  const { organizationId, siteIds, readAllSettlements, userId } = access
  if (siteIds && !siteIds.length) return []
  const search = filter.search ? "%" + filter.search.replace(/[\\%_]/g, "\\$&") + "%" : ""
  return tx.$queryRaw<{ id: string; operation: ReversibleOperation; settlementId: string; total: number }[]>`
    WITH decisions AS (
      SELECT id, operation, "settlementId", "dispatchLineId", reference, "reviewedAt", true AS disposition
        FROM commercial_agent_changes WHERE "organizationId"=${organizationId} AND status='APPROVED' AND operation IN ('RELEASE','DISPOSE')
      UNION ALL
      SELECT q.id,q.operation,q."settlementId",coalesce(q."dispatchLineId",c."dispatchLineId"),q.reference,q."reviewedAt",false
        FROM commercial_agent_shortages q LEFT JOIN commercial_agent_shortages c ON c.id=q."chargeId" AND c."organizationId"=q."organizationId"
        WHERE q."organizationId"=${organizationId} AND q.status='APPROVED'
          AND (q.operation IN ('RECOVER','HOLD','WRITE_OFF') OR (${finance} AND q.operation IN ('CHARGE','REPAY')))
    )
    SELECT t.id,t.operation,t."settlementId",count(*) OVER()::int AS total
    FROM decisions t JOIN commercial_agent_settlements s ON s.id=t."settlementId"
    JOIN commercial_agents a ON a.id=s."agentId" AND a."organizationId"=s."organizationId"
    JOIN commercial_agent_dispatch_lines d ON d.id=t."dispatchLineId" AND d."organizationId"=s."organizationId"
    JOIN commercial_agent_dispatches i ON i.id=d."dispatchId" AND i."organizationId"=s."organizationId"
    JOIN LATERAL (SELECT bool_or(v.status='PENDING') pending, bool_or(v.status='APPROVED') reversed,
        bool_or(v.reference ILIKE ${search}) matched FROM commercial_agent_reversals v
        WHERE v."settlementId"=s.id AND ((t.disposition AND v."changeId"=t.id) OR (NOT t.disposition AND v."shortageId"=t.id))) h ON true
    WHERE s."organizationId"=${organizationId} AND s.status='APPROVED' AND NOT s."isCancelled"
      ${readAllSettlements ? Prisma.empty : Prisma.sql`AND s."submittedById"=${userId}`}
      ${siteIds ? Prisma.sql`AND s."locationId" IN (${Prisma.join(siteIds)}) AND NOT EXISTS (
        SELECT 1 FROM commercial_agent_settlement_lines l JOIN commercial_agent_dispatch_lines x ON x.id=l."dispatchLineId"
        JOIN commercial_agent_dispatches y ON y.id=x."dispatchId" WHERE l."settlementId"=s.id AND y."sourceLocationId" NOT IN (${Prisma.join(siteIds)}))` : Prisma.empty}
      ${filter.scope === "PENDING" ? Prisma.sql`AND h.pending` : filter.scope === "ACTIVE" ? Prisma.sql`AND h.reversed IS NOT TRUE` : Prisma.empty}
      ${search ? Prisma.sql`AND (h.matched OR t.reference ILIKE ${search} OR s.reference ILIKE ${search} OR a.name ILIKE ${search}
        OR a.code ILIKE ${search} OR d.sku ILIKE ${search} OR i.reference ILIKE ${search} OR d."batchNumber" ILIKE ${search} OR d."serialNumber" ILIKE ${search})` : Prisma.empty}
    ORDER BY h.pending DESC NULLS LAST,t."reviewedAt" DESC,t.id DESC,t.operation LIMIT ${pageSize} OFFSET ${filter.page * pageSize}`
}

export async function listAgentReversals(access: Access, permissions: readonly string[], raw: unknown, client = db): Promise<ReversalPage> {
  if (!access.readSettlements) throw new ForbiddenError("Settlement access required.")
  const filter = reversalFilterSchema.parse(raw)
  const { organizationId, userId, review } = access
  return client.$transaction(async tx => {
    const finance = canReadCharge(permissions) && (await evaluateModuleAccessInTx(tx, { organizationId, userId, actorPermissions: [...permissions],
      surfaceType: "action", surface: "commercial-agents.reversals", mode: "enforce", accessIntent: "read", moduleSlug: "accounting" })).allowed
    const ids = await pageIds(tx, access, finance, filter)
    const count = ids[0]?.total ?? 0
    const settlements = await tx.commercialAgentSettlement.findMany({ where: { organizationId, id: { in: ids.map(i => i.settlementId) } }, include: reversalInclude })
    const sources = ids.map(({ id, operation, settlementId }) => {
      const s = settlements.find(row => row.id === settlementId)!
      return { s, operation, ...reversalState(s, id, operation) }
    })
    const history = sources.flatMap(row => row.history)
    const actors = await tx.user.findMany({ where: { organizationId, id: { in: history.flatMap(r => [r.requestedById, r.reviewedById ?? ""]) } }, select: { id: true, name: true } })
    const name = (id: string) => actors.find(u => u.id === id)?.name || id
    const receipts = finance ? await tx.journalEntryLine.findMany({ where: { organizationId,
      id: { in: sources.flatMap(({ source }) => "receiptLineId" in source && source.receiptLineId ? [source.receiptLineId] : []) } },
      select: { id: true, journalEntryId: true } }) : []
    const entries = finance ? await tx.journalEntry.findMany({ where: { organizationId, id: { in: [
      ...history.map(r => r.journalEntryId ?? ""), ...sources.map(r => r.source.journalEntryId ?? ""), ...receipts.map(r => r.journalEntryId),
    ] } }, select: { id: true, entryNumber: true, createdById: true, postedById: true } }) : []
    const journal = (id?: string | null) => entries.find(e => e.id === id)
    const rows = sources.map(({ s, operation, blocked, source, independent, line, version, history, charge }): ReversalRow => {
      const entry = journal("receiptLineId" in source && source.receiptLineId
        ? receipts.find(l => l.id === source.receiptLineId)?.journalEntryId : source.journalEntryId)
      return {
        sourceId: source.id, operation, version, reference: source.reference, settlementReference: s.reference,
        agentName: s.agent.name, locationName: s.location.name, businessDate: s.businessDate.toISOString().slice(0, 10),
        currency: s.currency, dispatchReference: line.dispatch.reference, sku: line.sku, itemName: line.itemName,
        batchNumber: line.batchNumber, serialNumber: line.serialNumber, expiryDate: line.expiryDate?.toISOString().slice(0, 10) ?? null,
        quantity: source.quantity?.toString() ?? null, unit: source.quantity ? line.unitLabel : null,
        amount: finance ? (operation === "REPAY" && "amount" in source ? source.amount : source.carryingValue)?.toFixed(2) ?? null : null,
        stockEventId: source.stockEventId, journalNumber: entry?.entryNumber ?? null, chargeReference: charge?.reference ?? null,
        sourceEvidence: source.evidenceReference, blocked, canRequest: !blocked && (review || (s.submittedById === userId &&
          hasAllRbacPermissions(permissions, ["AGENT_SETTLEMENTS_CREATE", "pos.use"]))),
        history: history.map(r => ({
          id: r.id, reference: r.reference, status: r.status as "PENDING" | "APPROVED" | "REJECTED",
          requestedBy: name(r.requestedById), createdAt: r.createdAt.toISOString(), reason: r.reason, evidenceReference: r.evidenceReference,
          canReview: review && r.status === "PENDING" && independent(userId) && userId !== r.requestedById &&
            hasReversalAuthority(permissions, operation) && (!financial(operation) || finance)
            && (operation !== "REPAY" || (userId !== entry?.createdById && userId !== entry?.postedById)),
          reviewedBy: r.reviewedById && name(r.reviewedById), reviewedAt: r.reviewedAt?.toISOString() ?? null, reviewNote: r.reviewNote,
          reviewEvidence: r.reviewEvidence, stockEventId: r.stockEventId, journalNumber: journal(r.journalEntryId)?.entryNumber ?? null,
        })),
      }
    })
    return { historyScope: hashBusinessPayload(access), count, hasMore: (filter.page + 1) * pageSize < count, rows }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 })
}
