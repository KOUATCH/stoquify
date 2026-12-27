import type { LocationTransferDTO } from "./inventoryMovementTypes"

export function requiresTransferCustody(item: { trackSerialNumbers: boolean; trackBatches: boolean; trackExpiry: boolean }) {
  return item.trackSerialNumbers || item.trackBatches || item.trackExpiry
}

export type TransferOperation = "SUBMIT" | "APPROVE" | "DISPATCH" | "RECEIVE" | "CANCEL" | "REJECT" | "RETURN_TO_DRAFT"
export function requiresTransferApproval(operation: TransferOperation) {
  return operation === "APPROVE" || operation === "REJECT"
}
export type TransferAllocationInput = {
  quantity: number
  serialNumbers?: string[]
  batchNumber?: string
  expiryDate?: string
}
export type TransferCommandLine = { lineId: string; quantity: number; allocations?: TransferAllocationInput[] }
export type TransferTrackingRow = {
  quarantinedQuantity?: number
  quarantinedValue?: string
  damageWrittenOffQuantity?: number
  damageWrittenOffValue?: string
  receiptHold?: "EXPIRED" | "CURRENCY_CHANGED"
  movements: { id: string; kind: "DISPATCH" | "RECEIVE"; occurredAt: string; quantity: number; value: string }[]
  allocationId: string
  lineId: string
  itemId: string
  serialNumber: string | null
  batchNumber: string | null
  expiryDate: string | null
  currency: string
  dispatchedQuantity: number
  dispatchedValue: string
  receivedQuantity: number
  receivedValue: string
  inTransitQuantity: number
  inTransitValue: string
  disposedQuantity?: number
  disposedValue?: string
  siteCurrency: string
  sourceQuantity: number | null
  sourceValue: string | null
  destinationQuantity: number | null
  destinationValue: string | null
}
export function canReceiveTransferAllocation(row: TransferTrackingRow) {
  return row.inTransitQuantity > 0 && !row.receiptHold
}
export type TransferCommand = {
  transferId: string
  organizationId: string
  operation: TransferOperation
  requestId: string
  expectedUpdatedAt: string
  confirmNoMovement?: boolean
  locationId?: string
  notes?: string
  lines?: TransferCommandLine[]
}
export type TransferActivity = {
  id: string
  operation: string
  occurredAt: string
  actor: string
  locationId: string | null
  notes: string
  lines: TransferCommandLine[]
  custodySubmissionId?: string
}
export type TransferDetail = {
  transfer: LocationTransferDTO
  allowedOperations: TransferOperation[]
  history: TransferActivity[]
  retainedCustodyLineIds?: string[]
  trackedDispatchEnabled?: boolean
  tracking?: TransferTrackingRow[]
  blockingIssue?: "RECORDED_QUANTITIES" | "APPROVAL_EVIDENCE"
}
