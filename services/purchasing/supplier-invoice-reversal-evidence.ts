import "server-only"
import type { BusinessEvent, Prisma } from "@prisma/client"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { invoiceReversalRecordedRequestSchema, invoiceReversalResultSchema, type InvoiceReversalResult } from "./supplier-invoice-reversal-contracts"

export const invoiceReversalEventType = "purchase.supplier_invoice.reversed"
export const invoiceReversalRequestEventType = "purchase.supplier_invoice.reversal_requested"
export const invoiceReversalLedgerReference = "SUPPLIER_INVOICE_REVERSAL"
export const invoiceReversalRequestKey = (reference: string) => `invoice-reversal-request:${reference}`
export const invoiceReversalApprovalKey = (reference: string) => `invoice-reversal-approval:${reference}`

export const evidenceRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}

export type ReversedInvoiceSource = {
  id: string
  organizationId: string
  supplierId: string
  invoiceNumber: string
  total: Prisma.Decimal
  amountPaid: Prisma.Decimal
  currency: string
  status: string
  cancelledAt: Date | null
  ledgerPostingBatchId: string | null
  reversalBusinessEventId: string | null
}

export function readInvoiceReversalResult(event: BusinessEvent): InvoiceReversalResult | null {
  const data = invoiceReversalResultSchema.safeParse(evidenceRecord(event.payload).result)
  if (!data.success || event.eventType !== invoiceReversalEventType || event.eventSource !== "INTERNAL" ||
    event.schemaVersion !== 1 || event.status !== "APPLIED" || !event.processedAt ||
    event.sourceType !== invoiceReversalLedgerReference || event.sourceId !== data.data.correctionId ||
    event.organizationId !== data.data.organizationId || event.actorId !== data.data.approvedById ||
    data.data.requestedById === data.data.approvedById || event.postingBatchId !== data.data.postingBatchId ||
    event.occurredAt.toISOString() !== data.data.occurredAt || !event.documentHash ||
    event.idempotencyKey !== invoiceReversalApprovalKey(data.data.requestReference) ||
    event.payloadHash !== hashBusinessPayload(event.payload)) return null
  return data.data
}

export function readInvoiceReversalRequestEvent(event: BusinessEvent) {
  const result = invoiceReversalRecordedRequestSchema.safeParse(evidenceRecord(event.payload).request)
  if (!result.success || event.eventType !== invoiceReversalRequestEventType || event.eventSource !== "INTERNAL" ||
    event.schemaVersion !== 1 || event.status !== "APPLIED" || !event.processedAt || event.organizationId !== result.data.organizationId ||
    event.sourceType !== "SUPPLIER_INVOICE" || event.sourceId !== result.data.invoiceId ||
    event.actorId !== result.data.requestedById || event.idempotencyKey !== invoiceReversalRequestKey(result.data.requestReference) ||
    event.payloadHash !== hashBusinessPayload(event.payload)) return null
  return { ...result.data, correctionId: event.id, requestedAt: event.occurredAt.toISOString() }
}

export async function readSupplierInvoiceReversalEvidence(
  tx: Pick<Prisma.TransactionClient, "businessEvent" | "supplierLedgerEntry" | "journalEntry" | "ledgerPostingBatch" | "accountingSourceLink">,
  invoice: ReversedInvoiceSource,
): Promise<InvoiceReversalResult | null> {
  if (!invoice.reversalBusinessEventId || !invoice.cancelledAt || invoice.status !== "CANCELLED" || !invoice.amountPaid.isZero()) return null
  const event = await tx.businessEvent.findFirst({ where: { organizationId: invoice.organizationId, id: invoice.reversalBusinessEventId } })
  const proof = event && readInvoiceReversalResult(event)
  if (!proof || proof.invoiceId !== invoice.id || proof.invoiceNumber !== invoice.invoiceNumber ||
    proof.supplierId !== invoice.supplierId || proof.amount !== invoice.total.toFixed(2) ||
    proof.currency !== invoice.currency || proof.originalPostingBatchId !== invoice.ledgerPostingBatchId ||
    proof.occurredAt !== invoice.cancelledAt.toISOString()) return null
  const [ledgers, entries, batch, originalBatch, link, requestEvent] = await Promise.all([
    tx.supplierLedgerEntry.findMany({
      where: { organizationId: invoice.organizationId, referenceId: invoice.id, referenceType: { in: ["SUPPLIER_INVOICE", invoiceReversalLedgerReference] } },
      take: 3,
    }),
    tx.journalEntry.findMany({
      where: { organizationId: invoice.organizationId, id: { in: [proof.journalEntryId, proof.originalJournalEntryId] } },
      include: { lines: { orderBy: { lineNumber: "asc" } }, reversedByEntries: { select: { id: true } } },
    }),
    tx.ledgerPostingBatch.findFirst({ where: { id: proof.postingBatchId, organizationId: invoice.organizationId, sourceType: invoiceReversalLedgerReference, sourceId: proof.correctionId, postingPurpose: invoiceReversalLedgerReference, status: "POSTED", reversedAt: null, postedAt: { not: null } } }),
    tx.ledgerPostingBatch.findFirst({ where: { id: proof.originalPostingBatchId, organizationId: invoice.organizationId, sourceType: "SUPPLIER_INVOICE", sourceId: invoice.id, postingPurpose: "SUPPLIER_INVOICE", status: "REVERSED", reversedAt: { not: null } } }),
    tx.accountingSourceLink.findFirst({ where: { id: proof.accountingSourceLinkId, organizationId: invoice.organizationId, sourceType: invoiceReversalLedgerReference, sourceId: proof.correctionId, postingBatchId: proof.postingBatchId, journalEntryId: proof.journalEntryId } }),
    tx.businessEvent.findFirst({ where: { id: proof.correctionId, organizationId: invoice.organizationId } }),
  ])
  const liability = ledgers.find(row => row.referenceType === "SUPPLIER_INVOICE")
  const adjustment = ledgers.find(row => row.referenceType === invoiceReversalLedgerReference)
  const entry = entries.find(row => row.id === proof.journalEntryId)
  const original = entries.find(row => row.id === proof.originalJournalEntryId)
  const request = requestEvent && readInvoiceReversalRequestEvent(requestEvent)
  if (!request || request.invoiceId !== proof.invoiceId || request.requestedById !== proof.requestedById ||
    request.reviewedRevision !== proof.reviewedRevision || request.postingDate !== proof.postingDate || request.requestedAt > proof.occurredAt ||
    ledgers.length !== 2 || !liability || liability.supplierId !== invoice.supplierId || liability.type !== "PURCHASE" ||
    !liability.debit.eq(invoice.total) || !liability.credit.isZero() ||
    !adjustment || adjustment.id !== proof.supplierLedgerEntryId || adjustment.supplierId !== invoice.supplierId ||
    adjustment.type !== "ADJUSTMENT" || !adjustment.debit.isZero() || !adjustment.credit.eq(invoice.total) ||
    adjustment.entryDate.toISOString().slice(0, 10) !== proof.postingDate ||
    !batch || !originalBatch || !link || !entry || !original || original.sourceType !== "SUPPLIER_INVOICE" || original.sourceId !== invoice.id ||
    original.status !== "REVERSED" || original.postingBatchId !== proof.originalPostingBatchId ||
    original.reversedByEntries.length !== 1 || original.reversedByEntries[0].id !== entry.id ||
    entry.status !== "POSTED" || entry.sourceType !== invoiceReversalLedgerReference || entry.sourceId !== proof.correctionId ||
    entry.postingBatchId !== batch.id || entry.reversalOfEntryId !== original.id || entry.reversedByEntries.length ||
    entry.entryDate.getTime() !== adjustment.entryDate.getTime() ||
    original.lines.length !== entry.lines.length || !entry.lines.length ||
    original.lines.some((line, index) => {
      const inverse = entry.lines[index]
      return inverse.accountId !== line.accountId || inverse.currency !== line.currency ||
        inverse.organizationId !== invoice.organizationId || line.organizationId !== invoice.organizationId ||
        inverse.lineNumber !== line.lineNumber || inverse.locationId !== line.locationId ||
        inverse.customerId !== line.customerId || inverse.supplierId !== line.supplierId || inverse.itemId !== line.itemId ||
        !inverse.exchangeRate.eq(line.exchangeRate) || !inverse.debit.eq(line.credit) || !inverse.credit.eq(line.debit) ||
        !inverse.baseDebit?.eq(line.baseCredit ?? line.credit) || !inverse.baseCredit?.eq(line.baseDebit ?? line.debit) ||
        hashBusinessPayload(inverse.dimensions) !== hashBusinessPayload(line.dimensions)
    })) return null
  return proof
}
