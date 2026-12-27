import type { CommercialAgentWorkspace } from "./commercial-agent.contracts"

export type ShortageFilter = { page: number; search?: string; scope?: "OPEN" | "PENDING" | "ALL" }
export type ShortageOperation = "RECOVER" | "HOLD" | "SALE" | "WRITE_OFF" | "CHARGE" | "REPAY" | "DISPUTE" | "RESUME"
export type ShortageRequest = {
  settlementId: string; version: string; reference: string; reason: string; evidenceReference: string
} & (
  | { operation: "DISPUTE" | "RESUME" }
  | { operation: "RECOVER" | "HOLD"; dispatchLineId: string; quantity: string; posSessionId: string; inspected: true }
  | { operation: "SALE"; dispatchLineId: string; quantity: string; posSessionId: string; amount: string }
  | { operation: "WRITE_OFF"; dispatchLineId: string; quantity: string }
  | { operation: "CHARGE"; dispatchLineId: string; quantity: string; receivableAccountId: string; acknowledged: true; amount: string }
  | { operation: "REPAY"; chargeId: string; receiptLineId: string; amount: string }
)
export type ShortageReview = { shortageId: string; decision: "APPROVED" | "REJECTED"; reason: string; evidenceReference: string }
export type ShortageDecision = {
  reversalReference?: string
  id: string; reference: string; operation: ShortageOperation; status: "APPROVED" | "PENDING" | "REJECTED"
  dispatchLineId: string | null; quantity: string | null; amount: string | null; reason: string; evidenceReference: string
  chargeId: string | null; receivableAccountId: string | null; receiptLineId: string | null; posSessionId: string | null
  requestedById: string; createdAt: string; reviewedById: string | null; reviewedAt: string | null
  reviewNote: string | null; reviewEvidence: string | null; canReview: boolean
  stockEventId: string | null; adjustmentId: string | null; journalEntryId: string | null; supplementaryReference: string | null
  carryingValue: string | null; outstanding: string | null
}
export type ShortageRow = CommercialAgentWorkspace["settlements"][number] & {
  version: string; disputed: boolean; posted: boolean; cashShort: string; verified: string | null; outstanding: string | null
  openLines: { dispatchLineId: string; remaining: string; canRelease: boolean }[]
  decisions: ShortageDecision[]; allowed: ShortageOperation[]
}
export type ShortagePage = {
  historyScope: string; rows: ShortageRow[]; count: number; hasMore: boolean
  accounts: { id: string; label: string }[]
  receipts: { chargeId: string; receiptLineId: string; label: string; amount: string }[]
}
