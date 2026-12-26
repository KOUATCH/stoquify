import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { assertBalancedJournalEntry } from "@/services/accounting/invariants"
import { createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"

type Input = {
  organizationId: string
  salesOrderId: string
  locationId: string
  customerId: string
  billingOutcomeId: string
  originalJournalId: string
  periodId: string
  effectiveAt: Date
  actorId: string
  creditId: string
  currency: string
  merchandiseNet: Prisma.Decimal
  merchandiseTax: Prisma.Decimal
}
/** The caller holds the original closed period and the later open period. Retain the original accounting sides. */
export async function postBilledReturnCreditJournalInTx(tx: Prisma.TransactionClient, input: Input) {
  const review = () =>
    new BusinessRuleError(
      "Finance must review the original sales, output tax and receivable postings before crediting this invoice.",
      "REVIEW_REQUIRED",
    )
  const original = await tx.journalEntry.findFirst({
    where: {
      id: input.originalJournalId,
      organizationId: input.organizationId,
      sourceType: "DELIVERY_INVOICE",
      sourceId: input.billingOutcomeId,
      postingPurpose: "SALES_INVOICE",
      status: "POSTED",
      currency: input.currency,
    },
    select: {
      journalId: true,
      journal: { select: { isActive: true } },
      lines: {
        select: {
          organizationId: true,
          accountId: true,
          account: { select: { mappingKey: true, isActive: true, deletedAt: true } },
          debit: true,
          credit: true,
          currency: true,
          exchangeRate: true,
        },
      },
    },
  })
  if (!original?.journal.isActive) throw review()
  const gross = input.merchandiseNet.plus(input.merchandiseTax)
  const components = [
    { key: "ACCOUNTS_RECEIVABLE", amount: gross, sourceSide: "debit" },
    { key: "SALES_REVENUE", amount: input.merchandiseNet, sourceSide: "credit" },
    { key: "OUTPUT_VAT", amount: input.merchandiseTax, sourceSide: "credit" },
  ] as const
  const zero = new Prisma.Decimal(0)
  const lines = components
    .filter((c) => c.amount.gt(0))
    .map((part, i) => {
      const rows = original.lines.filter(
        (l) => l.organizationId === input.organizationId && l.account.mappingKey === part.key,
      )
      if (
        rows.length !== 1 ||
        !rows[0].account.isActive ||
        rows[0].account.deletedAt ||
        rows[0].currency !== input.currency ||
        !rows[0].exchangeRate.eq(1) ||
        rows[0][part.sourceSide].lt(part.amount) ||
        !rows[0][part.sourceSide === "debit" ? "credit" : "debit"].eq(0)
      )
        throw review()
      const debit = part.sourceSide === "credit" ? part.amount : zero,
        credit = part.sourceSide === "debit" ? part.amount : zero
      return {
        organizationId: input.organizationId,
        accountId: rows[0].accountId,
        lineNumber: i + 1,
        description: "Customer return · " + part.key,
        currency: input.currency,
        exchangeRate: new Prisma.Decimal(1),
        debit,
        credit,
        baseDebit: debit,
        baseCredit: credit,
        locationId: input.locationId,
        customerId: input.customerId,
        metadata: {
          originalJournalEntryId: input.originalJournalId,
          billingOutcomeId: input.billingOutcomeId,
        },
      }
    })
  if (lines.length < 2) throw review()
  assertBalancedJournalEntry(lines)
  const batch = await createLedgerPostingBatch(
    {
      organizationId: input.organizationId,
      periodId: input.periodId,
      sourceType: "DELIVERY_INVOICE",
      sourceId: input.creditId,
      postingPurpose: "ADJUSTMENT",
      idempotencyKey: "customer-return-credit:" + input.creditId,
      sourceVersion: 1,
    },
    tx,
  )
  if (batch.status !== "PENDING") throw review()
  const now = new Date()
  await tx.ledgerPostingBatch.update({ where: { id: batch.id }, data: { status: "POSTED", postedAt: now } })
  const entry = await tx.journalEntry.create({
    data: {
      organizationId: input.organizationId,
      journalId: original.journalId,
      periodId: input.periodId,
      postingBatchId: batch.id,
      entryNumber: "RC-" + input.creditId,
      entryDate: input.effectiveAt,
      status: "POSTED",
      currency: input.currency,
      memo: "Merchandise and output tax credit against " + input.billingOutcomeId,
      reference: input.creditId,
      sourceType: "DELIVERY_INVOICE",
      sourceId: input.creditId,
      postingPurpose: "ADJUSTMENT",
      postedAt: now,
      postedById: input.actorId,
      createdById: input.actorId,
      lines: { create: lines },
    },
  })
  await createAccountingSourceLink(
    {
      organizationId: input.organizationId,
      postingBatchId: batch.id,
      journalEntryId: entry.id,
      sourceType: "DELIVERY_INVOICE",
      sourceId: input.creditId,
      sourceNumber: entry.entryNumber,
      sourceDate: input.effectiveAt,
      metadata: { salesOrderId: input.salesOrderId, originalInvoiceId: input.billingOutcomeId },
    },
    tx,
    { actorId: input.actorId, audit: true },
  )
  await recordPostedJournalCloseInvalidationInTx(
    tx,
    input.organizationId,
    {
      journalEntryId: entry.id,
      periodId: input.periodId,
      entryDate: input.effectiveAt,
      correlationId: batch.id,
      staleReason: "A customer return credit changed the open period.",
    },
    { actorId: input.actorId, now },
  )
  return { journalEntryId: entry.id, ledgerPostingBatchId: batch.id }
}
