import { z } from "zod"

const sessionId = z.string().trim().min(1).max(128)
export const inspectCashDrawerCloseSchema = z.object({ sessionId }).strict()
export const confirmCashDrawerCloseSchema = z.object({
  sessionId,
  reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type CashDrawerReviewCandidate = {
  sessionId: string
  sessionNumber: string
  closedAt: string
}

export type CashDrawerCloseReview = {
  sessionNumber: string
  closedAt: string
  currency: string
  counted: string
  expected: string
  variance: string
} & (
  | { status: "NOT_REQUIRED" }
  | { status: "POSTED"; journalEntryId: string; entryNumber: string }
  | {
    status: "REVIEW"
    reviewDigest: string
    direction: "SHORTAGE" | "OVERAGE"
    amount: string
    debitAccount: string
    creditAccount: string
    explanation: string
  }
)
