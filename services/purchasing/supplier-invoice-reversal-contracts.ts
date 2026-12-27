import { z } from "zod"

const id = z.string().trim().min(1).max(191)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const requestReference = z.string().trim().min(8).max(128)
const postingDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const utc = new Date(value + "T00:00:00Z")
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === value
}, "Use a valid posting date")

export const invoiceReversalDraftSchema = z.object({
  invoiceId: id,
  postingDate,
  reason: z.string().trim().min(8).max(500),
}).strict()

export const invoiceReversalRequestSchema = invoiceReversalDraftSchema.extend({
  expectedRevision: revision,
  idempotencyKey: requestReference,
}).strict()

export const invoiceReversalApprovalSchema = z.object({
  invoiceId: id,
  correctionId: id,
  expectedRevision: revision,
  idempotencyKey: requestReference,
}).strict()

export const invoiceReversalRecordedRequestSchema = invoiceReversalDraftSchema.extend({
  organizationId: id,
  requestedById: id,
  requestReference,
  reviewedRevision: revision,
}).strict()

export const invoiceReversalResultSchema = z.object({
  organizationId: id,
  invoiceId: id,
  invoiceNumber: id,
  supplierId: id,
  amount: z.string().regex(/^\d{1,12}\.\d{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  correctionId: id,
  requestedById: id,
  approvedById: id,
  postingDate,
  occurredAt: z.string().datetime(),
  originalPostingBatchId: id,
  originalJournalEntryId: id,
  postingBatchId: id,
  journalEntryId: id,
  supplierLedgerEntryId: id,
  accountingSourceLinkId: id,
  requestReference,
  reviewedRevision: revision,
}).strict()

export const invoiceReversalSearchSchema = z.string().trim().max(80)
export const invoiceReversalReviewSchema = z.object({ invoiceId: id, correctionId: id }).strict()

export type InvoiceReversalDraft = z.infer<typeof invoiceReversalDraftSchema>
export type InvoiceReversalRequest = z.infer<typeof invoiceReversalRequestSchema>
export type InvoiceReversalApproval = z.infer<typeof invoiceReversalApprovalSchema>
export type InvoiceReversalResult = z.infer<typeof invoiceReversalResultSchema>
