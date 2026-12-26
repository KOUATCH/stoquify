export type CommercialAgentSettlementStatus = "SUBMITTED" | "APPROVED" | "REJECTED"

export type TraceIdentity = { batchNumber?: string | null; serialNumber?: string | null; expiryDate?: string | null }
export type CommercialAgentArchive = Pick<CommercialAgentWorkspace, "dispatches" | "settlements"> & {
  historyScope?: string
  hasMore: boolean
  totals: { currency: string; salesTotal: string; referenceTotal: string; declaredCash: string; countedCash: string; count: number }[]
}

export type CommercialAgentWorkspace = {
  historyScope?: string
  register?: AgentDay[]
  businessDate: string
  currency: string
  userId: string
  settlementsVisible: boolean
  capabilities: { createAgent: boolean; dispatch: boolean; intake: boolean; review: boolean; updateAgent?: boolean; register?: boolean }
  supervisors?: { id: string; name: string }[]
  agents: { id: string; name: string; code: string; isActive: boolean; lastActivity?: { id: string; reason: string; actorId: string; createdAt: string } | null
    assignments?: { id: string; contact: string | null; sourceLocationId: string | null; locationId: string | null; supervisorId: string | null; effectiveAt: string }[]
  }[]
  locations: { id: string; name: string; code: string; canDispatch: boolean; canSettle?: boolean }[]
  items: { id: string; nameEn: string; nameFr: string | null; sku: string; unitLabel: string;
    trackSerialNumbers: boolean; trackBatches: boolean; trackExpiry: boolean; baseUnit?: string | null; conversionRate?: string | null }[]
  sessions: { id: string; locationId: string; sessionNumber: string }[]
  dispatches: {
    id: string
    agentId: string
    sourceLocationId: string
    notes?: string | null
    acknowledgement?: string | null
    currency?: string | null
    actorId?: string
    createdAt?: string
    stockEventId?: string | null
    businessDate: string
    reference: string
    lines: (TraceIdentity & {
      id: string
      itemId: string
      itemName: string
      sku: string
      unitLabel: string
      baseUnit?: string | null
      conversionRate?: string | null
      quantity: string
      remainingQuantity: string
      availableQuantity: string
      opening?: string
      issued?: string
      authorizedCarryover?: string
      recalled?: boolean
      unitPrice: string
    })[]
  }[]
  settlements: {
    approvedCorrections?: number
    reversalReference?: string
    id: string
    agentId: string
    locationId: string
    businessDate: string
    reference: string
    declaredCash: string
    countedCash: string
    cashReceiptReference: string | null
    salesTotal: string
    referenceTotal: string
    currency: string
    status: CommercialAgentSettlementStatus
    exceptionNote: string | null
    reviewNote: string | null
    submittedById: string
    evidenceReference?: string | null
    awaitingCorrection?: boolean
    isCancelled?: boolean
    createdAt?: string
    reviewedAt?: string | null
    reviewedById?: string | null
    replacesReference?: string | null
    replacementReference?: string | null
    resolutionNote?: string | null
    resolvedAt?: string | null
    resolvedById?: string | null
    returnsInspected?: boolean
    stockEventId?: string | null
    lines: (TraceIdentity & {
      id: string
      dispatchLineId: string
      dispatchReference?: string
      unitLabel?: string
      unitPrice?: string
      itemName: string
      sku: string
      soldQuantity: string
      saleableQuantity: string
      damagedQuantity: string
      expiredQuantity?: string
      qualityQuantity?: string
      awaitingQuantity?: string
      missingQuantity: string
      lineAmount: string
    })[]
  }[]
}

export type AgentDay = {
  cash?: { currency: string; reported: string; declared: string; counted: string }[]
  pendingCount?: number
  corrections?: number
  priorCarry?: boolean
  supervisor?: string | null
  unresolved?: number
  returned?: boolean
  agentId: string
  businessDate: string
  status: "ACCOUNTED" | "PENDING" | "OPEN" | "OVERDUE" | "CARRIED"
  carryover?: { reason: string; approvedById: string; approvedAt: string }
  canCarry: boolean
  lines: (TraceIdentity & {
    dispatchLineId: string; reference: string; sourceLocationId: string; sku: string; unitLabel: string
    issuedOn: string; age: number; unitPrice: string; authorized: string; entrusted: string; quality: string; received: string; unreported: string
    currency?: string | null
    itemId: string; itemName: string; recalled: boolean
    opening: string; issued: string; sold: string; restocked: string; damaged: string; expired: string
    missing: string; fromMissing?: string; pending: string; closing: string
  })[]
}
