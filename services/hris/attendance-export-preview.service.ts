import "server-only"

import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasAnyRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { attendanceMetadata } from "./attendance-correction"
import { observationIssues, observationSchema } from "./attendance-import.service"
import { parseEmployeeCsv } from "./employee-import.csv"
import {
  ATTENDANCE_EXPORT_MAPPING_HEADER,
  ATTENDANCE_EXPORT_PREVIEW_HEADER,
  ATTENDANCE_EXPORT_PREVIEW_VERSION,
  attendanceExportPreviewInput,
  type AttendanceExportIssue,
  type AttendanceExportPreview,
} from "./attendance-export-preview.contracts"

type EffectiveDates = { effectiveFrom: Date; effectiveTo: Date | null }
type Schedule = EffectiveDates & { approvedById: string | null; approvalEvidenceHash: string | null; timezone: string; weeklyPattern: unknown;
  calendar: EffectiveDates & { status: string; timezone: string; holidays: Array<{ holidayDate: Date }> } }
const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
const dateText = (date: Date) => date.toISOString().slice(0, 10)

export function attendanceExportPreviewEnabled() {
  return process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED === "true"
}

function records(content: string, header: string) {
  let parsed
  try { parsed = parseEmployeeCsv(content) }
  catch { throw new BusinessRuleError("Use a valid CSV with 1–200 data rows.") }
  const expected = header.split(",")
  if (parsed.headers.length !== expected.length || parsed.headers.some((column, index) => column !== expected[index])) {
    throw new BusinessRuleError("CSV headers do not match the qualified preview format.")
  }
  return parsed.records
}

function validId(value: string, max = 100) {
  return value.length > 0 && value.length <= max && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}

function workDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && dateText(date) === value ? date : null
}

function occurrences(values: string[]) {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

function covers(source: EffectiveDates, date: Date) {
  return dateText(source.effectiveFrom) <= dateText(date) && (!source.effectiveTo || dateText(source.effectiveTo) >= dateText(date))
}

function reviewedMinutes(schedule: Schedule | undefined, date: Date, timezone: string) {
  if (!schedule?.approvedById || !schedule.approvalEvidenceHash || schedule.calendar.status !== "ACTIVE" ||
      schedule.timezone !== timezone || schedule.calendar.timezone !== timezone || !covers(schedule.calendar, date)) return null
  const weekday = date.getUTCDay()
  const pattern = attendanceMetadata(schedule.weeklyPattern)
  const scheduled = pattern[weekdays[weekday]] ?? pattern[String(weekday)]
  if (typeof scheduled !== "number" || !Number.isInteger(scheduled) || scheduled < 0 || scheduled > 1440) return null
  return schedule.calendar.holidays.some(holiday => dateText(holiday.holidayDate) === dateText(date)) ? 0 : scheduled
}

export async function previewMappedAttendanceExport(raw: unknown): Promise<AttendanceExportPreview> {
  if (!attendanceExportPreviewEnabled()) throw new ForbiddenError("Mapped attendance preview is unavailable.")
  const parsed = attendanceExportPreviewInput.safeParse(raw)
  if (!parsed.success) throw new BusinessRuleError("Provide the attendance export, mappings, and site timezone.")
  const input = parsed.data
  if (!hasAnyRbacPermission(input.actorPermissions, ["hris.people.manage"])) throw new ForbiddenError("Attendance preview access is required.")
  try { new Intl.DateTimeFormat("en", { timeZone: input.timezone }) }
  catch { throw new BusinessRuleError("Use a valid site timezone.") }

  const mapping = records(input.mappingCsv, ATTENDANCE_EXPORT_MAPPING_HEADER).map(({ cells }) => cells.map(cell => cell.trim()))
  if (mapping.some(cells => cells.length !== 2 || !validId(cells[0]) || !validId(cells[1]))) throw new BusinessRuleError("Mapping rows require exact external and employee identifiers.")
  const mappingCounts = occurrences(mapping.map(([externalId]) => externalId))
  const employeeByExternalId = new Map(mapping.map(([externalId, employeeNumber]) => [externalId, employeeNumber] as const))
  const source = records(input.sourceCsv, ATTENDANCE_EXPORT_PREVIEW_HEADER).map(({ line, cells }) => {
    const normalized = cells.map(cell => cell.trim())
    const [recordId = "", externalEmployeeId = "", date = "", ...minutes] = normalized
    return { line, recordId, externalEmployeeId, date, workDate: workDate(date), minutes,
      valid: cells.length === 7 && validId(recordId, 160) && validId(externalEmployeeId),
      rowHash: hashBusinessPayload({ version: ATTENDANCE_EXPORT_PREVIEW_VERSION, cells: normalized }) }
  })
  const recordCounts = occurrences(source.map(row => row.recordId))
  const dates = source.flatMap(row => row.workDate ? [row.workDate.getTime()] : [])
  const first = dates.length ? new Date(Math.min(...dates)) : null
  const last = dates.length ? new Date(Math.max(...dates)) : null
  if (first && last && last.getTime() - first.getTime() > 62 * 86400000) throw new BusinessRuleError("Preview one bounded attendance period at a time.")

  return db.$transaction(async tx => {
    const { organizationId, siteCode, timezone } = input
    const site = await tx.location.findFirst({ where: { organizationId, code: siteCode, isActive: true, deletedAt: null },
      select: { id: true, organization: { select: { timezone: true } } } })
    if (!site) throw new NotFoundError("Attendance site unavailable.")
    if (site.organization.timezone !== timezone) throw new BusinessRuleError("Confirm the site's organization timezone before reviewing local work dates.")
    const employees = await tx.payrollEmployee.findMany({ where: { organizationId, locationId: site.id, status: "ACTIVE", deletedAt: null,
      employeeNumber: { in: [...new Set(mapping.map(([, employeeNumber]) => employeeNumber))] } },
      select: { id: true, employeeNumber: true, hireDate: true }, take: mapping.length })
    const byNumber = new Map(employees.map(employee => [employee.employeeNumber, employee]))
    const resolvedEmployee = (externalId: string) => {
      const employeeNumber = employeeByExternalId.get(externalId)
      return employeeNumber && mappingCounts.get(externalId) === 1 ? byNumber.get(employeeNumber) : undefined
    }
    const employeeDayKey = (employeeId: string, date: string) => JSON.stringify([employeeId, date])
    const employeeDayCounts = occurrences(source.flatMap(row => {
      const employee = resolvedEmployee(row.externalEmployeeId)
      return employee && row.workDate ? [employeeDayKey(employee.id, row.date)] : []
    }))
    const schedules = employees.length && first && last ? await tx.hrisWorkSchedule.findMany({
      where: { organizationId, employeeId: { in: employees.map(employee => employee.id) }, status: "ACTIVE", effectiveFrom: { lte: last },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: first } }] },
      select: { employeeId: true, approvedById: true, approvalEvidenceHash: true, timezone: true, weeklyPattern: true, effectiveFrom: true, effectiveTo: true,
        calendar: { select: { status: true, timezone: true, effectiveFrom: true, effectiveTo: true,
          holidays: { where: { holidayDate: { gte: first, lte: last } }, select: { holidayDate: true }, take: 63 },
        } },
      }, orderBy: [{ effectiveFrom: "desc" }, { revision: "desc" }], take: 4_001,
    }) : []
    if (schedules.length > 4_000) throw new BusinessRuleError("Narrow the attendance preview to fewer employees or dates.")
    const rows = source.map(row => {
      const issues: AttendanceExportIssue[] = []
      if (!row.valid) issues.push("FORMAT")
      if (!row.workDate) issues.push("WORK_DATE")
      if ((recordCounts.get(row.recordId) ?? 0) > 1) issues.push("DUPLICATE_RECORD")
      const mappedNumber = employeeByExternalId.get(row.externalEmployeeId)
      const employee = resolvedEmployee(row.externalEmployeeId)
      if (!mappedNumber) issues.push("MISSING_MAPPING")
      else if (mappingCounts.get(row.externalEmployeeId) !== 1) issues.push("AMBIGUOUS_MAPPING")
      else if (!employee || (row.workDate && dateText(employee.hireDate) > row.date)) issues.push("EMPLOYEE_UNAVAILABLE")
      if (employee && row.workDate && (employeeDayCounts.get(employeeDayKey(employee.id, row.date)) ?? 0) > 1) issues.push("DUPLICATE_EMPLOYEE_DATE")
      const [scheduledMinutes, workedMinutes, absenceMinutes, overtimeMinutes] = row.minutes.map(value => /^\d{1,4}$/.test(value) ? Number(value) : NaN)
      const candidate = observationSchema.safeParse({ sourceRecordId: row.recordId, employeeId: employee?.id, workDate: row.workDate,
        scheduledMinutes, workedMinutes, absenceMinutes, overtimeMinutes, sourceHash: row.rowHash })
      if (row.minutes.length !== 4 || row.minutes.some(value => !/^\d{1,4}$/.test(value) || Number(value) > 1440) ||
          (candidate.success && observationIssues(candidate.data).length)) issues.push("MINUTES")
      if (employee && row.workDate && candidate.success) {
        const date = row.workDate
        const schedule = schedules.find(entry => entry.employeeId === employee.id && covers(entry, date))
        const expected = reviewedMinutes(schedule, date, timezone)
        if (expected === null) issues.push("ROSTER_UNAVAILABLE")
        else if (expected !== scheduledMinutes) issues.push("ROSTER_MINUTES")
      }
      return { line: row.line, recordId: row.recordId.slice(0, 160), externalEmployeeId: row.externalEmployeeId.slice(0, 100),
        employeeNumber: employee?.employeeNumber ?? null, workDate: row.date.slice(0, 10), sourceRowHash: row.rowHash, issues,
        observation: !issues.length && candidate.success ? { ...candidate.data, workDate: row.date } : null }
    })
    return { adapterVersion: ATTENDANCE_EXPORT_PREVIEW_VERSION, siteCode, timezone,
      sourceFileHash: createHash("sha256").update(input.sourceCsv, "utf8").digest("hex"),
      mappingRevision: hashBusinessPayload({ version: ATTENDANCE_EXPORT_PREVIEW_VERSION, organizationId, siteId: site.id, timezone,
        entries: [...mapping].sort(([left], [right]) => left.localeCompare(right)).map(([externalId, employeeNumber]) =>
          [externalId, employeeNumber, byNumber.get(employeeNumber)?.id ?? null]) }), rows }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}
