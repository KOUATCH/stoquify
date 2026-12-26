import { db } from "@/prisma/db"
import { ATTENDANCE_EXPORT_MAPPING_HEADER, ATTENDANCE_EXPORT_PREVIEW_HEADER } from "../attendance-export-preview.contracts"
import { previewMappedAttendanceExport } from "../attendance-export-preview.service"

jest.mock("server-only", () => ({}))
jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))

const timezone = "Africa/Douala"
const date = (value: string) => new Date(`${value}T00:00:00Z`)
const rows = (...lines: string[]) => [ATTENDANCE_EXPORT_PREVIEW_HEADER, ...lines].join("\n")
const mapping = (...lines: string[]) => [ATTENDANCE_EXPORT_MAPPING_HEADER, ...lines].join("\n")
const source = "fixture-record,00071,2026-11-23,480,460,20,0"
const input = { organizationId: "fixture-tenant", actorId: "fixture-manager", actorPermissions: ["hris.people.manage"],
  siteCode: "fixture-site", timezone, sourceCsv: rows(source), mappingCsv: mapping("00071,00005") }
const tx = { location: { findFirst: jest.fn() }, payrollEmployee: { findMany: jest.fn() }, hrisWorkSchedule: { findMany: jest.fn() } }
const published = {
  employeeId: "fixture-employee", approvedById: "fixture-checker", approvalEvidenceHash: "fixture-proof", timezone,
  weeklyPattern: { mon: 480 }, effectiveFrom: date("2026-01-01"), effectiveTo: null,
  calendar: { status: "ACTIVE", timezone, effectiveFrom: date("2026-01-01"), effectiveTo: null, holidays: [] },
}
const originalEnabled = process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED

beforeEach(() => {
  jest.clearAllMocks()
  process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED = "true"
  jest.mocked(db.$transaction).mockImplementation(async callback => callback(tx as never))
  tx.location.findFirst.mockResolvedValue({ id: "fixture-site-id", organization: { timezone } })
  tx.payrollEmployee.findMany.mockResolvedValue([{ id: "fixture-employee", employeeNumber: "00005", hireDate: date("2025-01-01") }])
  tx.hrisWorkSchedule.findMany.mockResolvedValue([published])
})

afterAll(() => {
  if (originalEnabled === undefined) delete process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED
  else process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED = originalEnabled
})

test("maps exact leading-zero identifiers to an active employee at the selected site and retains facts", async () => {
  const result = await previewMappedAttendanceExport(input)
  expect(result).toMatchObject({ adapterVersion: "synthetic-daily-local-v1", sourceFileHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    mappingRevision: expect.stringMatching(/^[a-f0-9]{64}$/), rows: [{ line: 2, recordId: "fixture-record", externalEmployeeId: "00071", employeeNumber: "00005", issues: [],
      observation: { employeeId: "fixture-employee", workDate: "2026-11-23", workedMinutes: 460, absenceMinutes: 20, overtimeMinutes: 0 } }] })
  expect(tx.location.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: "fixture-tenant", code: "fixture-site", isActive: true, deletedAt: null } }))
  expect(tx.payrollEmployee.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: "fixture-tenant", locationId: "fixture-site-id", employeeNumber: { in: ["00005"] } }) }))
  expect(result.rows[0].observation?.sourceHash).toBe(result.rows[0].sourceRowHash)
})

test("holds unknown, ambiguous, unavailable, and duplicate mappings without choosing a person", async () => {
  const result = await previewMappedAttendanceExport({ ...input, mappingCsv: mapping("00071,00005", "00071,00006", "other,unknown"),
    sourceCsv: rows(source, "fixture-absent,71,2026-11-23,480,460,20,0", "fixture-site,other,2026-11-23,480,460,20,0") })
  expect(result.rows.map(row => [row.issues, row.observation])).toEqual([
    [["AMBIGUOUS_MAPPING"], null], [["MISSING_MAPPING"], null], [["EMPLOYEE_UNAVAILABLE"], null],
  ])
  const repeated = await previewMappedAttendanceExport({ ...input, mappingCsv: mapping("00071,00005", "other,00005"),
    sourceCsv: rows(source, source.replace("00071", "other")) })
  expect(repeated.rows.map(row => [row.issues, row.observation])).toEqual([
    [["DUPLICATE_RECORD", "DUPLICATE_EMPLOYEE_DATE"], null], [["DUPLICATE_RECORD", "DUPLICATE_EMPLOYEE_DATE"], null],
  ])
})

test("preserves overtime facts and flags invalid dates, impossible quantities, and roster disagreements", async () => {
  const overtime = await previewMappedAttendanceExport({ ...input, sourceCsv: rows(source.replace("460,20,0", "460,20,45")) })
  expect(overtime.rows[0].observation?.overtimeMinutes).toBe(45)
  const mismatch = await previewMappedAttendanceExport({ ...input, sourceCsv: rows(source.replace("480,460,20", "470,450,20")) })
  expect(mismatch.rows[0]).toMatchObject({ observation: null, issues: ["ROSTER_MINUTES"] })
  const impossible = await previewMappedAttendanceExport({ ...input, sourceCsv: rows(source.replace("460,20", "461,20")) })
  expect(impossible.rows[0]).toMatchObject({ observation: null, issues: ["MINUTES"] })
  const invalid = await previewMappedAttendanceExport({ ...input, sourceCsv: rows(source.replace("2026-11-23", "2026-02-30")) })
  expect(invalid.rows[0]).toMatchObject({ observation: null, issues: ["WORK_DATE"] })
  tx.hrisWorkSchedule.findMany.mockResolvedValue([])
  const missing = await previewMappedAttendanceExport(input)
  expect(missing.rows[0]).toMatchObject({ observation: null, issues: ["ROSTER_UNAVAILABLE"] })
})

test("fails closed before employee lookup when role, feature, site or timezone do not qualify", async () => {
  await expect(previewMappedAttendanceExport({ ...input, actorPermissions: ["hris.people.read"] })).rejects.toThrow("access is required")
  delete process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED
  await expect(previewMappedAttendanceExport(input)).rejects.toThrow("unavailable")
  expect(db.$transaction).not.toHaveBeenCalled()
  process.env.STOQUIFY_HRIS_ATTENDANCE_EXPORT_PREVIEW_ENABLED = "true"
  await expect(previewMappedAttendanceExport({ ...input, timezone: "UTC" })).rejects.toThrow("organization timezone")
  tx.location.findFirst.mockResolvedValue(null)
  await expect(previewMappedAttendanceExport(input)).rejects.toThrow("site unavailable")
  expect(tx.payrollEmployee.findMany).not.toHaveBeenCalled()
})
