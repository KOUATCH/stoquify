import "server-only"
import { currentSale, orderedControls } from "./commercial-agent-balances"
import { Prisma, type CommercialAgentShortage } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import type { getCommercialAgentHistoryAccess } from "./commercial-agent-access"
import { settlementInclude, settlementView } from "./commercial-agent-history"
import { effectiveTotals } from "./commercial-agent-revisions"
import { organizationBusinessDate } from "./commercial-agent.service"
import { commercialShortageFilterSchema } from "./commercial-agent.schemas"
import { findMissingReceivableAccounts, findMissingReceiptsForCharges } from "./commercial-agent-shortage-finance"
import type { ShortageDecision, ShortageOperation, ShortagePage } from "./commercial-agent-shortage.contracts"

type Tx = Prisma.TransactionClient
type Access = Awaited<ReturnType<typeof getCommercialAgentHistoryAccess>>
const D = Prisma.Decimal
const pageSize = 15
export const shortageInclude = {
  ...settlementInclude,
  reversals: { where: { status: { in: ["PENDING", "APPROVED"] } }, orderBy: { id: "asc" }, select: { id: true, shortageId: true, reference: true, status: true } },
  shortages: { include: { supplementary: { select: { reference: true } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] },
  salePosting: { select: { id: true, grossAmount: true, taxAmount: true, controls: orderedControls, allocations: { select: { id: true, amount: true }, orderBy: { id: "asc" } } } },
} satisfies Prisma.CommercialAgentSettlementInclude
export type ShortageSource = Prisma.CommercialAgentSettlementGetPayload<{ include: typeof shortageInclude }>

export function canReadCharge(permissions: readonly string[]) {
  return ["accounting.journal.read", "accounting.journal.post", "commercial-agents.finance.reconcile"]
    .some(p => hasRbacPermission(permissions, p))
}
export function canDecide(permissions: readonly string[], operation: string) {
  if (operation === "REPAY") return hasRbacPermission(permissions, "commercial-agents.finance.reconcile")
  if (operation === "CHARGE" || operation === "WRITE_OFF") return hasRbacPermission(permissions, "accounting.journal.post")
  if (operation === "DISPUTE" || operation === "RESUME") return true
  return hasRbacPermission(permissions, "inventory.transfer.approve")
}
export function chargeBalance(charge: CommercialAgentShortage, rows: CommercialAgentShortage[]) {
  if (charge.operation !== "CHARGE" || charge.status !== "APPROVED" || !charge.carryingValue) return null
  return rows.reduce((due, r) => r.status === "APPROVED" && r.chargeId === charge.id ? due.minus(r.amount!) : due, charge.carryingValue)
}

// A sale shortage is already part of the agent receivable. Never add a second debt for the cash count.
export function shortageSnapshot(s: ShortageSource) {
  const retained = s.shortages.filter(d => d.status !== "PENDING")
  const reversed = s.reversals.filter(r => r.status === "APPROVED" && r.shortageId)
  const approved = retained.filter(d => d.status === "APPROVED" && !reversed.some(r => r.shortageId === d.id))
  const disputed = approved.some(d => d.operation === "DISPUTE") &&
    approved.filter(d => d.operation === "DISPUTE").length > approved.filter(d => d.operation === "RESUME").length
  const version = hashBusinessPayload({ source: s.payloadHash, id: s.id, decisions: retained.map(d => d.id),
    ...(reversed.length && { reversals: reversed.map(r => r.id) }),
    corrections: s.changes.map(c => c.id), posting: s.salePosting?.id ?? null, payments: s.salePosting?.allocations.map(a => a.id) ?? [],
    finance: s.salePosting?.controls.filter(c => c.status === "APPROVED").map(c => c.id) ?? [] })
  const open = s.lines.flatMap(l => {
    const remaining = approved.reduce((n, r) => r.dispatchLineId === l.dispatchLineId ? n.minus(r.quantity!) : n, l.missingQuantity)
    if (remaining.lt(0)) throw new ConflictError("Missing quantities require reconciliation.")
    return remaining.gt(0) ? [{ line: l, remaining }] : []
  })
  const cashShort = D.max(0, effectiveTotals(s).salesTotal.minus(s.countedCash))
  const sale = s.salePosting && currentSale(s.salePosting)
  const verified = sale?.verified ?? null
  const outstanding = sale ? sale.grossAmount.minus(sale.verified) : null
  const charges = approved.filter(c => chargeBalance(c, approved)?.gt(0))
  return { approved, disputed, version, open, cashShort, verified, outstanding, charges,
    active: open.length > 0 || charges.length > 0 || (cashShort.gt(0) && (!outstanding || outstanding.gt(0))) }
}

// Select complete settlement ids before paging. A concluded investigation does not erase an unresolved balance.
async function candidates(tx: Tx, access: Access, filter: ReturnType<typeof commercialShortageFilterSchema.parse>) {
  const { organizationId, userId, readAllSettlements, siteIds } = access
  if (siteIds && !siteIds.length) return []
  const search = filter.search ? "%" + filter.search.replace(/[\\%_]/g, "\\$&") + "%" : ""
  return tx.$queryRaw<{ id: string; total: number }[]>`
    SELECT s.id, count(*) OVER()::int AS total
    FROM commercial_agent_settlements s JOIN commercial_agents a ON a.id=s."agentId" AND a."organizationId"=s."organizationId"
    LEFT JOIN commercial_agent_sale_postings p ON p."settlementId"=s.id AND p."organizationId"=s."organizationId"
    JOIN LATERAL (
      SELECT COALESCE(sum(l."missingQuantity"),0) AS missing FROM commercial_agent_settlement_lines l WHERE l."settlementId"=s.id
    ) m ON true
    JOIN LATERAL (
      SELECT count(*) records, bool_or(status='PENDING') pending,
        count(*) FILTER (WHERE operation='DISPUTE' AND status='APPROVED') > count(*) FILTER (WHERE operation='RESUME' AND status='APPROVED') disputed,
        coalesce(sum(quantity) FILTER (WHERE status='APPROVED'),0) processed,
        coalesce(sum("carryingValue") FILTER (WHERE operation='CHARGE' AND status='APPROVED'),0)
          - coalesce(sum(amount) FILTER (WHERE operation='REPAY' AND status='APPROVED'),0) debt
      FROM commercial_agent_shortages r WHERE r."organizationId"=s."organizationId" AND r."settlementId"=s.id
        AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals v WHERE v."shortageId"=r.id AND v.status='APPROVED')
    ) q ON true
    JOIN LATERAL (
      SELECT s."salesTotal"+coalesce(sum("salesDelta"),0)>s."countedCash" AS short
      FROM commercial_agent_changes WHERE "settlementId"=s.id AND operation='CORRECT' AND status='APPROVED'
    ) c ON true
    WHERE s."organizationId"=${organizationId} AND s.status='APPROVED' AND NOT s."isCancelled"
    ${readAllSettlements ? Prisma.empty : Prisma.sql`AND s."submittedById"=${userId}`}
    ${siteIds ? Prisma.sql`AND s."locationId" IN (${Prisma.join(siteIds)}) AND NOT EXISTS (
      SELECT 1 FROM commercial_agent_settlement_lines l JOIN commercial_agent_dispatch_lines d ON l."dispatchLineId"=d.id
      JOIN commercial_agent_dispatches i ON i.id=d."dispatchId" WHERE l."settlementId"=s.id AND i."sourceLocationId" NOT IN (${Prisma.join(siteIds)}))` : Prisma.empty}
    ${search ? Prisma.sql`AND (a.name ILIKE ${search} OR a.code ILIKE ${search} OR s.reference ILIKE ${search}
      OR EXISTS (SELECT 1 FROM commercial_agent_shortages r WHERE r."settlementId"=s.id AND r.reference ILIKE ${search})
      OR EXISTS (SELECT 1 FROM commercial_agent_settlement_lines l JOIN commercial_agent_dispatch_lines d ON d.id=l."dispatchLineId"
        JOIN commercial_agent_dispatches i ON i.id=d."dispatchId" WHERE l."settlementId"=s.id AND
        (i.reference ILIKE ${search} OR d.sku ILIKE ${search} OR d."serialNumber" ILIKE ${search} OR d."batchNumber" ILIKE ${search})))` : Prisma.empty}
    AND ${filter.scope === "PENDING" ? Prisma.sql`q.pending` : filter.scope === "ALL" ? Prisma.sql`(q.records>0 OR m.missing>0 OR c.short)` :
      Prisma.sql`(q.pending OR q.disputed OR q.debt>0 OR m.missing>q.processed OR (c.short AND
        (p.id IS NULL OR COALESCE((SELECT gross FROM commercial_agent_finance_controls f WHERE f."salePostingId"=p.id
          AND f.status='APPROVED' AND f.gross IS NOT NULL ORDER BY f.revision DESC LIMIT 1), p."grossAmount") >
          (SELECT coalesce(sum(d.amount),0) FROM commercial_agent_deposit_allocations d WHERE d."salePostingId"=p.id
            AND NOT EXISTS (SELECT 1 FROM commercial_agent_finance_controls f WHERE f."allocationId"=d.id AND f.status='APPROVED')))))`}
    ORDER BY s."businessDate" DESC, s.id DESC LIMIT ${pageSize} OFFSET ${pageSize * filter.page}`
}

export async function listAgentShortages(access: Access, permissions: readonly string[], raw: unknown, client = db): Promise<ShortagePage> {
  if (!access.readSettlements) throw new ForbiddenError("Settlement access required.")
  const { organizationId, userId, review } = access
  const filter = commercialShortageFilterSchema.parse(raw)
  return client.$transaction(async tx => {
    const ids = await candidates(tx, access, filter)
    if (!ids.length) return { historyScope: hashBusinessPayload(access), rows: [], accounts: [], receipts: [], count: 0, hasMore: false }
    const count = ids[0]?.total ?? 0
    const sources = await tx.commercialAgentSettlement.findMany({ where: { organizationId, id: { in: ids.map(i => i.id) } },
      orderBy: [{ businessDate: "desc" }, { id: "desc" }], include: shortageInclude })
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true, currency: true } })
    const today = organizationBusinessDate(org.timezone)
    const recalls = await tx.commercialAgentRecall.findMany({ where: { organizationId, itemId: { in: [...new Set(sources.flatMap(s => s.lines.map(l => l.dispatchLine.itemId)))] } } })
    const finance = canReadCharge(permissions) && (await evaluateModuleAccessInTx(tx, { organizationId, userId, actorPermissions: [...permissions],
      surfaceType: "action", surface: "commercial-agents.shortages", mode: "enforce", accessIntent: "read", moduleSlug: "accounting" })).allowed
    const intake = hasRbacPermission(permissions, "AGENT_SETTLEMENTS_CREATE") && hasRbacPermission(permissions, "pos.use")
    const accounts = finance ? await findMissingReceivableAccounts(tx, organizationId, org.currency) : []
    const chargeIds: string[] = []
    const rows: ShortagePage["rows"] = []
    for (const s of sources) {
      const { approved, disputed, version, open, cashShort, verified, outstanding, charges, active } = shortageSnapshot(s)
      const openLines = open.map(({ line: { dispatchLine: d, dispatchLineId }, remaining }) => ({
        dispatchLineId, remaining: remaining.toString(), canRelease: (!d.expiryDate || d.expiryDate.toISOString().slice(0, 10) >= today)
          && !recalls.some(r => d.itemId === r.itemId && d.batchNumber === r.batchNumber),
      }))
      const allowed: ShortageOperation[] = []
      const mayRequest = review || (intake && s.submittedById === userId)
      if (mayRequest && !s.reversals.some(r => r.status === "PENDING") && !s.shortages.some(c => c.status === "PENDING")) {
        if (disputed) allowed.push("RESUME")
        else if (active) {
          if (open.length) {
            if (intake) {
              if (openLines.some(l => l.canRelease)) allowed.push("RECOVER", "SALE")
              allowed.push("HOLD")
            }
            allowed.push("WRITE_OFF")
            if (finance && accounts.length) allowed.push("CHARGE")
          }
          if (finance && charges.length) {
            allowed.push("REPAY")
            chargeIds.push(...charges.map(c => c.id))
          }
          allowed.push("DISPUTE")
        }
      }
      const decisions = s.shortages.map((c): ShortageDecision => ({
        reversalReference: s.reversals.find(r => r.shortageId === c.id && r.status === "APPROVED")?.reference,
        id: c.id, operation: c.operation as ShortageOperation, status: c.status as ShortageDecision["status"],
        dispatchLineId: c.dispatchLineId, quantity: c.quantity?.toString() ?? null, reference: c.reference,
        reason: c.reason, evidenceReference: c.evidenceReference, requestedById: c.requestedById, createdAt: c.createdAt.toISOString(),
        reviewedById: c.reviewedById, reviewedAt: c.reviewedAt?.toISOString() ?? null, reviewNote: c.reviewNote, reviewEvidence: c.reviewEvidence,
        canReview: review && c.status === "PENDING" && userId !== s.submittedById && userId !== c.requestedById
          && canDecide(permissions, c.operation) && (finance || !["CHARGE", "REPAY"].includes(c.operation)),
        stockEventId: c.stockEventId, supplementaryReference: c.supplementary?.reference ?? null, posSessionId: c.posSessionId,
        chargeId: c.chargeId, amount: finance || c.operation === "SALE" ? c.amount?.toString() ?? null : null,
        adjustmentId: finance ? c.adjustmentId : null, journalEntryId: finance ? c.journalEntryId : null,
        carryingValue: finance ? c.carryingValue?.toFixed(2) ?? null : null,
        outstanding: finance && approved.includes(c) ? chargeBalance(c, approved)?.toFixed(2) ?? null : null,
        receivableAccountId: finance ? c.receivableAccountId : null, receiptLineId: finance ? c.receiptLineId ?? c.proposedReceiptLineId : null,
      }))
      rows.push({ ...settlementView(s, access), version, openLines, disputed, allowed, decisions, posted: !!s.salePosting,
        cashShort: cashShort.toFixed(2), verified: verified?.toFixed(2) ?? null, outstanding: outstanding?.toFixed(2) ?? null })
    }
    const receipts = (await findMissingReceiptsForCharges(tx, organizationId, chargeIds)).map(m => ({
      chargeId: m.chargeId, receiptLineId: m.id, amount: m.amount, label: m.entryNumber,
    }))
    return { historyScope: hashBusinessPayload(access), count, hasMore: (filter.page + 1) * pageSize < count, rows, accounts, receipts }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 })
}
