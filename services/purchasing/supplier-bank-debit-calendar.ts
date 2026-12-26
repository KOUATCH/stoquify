import "server-only"
import type { Prisma } from "@prisma/client"
import { ConflictError } from "@/services/_shared/action-errors"

type BankCalendar = {
  id: string
  policyReference: string
  timeZone: string
  bankDays: string[]
  cutoffMinute: number
  maximumBusinessDays: number
}

export async function readBankDebitCalendarInTx(
  tx: Prisma.TransactionClient, organizationId: string, providerId: string, currency: string, execution: Date,
  retainedCalendarId: string | null,
): Promise<BankCalendar | null> {
  const rows = await tx.$queryRaw<BankCalendar[]>`
    SELECT id, "policyReference", "timeZone", "cutoffMinute", "maximumBusinessDays",
      ARRAY(SELECT to_char(d, 'YYYY-MM-DD') FROM unnest("bankDays") AS d ORDER BY d) AS "bankDays"
    FROM supplier_bank_debit_calendars
    WHERE "organizationId" = ${organizationId} AND "providerAccountId" = ${providerId} AND currency = ${currency}
      AND "approvedAt" <= CURRENT_TIMESTAMP
      AND (${retainedCalendarId}::text IS NULL OR id = ${retainedCalendarId})
      AND (${execution}::timestamptz AT TIME ZONE "timeZone")::date BETWEEN "effectiveFrom" AND "effectiveThrough"
    ORDER BY id LIMIT 2`
  if (rows.length > 1) throw new ConflictError("Treasury must resolve overlapping bank calendars before this payment can be matched.")
  return rows[0] ?? null
}

function localDayAndMinute(date: Date, zone: string) {
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  })
  const fields = Object.fromEntries(clock.formatToParts(date).map(part => [part.type, part.value]))
  return { day: [fields.year, fields.month, fields.day].join("-"), minute: Number(fields.hour) * 60 + Number(fields.minute) }
}

/** Open days come from the paying bank's approved calendar, including exceptional openings and holidays. */
export function bankDebitTiming(calendar: BankCalendar, execution: Date, debit: Date, ledgerDate: Date) {
  const start = localDayAndMinute(execution, calendar.timeZone)
  const statement = localDayAndMinute(debit, calendar.timeZone)
  const origin = calendar.bankDays.findIndex(day => day > start.day || (day === start.day && start.minute < calendar.cutoffMinute))
  const posted = calendar.bankDays.indexOf(statement.day)
  if (origin < 0 || posted < origin || posted - origin > calendar.maximumBusinessDays) return null
  return {
    calendarId: calendar.id, policyReference: calendar.policyReference, timeZone: calendar.timeZone,
    cutoffMinute: calendar.cutoffMinute, allowedBusinessDays: calendar.maximumBusinessDays,
    ledgerDate: ledgerDate.toISOString().slice(0, 10), executedAt: execution.toISOString(),
    executionLocalDate: start.day, firstBankDate: calendar.bankDays[origin], statementLocalDate: statement.day,
    elapsedBusinessDays: posted - origin,
  }
}
