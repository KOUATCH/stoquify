"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { formatReconciliationAmount } from "./reconciliation-amount"

export type ReceivableChoice = { referenceId: string; documentNumber: string; openAmount: string }
export type ReceiptAmounts = Record<string, string>

function cents(raw: string) {
  const value = raw.trim()
  if (!/^\d{1,14}(?:\.\d{1,2})?$/.test(value)) return null
  const [whole, fraction = ""] = value.split(".")
  return BigInt(whole + fraction.padEnd(2, "0"))
}

function money(n: bigint) {
  const abs = (n < BigInt(0) ? -n : n).toString().padStart(3, "0")
  return (n < BigInt(0) ? "-" : "") + abs.slice(0, -2) + "." + abs.slice(-2)
}

export function previewReceiptAllocations(total: string, amounts: ReceiptAmounts, invoices: ReceivableChoice[]) {
  const receipt = cents(total)
  let allocated = BigInt(0)
  const entries = Object.entries(amounts)
  let valid = receipt !== null && receipt > BigInt(0) && entries.length > 0 && entries.length <= 50
  for (const [id, value] of entries) {
    const amount = cents(value)
    const open = cents(invoices.find(invoice => invoice.referenceId === id)?.openAmount ?? "")
    if (amount === null || open === null || amount <= BigInt(0) || amount > open) valid = false
    if (amount !== null) allocated += amount
  }
  return { allocated: money(allocated), remainder: receipt === null ? null : money(receipt - allocated),
    complete: valid && allocated === receipt, positiveRemainder: valid && receipt !== null && receipt > allocated }
}

export function CustomerReceiptAllocations({ invoices, amounts, onChange, total, currency, locale }: {
  invoices: ReceivableChoice[]; amounts: ReceiptAmounts; onChange: (value: ReceiptAmounts) => void; total: string; currency: string; locale: string
}) {
  const fr = locale === "fr"
  const preview = previewReceiptAllocations(total, amounts, invoices)
  const selected = Object.keys(amounts)
  const available = invoices.filter(invoice => Number(invoice.openAmount) > 0 && !selected.includes(invoice.referenceId))
  return <fieldset className="space-y-3 rounded-md border border-[var(--dash-border)] p-3">
    <legend className="px-1 font-medium">{fr ? "Répartition de l’encaissement" : "Receipt allocation"}</legend>
    {selected.map(id => {
      const invoice = invoices.find(row => row.referenceId === id)
      return <div key={id} className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">{invoice?.documentNumber ?? id}
          <Input inputMode="decimal" maxLength={18} value={amounts[id]} onChange={event => onChange({ ...amounts, [id]: event.target.value })}/>
        </label>
        {invoice && <p className="text-sm">{fr ? "Solde" : "Open balance"} · {invoice.openAmount} {currency}</p>}
        {selected.length > 1 && <Button type="button" variant="outline" aria-label={(fr ? "Retirer " : "Remove ") + (invoice?.documentNumber ?? id)}
          onClick={() => { const next = { ...amounts }; delete next[id]; onChange(next) }}>{fr ? "Retirer" : "Remove"}</Button>}
      </div>
    })}
    {available.length > 0 && selected.length < 50 && <label className="grid gap-1">{fr ? "Ajouter une facture" : "Add an invoice"}
      <select className="dashboard-control min-h-11 rounded-md border px-3" value="" onChange={event => {
        if (event.target.value) onChange({ ...amounts, [event.target.value]: "" })
      }}>
        <option value="">{fr ? "Choisir une facture ouverte" : "Select an open invoice"}</option>
        {available.map(invoice => <option key={invoice.referenceId} value={invoice.referenceId}>{invoice.documentNumber} · {invoice.openAmount} {currency}</option>)}
      </select>
    </label>}
    <div aria-live="polite" className="space-y-1 text-sm tabular-nums">
      <p>{fr ? "Montant affecté" : "Allocated amount"} · {formatReconciliationAmount(preview.allocated, locale)} {currency}</p>
      {preview.remainder !== null && <p>{fr ? "Reste à affecter" : "Remaining to allocate"} · {formatReconciliationAmount(preview.remainder, locale)} {currency}</p>}
    </div>
  </fieldset>
}
