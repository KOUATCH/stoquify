import type { QuoteRevision, WorkbenchQuote } from "@/services/order-to-cash/trade-quote-workbench.types"

type Lines = QuoteRevision["lines"]
export function compareLines(lines: Lines, prior: Lines) {
  const previous = new Map(prior.map(line => [line.itemId, line]))
  const ids = new Set(lines.map(line => line.itemId))
  return [...lines, ...prior.filter(line => !ids.has(line.itemId))].map(line => {
    const before = previous.get(line.itemId)
    const change = !ids.has(line.itemId) ? "removed" : !before ? "added"
      : before.quantity !== line.quantity || before.unitPrice !== line.unitPrice ||
        before.tax !== line.tax || before.net !== line.net ? "changed" : "same"
    return { line, before, change } as const
  })
}

export const decimalInput = (value: string) => value.trim().replace(",", ".")
export function approvalDeadline(now: number, hours: number, validUntil: string) {
  const end = Math.min(now + hours * 3600000, Date.parse(validUntil))
  return end > now ? new Date(end).toISOString() : null
}
export function quoteMatches(quote: Pick<WorkbenchQuote, "customerName" | "quoteId">, query: string) {
  const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  return fold(quote.customerName + " " + quote.quoteId).includes(fold(query.trim()))
}
export function formats(locale: "en" | "fr", timezone: string) {
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 })
  const date = new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-GB",
    { dateStyle: "medium", timeStyle: "short", timeZone: timezone })
  return {
    money: (v: string, currency?: string) => number.format(Number(v)) + (currency ? " " + currency : ""),
    date: (v: string) => date.format(new Date(v)),
    t: (en: string, fr: string) => locale === "fr" ? fr : en,
  }
}
