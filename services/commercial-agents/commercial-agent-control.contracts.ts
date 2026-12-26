export const financeOperations = ["CORRECT_SALE", "REVERSE_SALE", "REVERSE_DEPOSIT", "REVISE", "ACCRUE", "PAY", "REVERSE_PAYMENT", "REVERSE_ACCRUAL"] as const
export type FinanceOperation = typeof financeOperations[number]
export type ControlTarget = { settlementId: string } | { statementId: string }
export type ControlRequest = ControlTarget & {
  version: string
  reference: string
  reason: string
  evidenceReference: string
} & (
  { operation: "CORRECT_SALE"; gross: string; tax: string; taxEvidenceReference: string; outputTaxAccountId?: string }
  | { operation: "REVERSE_DEPOSIT"; allocationId: string }
  | { operation: "REVISE"; ratePercent: string }
  | { operation: "ACCRUE"; expenseAccountId: string; payableAccountId: string }
  | { operation: "PAY"; amount: string; cashAccountId: string; paymentReference: string }
  | { operation: "REVERSE_PAYMENT"; paymentId: string }
  | { operation: "REVERSE_SALE" | "REVERSE_ACCRUAL" }
)
export type ControlReview = { controlId: string; decision: "APPROVED" | "REJECTED"; reason: string; evidenceReference: string }
export type ControlDetails = {
  scope: string
  version: string
  allowed: FinanceOperation[]
  warning: string | null
  currency: string
  reference: string
  accounts: { id: string; label: string; type: "expense" | "payable" | "cash" | "tax" }[]
  sale: null | { gross: string; tax: string; verified: string; originalGross: string; allocations: { id: string; amount: string; label: string }[] }
  statement: null | {
    ratePercent: string; netSales: string; commissionAmount: string; stale: boolean
    accrued: boolean; paid: string; outstanding: string
    payments: { id: string; label: string; amount: string }[]
  }
  history: {
    id: string; reference: string; operation: FinanceOperation; status: "APPROVED" | "REJECTED" | "PENDING"
    reason: string; evidenceReference: string; createdAt: string; requestedBy: string
    reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null; reviewEvidence: string | null
    fields: Record<string,string>; journals: string[]; canReview: boolean
  }[]
}
