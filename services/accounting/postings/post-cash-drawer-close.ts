import "server-only"

import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { auditSensitiveActionDecision, assertSensitiveActionAllowed, evaluateSensitiveAction } from "@/services/controls/sensitive-action.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { posShiftClosedEventV1Schema } from "@/services/leakage/pos-shift-cash-shortage-contracts"
import { validateSource as validatePosShiftClosedSource } from "@/services/leakage/pos-shift-cash-shortage-evaluator"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { recordPostedJournalCloseInvalidationInTx } from "../journal-close-invalidation.service"
import { lockJournalPostingCatalogInTx, lockJournalPostingClosePeriodsInTx } from "../journal-posting-order.service"
import { getOpenPeriodForDate } from "../periods.service"
import { assertEntryAccountsPostable, createLedgerPostingBatch } from "../posting.service"
import { requireActivePostingRule } from "../posting-rules.service"
import { createAccountingSourceLink } from "../source-link.service"
import type { CashDrawerCloseReview, CashDrawerReviewCandidate } from "./cash-drawer-close-posting-contracts"

const sourceType = "CASH_DRAWER_CLOSE" as const
const postingPurpose = "CASH_DRAWER_CLOSE" as const
const closedStates = ["CLOSED", "RECONCILED"] as const
type Tx = Prisma.TransactionClient
type Direction = "SHORTAGE" | "OVERAGE"
type Reviewer = { organizationId: string; actorId: string; actorPermissions: readonly string[] }
type Confirmation = Reviewer & {
  sessionId: string
  reviewDigest: string
  lastAuthAt: Date
  assertCurrentAuthority: () => Promise<readonly string[]>
}

const eventSelect = {
  id: true, organizationId: true, eventType: true, eventSource: true, schemaVersion: true,
  status: true, idempotencyKey: true, payloadHash: true, payload: true, occurredAt: true,
  actorId: true, locationId: true, registerId: true, sourceType: true, sourceId: true,
  documentHash: true, processedAt: true,
} satisfies Prisma.BusinessEventSelect

const closeAudit = z.object({
  after: z.object({
    status: z.literal("CLOSED"), closedAt: z.string(), countedBalance: z.string(), variance: z.string(),
    varianceDirection: z.string(), explanation: z.string().nullable(), cashDrawerId: z.string(),
    closingTransactionId: z.string(), businessEventId: z.string(), evidenceHash: z.string(),
  }),
})

function invalidSource() {
  return new ConflictError("The closed shift's cash count and retained evidence cannot be verified.")
}

async function requireCashReviewModules(tx: Tx, actor: Reviewer, accessIntent: "read" | "write") {
  for (const moduleSlug of ["cash_drawer", "accounting"] as const) {
    const allowed = await evaluateModuleAccessInTx(tx, {
      organizationId: actor.organizationId, userId: actor.actorId, actorPermissions: actor.actorPermissions,
      moduleSlug, surfaceType: "action", surface: "cash-drawer-close-posting",
      accessIntent: moduleSlug === "accounting" ? accessIntent : "read", mode: "enforce",
    })
    if (!allowed.allowed) throw new ForbiddenError("Cash drawer or accounting access is unavailable.")
  }
}

async function readClose(tx: Tx, organizationId: string, sessionId: string) {
  const storedEvent = await tx.businessEvent.findUnique({
    where: {
      organizationId_eventSource_idempotencyKey: {
        organizationId, eventSource: "POS", idempotencyKey: `pos-shift:${sessionId}:closed`,
      },
    },
    select: eventSelect,
  })
  if (!storedEvent) throw new NotFoundError("Verified shift-close evidence is unavailable.")
  const { processedAt, ...stored } = storedEvent
  const parsed = posShiftClosedEventV1Schema.safeParse({ ...stored, occurredAt: stored.occurredAt.toISOString() })
  if (!parsed.success || !processedAt || parsed.data.status !== "APPLIED" || validatePosShiftClosedSource(parsed.data)) {
    throw invalidSource()
  }
  const { payload } = parsed.data
  if (payload.sessionId !== sessionId) throw invalidSource()
  const session = await tx.pOSSession.findFirst({
    where: {
      id: sessionId, organizationId, terminalId: payload.terminalId, locationId: payload.locationId,
      userId: payload.actorId, status: { in: [...closedStates] }, location: { organizationId },
    },
    select: { sessionNumber: true, startTime: true, endTime: true, openingBalance: true, expectedBalance: true,
      closingBalance: true, variance: true, notes: true },
  })
  const counts = await tx.cashDrawerTransaction.findMany({
    where: {
      sessionId, type: "CLOSING_BALANCE",
      cashDrawer: { locationId: payload.locationId, terminalId: payload.terminalId, location: { organizationId } },
    },
    take: 2,
    select: { id: true, cashDrawerId: true, userId: true, amount: true, balanceBefore: true, balanceAfter: true },
  })
  const count = counts[0]
  const audits = await tx.auditLog.findMany({
    where: { organizationId, entityType: "POSSession", entityId: sessionId, action: "POS_SHIFT_CLOSED", userId: payload.actorId },
    select: { changes: true }, take: 2,
  })
  const audit = closeAudit.safeParse(audits[0]?.changes)
  if (!session || counts.length !== 1 || !count || audits.length !== 1 || !audit.success ||
    session.sessionNumber !== payload.sessionNumber || session.startTime.toISOString() !== payload.openedAt ||
    session.endTime?.toISOString() !== payload.closedAt || session.notes !== payload.explanation ||
    !session.openingBalance.eq(payload.openingBalance) || !session.expectedBalance?.eq(payload.expectedBalance) ||
    !session.closingBalance?.eq(payload.countedBalance) || !session.variance?.eq(payload.variance) ||
    count.id !== payload.closingTransactionId || count.cashDrawerId !== payload.cashDrawerId ||
    count.userId !== payload.actorId || !count.amount.eq(payload.countedBalance) ||
    !count.balanceBefore.eq(payload.expectedBalance) || !count.balanceAfter.eq(payload.countedBalance) ||
    audit.data.after.closedAt !== payload.closedAt || audit.data.after.countedBalance !== payload.countedBalance ||
    audit.data.after.variance !== payload.variance || audit.data.after.varianceDirection !== payload.varianceDirection ||
    audit.data.after.explanation !== payload.explanation || audit.data.after.cashDrawerId !== payload.cashDrawerId ||
    audit.data.after.closingTransactionId !== payload.closingTransactionId ||
    audit.data.after.businessEventId !== parsed.data.id || audit.data.after.evidenceHash !== parsed.data.payloadHash) {
    throw invalidSource()
  }
  return parsed.data
}

type CloseSource = Awaited<ReturnType<typeof readClose>>
type RuleLine = Awaited<ReturnType<typeof requireActivePostingRule>>["lines"][number]

export function cashDrawerRuleDirection(condition: Prisma.JsonValue | null): Direction | null {
  if (!condition || typeof condition !== "object" || Array.isArray(condition) || Object.keys(condition).length !== 1) return null
  const direction = condition.drawerVarianceDirection
  return direction === "SHORTAGE" || direction === "OVERAGE" ? direction : null
}

function invalidRule() {
  return new BusinessRuleError("Configure one cash drawer rule with both shortage and overage accounts before posting.")
}

function validRuleLine(line: RuleLine) {
  return Boolean(cashDrawerRuleDirection(line.condition) && line.amountSource === "SOURCE_AMOUNT" &&
    line.multiplier.eq(1) && Boolean(line.accountId) !== Boolean(line.mappingKey))
}

async function readPlan(tx: Tx, reviewer: Reviewer, source: CloseSource) {
  const { organizationId, actorId } = reviewer
  const { payload } = source
  if (actorId === payload.actorId) throw new ForbiddenError("A different authorized reviewer must post this variance.")
  if (payload.varianceDirection === "BALANCED" || payload.explanation === null) throw invalidSource()
  const settings = await tx.organizationAccountingSettings.findUnique({
    where: { organizationId },
    select: { accountingEnabled: true, baseCurrency: true },
  })
  if (!settings?.accountingEnabled || settings.baseCurrency !== payload.currency) {
    throw new BusinessRuleError("The shift currency must match the enabled accounting ledger currency.")
  }
  const entryDate = new Date(payload.closedAt)
  const period = await getOpenPeriodForDate(organizationId, entryDate, tx)
  const journal = await tx.journal.findFirst({
    where: { organizationId, type: "CASH", isDefault: true, isActive: true },
    orderBy: { id: "asc" },
    select: { id: true },
  })
  if (!journal) throw new BusinessRuleError("An active default cash journal is required.")
  const rule = await requireActivePostingRule(organizationId, { sourceType, postingPurpose, effectiveAt: entryDate }, tx)
  if (rule.lines.length !== 4 || !rule.lines.every(validRuleLine)) throw invalidRule()
  const accounts = await tx.chartOfAccount.findMany({
    where: {
      organizationId, isActive: true, deletedAt: null, children: { none: {} },
      OR: rule.lines.map(line => line.accountId ? { id: line.accountId } : { mappingKey: line.mappingKey }),
    },
    select: { id: true, code: true, nameEn: true, nameFr: true, mappingKey: true, type: true, currency: true, isControlAccount: true },
  })
  const resolve = (direction: Direction) => {
    const lines = rule.lines.filter(line => cashDrawerRuleDirection(line.condition) === direction)
    if (lines.length !== 2) throw invalidRule()
    const getAccount = (side: "DEBIT" | "CREDIT") => {
      const line = lines.find(line => line.side === side)
      if (!line) throw invalidRule()
      const found = accounts.filter(account => line.accountId ? account.id === line.accountId : account.mappingKey === line.mappingKey)
      if (found.length !== 1 || !found[0] || (found[0].currency && found[0].currency !== payload.currency)) throw invalidRule()
      return found[0]
    }
    const debit = getAccount("DEBIT")
    const credit = getAccount("CREDIT")
    const shortage = direction === "SHORTAGE"
    const cash = shortage ? credit : debit
    const counterpart = shortage ? debit : credit
    const approvedMappings = shortage ? ["CASH_VARIANCE", "CASH_SHORTAGE_EXPENSE"] : ["CASH_OVERAGE_INCOME"]
    if (cash.id === counterpart.id || cash.mappingKey !== "CASH_ON_HAND" || cash.type !== "ASSET" ||
      counterpart.isControlAccount || (counterpart.mappingKey && !approvedMappings.includes(counterpart.mappingKey)) ||
      counterpart.type !== (shortage ? "EXPENSE" : "REVENUE")) throw invalidRule()
    return { debit, credit }
  }
  const shortage = resolve("SHORTAGE")
  const overage = resolve("OVERAGE")
  const { debit, credit } = payload.varianceDirection === "SHORTAGE" ? shortage : overage
  const amount = new Prisma.Decimal(payload.variance).abs()
  const reviewDigest = hashBusinessPayload({
    organizationId, actorId, sourceId: source.id, sourceHash: source.payloadHash,
    date: payload.closedAt, periodId: period.id, periodVersion: period.controlVersion, journalId: journal.id,
    ruleId: rule.id, debitId: debit.id, creditId: credit.id, amount: amount.toFixed(2),
  })
  return { period, journal, rule, debit, credit, amount, reviewDigest }
}

const retainedEvidence = z.object({
  eventId: z.string(), eventHash: z.string(), reviewDigest: z.string(), reviewerId: z.string(),
  debitAccountId: z.string(), creditAccountId: z.string(),
})

function summary(source: CloseSource) {
  const payload = source.payload
  return { sessionNumber: payload.sessionNumber, closedAt: payload.closedAt, currency: payload.currency,
    counted: payload.countedBalance, expected: payload.expectedBalance, variance: payload.variance }
}

async function readPosted(tx: Tx, source: CloseSource, retry?: Pick<Confirmation, "actorId" | "reviewDigest">) {
  const organizationId = source.organizationId
  const batch = await tx.ledgerPostingBatch.findFirst({
    where: { organizationId, sourceType, sourceId: source.sourceId, postingPurpose, postingCycle: 1 },
  })
  if (!batch) return null
  const evidence = retainedEvidence.safeParse(batch.metadata)
  if (!evidence.success || batch.status !== "POSTED" || !batch.periodId || batch.sourceVersion !== source.schemaVersion || evidence.data.eventId !== source.id ||
      evidence.data.eventHash !== source.payloadHash || (retry && (evidence.data.reviewerId !== retry.actorId ||
      evidence.data.reviewDigest !== retry.reviewDigest))) throw invalidSource()
  const entry = await tx.journalEntry.findFirst({
    where: { organizationId, sourceType, sourceId: source.sourceId, postingPurpose, postingBatchId: batch.id, status: "POSTED",
      postedById: evidence.data.reviewerId, periodId: batch.periodId, currency: source.payload.currency },
    include: { lines: { select: { accountId: true, debit: true, credit: true, locationId: true, currency: true } } },
  })
  if (!entry) throw invalidSource()
  const link = await tx.accountingSourceLink.findFirst({
    where: { organizationId, sourceType, sourceId: source.sourceId, postingBatchId: batch.id, journalEntryId: entry.id },
    select: { id: true },
  })
  const amount = new Prisma.Decimal(source.payload.variance).abs()
  if (!link || amount.eq(0) || entry.lines.length !== 2 ||
    entry.lines.some(line => line.locationId !== source.locationId || line.currency !== source.payload.currency) ||
    !entry.lines.some(line => line.accountId === evidence.data.debitAccountId && line.debit.eq(amount) && line.credit.eq(0)) ||
    !entry.lines.some(line => line.accountId === evidence.data.creditAccountId && line.credit.eq(amount) && line.debit.eq(0))) {
    throw invalidSource()
  }
  return { status: "POSTED", ...summary(source), journalEntryId: entry.id, entryNumber: entry.entryNumber } as const
}

export async function listCashDrawerCloseCandidates(actor: Reviewer): Promise<CashDrawerReviewCandidate[]> {
  return db.$transaction(async tx => {
    await requireCashReviewModules(tx, actor, "read")
    const rows = await tx.pOSSession.findMany({
      where: { organizationId: actor.organizationId, status: { in: [...closedStates] }, endTime: { not: null },
        location: { organizationId: actor.organizationId }, variance: { not: 0 } },
      orderBy: [{ endTime: "desc" }, { id: "desc" }], take: 25,
      select: { id: true, sessionNumber: true, endTime: true },
    })
    return rows.flatMap(row => row.endTime ? [{ sessionId: row.id, sessionNumber: row.sessionNumber, closedAt: row.endTime.toISOString() }] : [])
  })
}

export async function reviewCashDrawerClose(actor: Reviewer, sessionId: string): Promise<CashDrawerCloseReview> {
  return db.$transaction(async tx => {
    await requireCashReviewModules(tx, actor, "read")
    const source = await readClose(tx, actor.organizationId, sessionId)
    const posted = await readPosted(tx, source)
    if (posted) return posted
    const { varianceDirection, explanation } = source.payload
    if (varianceDirection === "BALANCED") return { status: "NOT_REQUIRED", ...summary(source) }
    if (explanation === null) throw invalidSource()
    const plan = await readPlan(tx, actor, source)
    return { status: "REVIEW", ...summary(source), direction: varianceDirection, explanation,
      reviewDigest: plan.reviewDigest, amount: plan.amount.toFixed(2),
      debitAccount: `${plan.debit.code} · ${plan.debit.nameEn}`,
      creditAccount: `${plan.credit.code} · ${plan.credit.nameEn}` }
  })
}

export async function postCashDrawerClose(input: Confirmation): Promise<CashDrawerCloseReview> {
  const { organizationId, actorId, sessionId } = input
  const result = await db.$transaction(async tx => {
    await requireCashReviewModules(tx, input, "write")
    await lockJournalPostingCatalogInTx(tx, organizationId)
    await tx.$queryRaw(Prisma.sql`SELECT id FROM pos_sessions WHERE "organizationId" = ${organizationId} AND id = ${sessionId} FOR UPDATE`)
    const currentPermissions = await input.assertCurrentAuthority()
    await requireCashReviewModules(tx, { ...input, actorPermissions: currentPermissions }, "write")
    const source = await readClose(tx, organizationId, sessionId)
    const decision = evaluateSensitiveAction({
      action: "accounting.journal.post", organizationId, actorId, actorPermissions: currentPermissions,
      lastAuthAt: input.lastAuthAt, resourceType: "CashDrawerClose", resourceId: sessionId,
      subjectActorId: source.payload.actorId,
      amount: new Prisma.Decimal(source.payload.variance).abs(), currency: source.payload.currency,
    })
    await auditSensitiveActionDecision(tx, decision)
    if (!decision.allowed) return { denied: decision } as const
    const posted = await readPosted(tx, source, input)
    if (posted) return { review: posted } as const
    if (source.payload.varianceDirection === "BALANCED") return { review: { status: "NOT_REQUIRED", ...summary(source) } } as const
    const entryDate = new Date(source.payload.closedAt)
    const periodCandidate = await getOpenPeriodForDate(organizationId, entryDate, tx)
    const affectedPeriodIds = await lockJournalPostingClosePeriodsInTx(tx, organizationId, {
      periodId: periodCandidate.id, entryDate, includeLaterPeriods: false,
    })
    const finalPermissions = await input.assertCurrentAuthority()
    await requireCashReviewModules(tx, { ...input, actorPermissions: finalPermissions }, "write")
    const plan = await readPlan(tx, input, source)
    if (plan.period.id !== periodCandidate.id || plan.reviewDigest !== input.reviewDigest) {
      throw new ConflictError("The source or posting configuration changed. Review the variance again.")
    }
    await assertEntryAccountsPostable(organizationId, [plan.debit.id, plan.credit.id], tx)
    const metadata = {
      eventId: source.id, eventHash: source.payloadHash, reviewDigest: plan.reviewDigest, reviewerId: actorId,
      debitAccountId: plan.debit.id, creditAccountId: plan.credit.id, ruleId: plan.rule.id,
      varianceDirection: source.payload.varianceDirection, variance: source.payload.variance,
    }
    const batch = await createLedgerPostingBatch({
      organizationId, periodId: plan.period.id, sourceType, sourceId: sessionId,
      postingPurpose, sourceVersion: source.schemaVersion, metadata,
    }, tx)
    if (batch.status !== "PENDING") throw invalidSource()
    const zero = new Prisma.Decimal(0)
    const { currency } = source.payload
    const line = { organizationId, currency, exchangeRate: new Prisma.Decimal(1), locationId: source.locationId }
    const now = new Date()
    const entry = await tx.journalEntry.create({ data: {
      organizationId, journalId: plan.journal.id, periodId: plan.period.id, postingBatchId: batch.id,
      entryNumber: `CDC-${hashBusinessPayload({ organizationId, sessionId }).slice(0, 24).toUpperCase()}`,
      entryDate, status: "POSTED", currency, memo: "Reviewed cash drawer variance", reference: source.payload.sessionNumber,
      sourceType, sourceId: sessionId, postingPurpose, createdById: source.payload.actorId, postedById: actorId, postedAt: now,
      lines: { create: [
        { ...line, lineNumber: 1, accountId: plan.debit.id, debit: plan.amount, credit: zero, baseDebit: plan.amount, baseCredit: zero },
        { ...line, lineNumber: 2, accountId: plan.credit.id, debit: zero, credit: plan.amount, baseDebit: zero, baseCredit: plan.amount },
      ] },
    } })
    await tx.ledgerPostingBatch.update({ where: { id: batch.id, organizationId }, data: { status: "POSTED", postedAt: now } })
    await createAccountingSourceLink({
      organizationId, postingBatchId: batch.id, journalEntryId: entry.id, sourceType, sourceId: sessionId,
      sourceNumber: source.payload.sessionNumber, sourceDate: entryDate, metadata,
    }, tx, { actorId, audit: true })
    await recordPostedJournalCloseInvalidationInTx(tx, organizationId, {
      journalEntryId: entry.id, periodId: plan.period.id, affectedPeriodIds, entryDate,
    }, { actorId, actorPermissions: finalPermissions })
    return { review: { status: "POSTED", ...summary(source), journalEntryId: entry.id, entryNumber: entry.entryNumber } } as const
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  if ("denied" in result && result.denied) {
    assertSensitiveActionAllowed(result.denied)
    throw new ForbiddenError("Cash drawer variance posting was denied.")
  }
  return result.review
}
