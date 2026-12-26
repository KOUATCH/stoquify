import "server-only"
import { currentSale, orderedControls } from "./commercial-agent-balances"
import { agentAccountingDate, agentTimezone, receiptDateValid } from "./commercial-agent-calendar"
import { corrections, effectiveTotals } from "./commercial-agent-revisions"

import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { assertBalancedJournalEntry } from "@/services/accounting/invariants"
import { createManualJournalEntry } from "@/services/accounting/journals.service"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { lockJournalPostingCatalogInTx, lockJournalPostingClosePeriodsInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { assertEntryAccountsPostable, createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { commercialAgentDepositReference } from "./commercial-agent-finance.contracts"
import { isCommercialAgentSaleAccount } from "./commercial-agent-posting"

type Tx = Prisma.TransactionClient
const identity = z.string().trim().min(1).max(191)
const command = z.object({
  organizationId: identity,
  actorId: identity,
  settlementId: identity,
  evidenceJournalLineId: identity,
  requestKey: identity,
  reason: z.string().trim().min(3).max(500),
}).strict()

type DepositCommand = z.input<typeof command>
type RetainedJournal = {
  status: string
  reversedAt: Date | null
  reversalOfEntryId: string | null
  postedAt: Date | null
  postingBatchId: string | null
}

const saleInclude = {
  controls: orderedControls,
  journalEntry: { include: { lines: true } },
  postingBatch: true,
} satisfies Prisma.CommercialAgentSalePostingInclude

type SalePosting = Prisma.CommercialAgentSalePostingGetPayload<{ include: typeof saleInclude }>

const receiptCommand = z.object({
  organizationId: identity, actorId: identity, settlementId: identity, journalId: identity,
  entryDate: z.string().date(), amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/), requestKey: z.string().uuid(),
}).strict()

async function assertDepositReference(tx: Tx, settlement: {
  organizationId: string; locationId: string; id: string; cashReceiptReference: string | null
}) {
  const reference = commercialAgentDepositReference(settlement)
  if (reference.startsWith("AGENT-SETTLEMENT:") && (settlement.cashReceiptReference || await tx.commercialAgentSettlement.findFirst({
    where: { organizationId: settlement.organizationId, locationId: settlement.locationId, cashReceiptReference: reference, status: { not: "REJECTED" } },
    select: { id: true },
  }))) throw new ConflictError("The receipt reference conflicts with a reserved settlement reference.")
  return reference
}

/** Create an ordinary Accounting draft. Only a separately posted and verified receipt settles the sale. */
export async function prepareCommercialAgentReceiptInTx(tx: Tx, raw: z.input<typeof receiptCommand>) {
  const input = receiptCommand.parse(raw)
  const { organizationId, actorId, settlementId, journalId, requestKey } = input
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT a.id FROM commercial_agents a JOIN commercial_agent_settlements s
      ON s."agentId" = a.id AND s."organizationId" = a."organizationId"
    WHERE a."organizationId" = ${organizationId} AND s.id = ${settlementId} FOR UPDATE OF a`
  if (!locked.length) throw new NotFoundError("Commercial agent settlement not found.")
  const sale = await tx.commercialAgentSalePosting.findUnique({
    where: { organizationId_settlementId: { organizationId, settlementId } },
    include: { ...saleInclude, settlement: { include: { changes: corrections, location: { select: { name: true } } } },
      allocations: { select: { id: true, amount: true } }, depositClearingAccount: true },
  })
  if (!sale || sale.settlement.status !== "APPROVED") throw new BusinessRuleError("Post the approved sale before preparing a deposit receipt.")
  const { settlement, currency, depositClearingAccount: clearing } = sale
  validateSale(sale, effectiveTotals(settlement))
  if (actorId === settlement.submittedById) throw new ForbiddenError("The cashier cannot prepare the receipt for their own settlement.")
  const reference = await assertDepositReference(tx, settlement)
  const locationId = settlement.locationId
  const amount = new Prisma.Decimal(input.amount)
  const entryDate = new Date(input.entryDate)
  const payloadHash = hashBusinessPayload(input)
  const prior = await tx.journalEntryLine.findFirst({
    where: { organizationId, accountId: clearing.id, locationId, metadata: { path: ["agentReceiptKey"], equals: requestKey },
      journalEntry: { organizationId, reference } },
    select: { metadata: true, journalEntry: { select: { entryNumber: true, status: true } } },
  })
  if (prior) {
    if ((prior.metadata as Prisma.JsonObject)?.payloadHash !== payloadHash || !["DRAFT", "POSTED"].includes(prior.journalEntry.status)) {
      throw new IdempotencyConflictError("The receipt request was already used with different evidence.")
    }
    return { entryNumber: prior.journalEntry.entryNumber, replayed: true }
  }
  if (sale.controls.some(c => c.status === "PENDING")) throw new ConflictError("Review the pending sale decision before preparing a receipt.")
  const balance = currentSale(sale)
  const outstanding = balance.grossAmount.minus(balance.verified)
  const timezone = await agentTimezone(tx, organizationId)
  if (entryDate < settlement.businessDate || entryDate > agentAccountingDate(timezone, new Date()) || !amount.gt(0) || amount.gt(outstanding)) {
    throw new BusinessRuleError("Check the receipt date and enter a positive amount within the outstanding balance.")
  }
  // Finish matching the prior handover before preparing a further instalment.
  const pending = await tx.journalEntryLine.findFirst({ where: {
    organizationId, locationId, accountId: clearing.id, credit: { gt: 0 }, commercialAgentDepositProof: null,
    journalEntry: { organizationId, sourceType: "MANUAL", reference: { equals: reference, mode: "insensitive" },
      status: { in: ["DRAFT", "POSTED"] }, journal: { type: { in: ["CASH", "BANK"] } } },
  }, select: { id: true } })
  if (pending) throw new ConflictError("Review and reconcile the existing deposit receipt before creating another.")
  const journal = await tx.journal.findFirst({ where: {
    id: journalId, organizationId, isActive: true, allowManualEntries: true, type: { in: ["CASH", "BANK"] },
  }, select: { type: true } })
  if (!journal || clearing.type !== "LIABILITY" || !isCommercialAgentSaleAccount(clearing)) {
    throw new BusinessRuleError("Check the cash or bank journal and clearing account.")
  }
  const cash = await tx.chartOfAccount.findFirst({ where: {
    organizationId, mappingKey: journal.type === "CASH" ? "CASH_ON_HAND" : "BANK", type: "ASSET", normalBalance: "DEBIT",
    isActive: true, deletedAt: null, allowManualPost: true, children: { none: {} }, OR: [{ currency }, { currency: null }],
  }, select: { id: true } })
  if (!cash || cash.id === sale.agentReceivableAccountId) throw new BusinessRuleError("Configure the journal’s mapped cash or bank account.")
  const metadata = { settlementId, agentReceiptKey: requestKey, payloadHash, cashierId: settlement.submittedById }
  const draft = await createManualJournalEntry(organizationId, {
    journalId, entryDate, reference, memo: [settlement.reference, reference, settlement.location.name].join(" · "),
    lines: [
      { accountId: cash.id, debit: amount, currency, locationId, metadata },
      { accountId: clearing.id, credit: amount, currency, locationId, metadata },
    ],
  }, actorId, tx)
  return { entryNumber: draft.entryNumber, replayed: false }
}

export function currentPosting(entry: RetainedJournal, batch: { id: string; status: string; reversedAt: Date | null } | null) {
  return !!(entry.status === "POSTED" && entry.postedAt && !entry.reversedAt && !entry.reversalOfEntryId &&
    batch && entry.postingBatchId === batch.id && batch.status === "POSTED" && !batch.reversedAt)
}

export function nativeAmounts(line: { currency: string; exchangeRate: Prisma.Decimal; debit: Prisma.Decimal; credit: Prisma.Decimal; baseDebit: Prisma.Decimal | null; baseCredit: Prisma.Decimal | null }, currency: string) {
  return line.currency === currency && line.exchangeRate.eq(1) && line.baseDebit?.eq(line.debit) && line.baseCredit?.eq(line.credit)
}

function validateSale(sale: SalePosting, settlement: { id: string; organizationId: string; currency: string; salesTotal: Prisma.Decimal }) {
  const { journalEntry: entry, postingBatch: batch } = sale
  const receivable = entry.lines.filter(line => line.accountId === sale.agentReceivableAccountId)
  if (sale.currency !== settlement.currency || !sale.grossAmount.gt(0) || !sale.grossAmount.eq(settlement.salesTotal) ||
      sale.agentReceivableAccountId === sale.depositClearingAccountId || entry.currency !== sale.currency ||
      !currentPosting(entry, batch) || entry.organizationId !== settlement.organizationId || batch.organizationId !== settlement.organizationId ||
      entry.sourceType !== "COMMERCIAL_AGENT_SETTLEMENT" || batch.sourceType !== "COMMERCIAL_AGENT_SETTLEMENT" ||
      entry.sourceId !== settlement.id || batch.sourceId !== settlement.id ||
      entry.postingPurpose !== "SALES_INVOICE" || batch.postingPurpose !== "SALES_INVOICE" || batch.periodId !== entry.periodId ||
      receivable.length !== 1 || !receivable[0].debit.eq(sale.grossAmount) || !receivable[0].credit.isZero() ||
      !nativeAmounts(receivable[0], sale.currency)) {
    throw new ConflictError("The approved sale needs valid posted receivable evidence before deposits can be reconciled.")
  }
}

export async function lockProofJournal(tx: Tx, input: Pick<DepositCommand, "organizationId" | "evidenceJournalLineId">) {
  const proof = await tx.journalEntryLine.findFirst({
    where: { organizationId: input.organizationId, id: input.evidenceJournalLineId, journalEntry: { organizationId: input.organizationId } },
    select: { journalEntryId: true },
  })
  if (!proof) throw new NotFoundError("The deposit journal line was not found.")
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM journal_entries WHERE id = ${proof.journalEntryId} AND "organizationId" = ${input.organizationId} FOR UPDATE`
  if (rows.length !== 1) throw new NotFoundError("The deposit journal was not found.")
  const entry = await tx.journalEntry.findFirstOrThrow({
    where: { id: proof.journalEntryId, organizationId: input.organizationId },
    include: { postingBatch: true, journal: true, lines: { include: {
      account: true, commercialAgentRepaymentProof: { select: { id: true } }, commercialAgentDepositProof: { select: { id: true } },
    } } },
  })
  return entry
}

type ProofJournal = Awaited<ReturnType<typeof lockProofJournal>>

function readProof(entry: ProofJournal, input: DepositCommand, settlement: {
  id: string
  submittedById: string
  cashReceiptReference: string | null
  businessDate: Date
  locationId: string
}, sale: SalePosting, now: Date, timezone: string) {
  const batch = entry.postingBatch
  const credit = entry.lines.find(line => line.id === input.evidenceJournalLineId)
  const debit = entry.lines.find(line => line.id !== input.evidenceJournalLineId)
  const cashMapping = entry.journal.type === "CASH" ? "CASH_ON_HAND" : entry.journal.type === "BANK" ? "BANK" : null
  const handoverReference = commercialAgentDepositReference(settlement)
  if (entry.reference?.trim().toUpperCase() !== handoverReference) {
    throw new BusinessRuleError("The posted cash or bank journal must use the deposit reference for this approved settlement.")
  }
  if (!currentPosting(entry, batch) || !batch || batch.organizationId !== input.organizationId ||
      entry.sourceType !== "MANUAL" || batch.sourceType !== "MANUAL" || entry.sourceId !== entry.id || batch.sourceId !== entry.id ||
      entry.postingPurpose !== "MANUAL_JOURNAL" || batch.postingPurpose !== "MANUAL_JOURNAL" || batch.periodId !== entry.periodId ||
      entry.postedAt! > now || !receiptDateValid(entry.entryDate, entry.postedAt!, timezone) || entry.entryDate < settlement.businessDate || entry.currency !== sale.currency ||
      !cashMapping || entry.journal.organizationId !== input.organizationId || entry.lines.length !== 2 || !credit || !debit) {
    throw new BusinessRuleError("Use a posted native cash or bank journal with a current posting batch and one debit and credit.")
  }
  if (!entry.createdById || !entry.postedById || new Set([input.actorId, settlement.submittedById, entry.createdById, entry.postedById]).size !== 4) {
    throw new ForbiddenError("Deposit verification requires independent receipt preparation and posting, and another user to verify the cashier’s handover.")
  }
  if (entry.lines.some(line => line.customerId || line.supplierId || line.itemId) ||
      credit.organizationId !== input.organizationId || debit.organizationId !== input.organizationId ||
      credit.accountId !== sale.depositClearingAccountId || credit.locationId !== settlement.locationId ||
      (debit.locationId !== null && debit.locationId !== settlement.locationId) ||
      debit.accountId === credit.accountId || debit.accountId === sale.agentReceivableAccountId ||
      debit.account.mappingKey !== cashMapping || debit.account.type !== "ASSET" || debit.account.normalBalance !== "DEBIT" ||
      debit.account.organizationId !== input.organizationId || credit.account.organizationId !== input.organizationId ||
      credit.account.type !== "LIABILITY" || credit.account.normalBalance !== "CREDIT" ||
      !credit.debit.isZero() || !debit.credit.isZero() || !credit.credit.gt(0) || !credit.credit.eq(debit.debit) ||
      !nativeAmounts(credit, sale.currency) || !nativeAmounts(debit, sale.currency)) {
    throw new BusinessRuleError("The deposit proof must debit mapped cash or bank and credit the sale’s deposit clearing account at its sales point, in the sale currency.")
  }
  return { credit, debit, batch, handoverReference }
}

export async function reconcileCommercialAgentDepositInTx(tx: Tx, raw: DepositCommand) {
  const input = command.parse(raw)
  const { organizationId, actorId, settlementId, evidenceJournalLineId, requestKey, reason } = input
  const payloadHash = hashBusinessPayload(input)
  const scope = await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id: settlementId }, select: { agentId: true } })
  if (!scope) throw new NotFoundError("Approved commercial agent settlement not found.")

  // Operations and commission writers serialize this agent before reading source facts.
  const lockedAgents = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM commercial_agents WHERE id = ${scope.agentId} AND "organizationId" = ${organizationId} FOR UPDATE`
  if (lockedAgents.length !== 1) throw new NotFoundError("Commercial agent not found.")
  const requestLock = JSON.stringify(["commercial-agent-deposit", organizationId, requestKey])
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestLock}, 0))::text`

  const settlement = await tx.commercialAgentSettlement.findFirst({ where: { id: settlementId, organizationId, agentId: scope.agentId, status: "APPROVED" }, include: { changes: corrections } })
  if (!settlement) throw new BusinessRuleError("Approve the daily settlement before reconciling deposits.")
  const sale = await tx.commercialAgentSalePosting.findFirst({ where: { organizationId, settlementId }, include: saleInclude })
  if (!sale) throw new BusinessRuleError("Post the approved settlement before reconciling deposits.")
  validateSale(sale, effectiveTotals(settlement))

  const previous = await tx.commercialAgentDepositAllocation.findFirst({
    where: { organizationId, requestKey }, include: { journalEntry: true, postingBatch: true },
  })
  if (previous && (previous.salePostingId !== sale.id || previous.evidenceJournalLineId !== evidenceJournalLineId ||
      previous.verifiedById !== actorId || previous.payloadHash !== payloadHash)) {
    throw new IdempotencyConflictError("This reconciliation request already belongs to different deposit evidence.")
  }

  // Native journal posting and reversal obtain the same catalog and entry locks in this order.
  await lockJournalPostingCatalogInTx(tx, organizationId)
  const proofJournal = await lockProofJournal(tx, input)
  if (proofJournal.lines.some(line => line.commercialAgentRepaymentProof)) {
    throw new ConflictError("This receipt already repays an agent stock shortage.")
  }
  await assertDepositReference(tx, settlement)
  const timezone = await agentTimezone(tx, organizationId)
  const now = new Date()
  const entryDate = agentAccountingDate(timezone, now)
  const proof = readProof(proofJournal, input, settlement, sale, now, timezone)
  if (previous) {
    if (sale.controls.some(c => c.status === "APPROVED" && c.allocationId === previous.id)) {
      throw new ConflictError("This allocation was reversed. Prepare new receipt evidence before reconciling again.")
    }
    if (!previous.amount.eq(proof.credit.credit) || previous.currency !== sale.currency || !currentPosting(previous.journalEntry, previous.postingBatch)) {
      throw new ConflictError("The retained deposit reconciliation needs accounting review.")
    }
    return { id: previous.id, journalEntryId: previous.journalEntryId, postingBatchId: previous.postingBatchId, replayed: true }
  }

  if (await tx.commercialAgentDepositAllocation.findFirst({ where: { organizationId, evidenceJournalLineId }, select: { id: true } })) {
    throw new ConflictError("This deposit journal credit has already been reconciled.")
  }
  const allocations = await tx.commercialAgentDepositAllocation.findMany({
    where: { organizationId, salePostingId: sale.id }, include: {
      journalEntry: true, postingBatch: true, evidenceJournalLine: { include: { journalEntry: { include: { postingBatch: true } } } },
    },
  })
  if (sale.controls.some(c => c.status === "PENDING")) throw new ConflictError("Review the pending sale decision before allocating a receipt.")
  const balance = currentSale({ ...sale, allocations })
  for (const row of balance.allocations) {
    const journal = row.evidenceJournalLine.journalEntry
    if (row.currency !== sale.currency || !row.amount.eq(row.evidenceJournalLine.credit) ||
        !currentPosting(row.journalEntry, row.postingBatch) || !currentPosting(journal, journal.postingBatch)) {
      throw new ConflictError("A prior reconciliation has changed and needs accounting review.")
    }
  }
  const amount = proof.credit.credit
  if (balance.verified.plus(amount).gt(balance.grossAmount)) {
    throw new BusinessRuleError("The whole deposit credit exceeds the sale’s outstanding amount. Review the receipt allocation before continuing.")
  }

  const accounts = [sale.agentReceivableAccountId, sale.depositClearingAccountId, proof.debit.accountId].sort()
  await tx.$queryRaw(Prisma.sql`SELECT id FROM chart_of_accounts WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(accounts)}) ORDER BY id FOR SHARE`)
  await assertEntryAccountsPostable(organizationId, accounts, tx)
  const currentAccounts = await tx.chartOfAccount.findMany({
    where: { organizationId, id: { in: accounts } }, select: { id: true, currency: true, mappingKey: true, type: true, normalBalance: true, syscohadaClass: true },
  })
  const receivable = currentAccounts.find(account => account.id === sale.agentReceivableAccountId)
  const clearing = currentAccounts.find(account => account.id === sale.depositClearingAccountId)
  const cash = currentAccounts.find(account => account.id === proof.debit.accountId)
  if (receivable?.type !== "ASSET" || !isCommercialAgentSaleAccount(receivable) || clearing?.type !== "LIABILITY" || !isCommercialAgentSaleAccount(clearing) ||
      cash?.type !== "ASSET" || cash.normalBalance !== "DEBIT" || cash.mappingKey !== proof.debit.account.mappingKey ||
      currentAccounts.some(account => account.currency !== null && account.currency !== sale.currency)) {
    throw new ConflictError("The retained receivable, clearing or cash account changed and needs accounting review.")
  }
  const [settings] = await tx.$queryRaw<Array<{ accountingEnabled: boolean; setupStatus: string; baseCurrency: string }>>`
    SELECT "accountingEnabled", "setupStatus"::text, "baseCurrency" FROM organization_accounting_settings
    WHERE "organizationId" = ${organizationId} FOR SHARE`
  if (!settings?.accountingEnabled || settings.setupStatus !== "READY" || settings.baseCurrency !== sale.currency) {
    throw new BusinessRuleError("Complete accounting setup for the sale currency before verifying the deposit.")
  }
  const journals = await tx.journal.findMany({ where: { organizationId, type: "ADJUSTMENT", isDefault: true, isActive: true }, select: { id: true }, take: 2 })
  if (journals.length !== 1) throw new BusinessRuleError("Configure one active default adjustment journal for agent deposit reconciliation.")
  const period = await getOpenPeriodForDate(organizationId, entryDate, tx)
  const affectedPeriodIds = await lockJournalPostingClosePeriodsInTx(tx, organizationId, {
    periodId: period.id, entryDate, includeLaterPeriods: [receivable, clearing].some(account => account.syscohadaClass?.startsWith("3")),
  })

  const id = randomUUID()
  const sourceType = "COMMERCIAL_AGENT_DEPOSIT"
  const postingPurpose = "PAYMENT_RECEIPT"
  const metadata = {
    settlementId, salePostingId: sale.id, agentId: settlement.agentId, evidenceJournalLineId, evidenceJournalEntryId: proofJournal.id,
    evidencePostingBatchId: proof.batch.id, handoverReference: proof.handoverReference, amount: amount.toFixed(2), currency: sale.currency,
  }
  const batch = await createLedgerPostingBatch({
    organizationId, sourceType, sourceId: id, periodId: period.id, postingPurpose, sourceVersion: 1,
    idempotencyKey: `commercial-agent-deposit:${requestKey}`, metadata,
  }, tx)
  if (batch.status !== "PENDING") throw new IdempotencyConflictError("This deposit posting batch is already in use.")

  const lines = [
    { accountId: sale.depositClearingAccountId, debit: amount, credit: new Prisma.Decimal(0) },
    { accountId: sale.agentReceivableAccountId, debit: new Prisma.Decimal(0), credit: amount },
  ].map((line, index) => ({ ...line, organizationId, lineNumber: index + 1, currency: sale.currency, exchangeRate: 1,
    baseDebit: line.debit, baseCredit: line.credit, locationId: settlement.locationId, description: reason, metadata,
  }))
  assertBalancedJournalEntry(lines)
  const posted = await tx.journalEntry.create({ data: {
    organizationId, journalId: journals[0].id, periodId: period.id, postingBatchId: batch.id, entryNumber: `CAD-${id}`,
    entryDate, status: "POSTED", currency: sale.currency, memo: reason, reference: proof.handoverReference,
    sourceType, sourceId: id, postingPurpose, createdById: actorId, postedById: actorId, postedAt: now, lines: { create: lines },
  }, select: { id: true } })
  await tx.ledgerPostingBatch.update({ where: { id: batch.id }, data: { status: "POSTED", postedAt: now } })
  await createAccountingSourceLink({
    organizationId, sourceType, sourceId: id, postingBatchId: batch.id, journalEntryId: posted.id,
    sourceNumber: settlement.reference, sourceDate: entryDate, metadata,
  }, tx, { actorId })
  await tx.commercialAgentDepositAllocation.create({ data: {
    id, organizationId, salePostingId: sale.id, evidenceJournalLineId, journalEntryId: posted.id, postingBatchId: batch.id,
    amount, currency: sale.currency, verifiedAt: now, verifiedById: actorId, reason, requestKey, payloadHash,
  } })
  await recordPostedJournalCloseInvalidationInTx(tx, organizationId, {
    journalEntryId: posted.id, periodId: period.id, affectedPeriodIds, entryDate, correlationId: requestKey,
  }, { actorId, now })
  return { id, journalEntryId: posted.id, postingBatchId: batch.id, replayed: false }
}
