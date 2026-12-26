import "server-only"
import { Prisma, type BusinessEvent } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { lockJournalReversalCatalogInTx } from "@/services/accounting/journal-reversal-order.service"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { invoicePostingAuthority, invoiceLedgerRecoveryScopeSchema, type InvoiceLedgerRecoveryScope } from "./invoice-ledger-recovery-authority"
import { invoicePreparationSourceHash } from "./invoice-source-evidence"
import { readInvoiceReceiptRecognition } from "./invoice-receipt-recognition"
import { invoiceReversalApprovalSchema, invoiceReversalDraftSchema, invoiceReversalRecordedRequestSchema, invoiceReversalRequestSchema, invoiceReversalResultSchema, invoiceReversalReviewSchema, invoiceReversalSearchSchema, type InvoiceReversalDraft } from "./supplier-invoice-reversal-contracts"
import { evidenceRecord, invoiceReversalApprovalKey, invoiceReversalEventType, invoiceReversalLedgerReference, invoiceReversalRequestEventType, invoiceReversalRequestKey, readInvoiceReversalRequestEvent, readInvoiceReversalResult, readSupplierInvoiceReversalEvidence } from "./supplier-invoice-reversal-evidence"
import { invalidatePostedPurchaseDocumentReversalCloseInTx, postPostedPurchaseDocumentReversalInTx, preparePostedPurchaseDocumentReversalInTx } from "./posted-purchase-document-reversal-ledger"

const evidenceRequired = () => new BusinessRuleError("The posted invoice, receipt allocation, or reversal evidence needs accounting review.", "INVOICE_EVIDENCE_REQUIRED")

const readRequest = (event: BusinessEvent) => {
  const request = readInvoiceReversalRequestEvent(event)
  if (!request) throw evidenceRequired()
  return request
}

async function transaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await db.$transaction(run, { timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }) }
    catch (error) {
      const retryable = error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2034" || (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code))))
      if (!retryable) throw error
      if (attempt >= 2) throw new ConflictError("Concurrent supplier activity interrupted invoice reversal. Retry the same request.")
    }
  }
}

async function findRequest(tx: Prisma.TransactionClient, scope: InvoiceLedgerRecoveryScope, invoiceId: string, correctionId: string) {
  const event = await tx.businessEvent.findFirst({
    where: { id: correctionId, organizationId: scope.organizationId, eventType: invoiceReversalRequestEventType, sourceType: "SUPPLIER_INVOICE", sourceId: invoiceId },
  })
  if (!event) throw new NotFoundError("Invoice reversal request is unavailable.")
  return readRequest(event)
}

async function plan(tx: Prisma.TransactionClient, scope: InvoiceLedgerRecoveryScope, draft: InvoiceReversalDraft) {
  const { organizationId } = scope
  const postingDate = new Date(draft.postingDate + "T00:00:00Z")
  if (draft.postingDate > new Date().toISOString().slice(0, 10)) throw new BusinessRuleError("Choose today's date or an earlier open posting date.")
  await lockJournalReversalCatalogInTx(tx, organizationId)
  await tx.$queryRaw`SELECT s.id FROM suppliers s JOIN supplier_invoices i ON i."supplierId" = s.id WHERE i.id = ${draft.invoiceId} AND i."organizationId" = ${organizationId} AND s."organizationId" = ${organizationId} FOR UPDATE OF s`
  await tx.$queryRaw`SELECT id FROM supplier_invoices WHERE id = ${draft.invoiceId} AND "organizationId" = ${organizationId} FOR UPDATE`
  const invoice = await tx.supplierInvoice.findFirst({
    where: { id: draft.invoiceId, organizationId, deletedAt: null },
    include: {
      supplier: { select: { organizationId: true, name: true } },
      threeWayMatches: true, lines: { orderBy: { id: "asc" } },
      _count: { select: { paymentAllocations: true, supplierCreditNotes: true, invoiceOnlyCredits: true } },
    },
  })
  if (!invoice || invoice.supplier.organizationId !== organizationId) throw new NotFoundError("Supplier invoice is unavailable.")
  if (invoice.status === "CANCELLED" && invoice.reversalBusinessEventId) throw new ConflictError("This invoice already has a posted reversal.")
  if (!invoice.amountPaid.isZero() || invoice._count.paymentAllocations || invoice.status === "PAYMENT_PENDING" || invoice.status === "PAID") throw new BusinessRuleError("Resolve the payment allocation through its owning process before reversing this invoice.")
  if (invoice._count.supplierCreditNotes || invoice._count.invoiceOnlyCredits) throw new BusinessRuleError("This invoice has supplier credits. Review their accounting before reversing the invoice.")
  if (invoice.openingRevisionId || invoice.openingSourceId) throw new BusinessRuleError("Opening payables require the opening-position correction process.")
  if (invoice.status !== "POSTED" || !invoice.postedAt || !invoice.postedBusinessEventId || !invoice.ledgerPostingBatchId ||
    !invoice.createdById || !invoice.approvedById || invoice.createdById === invoice.approvedById || invoice.total.lte(0)) throw evidenceRequired()
  if (draft.postingDate < invoice.invoiceDate.toISOString().slice(0, 10)) throw new BusinessRuleError("The reversal posting date cannot precede the invoice date.")

  const approval = await tx.businessEvent.findFirst({ where: { organizationId, id: invoice.postedBusinessEventId } })
  const payload = evidenceRecord(approval?.payload)
  if (!approval || approval.eventType !== "purchase.supplier_invoice.posted" || approval.eventSource !== "INTERNAL" ||
    approval.schemaVersion !== 1 || approval.status !== "APPLIED" || !approval.processedAt ||
    approval.sourceType !== "SUPPLIER_INVOICE" || approval.sourceId !== invoice.id || approval.actorId !== invoice.approvedById ||
    approval.occurredAt.getTime() !== invoice.postedAt.getTime() || approval.postingBatchId !== invoice.ledgerPostingBatchId ||
    approval.payloadHash !== hashBusinessPayload(approval.payload) ||
    evidenceRecord(approval.metadata).makerCheckerVerified !== true || payload.invoiceId !== invoice.id ||
    payload.supplierId !== invoice.supplierId || payload.invoiceNumber !== invoice.invoiceNumber ||
    payload.total !== invoice.total.toFixed(2) || payload.currency !== invoice.currency ||
    payload.makerId !== invoice.createdById || payload.approverId !== invoice.approvedById ||
    payload.ledgerPostingBatchId !== invoice.ledgerPostingBatchId) throw evidenceRequired()
  const documentHash = invoice.documentHash ?? `sha256:${hashBusinessPayload({ invoiceId: invoice.id, supplierId: invoice.supplierId, invoiceNumber: invoice.invoiceNumber, total: invoice.total.toFixed(2), currency: invoice.currency })}`
  if (approval.documentHash !== documentHash || !invoice.threeWayMatches.some(match => match.id === payload.threeWayMatchId && match.organizationId === organizationId && match.status === payload.matchStatus && ["MATCHED", "APPROVED_EXCEPTION"].includes(match.status))) throw evidenceRequired()

  const receiptLineIds = [...new Set(invoice.lines.flatMap(line => line.goodsReceiptLineId ? [line.goodsReceiptLineId] : []))]
  if (!receiptLineIds.length || invoice.lines.some(line => line.organizationId !== organizationId || !line.goodsReceiptLineId)) throw evidenceRequired()
  const receiptCount = await tx.goodsReceiptLine.count({
    where: { id: { in: receiptLineIds }, goodsReceipt: { organizationId, deletedAt: null, status: { in: ["RECEIVED", "COMPLETED"] }, purchaseOrder: { supplierId: invoice.supplierId, organizationId } } },
  })
  if (receiptCount !== receiptLineIds.length) throw evidenceRequired()
  if (await tx.purchaseReturnLine.findFirst({ where: { organizationId, sourceGoodsReceiptLineId: { in: receiptLineIds } }, select: { id: true } })) {
    throw new BusinessRuleError("A linked receipt has supplier-return activity. Review the dependent return and claim before reversing the invoice.")
  }
  const recognition = evidenceRecord(invoice.metadata).receiptRecognition
  if (recognition !== undefined || payload.receiptRecognitionHash !== undefined) {
    if (!recognition || payload.receiptRecognitionHash !== hashBusinessPayload(recognition)) throw evidenceRequired()
    readInvoiceReceiptRecognition(recognition, { organizationId, supplierId: invoice.supplierId, invoiceId: invoice.id,
      currency: invoice.currency, subtotal: invoice.subtotal, total: invoice.total, taxAmount: invoice.taxAmount, lines: invoice.lines })
  }
  const later = await tx.supplierInvoice.findMany({
    where: { organizationId, id: { not: invoice.id }, postedAt: { gte: invoice.postedAt },
      lines: { some: { goodsReceiptLineId: { in: receiptLineIds } } } }, orderBy: { id: "asc" },
  })
  for (const dependent of later) {
    if (await readSupplierInvoiceReversalEvidence(tx, dependent)) continue
    throw new BusinessRuleError("Another posted invoice depends on this receipt allocation. Review the newest invoice first.")
  }

  const liabilities = await tx.supplierLedgerEntry.findMany({
    where: { organizationId, referenceId: invoice.id, referenceType: { in: ["SUPPLIER_INVOICE", invoiceReversalLedgerReference] } }, take: 2,
  })
  const liability = liabilities[0]
  if (liabilities.length !== 1 || liability.referenceType !== "SUPPLIER_INVOICE" || liability.type !== "PURCHASE" ||
    liability.supplierId !== invoice.supplierId || !liability.debit.eq(invoice.total) || !liability.credit.isZero() ||
    liability.entryDate.getTime() !== invoice.invoiceDate.getTime()) throw evidenceRequired()
  const sourceLink = await tx.accountingSourceLink.findMany({
    where: { organizationId, sourceType: "SUPPLIER_INVOICE", sourceId: invoice.id, postingBatchId: invoice.ledgerPostingBatchId },
    select: { id: true, journalEntryId: true }, take: 2,
  })
  if (sourceLink.length !== 1 || !sourceLink[0].journalEntryId) throw evidenceRequired()
  const ledger = await preparePostedPurchaseDocumentReversalInTx(tx, { organizationId, sourceType: "SUPPLIER_INVOICE",
    sourceId: invoice.id, postingBatchId: invoice.ledgerPostingBatchId, journalEntryId: sourceLink[0].journalEntryId,
    originalDate: invoice.invoiceDate, occurredAt: postingDate })
  const ap = ledger.original.lines.filter(line => line.account.mappingKey === "ACCOUNTS_PAYABLE")
  const postedPayable = ap.reduce((sum, line) => sum.plus(line.credit).minus(line.debit), new Prisma.Decimal(0))
  if (!postedPayable.eq(invoice.total) || ledger.original.currency !== invoice.currency ||
    ap.some(line => line.supplierId !== invoice.supplierId || !line.debit.isZero())) throw evidenceRequired()
  const revision = hashBusinessPayload({
    version: 1, organizationId, draft: { invoiceId: draft.invoiceId, postingDate: draft.postingDate, reason: draft.reason },
    invoice: invoicePreparationSourceHash(invoice), approval: approval.payloadHash,
    liability, ledger: ledger.original, reversalPeriods: ledger.affectedPeriodIds,
  })
  const preview = {
    invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, supplierName: invoice.supplier.name, currency: invoice.currency,
    amount: invoice.total.toFixed(2), reason: draft.reason, postingDate: draft.postingDate, journalNumber: ledger.original.entryNumber,
    lines: ledger.original.lines.map(line => ({ id: line.id, account: line.account.code, debit: line.credit.toFixed(2), credit: line.debit.toFixed(2) })),
    revision,
  }
  return { invoice, ledger, approval, preview }
}

export async function loadSupplierInvoiceReversal(searchInput: unknown, scopeInput: unknown) {
  const search = invoiceReversalSearchSchema.parse(searchInput), scope = invoiceLedgerRecoveryScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    await invoicePostingAuthority(tx, scope, "load", "reversal")
    const invoices = await tx.supplierInvoice.findMany({
      where: { organizationId: scope.organizationId, deletedAt: null, status: { in: ["POSTED", "PAYMENT_PENDING", "PAID"] },
        invoiceNumber: { contains: search, mode: "insensitive" }, supplier: { organizationId: scope.organizationId } },
      select: { id: true, invoiceNumber: true, total: true, currency: true, supplier: { select: { name: true } } },
      orderBy: [{ invoiceDate: "desc" }, { id: "desc" }], take: 26,
    })
    const selected = invoices.slice(0, 25)
    const requests = selected.length ? await tx.businessEvent.findMany({
      where: { organizationId: scope.organizationId, eventSource: "INTERNAL", status: "APPLIED", sourceType: "SUPPLIER_INVOICE",
        sourceId: { in: selected.map(invoice => invoice.id) }, eventType: invoiceReversalRequestEventType },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }], distinct: ["sourceId"], take: selected.length,
    }) : []
    const byInvoice = new Map(requests.map(event => {
      const request = readRequest(event)
      return [request.invoiceId, { correctionId: request.correctionId, ownRequest: request.requestedById === scope.actorId }]
    }))
    return {
      rows: selected.map(invoice => ({ id: invoice.id, invoiceNumber: invoice.invoiceNumber, total: invoice.total.toFixed(2),
        currency: invoice.currency, supplierName: invoice.supplier.name, request: byInvoice.get(invoice.id) ?? null })),
      truncated: invoices.length > selected.length,
    }
  })
}

export async function reviewSupplierInvoiceReversal(input: unknown, scopeInput: unknown) {
  const draft = invoiceReversalDraftSchema.parse(input), scope = invoiceLedgerRecoveryScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    const { fresh } = await invoicePostingAuthority(tx, scope, "review", "reversal")
    return { ...((await plan(tx, scope, draft)).preview), requiresFreshAuth: !fresh }
  })
}

export async function reviewRequestedSupplierInvoiceReversal(input: unknown, scopeInput: unknown) {
  const query = invoiceReversalReviewSchema.parse(input), scope = invoiceLedgerRecoveryScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    const { fresh } = await invoicePostingAuthority(tx, scope, "review", "reversal")
    const request = await findRequest(tx, scope, query.invoiceId, query.correctionId)
    const { preview } = await plan(tx, scope, request)
    return { ...preview, correctionId: request.correctionId, ownRequest: request.requestedById === scope.actorId,
      stale: preview.revision !== request.reviewedRevision, requiresFreshAuth: !fresh, requestedAt: request.requestedAt }
  })
}

async function lockCommand(tx: Prisma.TransactionClient, organizationId: string, key: string) {
  const lock = JSON.stringify(["supplier-invoice-reversal", organizationId, key])
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))::text`
  return tx.businessEvent.findFirst({ where: { organizationId, eventSource: "INTERNAL", idempotencyKey: key } })
}

export async function requestSupplierInvoiceReversal(input: unknown, scopeInput: unknown) {
  const command = invoiceReversalRequestSchema.parse(input), scope = invoiceLedgerRecoveryScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    await invoicePostingAuthority(tx, scope, "submit", "reversal")
    const key = invoiceReversalRequestKey(command.idempotencyKey), commandHash = hashBusinessPayload(command)
    const existing = await lockCommand(tx, scope.organizationId, key)
    if (existing) {
      if (existing.actorId !== scope.actorId || evidenceRecord(existing.payload).commandHash !== commandHash) throw new IdempotencyConflictError()
      return { ...readRequest(existing), replayed: true }
    }
    const { preview } = await plan(tx, scope, { invoiceId: command.invoiceId, postingDate: command.postingDate, reason: command.reason })
    if (preview.revision !== command.expectedRevision) throw new ConflictError("Invoice or posting evidence changed. Review the current invoice before requesting reversal.")
    await invoicePostingAuthority(tx, scope, "submit", "reversal")
    const request = invoiceReversalRecordedRequestSchema.parse({ organizationId: scope.organizationId, invoiceId: command.invoiceId,
      postingDate: command.postingDate, reason: command.reason, requestedById: scope.actorId,
      requestReference: command.idempotencyKey, reviewedRevision: command.expectedRevision })
    const requestedAt = new Date()
    const recorded = await recordBusinessEventInTx(tx, {
      organizationId: scope.organizationId, eventType: invoiceReversalRequestEventType, eventSource: "INTERNAL",
      schemaVersion: 1, idempotencyKey: key, actorId: scope.actorId, sourceType: "SUPPLIER_INVOICE", sourceId: command.invoiceId,
      occurredAt: requestedAt, payload: { commandHash, request },
    })
    await markBusinessEventAppliedInTx(tx, scope.organizationId, recorded.event.id)
    return { ...request, correctionId: recorded.event.id, requestedAt: requestedAt.toISOString(), replayed: false }
  })
}

export async function approveSupplierInvoiceReversal(input: unknown, scopeInput: unknown) {
  const command = invoiceReversalApprovalSchema.parse(input), scope = invoiceLedgerRecoveryScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    await invoicePostingAuthority(tx, scope, "submit", "reversal")
    const key = invoiceReversalApprovalKey(command.idempotencyKey), commandHash = hashBusinessPayload(command)
    const existing = await lockCommand(tx, scope.organizationId, key)
    if (existing) {
      if (existing.actorId !== scope.actorId || evidenceRecord(existing.payload).commandHash !== commandHash) throw new IdempotencyConflictError()
      const invoice = await tx.supplierInvoice.findFirst({ where: { organizationId: scope.organizationId, id: command.invoiceId } })
      const proof = invoice && invoice.reversalBusinessEventId === existing.id && await readSupplierInvoiceReversalEvidence(tx, invoice)
      if (!proof || proof.correctionId !== command.correctionId || !readInvoiceReversalResult(existing)) throw evidenceRequired()
      return { ...proof, replayed: true }
    }

    const request = await findRequest(tx, scope, command.invoiceId, command.correctionId)
    if (request.requestedById === scope.actorId) throw new BusinessRuleError("Ask another authorised AP operator to approve this reversal.", "SOD_VIOLATION")
    const { invoice, ledger, approval, preview } = await plan(tx, scope, request)
    if (request.reviewedRevision !== command.expectedRevision || preview.revision !== command.expectedRevision) {
      throw new ConflictError("The requested reversal is stale. Review the current invoice and request reversal again.")
    }
    await invoicePostingAuthority(tx, scope, "submit", "reversal")
    const documentHash = `sha256:${hashBusinessPayload({ commandHash, request, originalApprovalId: approval.id, originalDocumentHash: approval.documentHash })}`
    const posting = await postPostedPurchaseDocumentReversalInTx(tx, ledger, {
      correctionId: command.correctionId, sourceNumber: invoice.invoiceNumber, actorId: scope.actorId, reason: request.reason, documentHash,
    })
    const supplier = await tx.supplier.update({ where: { id: invoice.supplierId }, data: { currentBalance: { decrement: invoice.total } },
      select: { currentBalance: true } })
    const adjustment = await tx.supplierLedgerEntry.create({ data: {
      organizationId: scope.organizationId, supplierId: invoice.supplierId, entryDate: new Date(request.postingDate + "T00:00:00Z"),
      type: "ADJUSTMENT", debit: 0, credit: invoice.total, balanceAfter: supplier.currentBalance,
      description: `Reversal of supplier invoice ${invoice.invoiceNumber}`, referenceType: invoiceReversalLedgerReference, referenceId: invoice.id,
    } })
    const occurredAt = new Date()
    const result = invoiceReversalResultSchema.parse({
      organizationId: scope.organizationId, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, supplierId: invoice.supplierId,
      amount: invoice.total.toFixed(2), currency: invoice.currency, correctionId: command.correctionId,
      requestedById: request.requestedById, approvedById: scope.actorId, postingDate: request.postingDate, occurredAt: occurredAt.toISOString(),
      originalPostingBatchId: invoice.ledgerPostingBatchId, originalJournalEntryId: ledger.original.id,
      postingBatchId: posting.ledgerBatch.id, journalEntryId: posting.journalEntryId, supplierLedgerEntryId: adjustment.id,
      accountingSourceLinkId: posting.accountingSourceLinkId, requestReference: command.idempotencyKey, reviewedRevision: command.expectedRevision,
    })
    const recorded = await recordBusinessEventInTx(tx, {
      organizationId: scope.organizationId, eventType: invoiceReversalEventType, eventSource: "INTERNAL", schemaVersion: 1,
      idempotencyKey: key, actorId: scope.actorId, sourceType: invoiceReversalLedgerReference, sourceId: command.correctionId,
      postingBatchId: posting.ledgerBatch.id, documentHash, occurredAt, payload: { commandHash, result },
    })
    const cancelled = await tx.supplierInvoice.updateMany({ where: { id: invoice.id, organizationId: scope.organizationId, status: "POSTED", reversalBusinessEventId: null },
      data: { status: "CANCELLED", cancelledAt: occurredAt, reversalBusinessEventId: recorded.event.id } })
    if (cancelled.count !== 1) throw new ConflictError("The invoice changed before reversal could be recorded.")
    await markBusinessEventAppliedInTx(tx, scope.organizationId, recorded.event.id)
    await invalidatePostedPurchaseDocumentReversalCloseInTx(tx, ledger, posting, {
      correctionId: command.correctionId, actorId: scope.actorId, documentHash,
    })
    return { ...result, replayed: false }
  })
}
