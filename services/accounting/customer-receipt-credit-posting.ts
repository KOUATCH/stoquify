import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { createAccountingSourceLink } from "./source-link.service"
import { createLedgerPostingBatch } from "./posting.service"
import { getOpenPeriodForDate } from "./periods.service"
import { recordPostedJournalCloseInvalidationInTx } from "./journal-close-invalidation.service"
import { createCustomerLedgerEntry } from "./customer-ledger.service"
import { appendCustomerReceivableLifecycleStateInTx } from "./customer-receivable-lifecycle.service"
import { type CreditActor, type CreditRow, type Tx, type invoice } from "./customer-receipt-credit-data"

export async function postCreditApplicationInTx(
  tx: Tx,
  actor: CreditActor,
  c: CreditRow,
  doc: Awaited<ReturnType<typeof invoice>>,
  amount: Prisma.Decimal,
  applicationId: string,
  commandId: string,
  effectiveAt: Date,
  reason: string,
  evidenceHash: string,
  originalJournalId: string | null,
) {
  const undo = originalJournalId !== null,
    org = c.organizationId
  const period = await getOpenPeriodForDate(org, effectiveAt, tx)
  const journal = await tx.journal.findFirst({
    where: { organizationId: org, type: "ADJUSTMENT", isActive: true, isDefault: true },
    orderBy: { id: "asc" },
    select: { id: true },
  })
  if (!journal)
    throw new BusinessRuleError("Finance must configure an active adjustment journal for customer credit.")
  const purpose = undo ? "REVERSAL" : "ADJUSTMENT",
    sourceType = "CUSTOMER_RECEIVABLE_DOCUMENT"
  const batch = await createLedgerPostingBatch(
    {
      organizationId: org,
      periodId: period.id,
      sourceType,
      sourceId: applicationId,
      postingPurpose: purpose,
      sourceVersion: 1,
      idempotencyKey: "CUSTOMER_CREDIT:" + commandId,
      metadata: { creditId: c.id, documentId: doc.id, reason },
    },
    tx,
  )
  if (batch.status !== "PENDING")
    throw new ConflictError("The customer credit posting batch is already in use.")
  const now = new Date()
  await tx.ledgerPostingBatch.update({ where: { id: batch.id }, data: { status: "POSTED", postedAt: now } })
  const debit = undo ? c.arAccountId : c.liabilityAccountId,
    credit = undo ? c.liabilityAccountId : c.arAccountId
  const zero = new Prisma.Decimal(0)
  const entry = await tx.journalEntry.create({
    data: {
      organizationId: org,
      journalId: journal.id,
      periodId: period.id,
      postingBatchId: batch.id,
      entryNumber: "CC-" + commandId,
      entryDate: effectiveAt,
      status: "POSTED",
      currency: c.currency,
      memo: reason,
      reference: c.receiptReference,
      sourceType,
      sourceId: applicationId,
      postingPurpose: purpose,
      postedById: actor.actorId,
      createdById: actor.actorId,
      postedAt: now,
      ...(undo ? { reversalOfEntryId: originalJournalId } : {}),
      lines: {
        create: [debit, credit].map((accountId, i) => ({
          organizationId: org,
          lineNumber: i + 1,
          accountId,
          customerId: c.customerId,
          locationId: c.locationId,
          description: reason,
          currency: c.currency,
          exchangeRate: 1,
          debit: i === 0 ? amount : zero,
          credit: i === 1 ? amount : zero,
          baseDebit: i === 0 ? amount : zero,
          baseCredit: i === 1 ? amount : zero,
          metadata: { customerReceiptCreditId: c.id, documentId: doc.id },
        })),
      },
    },
  })
  await createAccountingSourceLink(
    {
      organizationId: org,
      postingBatchId: batch.id,
      journalEntryId: entry.id,
      sourceType,
      sourceId: applicationId,
      sourceNumber: c.receiptReference,
      sourceDate: effectiveAt,
      metadata: { documentId: doc.id, customerReceiptCreditId: c.id },
    },
    tx,
    { actorId: actor.actorId, audit: true, verifyPostingBatch: true, verifyJournalEntry: true },
  )
  const ledger = await createCustomerLedgerEntry(tx, {
    organizationId: org,
    customerId: c.customerId,
    type: undo ? "PAYMENT_REVERSAL" : "PAYMENT",
    debit: undo ? amount : zero,
    credit: undo ? zero : amount,
    description: reason,
    referenceType: "CUSTOMER_RECEIVABLE_DOCUMENT",
    referenceId: doc.id,
    entryDate: effectiveAt,
    enforceCreditLimit: false,
  })
  const paid = undo ? doc.state.paidAmount.minus(amount) : doc.state.paidAmount.plus(amount)
  const unpaid = undo ? doc.state.unpaidAmount.plus(amount) : doc.state.unpaidAmount.minus(amount)
  await appendCustomerReceivableLifecycleStateInTx(tx, {
    organizationId: org,
    documentId: doc.id,
    actorId: actor.actorId,
    status: unpaid.eq(0) ? "PAID" : paid.eq(0) ? "ISSUED" : "PARTIALLY_PAID",
    paidAmount: paid,
    unpaidAmount: unpaid,
    effectiveAt,
    sourceType: undo ? "CUSTOMER_RECEIPT_CREDIT_UNDO" : "CUSTOMER_RECEIPT_CREDIT_APPLICATION",
    sourceId: applicationId,
    reason,
    evidenceHash,
    metadata: { customerReceiptCreditId: c.id, customerLedgerEntryId: ledger.id, journalEntryId: entry.id },
  })
  await recordPostedJournalCloseInvalidationInTx(
    tx,
    org,
    {
      journalEntryId: entry.id,
      periodId: period.id,
      entryDate: effectiveAt,
      correlationId: commandId,
      staleReason: "Customer credit application evidence changed.",
    },
    { actorId: actor.actorId, now },
  )
  return { journalEntryId: entry.id, customerLedgerEntryId: ledger.id }
}
