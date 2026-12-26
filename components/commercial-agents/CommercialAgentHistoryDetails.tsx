"use client"

import { useRef, useState, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import type { CommercialAgentArchive, TraceIdentity } from "@/services/commercial-agents/commercial-agent.contracts"

import { commercialAgentsCopy } from "./commercial-agents-copy"
import { moneyText } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentsCopy
type Fact = [string, string]

export function Facts({ values }: { values: Fact[] }) {
  return (
    <dl className="grid gap-2 text-sm min-[500px]:grid-cols-2 lg:grid-cols-3">
      {values.map(([label, value]) => (
        <div key={label} className="min-w-0 space-y-0.5">
          <dt className="text-xs text-[var(--dash-text-soft)]">{label}</dt>
          <dd className="break-words tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export function traceFacts(line: TraceIdentity, locale: Locale): Fact[] {
  const copy = commercialAgentsCopy[locale]
  const facts: Fact[] = []
  if (line.batchNumber) facts.push([copy.batchNumber, line.batchNumber])
  if (line.expiryDate) facts.push([copy.expiryDate, line.expiryDate])
  if (line.serialNumber) facts.push([copy.serialNumber, line.serialNumber])
  return facts
}

// An archive total can exceed the per-entry input limit. Keep all cents for the differences.
function cents(value: string) {
  const [whole, fraction = ""] = value.split(".")
  return BigInt(whole + fraction.padEnd(2, "0"))
}

export function SalesFacts({ totals, locale }: {
  totals: Omit<CommercialAgentArchive["totals"][number], "count">
  locale: Locale
}) {
  const copy = commercialAgentsCopy[locale]
  const amount = (value: bigint) => moneyText(value, totals.currency, locale)
  const expected = cents(totals.referenceTotal)
  const sales = cents(totals.salesTotal)
  const declared = cents(totals.declaredCash)
  const counted = cents(totals.countedCash)
  return <Facts values={[
    [copy.expectedSales, amount(expected)], [copy.recordedSales, amount(sales)], [copy.priceVariance, amount(sales - expected)],
    [copy.declared, amount(declared)], [copy.count, amount(counted)], [copy.declaredAgainstSales, amount(declared - sales)],
    [copy.countedAgainstDeclared, amount(counted - declared)], [copy.countedAgainstSales, amount(counted - sales)],
  ]} />
}

// Print only the selected evidence. Keep the application, other slips and editable controls out of the print document.
function printRecord(title: string, record: HTMLElement, locale: Locale) {
  const frame = document.createElement("iframe")
  frame.setAttribute("aria-hidden", "true")
  frame.tabIndex = -1
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:1px;height:1px;border:none"
  document.body.appendChild(frame)
  try {
    const target = frame.contentWindow
    if (!target) throw new Error("Print window unavailable")
    const doc = target.document
    doc.documentElement.lang = locale
    doc.title = title
    const heading = doc.createElement("h1")
    heading.textContent = title
    const styles = doc.createElement("style")
    styles.textContent = `
      body {font:11pt/1.4 sans-serif;overflow-wrap:anywhere}
      h1 {font-size:16pt}
      dl {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8pt}
      dt {font-size:9pt}
      dd {font-weight:bold;margin:0}
      ul {list-style:none;padding:0}
      li {border-top:1px solid;break-inside:avoid}
    `
    doc.head.appendChild(styles)
    doc.body.append(heading, record.cloneNode(true))
    target.addEventListener("afterprint", () => frame.remove(), { once: true })
    target.print()
    // Some browsers return before the dialog closes or omit afterprint.
    if (frame.isConnected) window.setTimeout(() => frame.remove(), 60_000)
  } catch (error) {
    frame.remove()
    throw error
  }
}

export function PrintableAgentRecord({ title, locale, children }: { title: string; locale: Locale; children: ReactNode }) {
  const record = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  const fr = locale === "fr"
  function print() {
    if (!record.current) return
    setFailed(false)
    try { printRecord(title, record.current, locale) } catch { setFailed(true) }
  }
  return (
    <>
      <div ref={record} className="space-y-3">
        {children}
        <p className="text-xs text-[var(--dash-text-soft)]">
          {fr ? "Accusé de réception opérationnel. La vérification des paiements se fait séparément." :
            "Operational acknowledgement. Payment verification is handled separately."}
        </p>
      </div>
      <Button type="button" variant="outline" className="dashboard-button-secondary min-h-11 h-auto whitespace-normal" onClick={print}>
        {fr ? "Imprimer l’accusé de réception" : "Print acknowledgement"}
      </Button>
      {failed ? <p role="alert">{fr ? "Impression indisponible. Réessayez." : "Printing is unavailable. Try again."}</p> : null}
    </>
  )
}
