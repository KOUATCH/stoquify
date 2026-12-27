"use client"

import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TrackingSubmissionFields, submissionLines, type TrackingDrafts } from "@/components/inventory/transfers/TransferTrackingFields"
import type { DeliveryShipmentWorkbench, DispatchDeliveryShipment } from "@/services/order-to-cash/delivery-shipment.schemas"
import type { DeliveryWorkbenchData } from "@/services/order-to-cash/delivery-workbench.service"

type OrderLine = NonNullable<DeliveryWorkbenchData["detail"]>["lines"][number]
type ShipmentLines = DispatchDeliveryShipment["lines"]
export type TradeShipmentOperation = { kind: "dispatch"; lines: ShipmentLines } | { kind: "cancel"; lines: ShipmentLines; reason: string }

export function TradeShipmentDispatchForm({ items, custody, locale, kind, disabled, replacement, submit }: {
  items: OrderLine[]
  custody: DeliveryShipmentWorkbench
  locale: "en" | "fr"
  kind: "dispatch" | "cancel"
  disabled: boolean
  replacement?: { lineId: string; refusedLineId: string; due: string }
  submit: (operation: TradeShipmentOperation) => void
}) {
  const fr = locale === "fr"
  const dispatching = kind === "dispatch"
  const [error, setError] = useState("")
  const [quantity, setQuantity] = useState("")
  const [drafts, setDrafts] = useState<TrackingDrafts>({})
  const obligations = replacement ? [{ salesOrderLineId: replacement.lineId, due: replacement.due }] :
    custody.lines.filter(row => Number(row.unshipped) > 0).map(row => ({ salesOrderLineId: row.salesOrderLineId, due: row.unshipped }))
  const rows = obligations.flatMap(row => {
    const item = items.find(line => line.id === row.salesOrderLineId)
    return item ? [{ ...row, item, picks: custody.reservedPicks.filter(p => p.salesOrderLineId === item.id) }] : []
  })
  if (!rows.length) return null
  const label = dispatching ? replacement ? (fr ? "Expédier un remplacement" : "Dispatch replacement") :
    (fr ? "Expédier les articles" : "Dispatch shipment") : replacement ? (fr ? "Annuler le remplacement" : "Cancel replacement") :
    (fr ? "Annuler le reliquat non expédié" : "Cancel unshipped backorder")
  const replacementLine = replacement && dispatching && rows[0].item.tracked && Number(quantity) > 0
    ? { id: rows[0].item.id, requestedQuantity: Number(quantity), item: { ...rows[0].item, name: (fr && rows[0].item.nameFr) || rows[0].item.nameEn } } : null
  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const field = (id: string) => String(form.get(id) ?? "").trim()
    const lines: ShipmentLines = []
    const invalid = () => setError(fr ? "Vérifiez les quantités et les identifiants des articles sélectionnés." :
      "Check the selected quantities and stock identities.")
    for (const { item, picks, due } of rows) {
      if (item.tracked && !replacement) {
        const selected = []
        let thousandths = 0
        for (const pick of picks) {
          const value = field(pick.id)
          if (!value) continue
          const scan = dispatching && pick.serialNumber !== null
          if (scan && value !== pick.serialNumber) return invalid()
          const n = scan ? 1 : Number(value)
          if (!Number.isFinite(n) || n <= 0 || n > Number(pick.quantity) || (pick.serialNumber && n !== 1)) return invalid()
          selected.push({ pickId: pick.id, quantity: String(n) })
          thousandths += Math.round(n * 1000)
        }
        if (selected.length) {
          const units = thousandths / 1000
          if (units > Number(due)) return invalid()
          lines.push({ salesOrderLineId: item.id, quantity: String(units), picks: selected })
        }
      } else {
        const value = field(item.id)
        if (!value) continue
        if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/.test(value) || Number(value) <= 0 || Number(value) > Number(due)) return invalid()
        const scanned = replacementLine ? submissionLines([replacementLine], drafts) : []
        if (!scanned) return invalid()
        lines.push({ salesOrderLineId: item.id, quantity: value,
          ...(replacement ? { replacementForLineId: replacement.refusedLineId } : {}),
          ...(replacementLine ? { replacementAllocations: scanned[0].allocations } : {}),
        })
      }
    }
    if (!lines.length) return invalid()
    setError("")
    submit(dispatching ? { kind: "dispatch", lines } : { kind: "cancel", lines, reason: field("reason") })
  }
  return <details>
    <summary className="cursor-pointer py-2 font-medium">{label}</summary>
    <form onSubmit={confirm} aria-label={label}>
      <fieldset disabled={disabled} className="space-y-3">
        {rows.map(({ item, picks, due }) => <fieldset key={item.id} className="space-y-2">
          <legend>{item.sku} · {(fr && item.nameFr) || item.nameEn} · {fr ? "Restant" : "Remaining"} {due}</legend>
          {item.tracked && !replacement ? picks.map(pick => {
            const serial = dispatching && pick.serialNumber !== null
            return <label className="grid gap-1" key={pick.id}>{[serial ? (fr ? "Scanner le numéro de série" : "Scan serial") :
              (fr ? "Quantité réservée" : "Reserved quantity"), pick.serialNumber, pick.batchNumber, pick.expiryDate, pick.quantity].filter(Boolean).join(" · ")}
              {serial ? <Input name={pick.id} autoCapitalize="none" spellCheck={false} autoComplete="off"/> :
                <Input name={pick.id} type="number" min="0.001" max={pick.quantity} step={pick.serialNumber ? "1" : "0.001"}/>}
            </label>
          }) : <label className="grid gap-1">{fr ? "Quantité" : "Quantity"}
            <Input name={item.id} type="number" min="0.001" max={due} step="0.001"
              {...(replacement ? { value: quantity, onChange: event => setQuantity(event.target.value) } : {})}/>
          </label>}
        </fieldset>)}
        {replacementLine && <TrackingSubmissionFields lines={[replacementLine]} drafts={drafts} change={setDrafts}/>}
        {!dispatching && <label className="grid gap-1">{fr ? "Motif de l’annulation" : "Cancellation reason"}
          <Input name="reason" required minLength={3} maxLength={160}/></label>}
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant={dispatching ? "default" : "outline"}>{label}</Button>
      </fieldset>
    </form>
  </details>
}
