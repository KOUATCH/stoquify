import "server-only"

import { Prisma, type ChartOfAccount } from "@prisma/client"
import { BusinessRuleError, ConflictError, IdempotencyConflictError } from "@/services/_shared/action-errors"
import { assertBalancedJournalEntry } from "@/services/accounting/invariants"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { lockJournalPostingCatalogInTx, lockJournalPostingClosePeriodsInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { assertEntryAccountsPostable, createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { currentPosting, nativeAmounts } from "./commercial-agent-deposit"
import { agentAccountingDate, agentTimezone, receiptDateValid } from "./commercial-agent-calendar"
import { commercialAgentDepositReference } from "./commercial-agent-finance.contracts"
import { isCommercialAgentSaleAccount } from "./commercial-agent-posting"
import { readReversalJournal, type ReversalJournalInput } from "./commercial-agent-reversal-journal"

type Tx = Prisma.TransactionClient
type Line = { accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal; locationId: string | null }
type Input = {
  organizationId: string
  actorId: string
  agentId?: string
  controlId: string
  reference: string
  currency: string
  now: Date
  leg: string
  lines?: Line[]
  reverseJournalId?: string
}
const sourceType = "COMMERCIAL_AGENT_CONTROL"
const inconsistent = () => new ConflictError("The original commercial agent journal or its source evidence has changed.")
function asObject(value: Prisma.JsonValue): Prisma.JsonObject {
  if (value && typeof value === "object" && !Array.isArray(value)) return value
  throw inconsistent()
}
function lineHash(lines: Line[]) {
  return hashBusinessPayload(lines.map(l => [l.accountId, l.locationId, l.debit.toFixed(2), l.credit.toFixed(2)]))
}

const settlement = { select: { organizationId: true, agentId: true, locationId: true, id: true, cashReceiptReference: true } }
const originalInclude = {
  journal: true, postingBatch: true, reversedByEntries: { select: { id: true } },
  sourceLinks: { select: { organizationId: true, postingBatchId: true, sourceType: true, sourceId: true,
    sourceNumber: true, sourceDate: true, metadata: true } },
  commercialAgentSale: { include: { settlement } },
  commercialAgentDeposit: { include: { salePosting: { include: { settlement } } } },
  lines: { orderBy: { lineNumber: "asc" }, include: {
    account: { select: { organizationId: true, mappingKey: true, type: true, normalBalance: true } },
    commercialAgentDepositProof: { select: { id: true } }, commercialAgentRepaymentProof: { select: { id: true } },
  } },
} satisfies Prisma.JournalEntryInclude
export type Original = Prisma.JournalEntryGetPayload<{ include: typeof originalInclude }>
const isSaleCorrection = (operation: string) => operation === "CORRECT_SALE" || operation === "REVERSE_SALE"

function verifyOriginalSale(entry: Original, input: Input) {
  const sale = entry.commercialAgentSale
  if (!sale || sale.organizationId !== input.organizationId || sale.currency !== input.currency ||
      sale.settlementId !== entry.sourceId || sale.postingBatchId !== entry.postingBatchId ||
      sale.settlement.organizationId !== input.organizationId || (input.agentId && sale.settlement.agentId !== input.agentId) ||
      entry.postingPurpose !== "SALES_INVOICE") throw inconsistent()
  const { payloadHash, ...approval } = asObject(entry.postingBatch!.metadata)
  if (payloadHash !== sale.payloadHash || hashBusinessPayload(approval) !== sale.payloadHash ||
      approval.settlementId !== entry.sourceId || approval.agentId !== sale.settlement.agentId ||
      approval.currency !== sale.currency || approval.entryDate !== entry.entryDate.toISOString()) throw inconsistent()
  const accounts = asObject(approval.accounts ?? null)
  const expected = [
    { accountId: accounts.agentReceivableAccountId, amount: sale.grossAmount, side: "debit" },
    { accountId: accounts.salesRevenueAccountId, amount: sale.netAmount, side: "credit" },
    { accountId: accounts.outputTaxAccountId, amount: sale.taxAmount, side: "credit" },
    { accountId: accounts.costOfGoodsSoldAccountId, amount: sale.costAmount, side: "debit" },
    { accountId: accounts.inventoryAssetAccountId, amount: sale.costAmount, side: "credit" },
  ] as const
  const nonZero = expected.filter(row => row.amount.gt(0))
  if (entry.lines.length !== nonZero.length || nonZero.some((row, i) => entry.lines[i].accountId !== row.accountId ||
      entry.lines[i].locationId !== sale.settlement.locationId || !entry.lines[i][row.side].eq(row.amount))) throw inconsistent()
}

function verifyOriginalDeposit(entry: Original, input: Input) {
  const allocation = entry.commercialAgentDeposit
  const sale = allocation?.salePosting
  const [debit, credit] = entry.lines
  if (!allocation || !sale || allocation.organizationId !== input.organizationId || allocation.currency !== input.currency ||
      allocation.id !== entry.sourceId || allocation.postingBatchId !== entry.postingBatchId ||
      sale.organizationId !== input.organizationId || sale.settlement.organizationId !== input.organizationId ||
      (input.agentId && sale.settlement.agentId !== input.agentId) || entry.postingPurpose !== "PAYMENT_RECEIPT" ||
      entry.lines.length !== 2 || debit.accountId !== sale.depositClearingAccountId || credit.accountId !== sale.agentReceivableAccountId ||
      !debit.debit.eq(allocation.amount) || !credit.credit.eq(allocation.amount) ||
      entry.lines.some(l => l.locationId !== sale.settlement.locationId)) throw inconsistent()
}

// Only a receipt whose entire credit is already bound to agent evidence can be compensated here.
async function verifyOriginalReceipt(tx: Tx, entry: Original, input: Input, allocationId: string, salePostingId: string) {
  const { organizationId, agentId } = input
  const credit = entry.lines.find(l => l.credit.gt(0))
  const debit = entry.lines.find(l => l.debit.gt(0))
  const cashKey = entry.journal.type === "BANK" ? "BANK" : entry.journal.type === "CASH" ? "CASH_ON_HAND" : null
  if (!cashKey || entry.sourceId !== entry.id || entry.postingPurpose !== "MANUAL_JOURNAL" || entry.lines.length !== 2 ||
      !credit || !debit || debit.account.mappingKey !== cashKey || (debit.locationId && debit.locationId !== credit.locationId)) throw inconsistent()
  const allocation = await tx.commercialAgentDepositAllocation.findUnique({
    where: { organizationId, evidenceJournalLineId: credit.id, id: allocationId, salePostingId },
    include: { salePosting: { include: { settlement } } },
  })
  const sale = allocation?.salePosting
  if (!allocation || !sale || !credit.credit.eq(allocation.amount) || credit.accountId !== sale.depositClearingAccountId ||
      allocation.currency !== entry.currency || sale.organizationId !== organizationId || sale.settlement.organizationId !== organizationId ||
      (agentId && sale.settlement.agentId !== agentId) || credit.locationId !== sale.settlement.locationId ||
      entry.reference?.trim().toUpperCase() !== commercialAgentDepositReference(sale.settlement)) throw inconsistent()
}

// Re-read under the same journal lock as native manual reversal. A financial
// compensation links both postings and leaves the original period untouched.
async function lockOriginal(tx: Tx, { organizationId, currency, now }: Pick<Input, "organizationId" | "currency" | "now">, id: string) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT j.id FROM journal_entries j JOIN ledger_posting_batches b ON b.id=j."postingBatchId"
    JOIN journals book ON book.id=j."journalId" AND book."organizationId"=j."organizationId"
    WHERE j."organizationId"=${organizationId} AND b."organizationId"=${organizationId} AND j.id=${id}
    FOR UPDATE OF j FOR SHARE OF b,book`
  if (locked.length !== 1) throw inconsistent()
  await tx.$queryRaw`SELECT l.id FROM journal_entry_lines l JOIN chart_of_accounts a ON a.id=l."accountId"
    WHERE l."organizationId"=${organizationId} AND l."journalEntryId"=${id} ORDER BY a.id,l.id FOR SHARE OF l,a`
  await tx.$queryRaw`SELECT id FROM accounting_source_links WHERE "organizationId"=${organizationId}
    AND "journalEntryId"=${id} ORDER BY id FOR SHARE`
  const entry = await tx.journalEntry.findUnique({ where: { organizationId, id }, include: originalInclude })
  const batch = entry?.postingBatch
  if (!entry || !batch || !currentPosting(entry, batch) || entry.reversedByEntries.length ||
      !batch.postedAt || batch.postedAt > now || entry.postedAt! > now ||
      !receiptDateValid(entry.entryDate, now, await agentTimezone(tx, organizationId)) ||
      entry.currency !== currency || entry.journal.organizationId !== organizationId || batch.organizationId !== organizationId ||
      batch.sourceType !== entry.sourceType || batch.sourceId !== entry.sourceId || batch.periodId !== entry.periodId ||
      batch.postingPurpose !== entry.postingPurpose || !entry.sourceLinks.some(l => l.organizationId === organizationId &&
        l.postingBatchId === batch.id && l.sourceType === entry.sourceType && l.sourceId === entry.sourceId) ||
      entry.lines.some(l => l.organizationId !== organizationId || l.customerId || l.supplierId ||
        !nativeAmounts(l, currency))) throw inconsistent()
  return entry
}

async function originalJournal(tx: Tx, input: Input, id: string): Promise<Original> {
  const { organizationId } = input
  const request = await tx.commercialAgentFinanceControl.findFirst({
    where: { organizationId, id: input.controlId, status: "PENDING", reference: input.reference, requestedById: { not: input.actorId } },
    select: { operation: true, salePostingId: true, statementId: true, previousId: true, allocationId: true },
  })
  if (!request) throw inconsistent()
  const entry = await lockOriginal(tx, input, id)
  if (entry.lines.some(l => l.itemId)) throw inconsistent()
  switch (entry.sourceType) {
    case "COMMERCIAL_AGENT_SETTLEMENT":
      if (!isSaleCorrection(request.operation) || request.salePostingId !== entry.commercialAgentSale?.id) throw inconsistent()
      verifyOriginalSale(entry, input)
      break
    case "COMMERCIAL_AGENT_DEPOSIT":
      if (request.operation !== "REVERSE_DEPOSIT" || request.allocationId !== entry.commercialAgentDeposit?.id ||
          request.salePostingId !== entry.commercialAgentDeposit?.salePostingId) throw inconsistent()
      verifyOriginalDeposit(entry, input)
      break
    case "MANUAL":
      if (request.operation !== "REVERSE_DEPOSIT" || !request.allocationId || !request.salePostingId) throw inconsistent()
      await verifyOriginalReceipt(tx, entry, input, request.allocationId, request.salePostingId)
      break
    case sourceType: {
      const metadata = asObject(entry.postingBatch!.metadata)
      if (entry.postingPurpose !== "ADJUSTMENT" || typeof metadata.controlId !== "string" || metadata.lineHash !== lineHash(entry.lines) ||
          (input.agentId && metadata.agentId !== input.agentId) || entry.sourceId !== metadata.controlId + ":" + metadata.leg) {
        throw inconsistent()
      }
      const previous = await tx.commercialAgentFinanceControl.findFirst({
        where: { organizationId, status: "APPROVED", id: metadata.controlId, statementId: request.statementId,
          salePostingId: request.salePostingId, OR: [{ journalEntryId: id }, { secondJournalId: id }] },
        select: { operation: true },
      })
      if (!previous || !(isSaleCorrection(request.operation) && isSaleCorrection(previous.operation) ||
          request.previousId === metadata.controlId && request.operation === "REVERSE_PAYMENT" && previous.operation === "PAY" ||
          request.previousId === metadata.controlId && request.operation === "REVERSE_ACCRUAL" && previous.operation === "ACCRUE")) throw inconsistent()
      break
    }
    default: throw inconsistent()
  }
  return entry
}

type ControlAccount = Pick<ChartOfAccount, "id" | "currency" | "syscohadaClass" | "type" | "normalBalance" | "mappingKey" | "allowManualPost">

async function checkAccounts(tx: Tx, input: Input, lines: Line[]) {
  const { organizationId, currency, leg } = input
  const ids = [...new Set(lines.map(l => l.accountId))].sort()
  const accounts = await tx.$queryRaw<ControlAccount[]>`
    SELECT id, currency, "syscohadaClass", type::text, "normalBalance"::text, "mappingKey", "allowManualPost" FROM chart_of_accounts
    WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`
  await assertEntryAccountsPostable(organizationId, ids, tx)
  if (accounts.length !== ids.length || accounts.some(a => a.currency !== null && a.currency !== currency)) {
    throw new ConflictError("The correction accounts must use the organization currency.")
  }
  // The reviewer may have waited for a concurrent edit to a mapped account.
  if (leg === "PAYMENT" || leg === "ACCRUAL") {
    const debit = accounts.find(a => a.id === lines[0].accountId)
    const credit = accounts.find(a => a.id === lines[1].accountId)
    if (lines.length !== 2 || !lines[0].debit.gt(0) || !debit?.allowManualPost || !credit?.allowManualPost ||
        !isCommercialAgentSaleAccount(debit) || (leg === "PAYMENT"
          ? debit.type !== "LIABILITY" || credit.type !== "ASSET" || credit.normalBalance !== "DEBIT" ||
            !["CASH_ON_HAND", "BANK"].includes(credit.mappingKey ?? "")
          : debit.type !== "EXPENSE" || credit.type !== "LIABILITY" || !isCommercialAgentSaleAccount(credit))) {
      throw new ConflictError("The commission account roles changed. Review the current account mapping.")
    }
  }
  const sites = [...new Set(lines.flatMap(l => l.locationId == null ? [] : [l.locationId]))].sort()
  if (sites.length) {
    const found = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM locations WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(sites)})
      AND "deletedAt" IS NULL ORDER BY id FOR SHARE`
    if (found.length !== sites.length) throw inconsistent()
  }
  return accounts.some(a => a.syscohadaClass?.startsWith("3"))
}

/**
 * Invoked only by the independent review transaction after authority, source,
 * agent and request checks. All legs of a decision must share that transaction.
 * Retry the retained decision as a whole, never resume a partial posting.
 */
export async function postAgentControlJournal(tx: Tx, input: Input) {
  const { organizationId, controlId, reference, leg, currency, now, reverseJournalId } = input
  if (!Number.isFinite(now.getTime()) || !/^[A-Z]{3}$/.test(currency) || !controlId.trim() || !leg.trim() ||
      controlId.includes(":") || leg.includes(":") || !reference.trim() || (!!input.lines === !!reverseJournalId)) {
    throw new BusinessRuleError("Incomplete agent posting instructions.")
  }
  await lockJournalPostingCatalogInTx(tx, organizationId)
  const original = reverseJournalId ? await originalJournal(tx, input, reverseJournalId) : null
  return postJournal(tx, input, original)
}

/** Only the current, independently reviewed stock decision can supply its original posting. */
export async function reverseAgentJournalInTx(tx: Tx, input: ReversalJournalInput) {
  const { organizationId, actorId, agentId, reference, operation, now, reversalId } = input
  await lockJournalPostingCatalogInTx(tx, organizationId)
  const original = await readReversalJournal(tx, input, (id, currency) => lockOriginal(tx, { organizationId, currency, now }, id))
  if (!original) return { journalEntryId: null }
  const { journalEntryId } = await postJournal(tx, {
    organizationId, actorId, agentId, reference, now, currency: original.currency,
    controlId: "stock-reversal:" + reversalId, leg: operation,
  }, original)
  return { journalEntryId }
}

async function postJournal(tx: Tx, input: Input, original: Original | null) {
  const { organizationId, actorId, controlId, reference, leg, currency, now, agentId } = input
  const lines = original ? original.lines.map(l => ({
    accountId: l.accountId, locationId: l.locationId, debit: l.credit, credit: l.debit,
  })) : input.lines!
  const [settings] = await tx.$queryRaw<{ roundingScale: number }[]>`
    SELECT "roundingScale" FROM organization_accounting_settings WHERE "organizationId"=${organizationId}
      AND "accountingEnabled" AND "setupStatus"='READY' AND "baseCurrency"=${currency}
      AND "roundingMode"='HALF_UP' AND "roundingScale" BETWEEN 0 AND 2 FOR SHARE`
  if (!settings) throw new BusinessRuleError("Complete Accounting currency and rounding setup before posting this decision.")
  if (lines.length < 2 || new Set(lines.map(l => l.accountId)).size !== lines.length ||
      lines.some(l => l.debit.isZero() === l.credit.isZero() || [l.debit, l.credit].some(value =>
        !value.isFinite() || value.lt(0) || value.gte("10000000000000000") || value.decimalPlaces() > settings.roundingScale))) {
    throw new BusinessRuleError("Use distinct accounts and a single positive debit or credit per line at the configured precision.")
  }
  assertBalancedJournalEntry(lines.map(l => ({ ...l, currency })))
  const includeLaterPeriods = await checkAccounts(tx, input, lines)
  const journals = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM journals
    WHERE "organizationId"=${organizationId} AND type='ADJUSTMENT' AND "isActive" AND "isDefault"
    ORDER BY id LIMIT 2 FOR SHARE`
  if (journals.length !== 1) throw new BusinessRuleError("Configure one active default adjustment journal for agent finance controls.")
  const entryDate = agentAccountingDate(await agentTimezone(tx, organizationId), now)
  const period = await getOpenPeriodForDate(organizationId, entryDate, tx)
  const affectedPeriodIds = await lockJournalPostingClosePeriodsInTx(tx, organizationId, {
    periodId: period.id, entryDate, includeLaterPeriods,
  })
  const sourceId = controlId + ":" + leg
  const postingPurpose = original ? "REVERSAL" : "ADJUSTMENT"
  const metadata = { controlId, agentId: agentId ?? null, reference, leg, currency, lineHash: lineHash(lines),
    originalJournalId: original?.id ?? null, originalBatchId: original?.postingBatchId ?? null }
  const batch = await createLedgerPostingBatch({
    organizationId, sourceType, sourceId, postingPurpose, sourceVersion: 1, periodId: period.id,
    idempotencyKey: "commercial-agent-control:" + sourceId, metadata,
  }, tx)
  if (batch.status !== "PENDING" || hashBusinessPayload(batch.metadata) !== hashBusinessPayload(metadata) ||
      await tx.journalEntry.findFirst({ where: { organizationId, postingBatchId: batch.id }, select: { id: true } })) {
    throw new IdempotencyConflictError("A posting already exists for this agent decision. Reload the retained evidence.")
  }
  const label = leg.replace(/_/g, " ").toLowerCase()
  const memo = "Commercial agent " + label + (controlId.startsWith("stock-reversal:") ? " reversal" : "") + " · " + reference
  const entry = await tx.journalEntry.create({ data: {
    organizationId, journalId: journals[0].id, periodId: period.id, postingBatchId: batch.id, status: "POSTED",
    entryNumber: "CAC-" + sourceId, entryDate, postedAt: now, currency, reference, memo, sourceType, sourceId, postingPurpose,
    createdById: actorId, postedById: actorId, reversalOfEntryId: original?.id,
    lines: { create: lines.map((line, i) => ({
      organizationId, lineNumber: i + 1, description: memo, currency, exchangeRate: 1, metadata,
      accountId: line.accountId, locationId: line.locationId, itemId: original?.lines[i].itemId, debit: line.debit, credit: line.credit,
      baseDebit: line.debit, baseCredit: line.credit,
      dimensions: original ? original.lines[i].dimensions ?? undefined : agentId ? { commercialAgentId: agentId } : undefined,
    })) },
  }, select: { id: true } })
  await tx.ledgerPostingBatch.update({ where: { id: batch.id, organizationId, status: "PENDING" }, data: { status: "POSTED", postedAt: now } })
  const proof = { journalEntryId: entry.id, postingBatchId: batch.id }
  await createAccountingSourceLink({ organizationId, sourceType, sourceId, ...proof, sourceNumber: reference, sourceDate: entryDate, metadata }, tx, { actorId })
  await recordPostedJournalCloseInvalidationInTx(tx, organizationId, {
    journalEntryId: entry.id, periodId: period.id, affectedPeriodIds, entryDate, correlationId: sourceId,
  }, { actorId, now })
  return proof
}
