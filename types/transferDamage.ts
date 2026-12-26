export type TransferDamageOperation = "INTAKE" | "RELEASE" | "REQUEST_DISCARD" | "WRITE_OFF"
export type TransferDamageStatus = "QUARANTINED" | "RELEASED" | "DISCARD_REQUESTED" | "WRITTEN_OFF"

export type TransferDamageCommand = {
  organizationId: string
  transferId: string
  allocationId: string
  requestId: string
  expectedUpdatedAt: string
  reason: string
} & (
  | { operation: "INTAKE"; quantity: string }
  | { operation: Exclude<TransferDamageOperation, "INTAKE">; caseId: string }
)

export type TransferDamageCaseDTO = {
  id: string
  allocationId: string
  locationId: string
  status: TransferDamageStatus
  quantity: number
  value: string
  currency: string
  serialNumber: string | null
  batchNumber: string | null
  expiry: string | null
  adjustmentId: string | null
  journalEntryId: string | null
  periodId: string | null
  allowedOperations: Exclude<TransferDamageOperation, "INTAKE">[]
  events: {
    operation: TransferDamageOperation
    actorId: string
    actorName: string | null
    reason: string
    occurredAt: string
  }[]
}

export type TransferDamageDetail = {
  updatedAt: string
  enabled: boolean
  canIntake: boolean
  cases: TransferDamageCaseDTO[]
}
