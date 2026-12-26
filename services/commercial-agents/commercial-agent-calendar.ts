import type { Prisma } from "@prisma/client"

export function organizationBusinessDate(timezone: string, at = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at)
  const date = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${date.year}-${date.month}-${date.day}`
}

// Calendar dates use the same midnight representation as settlement.businessDate.
// A posting, verification or authorization timestamp always remains an instant.
export function agentAccountingDate(timezone: string, at: Date) {
  return new Date(organizationBusinessDate(timezone, at))
}

export async function agentTimezone(tx: Prisma.TransactionClient, organizationId: string) {
  const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
  return org.timezone
}

export function receiptDateValid(entryDate: Date, postedAt: Date, timezone: string) {
  // A manual journal may carry a timestamp instead of a calendar date.
  return entryDate.getTime() % 86400000 === 0
    ? entryDate <= agentAccountingDate(timezone, postedAt)
    : entryDate <= postedAt
}
