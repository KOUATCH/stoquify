import "server-only"
import { Prisma } from "@prisma/client"

type JournalAmountLine = { debit: string | number; credit: string | number; currency?: string | null }
const Amount = Prisma.Decimal.clone({ precision: 40 })

// A journal can contain several currencies. Never label their nominal sum XAF.
export function journalCurrencyTotals(lines: readonly JournalAmountLine[], locale: string) {
  if (!lines.length) return null
  const totals = new Map<string, { debit: Prisma.Decimal; credit: Prisma.Decimal }>()
  for (const line of lines) {
    if (!line.currency || !/^[A-Z]{3}$/.test(line.currency)) return null
    const total = totals.get(line.currency) ?? { debit: new Amount(0), credit: new Amount(0) }
    for (const side of ["debit", "credit"] as const) {
      if (line[side] === null || line[side] === undefined || !/^\d+(\.\d{1,2})?$/.test(String(line[side]))) return null
      total[side] = total[side].plus(String(line[side]))
    }
    totals.set(line.currency, total)
  }
  const format = (amount: Prisma.Decimal) => {
    const [whole, fraction] = amount.toFixed(2).split(".")
    return `${new Intl.NumberFormat(locale).format(BigInt(whole))}${locale === "fr" ? "," : "."}${fraction}`
  }
  return [...totals].map(([currency, total]) => ({ currency, debit: format(total.debit), credit: format(total.credit) }))
}
