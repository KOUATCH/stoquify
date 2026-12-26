import { z } from "zod"
import { agentIssueTypes, reportableCases, reviewableIssues } from "./commercial-agent-exceptions.contracts"

const id = z.string().trim().min(1).max(100)
const note = z.string().trim().min(1).max(1000)
const evidenceReference = z.string().trim().min(1).max(160)
const quantity = z.string().regex(/^\d{1,9}(?:\.\d{1,3})?$/).refine(value => /[1-9]/.test(value))
const amount = z.string().regex(/^\d{1,12}(?:\.\d{1,2})?$/).refine(value => /[1-9]/.test(value))

export const agentExceptionFilter = z.object({
  agentId: id.optional(), locationId: id.optional(), businessDate: z.string().date().optional(),
  category: z.enum(agentIssueTypes).optional(), status: z.enum(["OPEN", "RESOLVED", "ALL"]).optional(),
  page: z.number().int().min(0).max(1000000),
}).strict()

export const agentCaseSchema = z.object({
  agentId: id, posSessionId: id, category: z.enum(reportableCases), businessDate: z.string().date(),
  reference: id.transform(value => value.toUpperCase()).refine(value => !value.startsWith("AUTO:")),
  dispatchId: id.optional(), settlementId: id.optional(), description: note, evidenceReference,
  itemId: id.optional(), batchNumber: z.string().trim().min(1).max(200).optional(), quantity: quantity.optional(), amount: amount.optional(),
}).strict().refine(input => input.category === "CORRECTION_REQUEST"
  ? Boolean(input.settlementId && !input.dispatchId && !input.quantity && !input.itemId && !input.batchNumber)
  : Boolean(input.dispatchId && !input.settlementId)
).refine(input => ["EXCESS", "UNKNOWN_BATCH", "LOSS"].includes(input.category)
  ? Boolean(input.itemId && input.quantity)
  : !input.itemId && !input.quantity && !input.batchNumber)
  .refine(input => ["UNSUPPORTED_PAYMENT", "RECEIPT_ISSUE"].includes(input.category) === Boolean(input.amount))
  .refine(input => input.category !== "UNKNOWN_BATCH" || !input.batchNumber)

const review = { reason: note, evidenceReference }
export const agentCaseReviewSchema = z.union([
  z.object({ ...review, caseId: id, financeReview: z.literal(true).optional() }).strict(),
  z.object({ ...review, settlementId: id, category: z.enum(reviewableIssues), revision: z.number().int().nonnegative().optional() }).strict(),
])
export type AgentExceptionFilter = z.output<typeof agentExceptionFilter>
export type AgentCaseInput = z.output<typeof agentCaseSchema>
export type AgentCaseReview = z.output<typeof agentCaseReviewSchema>
