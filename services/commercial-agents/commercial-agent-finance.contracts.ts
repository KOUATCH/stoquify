export const commercialAgentFinancePermissions = {
  read: "commercial-agents.finance.read",
  post: "commercial-agents.finance.post",
  reconcile: "commercial-agents.finance.reconcile",
  commission: "commercial-agents.finance.commission",
} as const

/** A later receipt can identify its approved settlement even when no cash was handed over at intake. */
export function commercialAgentDepositReference(settlement: { id: string; cashReceiptReference: string | null }) {
  return (settlement.cashReceiptReference?.trim() || `AGENT-SETTLEMENT:${settlement.id}`).toUpperCase()
}

export type CommercialAgentReceiptEvidence = {
  id: string
  journalNumber: string
  reference: string | null
  date: string
  amount: string
  currency: string
}

export type CommercialAgentFinanceWorkspaceData = {
  history: { scope: string; moreSettlements: boolean; moreStatements: boolean }
  currency: string
  defaultMonth: string
  capabilities: { post: boolean; reconcile: boolean; commission: boolean }
  agents: { id: string; name: string; code: string }[]
  accounts: { id: string; code: string; name: string; type: string; allowManualPost?: boolean }[]
  receiptBooks?: { id: string; label: string }[]
  settlements: {
    id: string
    reference: string
    agentName: string
    locationName: string
    businessDate: string
    currency: string
    gross: string
    approvedCorrections?: number
    countedCash?: string
    receiptReference: string | null
    posting: null | {
      pendingControl?: string
      revised?: boolean
      id: string
      journalEntryId: string
      journalNumber: string
      clearingCode?: string
      net: string
      tax: string
      cost: string
      verified: string
      outstanding: string
      allocations: { id: string; amount: string; verifiedAt: string; proofNumber: string; journalNumber: string }[]
    }
  }[]
  statements: { id: string; agentName: string; month: string; currency: string; ratePercent: string; netSales: string; commissionAmount: string; eligibleSettlementCount: number
    paid?: string; outstanding?: string; accrued?: boolean; stale?: boolean; pendingControl?: string }[]
}
