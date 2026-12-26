import "server-only"

import { Prisma, type CommercialAgentCase } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import {
  assertCommercialAgentAuthorityInTx, assertCommercialAgentSettlementSite, assertCommercialAgentSite,
  type CommercialAgentActor, type getCommercialAgentHistoryAccess,
} from "./commercial-agent-access"
import { agentCaseReviewSchema, agentCaseSchema, type AgentCaseInput, type AgentCaseReview, type AgentExceptionFilter } from "./commercial-agent-exceptions.schemas"
import { reportableCases, reviewableIssues, type AgentException, type AgentExceptionPage, type AgentIssueType } from "./commercial-agent-exceptions.contracts"
import { dispositionTotal, heldSettlementFilter, organizationBusinessDate } from "./commercial-agent.service"
import { corrections, effectiveSettlement, effectiveTotals } from "./commercial-agent-revisions"

type Tx = Prisma.TransactionClient
type Access = Awaited<ReturnType<typeof getCommercialAgentHistoryAccess>>
type Candidate = { source: "settlement" | "dispatch" | "case"; id: string; category: AgentIssueType; total: number }
const pageSize = 20
const day = 86400000
const date = (d: Date) => d.toISOString().slice(0, 10)
const D = Prisma.Decimal
const caseTypes = [...reportableCases, "FINANCE_REVIEW"]
const unavailable = () => new NotFoundError("Commercial agent exception unavailable.")
const monetaryIssue = (category: string) => ["PRICE", "CASH_OVER", "CASH_SHORT", "CASH_SPLIT"].includes(category)

// Shared by the list and the locked review path. Never infer eligibility from a client category.
// CASH_SPLIT explains a declaration gap. Only CASH_SHORT or CASH_OVER carries a net cash amount.
function settlementIssues(organizationId: string, timezone: string, scope: Prisma.Sql) {
  return Prisma.sql`
    SELECT 'settlement' AS source, s.id, c.category, s."agentId", s."locationId", s."businessDate",
      CASE WHEN c.category='MISSING' THEN NULL ELSE r."resolvedAt" END AS "resolvedAt"
    FROM commercial_agent_settlements s
    JOIN LATERAL (
      SELECT bool_or(l."missingQuantity" > coalesce((SELECT sum(q.quantity) FROM commercial_agent_shortages q
        WHERE q."organizationId"=s."organizationId" AND q."settlementId"=s.id AND q."dispatchLineId"=l."dispatchLineId"
          AND q.status='APPROVED' AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals v
            WHERE v."shortageId"=q.id AND v.status='APPROVED')),0)) missing, bool_or(l."damagedQuantity" > x.removed) held,
        sum(x.corrections) AS revision, s."salesTotal"+sum(x.sales) AS sales, s."declaredCash"+sum(x.declared) AS declared,
        bool_or(l."damagedQuantity" > l."expiredQuantity"+l."qualityQuantity"+l."awaitingQuantity") damaged,
        bool_or(l."expiredQuantity" > 0) expired, bool_or(l."qualityQuantity" > 0) quality,
        bool_or(l."awaitingQuantity" > 0) awaiting,
        bool_or(l."soldQuantity" > 0 AND (l."lineAmount"+x.sales = 0 OR l."lineAmount"+x.sales <> round(l."soldQuantity"*d."unitPrice",2))) price,
        bool_or(i."businessDate" < s."businessDate" AND (
          SELECT count(*) FROM commercial_agent_carryover_lines cl
          JOIN commercial_agent_carryovers h ON h.id=cl."carryoverId" AND h."organizationId"=cl."organizationId"
          WHERE cl."dispatchLineId"=d.id AND cl."organizationId"=s."organizationId" AND h."agentId"=s."agentId"
            AND h."businessDate" >= i."businessDate" AND h."businessDate" < s."businessDate"
        ) < s."businessDate" - i."businessDate") delayed
      FROM commercial_agent_settlement_lines l
      JOIN commercial_agent_dispatch_lines d ON d.id=l."dispatchLineId" AND d."organizationId"=l."organizationId"
      JOIN commercial_agent_dispatches i ON i.id=d."dispatchId" AND i."organizationId"=d."organizationId" AND i."agentId"=s."agentId"
      JOIN LATERAL (
        SELECT coalesce(sum(ch.quantity),0) removed, count(*) FILTER (WHERE ch.operation='CORRECT') corrections,
          coalesce(sum(ch."salesDelta"),0) sales, coalesce(sum(ch."declaredDelta"),0) declared
        FROM commercial_agent_changes ch WHERE ch."organizationId"=l."organizationId" AND ch."settlementId"=l."settlementId"
          AND ch."dispatchLineId"=l."dispatchLineId" AND ch.status='APPROVED'
          AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals v WHERE v."changeId"=ch.id AND v.status='APPROVED')
      ) x ON true
      WHERE l."organizationId"=s."organizationId" AND l."settlementId"=s.id
    ) a ON true
    CROSS JOIN LATERAL (VALUES
      ('REJECTED', s.status='REJECTED' AND NOT s."isCancelled" AND NOT EXISTS (
        SELECT 1 FROM commercial_agent_settlements n WHERE n."organizationId"=s."organizationId" AND n."replacesId"=s.id)),
      ('MISSING', a.missing), ('DAMAGED', a.damaged), ('EXPIRED', a.expired), ('QUALITY',a.quality),
      ('AWAITING_INSPECTION',a.awaiting), ('QUARANTINE',a.held), ('PRICE',a.price),
      ('CASH_SHORT',s."countedCash" < a.sales), ('CASH_OVER',s."countedCash" > a.sales),
      ('CASH_SPLIT',a.declared <> a.sales OR a.declared <> s."countedCash"),
      ('MISSING_RECEIPT', s."countedCash" > 0 AND s."cashReceiptReference" IS NULL),
      ('LATE', NOT EXISTS(SELECT 1 FROM commercial_agent_shortages q WHERE q."supplementaryId"=s.id AND q.status='APPROVED')
        AND (a.delayed OR (s."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timezone})::date > s."businessDate"))
    ) c(category, applies)
    LEFT JOIN commercial_agent_cases r ON r."organizationId"=s."organizationId" AND r."settlementId"=s.id AND r.category=c.category
      AND r.revision=(CASE WHEN c.category IN ('PRICE','CASH_OVER','CASH_SHORT','CASH_SPLIT') THEN a.revision ELSE 0 END)
    WHERE s."organizationId"=${organizationId} AND c.applies
      AND NOT EXISTS (SELECT 1 FROM commercial_agent_shortages q JOIN commercial_agent_reversals v ON v."shortageId"=q.id
        WHERE q."supplementaryId"=s.id AND v.status='APPROVED')
      AND (s.status='APPROVED' OR c.category='REJECTED' OR (c.category='AWAITING_INSPECTION' AND s.status='SUBMITTED')) ${scope}
  `
}

// Apply to the full candidate set so hidden issues cannot affect counts or pagination.
function issueSiteScope(organizationId: string, siteIds: string[] | null) {
  if (!siteIds) return Prisma.empty
  return Prisma.sql`AND issues."locationId" IN (${Prisma.join(siteIds)})
    AND NOT EXISTS (
      SELECT 1 FROM commercial_agent_cases c JOIN commercial_agent_dispatches d
        ON d.id=c."dispatchId" AND d."organizationId"=c."organizationId"
      WHERE issues.source='case' AND c."organizationId"=${organizationId} AND c.id=issues.id
        AND d."sourceLocationId" NOT IN (${Prisma.join(siteIds)})
    )
    AND NOT EXISTS (
      SELECT 1 FROM commercial_agent_settlement_lines l
      JOIN commercial_agent_dispatch_lines p ON p.id=l."dispatchLineId" AND p."organizationId"=l."organizationId"
      JOIN commercial_agent_dispatches d ON d.id=p."dispatchId" AND d."organizationId"=p."organizationId"
      WHERE l."organizationId"=${organizationId} AND d."sourceLocationId" NOT IN (${Prisma.join(siteIds)})
        AND l."settlementId"=CASE issues.source WHEN 'settlement' THEN issues.id WHEN 'case' THEN
          (SELECT c."settlementId" FROM commercial_agent_cases c WHERE c."organizationId"=${organizationId} AND c.id=issues.id) END
    )`
}

// Count open categories, not documents. A decision on one category leaves the others open.
export async function countRegisterIssues(tx: Tx, organizationId: string, businessDate: Date, siteIds: string[] | null, agentIds: string[]) {
  if (!agentIds.length || siteIds?.length === 0) return new Map<string, number>()
  const { timezone } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
  // Business dates are calendar labels. Comparing them to instants can shift the day in a non-UTC database.
  const scope = Prisma.sql`AND (s."businessDate"=${date(businessDate)}::date OR (s.status<>'APPROVED' AND s."businessDate"<${date(businessDate)}::date))`
  const rows = await tx.$queryRaw<{ agentId: string; count: number }[]>`
    WITH issues AS (
      ${settlementIssues(organizationId, timezone, scope)}
      UNION ALL
      SELECT 'case', c.id, c.category, c."agentId", c."locationId", c."businessDate", c."resolvedAt"
      FROM commercial_agent_cases c WHERE c."organizationId"=${organizationId} AND c.category IN (${Prisma.join(caseTypes)})
        AND c."businessDate"<=${date(businessDate)}::date
    )
    SELECT "agentId", count(*)::int AS count FROM issues
    WHERE "resolvedAt" IS NULL AND "agentId" IN (${Prisma.join(agentIds)})
      ${issueSiteScope(organizationId, siteIds)}
    GROUP BY "agentId"`
  return new Map(rows.map(row => [row.agentId, row.count]))
}

// Pending and rejected quantities belong to a specific intake. They must not also appear as a no-show.
function overdueIssues(organizationId: string, today: Date) {
  const yesterday = new Date(today.getTime() - day)
  return Prisma.sql`
    SELECT 'dispatch' AS source, d.id,
      CASE WHEN EXISTS (
        SELECT 1 FROM commercial_agent_dispatch_lines p
        JOIN commercial_agent_settlement_lines l ON l."dispatchLineId"=p.id AND l."organizationId"=p."organizationId"
        WHERE p."dispatchId"=d.id AND p."organizationId"=d."organizationId"
      ) THEN 'UNAPPROVED_CARRY' ELSE 'UNRETURNED' END AS category,
      d."agentId", d."sourceLocationId" AS "locationId", d."businessDate", NULL::timestamp AS "resolvedAt"
    FROM commercial_agent_dispatches d
    WHERE d."organizationId"=${organizationId} AND d."businessDate" < ${date(today)}::date
    AND NOT EXISTS (SELECT 1 FROM commercial_agent_carryovers h WHERE h."organizationId"=d."organizationId"
      AND h."agentId"=d."agentId" AND h."businessDate" IN (${date(today)}::date,${date(yesterday)}::date))
    AND EXISTS (
      SELECT 1 FROM commercial_agent_dispatch_lines p WHERE p."dispatchId"=d.id AND p."organizationId"=d."organizationId"
      AND p."remainingQuantity" > 0 AND p."remainingQuantity" > COALESCE((
        SELECT SUM(l."soldQuantity"+l."saleableQuantity"+l."damagedQuantity"+l."missingQuantity")
        FROM commercial_agent_settlement_lines l JOIN commercial_agent_settlements s
          ON s.id=l."settlementId" AND s."organizationId"=l."organizationId"
        WHERE l."dispatchLineId"=p.id AND l."organizationId"=p."organizationId"
          AND (s.status='SUBMITTED' OR (s.status='REJECTED' AND NOT s."isCancelled" AND NOT EXISTS (
            SELECT 1 FROM commercial_agent_settlements n WHERE n."organizationId"=s."organizationId" AND n."replacesId"=s.id)))
      ),0)
    )`
}

function resolution(row?: CommercialAgentCase) {
  return row?.resolvedAt && row.resolvedById && row.resolutionNote && row.resolutionEvidenceReference
    ? { reviewer: row.resolvedById, at: row.resolvedAt.toISOString(), note: row.resolutionNote, evidenceReference: row.resolutionEvidenceReference }
    : undefined
}

function issueAmount(category: string, s: { countedCash: Prisma.Decimal; salesTotal: Prisma.Decimal; referenceTotal: Prisma.Decimal }) {
  if (category === "CASH_SHORT" || category === "CASH_OVER") return s.countedCash.minus(s.salesTotal).abs()
  if (category === "PRICE") return s.salesTotal.minus(s.referenceTotal).abs()
  if (category === "MISSING_RECEIPT") return s.countedCash
  return null
}

const settlementInclude = {
  cases: true,
  shortages: { where: { status: "APPROVED", reversals: { none: { status: "APPROVED" } } }, select: { dispatchLineId: true, quantity: true } },
  changes: { where: { status: "APPROVED", reversals: { none: { status: "APPROVED" } } } },
  lines: { include: { dispatchLine: { include: { dispatch: { select: { reference: true } } } } } },
} satisfies Prisma.CommercialAgentSettlementInclude

type Settlement = Prisma.CommercialAgentSettlementGetPayload<{ include: typeof settlementInclude }>

function affectedLines(s: Settlement, category: AgentIssueType): AgentException["lines"] {
  return s.lines.flatMap(line => {
    const d = line.dispatchLine
    const variance = line.lineAmount.minus(line.soldQuantity.times(d.unitPrice).toDecimalPlaces(2))
    let value: Prisma.Decimal
    switch (category) {
      case "MISSING": value = s.shortages.reduce((q, r) =>
        r.dispatchLineId === line.dispatchLineId ? q.minus(r.quantity ?? 0) : q, line.missingQuantity); break
      case "DAMAGED": value = line.damagedQuantity.minus(line.expiredQuantity).minus(line.qualityQuantity).minus(line.awaitingQuantity); break
      case "EXPIRED": value = line.expiredQuantity; break
      case "QUALITY": value = line.qualityQuantity; break
      case "AWAITING_INSPECTION": value = line.awaitingQuantity; break
      case "QUARANTINE": value = s.changes.reduce((q, c) =>
        c.dispatchLineId === line.dispatchLineId ? q.minus(c.quantity ?? 0) : q, line.damagedQuantity); break
      case "PRICE": value = variance.isZero() && !line.lineAmount.isZero() ? new D(0) : line.soldQuantity; break
      case "LATE":
      case "REJECTED": value = dispositionTotal(line); break
      default: return []
    }
    return value.gt(0) ? [{ reference: d.dispatch.reference, sku: d.sku, quantity: value.toString(), unitLabel: d.unitLabel,
      batchNumber: d.batchNumber, serialNumber: d.serialNumber, expiryDate: d.expiryDate && date(d.expiryDate),
      variance: category === "PRICE" ? variance.toFixed(2) : undefined }] : []
  })
}

export async function listAgentExceptions(access: Access, filter: AgentExceptionFilter, client = db): Promise<AgentExceptionPage> {
  if (!access.readSettlements) throw new ForbiddenError("Settlement access is required.")
  const { organizationId, userId, siteIds, readAllSettlements } = access
  if (filter.locationId) assertCommercialAgentSite(siteIds, filter.locationId)
  const historyScope = hashBusinessPayload(access)
  return client.$transaction(async tx => {
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
    const today = new Date(organizationBusinessDate(org.timezone))
    const derived = readAllSettlements ? Prisma.sql`
      ${settlementIssues(organizationId, org.timezone, Prisma.empty)}
      UNION ALL ${overdueIssues(organizationId, today)} UNION ALL` : Prisma.empty
    if (siteIds?.length === 0) return { rows: [], hasMore: false, count: 0, historyScope }
    const candidates = await tx.$queryRaw<Candidate[]>(Prisma.sql`
      WITH issues AS (
        ${derived}
        SELECT 'case' AS source, c.id, c.category, c."agentId", c."locationId", c."businessDate", c."resolvedAt"
        FROM commercial_agent_cases c WHERE c."organizationId"=${organizationId} AND c.category IN (${Prisma.join(caseTypes)})
          ${readAllSettlements ? Prisma.empty : Prisma.sql`AND c."openedById"=${userId}`}
      )
      SELECT source, id, category, count(*) OVER()::int AS total FROM issues
      WHERE true
        ${issueSiteScope(organizationId, siteIds)}
        ${filter.agentId ? Prisma.sql`AND "agentId"=${filter.agentId}` : Prisma.empty}
        ${filter.locationId ? Prisma.sql`AND "locationId"=${filter.locationId}` : Prisma.empty}
        ${filter.category ? Prisma.sql`AND category=${filter.category}` : Prisma.empty}
        ${filter.businessDate ? Prisma.sql`AND "businessDate"=${filter.businessDate}::date` : Prisma.empty}
        ${filter.status === "ALL" ? Prisma.empty : filter.status === "RESOLVED"
          ? Prisma.sql`AND "resolvedAt" IS NOT NULL` : Prisma.sql`AND "resolvedAt" IS NULL`}
      ORDER BY "resolvedAt" NULLS FIRST, "businessDate", id, category
      LIMIT ${pageSize} OFFSET ${filter.page * pageSize}
    `)
    const ids = (kind: Candidate["source"]) => candidates.filter(c => c.source === kind).map(c => c.id)
    const settlements = await tx.commercialAgentSettlement.findMany({ where: { organizationId, id: { in: ids("settlement") } }, include: settlementInclude })
    const incidents = await tx.commercialAgentCase.findMany({ where: { organizationId, id: { in: ids("case") } }, include: {
      dispatch: { select: { reference: true, lines: { select: { itemId: true, sku: true, unitLabel: true } } } },
      settlement: { select: { reference: true, salePosting: { select: { id: true } } } },
    } })
    const dispatches = await tx.commercialAgentDispatch.findMany({ where: { organizationId, id: { in: ids("dispatch") } }, include: {
      lines: { where: { remainingQuantity: { gt: 0 } }, include: { settlementLines: { where: { settlement: heldSettlementFilter } } } },
    } })
    const agentIds = [...settlements, ...incidents, ...dispatches].map(record => record.agentId)
    const assignments = !readAllSettlements ? [] : await tx.commercialAgentAssignment.findMany({ where: { organizationId, agentId: { in: agentIds }, effectiveAt: { lte: new Date() } },
      orderBy: [{ effectiveAt: "desc" }, { id: "desc" }], distinct: ["agentId"], select: { agentId: true, supervisorId: true } })
    const supervisors = new Map(assignments.map(a => [a.agentId, a.supervisorId]))
    const timing = (row: { businessDate: Date; createdAt: Date }) => ({
      businessDate: date(row.businessDate), createdAt: row.createdAt.toISOString(),
      age: Math.max(0, Math.floor((today.getTime() - row.businessDate.getTime()) / day)),
    })
    const rows = candidates.map(({ source, id, category }): AgentException => {
      const reference = `AUTO:${id}:${category}`
      if (source === "dispatch") {
        const d = dispatches.find(row => row.id === id)!
        return { ...timing(d), reference, category, agentId: d.agentId, locationId: d.sourceLocationId,
          sourceReference: d.reference, owner: supervisors.get(d.agentId) ?? d.actorId, openedById: d.actorId,
          explanation: d.notes, evidenceReference: d.acknowledgement, canResolve: false,
          lines: d.lines.flatMap(line => {
            const remaining = line.settlementLines.reduce((q, entry) => q.minus(dispositionTotal(entry)), line.remainingQuantity)
            return remaining.gt(0) ? [{ reference: d.reference, sku: line.sku, unitLabel: line.unitLabel, quantity: String(remaining),
              batchNumber: line.batchNumber, serialNumber: line.serialNumber, expiryDate: line.expiryDate && date(line.expiryDate) }] : []
          }),
        }
      }
      if (source === "case") {
        const c = incidents.find(row => row.id === id)!
        const sourceReference = c.settlement?.reference ?? c.dispatch!.reference
        const product = c.dispatch?.lines.find(line => line.itemId === c.itemId)
        return { ...timing(c), category, reference: c.reference, caseId: id, agentId: c.agentId, locationId: c.locationId, sourceReference,
          owner: supervisors.get(c.agentId) ?? c.openedById, openedById: c.openedById, explanation: c.description, evidenceReference: c.evidenceReference,
          amount: c.amount?.toFixed(2), currency: c.currency ?? undefined, resolution: resolution(c), financeReview: Boolean(c.settlement?.salePosting),
          lines: c.quantity ? [{ reference: sourceReference, sku: product?.sku ?? "—", unitLabel: product?.unitLabel ?? "", quantity: String(c.quantity), batchNumber: c.batchNumber }] : [],
          canResolve: access.review && c.openedById !== userId && !c.resolvedAt,
        }
      }
      const s = effectiveSettlement(settlements.find(row => row.id === id)!)
      const revision = monetaryIssue(category) ? s.changes.filter(c => c.operation === "CORRECT").length : 0
      const decision = category === "MISSING" ? undefined : s.cases.find(row => row.category === category && row.revision === revision)
      return { ...timing(s), reference: revision ? reference + "-" + revision : reference, revision, category, agentId: s.agentId, locationId: s.locationId, settlementId: s.id,
        sourceReference: s.reference, owner: s.reviewedById ?? supervisors.get(s.agentId) ?? s.submittedById, openedById: s.submittedById,
        explanation: s.exceptionNote, reviewNote: s.reviewNote, evidenceReference: s.evidenceReference ?? s.cashReceiptReference,
        amount: issueAmount(category, s)?.toFixed(2), currency: s.currency, resolution: resolution(decision),
        cash: category.startsWith("CASH_") ? { sales: String(s.salesTotal), declared: String(s.declaredCash), counted: String(s.countedCash) } : undefined,
        canResolve: category !== "MISSING" && access.review && s.status === "APPROVED" && !decision && s.submittedById !== userId && reviewableIssues.some(name => name === category),
        lines: affectedLines(s, category),
      }
    })
    const count = candidates[0]?.total ?? 0
    return { rows, count, hasMore: (filter.page + 1) * pageSize < count, historyScope }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000 })
}

async function lockAgent(tx: Tx, organizationId: string, agentId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commercial_agents
    WHERE "organizationId"=${organizationId} AND id=${agentId} FOR UPDATE`
  if (!rows.length) throw unavailable()
}

function sameDecimal(a: Prisma.Decimal | null, b?: string) {
  return a ? b !== undefined && a.eq(b) : b === undefined
}

function replayIncident(c: CommercialAgentCase, actor: CommercialAgentActor, input: AgentCaseInput) {
  if (c.agentId !== input.agentId || c.openedById !== actor.userId || c.posSessionId !== input.posSessionId
    || (c.category === "FINANCE_REVIEW" ? "CORRECTION_REQUEST" : c.category) !== input.category
    || c.dispatchId !== (input.dispatchId ?? null) || c.settlementId !== (input.settlementId ?? null)
    || c.itemId !== (input.itemId ?? null) || c.batchNumber !== (input.batchNumber ?? null)
    || date(c.businessDate) !== input.businessDate || c.description !== input.description || c.evidenceReference !== input.evidenceReference
    || !sameDecimal(c.quantity, input.quantity) || !sameDecimal(c.amount, input.amount)) {
    throw new IdempotencyConflictError("The incident reference is already in use.")
  }
  return { id: c.id }
}

async function assertCaseSource(
  tx: Tx, organizationId: string, siteIds: string[] | null, source: { settlementId: string | null; dispatchId: string | null },
) {
  if (!siteIds) return
  if (source.settlementId) return assertCommercialAgentSettlementSite(tx, organizationId, siteIds, source.settlementId)
  if (!source.dispatchId) throw unavailable()
  const dispatch = await tx.commercialAgentDispatch.findFirst({
    where: { organizationId, id: source.dispatchId }, select: { sourceLocationId: true },
  })
  if (!dispatch) throw unavailable()
  assertCommercialAgentSite(siteIds, dispatch.sourceLocationId)
}

export async function openAgentCase(actor: CommercialAgentActor, raw: AgentCaseInput, client = db) {
  const input = agentCaseSchema.parse(raw)
  const { orgId: organizationId, userId } = actor
  const { reference, agentId, posSessionId, dispatchId, settlementId, description, evidenceReference, quantity, amount, itemId, batchNumber } = input
  const businessDate = new Date(input.businessDate)
  return client.$transaction(async tx => {
    await lockAgent(tx, organizationId, agentId)
    const session = await tx.pOSSession.findFirst({ where: { organizationId, userId, id: posSessionId }, select: { locationId: true } })
    if (!session) throw new ForbiddenError("Use your sales-point shift.")
    const { locationId } = session
    const sites = await assertCommercialAgentAuthorityInTx(tx, actor, "intake", locationId)
    const previous = await tx.commercialAgentCase.findUnique({ where: { organizationId_reference: { organizationId, reference } } })
    if (previous) {
      assertCommercialAgentSite(sites, previous.locationId)
      await assertCaseSource(tx, organizationId, sites, previous)
      return replayIncident(previous, actor, input)
    }
    const active = await tx.$queryRaw<{ id: string }[]>`SELECT s.id FROM pos_sessions s
      JOIN pos_terminals p ON p.id=s."terminalId" AND p."currentSessionId"=s.id
      JOIN locations l ON l.id=s."locationId" AND p."locationId"=l.id
      WHERE s.id=${posSessionId} AND s.status='ACTIVE' AND s."userId"=${userId} AND s."locationId"=${locationId}
        AND s."organizationId"=${organizationId} AND l."organizationId"=${organizationId} AND p."organizationId"=${organizationId}
        AND p."isActive" AND l."isActive" AND l."deletedAt" IS NULL FOR SHARE OF s,p,l`
    if (!active.length) throw new ConflictError("Open your active sales-point shift before reporting this incident.")
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true, currency: true } })
    if (input.businessDate > organizationBusinessDate(org.timezone)) throw new BusinessRuleError("Choose a valid business date.")
    const assigned = await tx.commercialAgentAssignment.findFirst({ where: { organizationId, agentId, effectiveAt: { lte: new Date() } },
      orderBy: [{ effectiveAt: "desc" }, { id: "desc" }], select: { locationId: true } })
    if (assigned?.locationId && assigned.locationId !== locationId) throw new ForbiddenError("Use the agent’s assigned receiving site.")
    let category: string = input.category
    if (settlementId) {
      await assertCommercialAgentSettlementSite(tx, organizationId, sites, settlementId)
      const source = await tx.commercialAgentSettlement.findFirst({ where: {
        id: settlementId, organizationId, agentId, locationId, status: "APPROVED", submittedById: userId, businessDate: { lte: businessDate },
      }, select: { salePosting: { select: { id: true } } } })
      if (!source) throw unavailable()
      if (source.salePosting) category = "FINANCE_REVIEW"
      if (await tx.commercialAgentCase.findFirst({ where: { organizationId, settlementId, category: { in: ["FINANCE_REVIEW", "CORRECTION_REQUEST"] } } })) {
        throw new ConflictError("A correction request already exists for this settlement.")
      }
    } else {
      const source = await tx.commercialAgentDispatch.findFirst({ where: { organizationId, agentId, id: dispatchId, businessDate: { lte: businessDate } },
        select: { sourceLocationId: true, lines: { select: { itemId: true, batchNumber: true, serialNumber: true, remainingQuantity: true } } } })
      if (!source) throw unavailable()
      assertCommercialAgentSite(sites, source.sourceLocationId)
      const matches = source.lines.filter(line => (!itemId || line.itemId === itemId) && (!batchNumber || line.batchNumber === batchNumber))
      if (!matches.length) throw unavailable()
      if (quantity && matches.some(line => line.serialNumber) && !new D(quantity).isInteger()) {
        throw new BusinessRuleError("Report whole quantities for serialized products.")
      }
      if (category === "LOSS" && matches.reduce((q, line) => q.plus(line.remainingQuantity), new D(0)).lt(quantity!)) {
        throw new BusinessRuleError("The loss report exceeds the outstanding dispatch quantity.")
      }
    }
    return tx.commercialAgentCase.create({ data: {
      organizationId, agentId, locationId, posSessionId, dispatchId, settlementId, reference, category, businessDate, description,
      evidenceReference, openedById: userId, quantity, amount, itemId, batchNumber, currency: amount ? org.currency : null,
    }, select: { id: true } })
  }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ConflictError("This report reference is already in use.")
    throw error
  })
}

// Resolution is documentation only. Stock release, financial correction and write-off have no path through this service.
export async function reviewAgentCase(actor: CommercialAgentActor, raw: AgentCaseReview, client = db) {
  const input = agentCaseReviewSchema.parse(raw)
  if ("settlementId" in input && input.category === "MISSING") {
    throw new ConflictError("Use Missing stock and cash shortages to account for these goods.")
  }
  const { orgId: organizationId, userId } = actor
  return client.$transaction(async tx => {
    const incident = "caseId" in input
      ? await tx.commercialAgentCase.findFirst({ where: { organizationId, id: input.caseId, category: { in: caseTypes } },
        select: { agentId: true, locationId: true, settlementId: true, dispatchId: true } }) : null
    const source = "settlementId" in input
      ? await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id: input.settlementId }, select: { agentId: true, locationId: true } })
      : incident
    if (!source) throw unavailable()
    await lockAgent(tx, organizationId, source.agentId)
    const sites = await assertCommercialAgentAuthorityInTx(tx, actor, "review", source.locationId)
    if ("settlementId" in input) await assertCommercialAgentSettlementSite(tx, organizationId, sites, input.settlementId)
    else if (incident) await assertCaseSource(tx, organizationId, sites, incident)
    const where = { organizationId, agentId: source.agentId, locationId: source.locationId }
    const revision = "settlementId" in input && monetaryIssue(input.category)
      ? await tx.commercialAgentChange.count({ where: { organizationId, settlementId: input.settlementId, ...corrections.where } }) : 0
    if ("settlementId" in input && (input.revision ?? 0) !== revision) throw new ConflictError("Reload this revised settlement before reviewing the discrepancy.")
    const retainedCase = await tx.commercialAgentCase.findFirst({
      where: { ...where, revision, ...("caseId" in input ? { id: input.caseId } : { settlementId: input.settlementId, category: input.category }) },
      include: { settlement: { select: { salePosting: { select: { id: true } } } } },
    })
    const evidence = { resolvedById: userId, resolvedAt: new Date(), resolutionNote: input.reason, resolutionEvidenceReference: input.evidenceReference }
    if (retainedCase?.resolvedAt) {
      if (retainedCase.resolvedById === userId && retainedCase.resolutionNote === input.reason && retainedCase.resolutionEvidenceReference === input.evidenceReference) {
        return { id: retainedCase.id }
      }
      throw new ConflictError("This exception has a retained decision.")
    }
    if ("caseId" in input) {
      if (!retainedCase) throw unavailable()
      if (retainedCase.openedById === userId) throw new ForbiddenError("Another reviewer must confirm this report.")
      if (retainedCase.settlement?.salePosting && !input.financeReview) throw new ConflictError("Document the coordinated financial review first.")
      return tx.commercialAgentCase.update({ where: { ...where, id: retainedCase.id, resolvedAt: null }, data: evidence, select: { id: true } })
    }
    const original = await tx.commercialAgentSettlement.findFirst({ where: { ...where, id: input.settlementId, status: "APPROVED" }, include: { changes: corrections } })
    const s = original && effectiveTotals(original)
    if (!s) throw unavailable()
    if (s.submittedById === userId) throw new ForbiddenError("Another reviewer must confirm this discrepancy.")
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
    const eligible = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      ${settlementIssues(organizationId, org.timezone, Prisma.sql`AND s.id=${input.settlementId} AND c.category=${input.category}`)}
    `)
    if (!eligible.length) throw new ConflictError("This exception does not apply to the approved settlement.")
    const amount = issueAmount(input.category, s)
    return tx.commercialAgentCase.create({ data: {
      ...where, settlementId: s.id, posSessionId: s.posSessionId, category: input.category, businessDate: s.businessDate,
      revision, reference: `AUTO:${s.id}:${input.category}${revision ? "-" + revision : ""}`, description: s.exceptionNote ?? s.reference,
      evidenceReference: s.evidenceReference ?? s.cashReceiptReference ?? s.reference, openedById: s.submittedById,
      amount, currency: amount ? s.currency : null, ...evidence,
    }, select: { id: true } })
  })
}
