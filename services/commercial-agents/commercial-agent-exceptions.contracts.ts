import type { TraceIdentity } from "./commercial-agent.contracts"

export const reportableCases = ["EXCESS", "UNKNOWN_BATCH", "LOSS", "DUPLICATE", "UNSUPPORTED_PAYMENT", "RECEIPT_ISSUE", "CORRECTION_REQUEST"] as const
export const reviewableIssues = ["MISSING", "DAMAGED", "EXPIRED", "QUALITY", "AWAITING_INSPECTION", "PRICE", "CASH_SHORT", "CASH_OVER", "CASH_SPLIT", "MISSING_RECEIPT", "LATE"] as const
export const agentIssueTypes = [...reportableCases, ...reviewableIssues, "FINANCE_REVIEW", "QUARANTINE", "REJECTED", "UNRETURNED", "UNAPPROVED_CARRY"] as const
export type AgentIssueType = typeof agentIssueTypes[number]
export type AgentException = {
  reference: string
  category: AgentIssueType
  agentId: string
  locationId: string
  businessDate: string
  age: number
  caseId?: string
  settlementId?: string
  revision?: number
  sourceReference: string
  owner: string
  explanation: string | null
  evidenceReference: string | null
  reviewNote?: string | null
  openedById: string
  createdAt: string
  amount?: string
  currency?: string
  financeReview?: boolean
  lines: (TraceIdentity & { reference: string; sku: string; quantity: string; unitLabel: string; variance?: string })[]
  cash?: { sales: string; declared: string; counted: string }
  resolution?: { reviewer: string; at: string; note: string; evidenceReference: string }
  canResolve: boolean
}

export type AgentExceptionPage = {
  historyScope: string
  rows: AgentException[]
  count: number
  hasMore: boolean
}
