jest.mock("server-only", () => ({}))
import { bankDebitTiming } from "../supplier-bank-debit-calendar"

const approved = {
  id: "test-bank-calendar", policyReference: "TEST-ONLY-42", timeZone: "Africa/Douala",
  bankDays: ["2026-10-29", "2026-10-30", "2026-11-03", "2026-11-04", "2026-11-05"],
  cutoffMinute: 16 * 60, maximumBusinessDays: 1,
}
const friday = new Date("2026-10-30T13:00:00.000Z")
const ledgerDate = new Date("2026-10-30T00:00:00.000Z")
const tuesday = new Date("2026-11-03T07:00:00.000Z")

describe("approved supplier bank debit calendar", () => {
  it("traces a Friday payment to Tuesday after a Monday bank holiday across month end", () => {
    expect(bankDebitTiming(approved, friday, tuesday, ledgerDate)).toEqual({
      calendarId: approved.id, policyReference: approved.policyReference, timeZone: "Africa/Douala",
      cutoffMinute: 960, allowedBusinessDays: 1, elapsedBusinessDays: 1, ledgerDate: "2026-10-30",
      executedAt: friday.toISOString(), executionLocalDate: "2026-10-30", firstBankDate: "2026-10-30", statementLocalDate: "2026-11-03",
    })
  })
  it.each(["2026-10-29", "2026-10-31", "2026-11-02", "2026-11-04", "2027-01-01"])("denies ineligible bank date %s", date => {
    expect(bankDebitTiming(approved, friday, new Date(date + "T10:00:00Z"), ledgerDate)).toBeNull()
  })
  it("uses the bank's local cutoff at the exact minute and keeps the original ledger date", () => {
    const atCutoff = new Date("2026-10-30T15:00:00.000Z")
    expect(bankDebitTiming(approved, atCutoff, tuesday, ledgerDate)).toMatchObject({firstBankDate: "2026-11-03", elapsedBusinessDays: 0})
    expect(bankDebitTiming(approved, new Date(atCutoff.getTime() - 1), tuesday, ledgerDate)).toMatchObject({firstBankDate: "2026-10-30", elapsedBusinessDays: 1})
  })
  it("uses calendar days in the bank's time zone across the autumn clock change", () => {
    const europe = {...approved, timeZone:"Europe/Paris", bankDays:["2026-10-23","2026-10-26"]}
    expect(bankDebitTiming(europe, new Date("2026-10-23T12:00:00Z"), new Date("2026-10-25T23:05:00Z"), ledgerDate))
      .toMatchObject({executionLocalDate:"2026-10-23",statementLocalDate:"2026-10-26",elapsedBusinessDays:1})
  })
})
