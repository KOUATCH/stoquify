import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { invoicePreparationCaptureSchema, invoicePreparationDecisionSchema, type InvoicePreparationDraft } from "./invoice-preparation-contracts"
import type { InvoicePreparationScope } from "./invoice-preparation-authority"
import { invoiceCorrectionCommandSchema } from "./invoice-correction-contracts"
import { isInvoiceCaptureDocumentReference, isInvoiceCapturePreparationValidInTx, resolveInvoiceCaptureForPreparationInTx } from "./invoice-capture-binding"
import { invoicePreparationSourceHash } from "./invoice-source-evidence"

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
type Source = Prisma.SupplierInvoiceGetPayload<{ include: { lines: true; threeWayMatches: true } }>

const captureEvidence = "captured_document_reference_and_file_hash"

export function invoicePreparationDocumentEvidence(capture: InvoicePreparationDraft["capture"]) {
  return capture
    ? { documentEvidence: captureEvidence, capture }
    : { documentEvidence: "maker_supplied_reference_and_file_hash" }
}

export async function verifyInvoicePreparationDocumentInTx(
  tx: Prisma.TransactionClient,
  draft: InvoicePreparationDraft,
  { organizationId, actorId }: InvoicePreparationScope,
  invoiceId?: string,
) {
  if (!draft.capture) {
    if (isInvoiceCaptureDocumentReference(draft.documentReference)) {
      throw new BusinessRuleError("Select the captured invoice or enter separate document evidence.", "INVOICE_EVIDENCE_REQUIRED")
    }
    return null
  }
  const source = await resolveInvoiceCaptureForPreparationInTx(tx, {
    organizationId, actorId, supplierId: draft.supplierId, capture: draft.capture, invoiceId,
  })
  if (source.documentReference !== draft.documentReference || source.documentSha256 !== draft.documentSha256) {
    throw new BusinessRuleError("The document evidence changed. Review the captured invoice again.", "INVOICE_EVIDENCE_REQUIRED")
  }
  return source
}

export function assertCapturedInvoiceTotals(
  source: { subtotal?: string; tax?: string; total?: string } | null,
  totals: { subtotal: Prisma.Decimal; tax: Prisma.Decimal; total: Prisma.Decimal },
) {
  if (!source) return
  const values = [[source.subtotal, totals.subtotal], [source.tax, totals.tax], [source.total, totals.total]] as const
  if (!values.every(([value, amount]) => typeof value === "string" && /^\d+(?:\.\d{1,2})?$/.test(value) && amount.eq(value))) {
    throw new BusinessRuleError("The invoice draft must match the captured subtotal, tax and total. Review the PDF or enter the invoice manually.", "INVOICE_EVIDENCE_REQUIRED")
  }
}

export async function readInvoicePreparationEvidence(tx: Prisma.TransactionClient, invoice: Source, organizationId: string) {
  const pointer = record(invoice.metadata).currentPreparationEventId
  const corrected = pointer !== undefined && pointer !== null
  const event = await tx.businessEvent.findFirst({ where: { organizationId, sourceType: "SUPPLIER_INVOICE", sourceId: invoice.id, ...(corrected ? { id: typeof pointer === "string" ? pointer : "", eventType: "purchase.supplier_invoice.reprepared" } : { eventType: "purchase.supplier_invoice.prepared", idempotencyKey: invoice.idempotencyKey ?? "" }) } })
  const prepared = invoicePreparationDecisionSchema.safeParse(record(event?.payload).result)
  const payload = record(event?.payload), correction = corrected ? invoiceCorrectionCommandSchema.safeParse(payload.command) : null
  const correctionValid = !corrected || !!correction?.success && prepared.success && payload.commandHash === hashBusinessPayload(correction.data) && correction.data.draft.invoiceId === invoice.id && correction.data.idempotencyKey === prepared.data.requestReference && correction.data.expectedRevision === prepared.data.reviewedRevision && correction.data.draft.reason === payload.reason && correction.data.draft.preparation.documentReference === prepared.data.documentReference && correction.data.draft.preparation.documentSha256 === prepared.data.documentSha256 && typeof payload.beforeSourceHash === "string" && /^[a-f0-9]{64}$/.test(payload.beforeSourceHash)
  const valid = !!event && prepared.success && invoice.organizationId === organizationId && !!invoice.createdById && event.eventSource === "INTERNAL" && event.schemaVersion === 1 && event.status === "APPLIED" && !!event.processedAt && event.payloadHash === hashBusinessPayload(event.payload) && event.actorId === invoice.createdById && prepared.data.actorId === invoice.createdById && prepared.data.organizationId === organizationId && prepared.data.invoiceId === invoice.id && prepared.data.invoiceNumber === invoice.invoiceNumber && prepared.data.total === invoice.total.toFixed(2) && prepared.data.currency === invoice.currency && prepared.data.recordedAt === event.occurredAt.toISOString() && event.idempotencyKey === `${corrected ? "invoice-correction" : "invoice-preparation"}:${prepared.data.requestReference}` && (corrected || event.idempotencyKey === invoice.idempotencyKey) && invoice.documentHash === `sha256:${prepared.data.documentSha256}` && record(event.payload).sourceHash === invoicePreparationSourceHash(invoice) && (!corrected || record(event.payload).operation === "correction" && typeof record(event.payload).beforeSourceHash === "string" && typeof record(event.payload).reason === "string")
  if (!valid || !correctionValid || !event || !prepared.success) return { event, prepared, valid: false, capture: undefined }
  const commandCapture = correction?.success ? correction.data.draft.preparation.capture : undefined
  const claimsCapture = payload.documentEvidence === captureEvidence || payload.capture !== undefined || commandCapture !== undefined || isInvoiceCaptureDocumentReference(prepared.data.documentReference)
  if (!claimsCapture) return { event, prepared, valid: true, capture: undefined }
  const retainedCapture = invoicePreparationCaptureSchema.safeParse(payload.capture)
  if (payload.documentEvidence !== captureEvidence || !retainedCapture.success || (commandCapture && (commandCapture.id !== retainedCapture.data.id || commandCapture.revision !== retainedCapture.data.revision))) {
    return { event, prepared, valid: false, capture: undefined }
  }
  const verified = await isInvoiceCapturePreparationValidInTx(tx, {
    organizationId, supplierId: invoice.supplierId, invoiceId: invoice.id, preparationEventId: event.id,
    capture: retainedCapture.data, documentReference: prepared.data.documentReference, documentSha256: prepared.data.documentSha256,
  })
  return { event, prepared, valid: verified, capture: verified ? retainedCapture.data : undefined }
}
