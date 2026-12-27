import type { ComplianceSubmissionStatus } from "@prisma/client"

export const OPEN_COMPLIANCE_SUBMISSION_STATUSES = [
  "PENDING", "LEASED", "RETRY_SCHEDULED",
] as const satisfies readonly ComplianceSubmissionStatus[]

export const EXCEPTION_COMPLIANCE_SUBMISSION_STATUSES = [
  "REJECTED", "FAILED", "DEAD_LETTER",
] as const satisfies readonly ComplianceSubmissionStatus[]

export const COMPLIANCE_SUBMISSION_QUEUE_STATUSES = [
  ...OPEN_COMPLIANCE_SUBMISSION_STATUSES,
  ...EXCEPTION_COMPLIANCE_SUBMISSION_STATUSES,
] as const

export const COMPLIANCE_SUBMISSION_QUEUE_FILTERS = [
  "all", "open", "exceptions", ...COMPLIANCE_SUBMISSION_QUEUE_STATUSES,
] as const

export const COMPLIANCE_SUBMISSION_SEARCH_LIMIT = 160

export type ComplianceSubmissionQueueFilter = (typeof COMPLIANCE_SUBMISSION_QUEUE_FILTERS)[number]

export type ComplianceSubmissionQueueInput = {
  status: ComplianceSubmissionQueueFilter
  search: string
  page: number
}
