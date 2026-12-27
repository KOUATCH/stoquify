import type { CommercialAgentWorkspace } from "./commercial-agent.contracts"

export type AgentCondition = "DAMAGED" | "QUALITY" | "EXPIRED"
export type AgentChangeFilter = { page: number; search?: string; pendingOnly?: boolean }
export type AgentChangeRequest = {
  settlementId: string; dispatchLineId: string; version: string; reference: string; reason: string; evidenceReference: string
} & ({ operation: "CORRECT"; lineAmount: string; declaredCash: string } |
  { operation: "RELEASE" | "DISPOSE"; condition: AgentCondition; quantity: string })
export type AgentChangeReview = { changeId: string; decision: "APPROVED" | "REJECTED"; reason: string; evidenceReference: string }
export type AgentChange = {
  reversalReference?: string
  id: string; operation: AgentChangeRequest["operation"]; reference: string; status: "PENDING" | "APPROVED" | "REJECTED"
  dispatchLineId: string; condition: AgentCondition | null; quantity: string | null
  previousAmount: string | null; lineAmount: string | null; previousDeclared: string | null; declaredCash: string | null
  reason: string; evidenceReference: string; requestedById: string; createdAt: string; canReview: boolean
  reviewedById: string | null; reviewedAt: string | null; reviewNote: string | null; reviewEvidence: string | null
  stockEventId: string | null; journalEntryId: string | null
  adjustmentId?: string | null; carryingValue?: string | null
}
export type AgentChangeRow = CommercialAgentWorkspace["settlements"][number] & {
  version: string; canRequest: boolean; canCorrect: boolean; hasFinancialLock: boolean
  holds: { dispatchLineId: string; condition: AgentCondition; remaining: string; canRelease: boolean }[]
  changes: AgentChange[]
}
export type AgentChangePage = { historyScope: string; rows: AgentChangeRow[]; hasMore: boolean; count: number }
