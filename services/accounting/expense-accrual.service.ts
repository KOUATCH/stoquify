import "server-only"

import { Prisma, type BusinessEvent } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { lockCloseAssessmentPeriodsInTx } from "./close-assessment-order.service"
import { recordPostedJournalCloseInvalidationInTx } from "./journal-close-invalidation.service"
import { getOpenPeriodForDate } from "./periods.service"
import { requireActivePostingRule } from "./posting-rules.service"
import { createLedgerPostingBatch, linkAccountingSource } from "./posting.service"

const purpose = { sourceType: "EXPENSE", postingPurpose: "EXPENSE_APPROVAL" } as const
const draftEvent = "accounting.expense_accrual.submitted"
const approvalEvent = "accounting.expense_accrual.approved"

const documentDigest = z.string().trim().toLowerCase().regex(/^[a-f0-9]{64}$/)
const draftInput = z.object({
  reference: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._/-]{0,79}$/),
  description: z.string().trim().min(1).max(160),
  amount: z.string().trim().regex(/^\d{1,12}(?:[.,]\d{1,2})?$/).refine(value => /[1-9]/.test(value)).transform(value => value.replace(",", ".")),
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
    const date = new Date(value)
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  }),
  evidenceDigest: documentDigest,
  unpaidOperatingExpense: z.literal(true),
}).strict()

const draftPayload = draftInput.extend({ currency: z.string().regex(/^[A-Z]{3}$/), makerId: z.string().min(1) })
const approvalInput = z.object({
  draftId: z.string().trim().min(1).max(80),
  reviewHash: documentDigest,
  planHash: documentDigest,
  verifiedUnpaidAndUnrecorded: z.literal(true),
}).strict()
const approvalProof = approvalInput.extend({
  journalEntryId: z.string().min(1),
  journalEntryNumber: z.string().min(1),
  approverId: z.string().min(1),
  postingPlan: z.record(z.unknown()),
})

type Actor = { organizationId: string; actorId: string }
type Tx = Prisma.TransactionClient

function approvalKey(draftId: string) {
  return `expense-accrual:approve:${draftId}`
}

function readDraft(event: BusinessEvent) {
  const parsed = draftPayload.safeParse(event.payload)
  if (!parsed.success || event.eventSource !== "INTERNAL" || event.eventType !== draftEvent || event.schemaVersion !== 1 ||
      event.sourceType !== purpose.sourceType || event.sourceId !== parsed.data.reference || event.actorId !== parsed.data.makerId ||
      event.status !== "APPLIED" || event.documentHash !== parsed.data.evidenceDigest ||
      event.payloadHash !== hashBusinessPayload(parsed.data)) {
    throw new ConflictError("The expense submission evidence could not be verified.")
  }
  return parsed.data
}

function readApproval(event: BusinessEvent, source: BusinessEvent, draft: z.output<typeof draftPayload>) {
  const parsed = approvalProof.safeParse(event.payload)
  if (!parsed.success || event.eventSource !== "INTERNAL" || event.eventType !== approvalEvent || event.schemaVersion !== 1 ||
      event.sourceType !== purpose.sourceType || event.actorId !== parsed.data.approverId || event.actorId === draft.makerId ||
      !event.postingBatchId || event.status !== "APPLIED" || event.sourceId !== source.id || event.documentHash !== draft.evidenceDigest ||
      parsed.data.draftId !== source.id || parsed.data.reviewHash !== source.payloadHash ||
      parsed.data.planHash !== hashBusinessPayload(parsed.data.postingPlan) ||
      event.payloadHash !== hashBusinessPayload(parsed.data)) {
    throw new ConflictError("The retained expense approval evidence could not be verified.")
  }
  return parsed.data
}

export async function listExpenseAccruals(organizationId: string, after?: string) {
  const [settings, drafts] = await Promise.all([
    db.organizationAccountingSettings.findUnique({ where: { organizationId }, select: { baseCurrency: true } }),
    db.businessEvent.findMany({
      where: { organizationId, sourceType: purpose.sourceType, eventType: draftEvent },
      orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
      take: 31,
      ...(after ? { cursor: { organizationId_id: { organizationId, id: after } }, skip: 1 } : {}),
    }),
  ])
  const rows = drafts.slice(0, 30)
  const approvals = rows.length ? await db.businessEvent.findMany({
    where: { organizationId, sourceType: purpose.sourceType, eventType: approvalEvent, sourceId: { in: rows.map(row => row.id) } },
  }) : []
  const approvalByDraft = new Map(approvals.map(event => [event.sourceId, event]))

  return {
    currency: settings?.baseCurrency ?? null,
    next: drafts.length > 30 ? rows[29]?.id : undefined,
    rows: rows.map(event => {
      const draft = readDraft(event)
      const approval = approvalByDraft.get(event.id)
      const proof = approval ? readApproval(approval, event, draft) : undefined
      return { ...draft, id: event.id, reviewHash: event.payloadHash, approval: proof?.journalEntryNumber ?? null }
    }),
  }
}

export async function submitExpenseAccrual(actor: Actor, input: unknown) {
  const parsed = draftInput.parse(input)
  const draft = { ...parsed, amount: new Prisma.Decimal(parsed.amount).toFixed(2) }
  if (draft.expenseDate > new Date().toISOString().slice(0, 10)) throw new BusinessRuleError("An accrued expense cannot have a future expense date.")
  return db.$transaction(async tx => {
    const idempotencyKey = `expense-accrual:submit:${draft.reference}`
    const prior = await tx.businessEvent.findUnique({
      where: { organizationId_eventSource_idempotencyKey: { organizationId: actor.organizationId, eventSource: "INTERNAL", idempotencyKey } },
    })
    if (prior) {
      const retained = readDraft(prior)
      if (prior.payloadHash !== hashBusinessPayload({ ...draft, currency: retained.currency, makerId: actor.actorId })) {
        throw new ConflictError("This expense reference was already submitted with different evidence.")
      }
      return { id: prior.id }
    }
    await assertModuleNewWorkInTx(tx, { organizationId: actor.organizationId, moduleSlug: "accounting", operation: draftEvent })
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`expense-accrual:${actor.organizationId}`}), hashtext(${draft.evidenceDigest}))::text AS lock`
    const duplicateEvidence = await tx.businessEvent.findFirst({
      where: { organizationId: actor.organizationId, eventType: draftEvent, sourceType: purpose.sourceType, documentHash: draft.evidenceDigest, sourceId: { not: draft.reference } },
      select: { id: true },
    })
    if (duplicateEvidence) throw new ConflictError("This evidence document is already associated with another expense reference.")
    const settings = await tx.organizationAccountingSettings.findUnique({
      where: { organizationId: actor.organizationId }, select: { accountingEnabled: true, baseCurrency: true, roundingScale: true },
    })
    if (!settings?.accountingEnabled) throw new BusinessRuleError("Enable Accounting before submitting expenses.")
    if (new Prisma.Decimal(draft.amount).decimalPlaces() > Math.min(settings.roundingScale, 2)) {
      throw new BusinessRuleError("The expense amount exceeds the configured Accounting precision.")
    }
    const existingExpense = await tx.expense.findFirst({
      where: { organizationId: actor.organizationId, expenseNumber: { equals: draft.reference, mode: "insensitive" } }, select: { id: true },
    })
    if (existingExpense) throw new ConflictError("This reference belongs to an existing expense. Review the existing record before recognizing it.")

    const payload = draftPayload.parse({ ...draft, currency: settings.baseCurrency, makerId: actor.actorId })
    const saved = await recordBusinessEventInTx(tx, {
      organizationId: actor.organizationId, actorId: actor.actorId, eventSource: "INTERNAL", eventType: draftEvent, schemaVersion: 1,
      idempotencyKey, sourceType: purpose.sourceType, sourceId: draft.reference,
      documentHash: draft.evidenceDigest, payload,
    })
    if (saved.created) {
      await markBusinessEventAppliedInTx(tx, actor.organizationId, saved.event.id)
    } else {
      const replay = await tx.businessEvent.findUnique({ where: { organizationId_id: { organizationId: actor.organizationId, id: saved.event.id } } })
      if (!replay || replay.actorId !== actor.actorId) throw new ConflictError("This expense reference was already submitted.")
      readDraft(replay)
    }
    return { id: saved.event.id }
  })
}

async function postingAccounts(tx: Tx, organizationId: string, now: Date) {
  const claim = { ...purpose, effectiveAt: now }
  const initial = await requireActivePostingRule(organizationId, claim, tx)
  await tx.$queryRaw`SELECT id FROM posting_rules WHERE id = ${initial.id} AND "organizationId" = ${organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT id FROM posting_rule_lines WHERE "postingRuleId" = ${initial.id} AND "organizationId" = ${organizationId} ORDER BY id FOR SHARE`
  const rule = await requireActivePostingRule(organizationId, claim, tx)
  if (rule.id !== initial.id) throw new ConflictError("The expense posting rule changed during approval. Review and try again.")

  const debit = rule.lines.find(line => line.side === "DEBIT"), credit = rule.lines.find(line => line.side === "CREDIT")
  const setupError = "Configure the expense approval rule with separate direct expense and accrued liability accounts."
  if (!debit?.accountId || !credit?.accountId || debit.accountId === credit.accountId || rule.lines.length !== 2 ||
      rule.lines.some(line => line.mappingKey !== null || line.amountSource !== "SOURCE_AMOUNT" || !line.multiplier.eq(1) || line.condition !== null)) {
    throw new BusinessRuleError(setupError)
  }
  const accountIds = [debit.accountId, credit.accountId]
  await tx.$queryRaw`SELECT id FROM chart_of_accounts WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(accountIds)}) ORDER BY id FOR SHARE`
  const accounts = await tx.chartOfAccount.findMany({
    where: { organizationId, id: { in: accountIds }, isActive: true, deletedAt: null, isControlAccount: false, children: { none: {} } },
    select: { id: true, code: true, nameEn: true, nameFr: true, type: true, mappingKey: true, updatedAt: true },
  })
  const expense = accounts.find(account => account.id === debit.accountId && account.type === "EXPENSE")
  const liability = accounts.find(account => account.id === credit.accountId && account.type === "LIABILITY" &&
    (account.mappingKey === null || account.mappingKey === "EXPENSE_ACCRUAL"))
  if (!expense || !liability) throw new BusinessRuleError(setupError)
  return {
    rule: { id: rule.id, code: rule.code, updatedAt: rule.updatedAt.toISOString(), effectiveFrom: rule.effectiveFrom?.toISOString() ?? null, effectiveTo: rule.effectiveTo?.toISOString() ?? null },
    debitLine: { id: debit.id, account: { ...expense, updatedAt: expense.updatedAt.toISOString() } },
    creditLine: { id: credit.id, account: { ...liability, updatedAt: liability.updatedAt.toISOString() } },
  }
}

async function loadPostingPlan(tx: Tx, organizationId: string, source: BusinessEvent, draft: z.output<typeof draftPayload>, lockClose: boolean) {
  if (draft.expenseDate > new Date().toISOString().slice(0, 10)) throw new BusinessRuleError("An accrued expense cannot have a future expense date.")
  await tx.$queryRaw`SELECT id FROM organization_accounting_settings WHERE "organizationId" = ${organizationId} FOR SHARE`
  const settings = await tx.organizationAccountingSettings.findUnique({ where: { organizationId }, select: { accountingEnabled: true, setupStatus: true, baseCurrency: true, roundingScale: true } })
  if (!settings?.accountingEnabled || settings.setupStatus !== "READY") throw new BusinessRuleError("Complete Accounting setup before approving and posting expenses.")
  if (settings.baseCurrency !== draft.currency) throw new ConflictError("The accounting base currency changed after submission.")
  if (new Prisma.Decimal(draft.amount).decimalPlaces() > Math.min(settings.roundingScale, 2)) {
    throw new BusinessRuleError("The expense amount exceeds the configured Accounting precision.")
  }

  const entryDate = new Date(draft.expenseDate)
  const period = await getOpenPeriodForDate(organizationId, entryDate, tx)
  if (lockClose) await lockCloseAssessmentPeriodsInTx(tx, organizationId, [period.id])
  const journal = await tx.journal.findFirst({
    where: { organizationId, type: "GENERAL", isActive: true, isDefault: true },
    orderBy: { id: "asc" }, select: { id: true, code: true, nameEn: true, nameFr: true, updatedAt: true },
  })
  if (!journal) throw new BusinessRuleError("An active default general journal is required to post expenses.")
  const [lockedJournal] = await tx.$queryRaw<Array<{ updatedAt: Date }>>`SELECT "updatedAt" FROM journals WHERE id = ${journal.id} AND "organizationId" = ${organizationId} AND "isActive" AND "isDefault" AND type = 'GENERAL' FOR SHARE`
  if (lockedJournal?.updatedAt?.getTime() !== journal.updatedAt.getTime()) throw new ConflictError("The general journal changed during approval. Try again.")
  const accounts = await postingAccounts(tx, organizationId, new Date())
  return {
    sourceHash: source.payloadHash,
    entryDate: draft.expenseDate, amount: draft.amount, currency: draft.currency,
    roundingScale: settings.roundingScale,
    period: { id: period.id, name: period.name, controlVersion: period.controlVersion, startDate: period.startDate.toISOString(), endDate: period.endDate.toISOString() },
    journal: { ...journal, updatedAt: journal.updatedAt.toISOString() }, ...accounts,
  }
}

export async function previewExpenseAccrual(actor: Actor, draftId: string) {
  return db.$transaction(async tx => {
    const source = await tx.businessEvent.findFirst({ where: { id: draftId, organizationId: actor.organizationId, eventType: draftEvent, sourceType: purpose.sourceType } })
    if (!source) throw new NotFoundError("Expense submission not found.")
    const draft = readDraft(source)
    if (draft.makerId === actor.actorId) throw new ForbiddenError("An independent reviewer must approve this expense.")
    const existing = await tx.businessEvent.findUnique({
      where: { organizationId_eventSource_idempotencyKey: { organizationId: actor.organizationId, eventSource: "INTERNAL", idempotencyKey: approvalKey(draftId) } },
    })
    if (existing) throw new ConflictError("This expense has already been approved.")
    const plan = await loadPostingPlan(tx, actor.organizationId, source, draft, false)
    return { ...draft, id: source.id, reviewHash: source.payloadHash, plan, planHash: hashBusinessPayload(plan) }
  })
}

export async function approveExpenseAccrual(actor: Actor, input: unknown, assertCurrentAuthority: () => Promise<void>) {
  const command = approvalInput.parse(input)
  const { organizationId, actorId } = actor
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM business_events WHERE id = ${command.draftId} AND "organizationId" = ${organizationId} FOR UPDATE`
    const source = await tx.businessEvent.findFirst({ where: { id: command.draftId, organizationId, eventType: draftEvent, sourceType: purpose.sourceType } })
    if (!source) throw new NotFoundError("Expense submission not found.")
    const draft = readDraft(source)
    if (source.actorId === actorId) throw new ForbiddenError("An independent reviewer must approve this expense.")
    if (source.payloadHash !== command.reviewHash) throw new ConflictError("The expense evidence changed. Reopen the submission and review again.")

    const idempotencyKey = approvalKey(source.id)
    const existing = await tx.businessEvent.findUnique({
      where: { organizationId_eventSource_idempotencyKey: { organizationId, eventSource: "INTERNAL", idempotencyKey } },
    })
    if (existing) {
      const proof = readApproval(existing, source, draft)
      if (proof.planHash !== command.planHash) throw new ConflictError("The retained expense approval differs from this review.")
      const journal = await tx.journalEntry.findFirst({ where: {
        id: proof.journalEntryId, organizationId, postingBatchId: existing.postingBatchId, ...purpose, sourceId: source.id, status: "POSTED",
        postingBatch: { is: { organizationId, status: "POSTED", ...purpose, sourceId: source.id } },
      }, select: { id: true, entryNumber: true } })
      const link = await tx.accountingSourceLink.findFirst({ where: {
        organizationId, sourceType: purpose.sourceType, sourceId: source.id, postingBatchId: existing.postingBatchId!, journalEntryId: proof.journalEntryId,
      }, select: { id: true } })
      if (!journal || !link || journal.entryNumber !== proof.journalEntryNumber) throw new ConflictError("The retained expense posting requires reconciliation.")
      await assertCurrentAuthority()
      return { journalEntryId: journal.id, journalEntryNumber: journal.entryNumber }
    }

    const plan = await loadPostingPlan(tx, organizationId, source, draft, true)
    if (hashBusinessPayload(plan) !== command.planHash) throw new ConflictError("The posting plan changed. Review the current accounts and period before approving.")
    await assertCurrentAuthority()
    const entitled = await evaluateModuleAccessInTx(tx, {
      organizationId, userId: actorId, moduleSlug: "accounting", surfaceType: "action", surface: approvalEvent, accessIntent: "write", mode: "enforce",
    })
    if (!entitled.allowed) throw new ForbiddenError("Accounting is unavailable for expense approval.")
    const previous = await tx.ledgerPostingBatch.findFirst({ where: { organizationId, ...purpose, sourceId: source.id }, select: { id: true } })
    if (previous) throw new ConflictError("Posting evidence already exists for this expense. Review the existing posting.")

    const entryDate = new Date(plan.entryDate), postedAt = new Date(), amount = new Prisma.Decimal(plan.amount), zero = new Prisma.Decimal(0)
    const metadata = { expenseDraftHash: source.payloadHash, expenseEvidenceDigest: draft.evidenceDigest, expensePostingPlanHash: command.planHash, postingRuleId: plan.rule.id }
    const batch = await createLedgerPostingBatch({ organizationId, ...purpose, sourceId: source.id, periodId: plan.period.id, idempotencyKey, metadata }, tx)
    const entry = await tx.journalEntry.create({
      data: {
        organizationId, ...purpose, sourceId: source.id, journalId: plan.journal.id, periodId: plan.period.id, postingBatchId: batch.id,
        entryNumber: `EXP-${source.id}`, entryDate, status: "POSTED", currency: draft.currency, reference: draft.reference, memo: draft.description,
        createdById: source.actorId, postedById: actorId, postedAt,
        lines: { create: [
          { organizationId, lineNumber: 1, accountId: plan.debitLine.account.id, debit: amount, credit: zero, currency: draft.currency, exchangeRate: 1, baseDebit: amount, baseCredit: zero, metadata },
          { organizationId, lineNumber: 2, accountId: plan.creditLine.account.id, debit: zero, credit: amount, currency: draft.currency, exchangeRate: 1, baseDebit: zero, baseCredit: amount, metadata },
        ] },
      }, select: { id: true, entryNumber: true },
    })
    await tx.ledgerPostingBatch.update({ where: { id: batch.id, organizationId }, data: { postedAt, status: "POSTED" } })
    await linkAccountingSource({ organizationId, sourceType: purpose.sourceType, sourceId: source.id, sourceDate: entryDate, sourceNumber: draft.reference, journalEntryId: entry.id, postingBatchId: batch.id, metadata }, tx)
    const result = { journalEntryId: entry.id, journalEntryNumber: entry.entryNumber }
    const approval = await recordBusinessEventInTx(tx, {
      organizationId, actorId, eventType: approvalEvent, eventSource: "INTERNAL", schemaVersion: 1, idempotencyKey, occurredAt: postedAt,
      sourceType: purpose.sourceType, sourceId: source.id, postingBatchId: batch.id, documentHash: draft.evidenceDigest,
      payload: { ...command, ...result, approverId: actorId, postingPlan: plan },
    })
    if (!approval.created) throw new ConflictError("An expense approval was already recorded. Refresh the record before retrying.")
    await markBusinessEventAppliedInTx(tx, organizationId, approval.event.id)
    await recordPostedJournalCloseInvalidationInTx(tx, organizationId, { journalEntryId: entry.id, periodId: plan.period.id, affectedPeriodIds: [plan.period.id], entryDate }, { actorId })
    return result
  })
}
