import "server-only"

import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { recordOrderedReversedJournalCloseInvalidationsInTx } from "@/services/accounting/journal-close-invalidation.service"
import { lockJournalReversalClosePeriodsInTx } from "@/services/accounting/journal-reversal-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { createLedgerPostingBatch, linkAccountingSource } from "@/services/accounting/posting.service"
import { recordInventoryValuationCloseInvalidationInTx } from "@/services/inventory/inventory-close-invalidation.service"

const postingKinds = {
  GOODS_RECEIPT: { sourceType: "GOODS_RECEIPT_CORRECTION", prefix: "GR-COR" },
  SUPPLIER_INVOICE: { sourceType: "SUPPLIER_INVOICE_REVERSAL", prefix: "AP-REV" },
} as const
type SourceType = keyof typeof postingKinds
type Original = {
  organizationId: string
  sourceType: SourceType
  sourceId: string
  postingBatchId: string
  journalEntryId: string
  originalDate: Date
  occurredAt: Date
}

/** The document owner holds the journal reversal catalog and original source locks. */
export async function preparePostedPurchaseDocumentReversalInTx(tx: Prisma.TransactionClient, input: Original) {
  const { organizationId, sourceType, sourceId, postingBatchId, journalEntryId, originalDate, occurredAt } = input
  if (!Number.isFinite(occurredAt.getTime()) || occurredAt < originalDate) throw new BusinessRuleError("The correction date cannot precede the original posting.")
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ${journalEntryId} AND "organizationId" = ${organizationId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM ledger_posting_batches WHERE id = ${postingBatchId} AND "organizationId" = ${organizationId} FOR UPDATE`
  const original = await tx.journalEntry.findFirst({
    where: { id: journalEntryId, organizationId, sourceType, sourceId, postingPurpose: sourceType, postingBatchId, status: "POSTED", reversedAt: null, reversedByEntries: { none: {} } },
    include: { lines: { orderBy: { lineNumber: "asc" }, include: { account: { select: { organizationId: true, syscohadaClass: true, mappingKey: true, code: true } } } } },
  })
  const batch = await tx.ledgerPostingBatch.findFirst({
    where: { id: postingBatchId, organizationId, sourceType, sourceId, postingPurpose: sourceType, status: "POSTED", reversedAt: null, postedAt: { not: null } },
    select: { periodId: true, journalEntries: { select: { id: true } }, sourceLinks: { select: { organizationId: true, sourceType: true, sourceId: true, sourceDate: true, journalEntryId: true } } },
  })
  const link = batch?.sourceLinks[0]
  if (!original?.postedAt || !batch || batch.periodId !== original.periodId || batch.journalEntries.length !== 1 ||
    batch.journalEntries[0].id !== original.id || batch.sourceLinks.length !== 1 || !link || link.organizationId !== organizationId ||
    link.sourceType !== sourceType || link.sourceId !== sourceId || link.journalEntryId !== original.id || !link.sourceDate ||
    original.lines.length < 2 || original.lines.some(line => line.organizationId !== organizationId || line.account.organizationId !== organizationId)) {
    throw new BusinessRuleError("The original posting and its source link require review before correction.", "REVIEW_REQUIRED")
  }
  const debit = original.lines.reduce((sum, line) => sum.plus(line.debit), new Prisma.Decimal(0))
  const credit = original.lines.reduce((sum, line) => sum.plus(line.credit), new Prisma.Decimal(0))
  if (!debit.eq(credit) || debit.lte(0)) throw new BusinessRuleError("The original journal requires balance review.", "REVIEW_REQUIRED")
  const lines = original.lines.map(line => {
    if (line.baseDebit === null || line.baseCredit === null) {
      throw new BusinessRuleError("The original journal requires functional-currency evidence review.", "REVIEW_REQUIRED")
    }
    return { ...line, baseDebit: line.baseDebit, baseCredit: line.baseCredit }
  })
  const baseDebit = lines.reduce((sum, line) => sum.plus(line.baseDebit), new Prisma.Decimal(0))
  const baseCredit = lines.reduce((sum, line) => sum.plus(line.baseCredit), new Prisma.Decimal(0))
  if (!baseDebit.eq(baseCredit)) throw new BusinessRuleError("The original journal requires functional-currency balance review.", "REVIEW_REQUIRED")
  const period = await getOpenPeriodForDate(organizationId, occurredAt, tx)
  const affectedPeriodIds = await lockJournalReversalClosePeriodsInTx(tx, organizationId, {
    originalPeriodId: original.periodId, originalEntryDate: original.entryDate,
    reversalPeriodId: period.id, reversalDate: occurredAt, additionalEvidenceDates: [originalDate, link.sourceDate],
    includeLaterPeriods: sourceType === "GOODS_RECEIPT" || original.lines.some(line => line.account.syscohadaClass?.startsWith("3")),
    includeAllPeriods: sourceType === "SUPPLIER_INVOICE",
  })
  const open = await tx.accountingPeriod.count({ where: { organizationId, id: { in: [...new Set([original.periodId, period.id])] }, status: "OPEN" } })
  if (open !== new Set([original.periodId, period.id]).size) throw new BusinessRuleError("The original and correction accounting periods must both be open.", "PERIOD_UNAVAILABLE")
  return { transaction: tx, input, original: { ...original, lines }, originalTotal: debit, reversalPeriodId: period.id, affectedPeriodIds }
}

type Prepared = Awaited<ReturnType<typeof preparePostedPurchaseDocumentReversalInTx>>
export async function postPostedPurchaseDocumentReversalInTx(
  tx: Prisma.TransactionClient,
  prepared: Prepared,
  input: { correctionId: string; sourceNumber: string; actorId: string; reason: string; documentHash: string },
) {
  if (prepared.transaction !== tx) throw new ConflictError("The correction is outside its prepared transaction.")
  const { original, reversalPeriodId, input: scope } = prepared
  const { organizationId, occurredAt } = scope
  const { sourceType, prefix } = postingKinds[scope.sourceType]
  const postingPurpose = sourceType
  const metadata = { originalSourceId: scope.sourceId, originalJournalEntryId: original.id, documentHash: input.documentHash, reason: input.reason }
  const batch = await createLedgerPostingBatch({
    organizationId, periodId: reversalPeriodId, sourceType, sourceId: input.correctionId, postingPurpose,
    idempotencyKey: `${sourceType}:${input.correctionId}:reverse`, metadata,
  }, tx)
  const now = new Date()
  const ledgerBatch = await tx.ledgerPostingBatch.update({ where: { id: batch.id }, data: { status: "POSTED", postedAt: now } })
  const reversal = await tx.journalEntry.create({ data: {
    organizationId, sourceType, sourceId: input.correctionId, postingPurpose, postingBatchId: ledgerBatch.id, periodId: reversalPeriodId,
    journalId: original.journalId, entryDate: occurredAt, entryNumber: `${prefix}-${input.correctionId}`, status: "POSTED", currency: original.currency,
    memo: input.reason, reference: input.sourceNumber, reversalOfEntryId: original.id, postedAt: now, postedById: input.actorId, createdById: input.actorId,
    lines: { create: original.lines.map(line => ({
      organizationId, accountId: line.accountId, lineNumber: line.lineNumber, description: line.description,
      debit: line.credit, credit: line.debit, currency: line.currency, exchangeRate: line.exchangeRate,
      baseDebit: line.baseCredit, baseCredit: line.baseDebit,
      locationId: line.locationId, customerId: line.customerId, supplierId: line.supplierId, itemId: line.itemId,
      dimensions: line.dimensions ?? undefined, metadata: line.metadata ?? undefined,
    })) },
  } })
  await tx.journalEntry.update({ where: { id: original.id }, data: { status: "REVERSED", reversedAt: now, reversedById: input.actorId } })
  await tx.ledgerPostingBatch.update({ where: { id: scope.postingBatchId }, data: { status: "REVERSED", reversedAt: now } })
  const link = await linkAccountingSource({
    organizationId, sourceType, sourceId: input.correctionId, sourceNumber: input.sourceNumber, sourceDate: occurredAt,
    postingBatchId: ledgerBatch.id, journalEntryId: reversal.id, metadata,
  }, tx)
  await tx.ledgerAuditEvent.create({ data: {
    organizationId, actorId: input.actorId, action: "POSTED_PURCHASE_DOCUMENT_REVERSED", resourceType: sourceType,
    resourceId: input.correctionId, postingBatchId: ledgerBatch.id, journalEntryId: reversal.id,
    message: `Reversed journal ${original.entryNumber} from its original purchase document.`, metadata,
  } })
  return { ledgerBatch, journalEntryId: reversal.id, accountingSourceLinkId: link.id }
}

export async function invalidatePostedPurchaseDocumentReversalCloseInTx(
  tx: Prisma.TransactionClient,
  prepared: Prepared,
  posting: Awaited<ReturnType<typeof postPostedPurchaseDocumentReversalInTx>>,
  input: { correctionId: string; actorId: string; documentHash: string },
) {
  if (prepared.transaction !== tx) throw new ConflictError("The correction is outside its prepared transaction.")
  const { original, input: scope, reversalPeriodId, affectedPeriodIds } = prepared
  await recordOrderedReversedJournalCloseInvalidationsInTx(tx, scope.organizationId, {
    originalJournalEntryId: original.id, reversalJournalEntryId: posting.journalEntryId,
    originalPeriodId: original.periodId, reversalPeriodId, reversalDate: scope.occurredAt,
    affectedPeriodIds, correlationId: posting.ledgerBatch.id,
  }, { actorId: input.actorId })
  if (scope.sourceType === "GOODS_RECEIPT") await recordInventoryValuationCloseInvalidationInTx(tx, {
    organizationId: scope.organizationId, sourceId: input.correctionId, periodId: reversalPeriodId,
    occurredAt: scope.occurredAt, affectedPeriodIds, actorId: input.actorId, documentHash: input.documentHash,
  })
}
