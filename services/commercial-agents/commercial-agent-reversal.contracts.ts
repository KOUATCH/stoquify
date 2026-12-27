export type ReversibleOperation = "RELEASE" | "DISPOSE" | "WRITE_OFF" | "CHARGE" | "REPAY" | "RECOVER" | "HOLD"
export type ReversalFilter = { page: number; search?: string; scope?: "ACTIVE" | "PENDING" | "ALL" }
export type ReversalRequest = {
  sourceId: string
  operation: ReversibleOperation
  version: string
  reference: string
  reason: string
  evidenceReference: string
  confirmed: true
}
export type ReversalReview = {
  reversalId: string
  decision: "APPROVED" | "REJECTED"
  reason: string
  evidenceReference: string
  confirmed?: true
}
export type ReversalRow = {
  sourceId: string
  operation: ReversibleOperation
  version: string
  reference: string
  settlementReference: string
  agentName: string
  locationName: string
  businessDate: string
  currency: string
  dispatchReference: string
  sku: string
  itemName: string
  batchNumber: string | null
  serialNumber: string | null
  expiryDate: string | null
  quantity: string | null
  unit: string | null
  amount: string | null
  stockEventId: string | null
  journalNumber: string | null
  chargeReference: string | null
  sourceEvidence: string
  canRequest: boolean
  blocked: "REPAYMENTS" | "DISPUTED" | "DEPENDENCY" | "PENDING" | "REVERSED" | null
  history: {
    id: string
    reference: string
    status: "PENDING" | "APPROVED" | "REJECTED"
    requestedBy: string
    createdAt: string
    reason: string
    evidenceReference: string
    canReview: boolean
    reviewedBy: string | null
    reviewedAt: string | null
    reviewNote: string | null
    reviewEvidence: string | null
    stockEventId: string | null
    journalNumber: string | null
  }[]
}
export type ReversalPage = { historyScope: string; count: number; hasMore: boolean; rows: ReversalRow[] }
