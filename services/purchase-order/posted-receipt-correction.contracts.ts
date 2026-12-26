import { z } from "zod"

const id = z.string().trim().min(1).max(191)
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/)
export const receiptCorrectionSourceSchema = z.object({ orderId: id, receiptId: id }).strict()
export const receiptCorrectionRequestSchema = receiptCorrectionSourceSchema.extend({
  reason: z.string().trim().min(8).max(500),
  expectedRevision: revision,
  requestReference: reference,
}).strict()
export const receiptCorrectionApprovalSchema = receiptCorrectionSourceSchema.extend({
  requestId: id, expectedRevision: revision,
}).strict()

export const appliedReceiptCorrectionSchema = receiptCorrectionSourceSchema.extend({
  requestId: id, reason: z.string().min(8).max(500), reviewedRevision: revision, sourceHash: revision,
  requestedById: id, approvedById: id, receiptNumber: id,
  correctionAt: z.string().datetime(), quantity: z.string(), value: z.string(), currency: z.string().length(3),
  stockEventId: id.nullable(), journalEntryId: id.nullable(), postingBatchId: id.nullable(), sourceLinkId: id.nullable(),
  movementIds: z.array(id),
}).strict()

export type ReceiptCorrectionSource = z.infer<typeof receiptCorrectionSourceSchema>
export type ReceiptCorrectionRequest = z.infer<typeof receiptCorrectionRequestSchema>
export type ReceiptCorrectionApproval = z.infer<typeof receiptCorrectionApprovalSchema>
export type AppliedReceiptCorrection = z.infer<typeof appliedReceiptCorrectionSchema>
export type ReceiptCorrectionReview = ReceiptCorrectionSource & {
  receiptNumber: string; orderNumber: string; location: string; currency: string; value: string; quantity: string;
  revision: string; canApprove: boolean; requiresFreshAuth: boolean;
  lines: Array<{ id: string; nameEn: string; nameFr: string; quantity: string; value: string }>;
  request: { id: string; reason: string; isCurrent: boolean } | null;
}
