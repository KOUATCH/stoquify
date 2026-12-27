import { z } from "zod"

const id = z.string().trim().min(1).max(191)
const money = z.string().trim().regex(/^\d{1,12}(?:\.\d{1,2})?$/)
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
})

export const invoiceOnlyCreditDraftSchema = z.object({
  invoiceId: id,
  creditNumber: z.string().trim().min(1).max(100),
  creditDate: date,
  documentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  reason: z.string().trim().min(8).max(500),
  lines: z.array(z.object({ invoiceLineId: id, net: money, tax: money }).strict()).min(1).max(50),
}).strict().refine(
  draft => new Set(draft.lines.map(line => line.invoiceLineId)).size === draft.lines.length,
  { message: "Each source invoice line can appear once." },
)

const command = { reviewedRevision: z.string().regex(/^[a-f0-9]{64}$/), requestReference: z.string().uuid() }
export const requestInvoiceOnlyCreditSchema = z.object({ ...command, draft: invoiceOnlyCreditDraftSchema }).strict()
export const approveInvoiceOnlyCreditSchema = z.object({ ...command, requestEventId: id }).strict()
export const invoiceOnlyCreditRequestId = z.object({ requestEventId: id }).strict()

export type InvoiceOnlyCreditDraft = z.infer<typeof invoiceOnlyCreditDraftSchema>
export type RequestInvoiceOnlyCredit = z.infer<typeof requestInvoiceOnlyCreditSchema>
export type ApproveInvoiceOnlyCredit = z.infer<typeof approveInvoiceOnlyCreditSchema>
export type InvoiceOnlyCreditStage = "prepare" | "approve"

export type InvoiceOnlyCreditPreview = {
  invoiceNumber: string
  currency: string
  draft: InvoiceOnlyCreditDraft
  subtotal: string
  taxAmount: string
  total: string
  outstanding: string
  revision: string
  fresh: boolean
  allocations: Array<{ invoiceLineId: string; description: string; net: string; tax: string }>
}
