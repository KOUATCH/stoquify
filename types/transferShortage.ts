export type TransferShortageOperation = "REPORT" | "CONFIRM" | "DISMISS" | "WRITE_OFF"
export type TransferShortageStatus = "REPORTED" | "CONFIRMED" | "DISMISSED" | "WRITTEN_OFF"
export type TransferShortageCommand = {
  organizationId: string
  transferId: string
  allocationId: string
  caseId?: string
  operation: TransferShortageOperation
  quantity?: string
  reason: string
  requestId: string
  expectedUpdatedAt: string
}
export type TransferShortageCaseDTO = {
  id: string
  allocationId: string
  status: TransferShortageStatus
  quantity: number
  value: string | null
  currency: string
  adjustmentId: string | null
  journalEntryId: string | null
  periodId: string | null
  allowedOperations: Exclude<TransferShortageOperation, "REPORT">[]
  events: { operation: TransferShortageOperation; reason: string; actorId: string; actorName?: string | null; occurredAt: string; reviewedQuantity?: string; carryingValue?: string | null }[]
}
export type TransferShortageDetail = {
  updatedAt: string
  enabled: boolean
  canReport: boolean
  cases: TransferShortageCaseDTO[]
}
