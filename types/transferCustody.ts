export type TransferCustodyState = "NEEDS_REVIEW" | "REQUESTED" | "RESOLVED"

export type TransferCustodyReview = {
  state: TransferCustodyState
  verifiable: boolean
  canRecordFinding: boolean
  reviewer: string | null
  finding: string | null
  canRequest: boolean
  canComplete: boolean
  revision: string
  requester: string | null
  owner: string | null
  notes: string | null
  movementIds: string[]
  lines: {
    lineId: string
    sku: string
    outstanding: string
    batchNumber: string | null
    expiryDate: string | null
    serialNumbers: string[]
  }[]
}

export type TransferCustodyList = {
  rows: {
    transferId: string
    transferNumber: string
    status: string
    state: TransferCustodyState
    owner: string | null
  }[]
  nextCursor: string | null
}
