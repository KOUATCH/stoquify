import { z } from "zod"

export const ATTENDANCE_EXPORT_PREVIEW_VERSION = "synthetic-daily-local-v1"
export const ATTENDANCE_EXPORT_PREVIEW_HEADER = "record_id,external_employee_id,work_date,scheduled_minutes,worked_minutes,absence_minutes,overtime_minutes"
export const ATTENDANCE_EXPORT_MAPPING_HEADER = "external_employee_id,employee_number"

export const attendanceExportPreviewInput = z.object({
  organizationId: z.string().min(1).max(191),
  actorId: z.string().min(1).max(191),
  actorPermissions: z.array(z.string()),
  siteCode: z.string().trim().min(1).max(100),
  timezone: z.string().trim().min(1).max(80),
  sourceCsv: z.string().min(1).max(262_144),
  mappingCsv: z.string().min(1).max(64_000),
}).strict()

export type AttendanceExportIssue = "FORMAT" | "WORK_DATE" | "MISSING_MAPPING" | "AMBIGUOUS_MAPPING" | "EMPLOYEE_UNAVAILABLE" |
  "DUPLICATE_RECORD" | "DUPLICATE_EMPLOYEE_DATE" | "MINUTES" | "ROSTER_UNAVAILABLE" | "ROSTER_MINUTES"

export type AttendanceExportPreview = {
  adapterVersion: typeof ATTENDANCE_EXPORT_PREVIEW_VERSION
  siteCode: string
  timezone: string
  sourceFileHash: string
  mappingRevision: string
  rows: Array<{
    line: number
    recordId: string
    externalEmployeeId: string
    employeeNumber: string | null
    workDate: string
    sourceRowHash: string
    issues: AttendanceExportIssue[]
    observation: {
      sourceRecordId: string
      employeeId: string
      workDate: string
      scheduledMinutes: number
      workedMinutes: number
      absenceMinutes: number
      overtimeMinutes: number
      sourceHash: string
    } | null
  }>
}
