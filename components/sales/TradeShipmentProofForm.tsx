"use client"

import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { DeliveryShipmentReadRow, RecordDeliveryProof } from "@/services/order-to-cash/delivery-shipment.schemas"

type Proof = Pick<RecordDeliveryProof, "shipmentId" | "recipientName" | "proofReference" | "lines">

export function TradeShipmentProofForm({ rows, lineNames, locale, disabled, submit }: {
  rows: DeliveryShipmentReadRow[]
  lineNames: Record<string, string>
  locale: "en" | "fr"
  disabled: boolean
  submit: (proof: Proof) => void
}) {
  const fr = locale === "fr"
  const [error, setError] = useState("")
  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const field = (key: string) => String(fields.get(key) ?? "").trim()
    const lines = rows.map(row => ({
      shipmentLineId: row.id,
      acceptedQuantity: field("accepted-" + row.id),
      refusedQuantity: field("refused-" + row.id),
      ...(field("reason-" + row.id) ? { refusalReason: field("reason-" + row.id) } : {}),
    }))
    const valid = lines.every((line, index) => {
      const accepted = Number(line.acceptedQuantity), refused = Number(line.refusedQuantity)
      return [line.acceptedQuantity, line.refusedQuantity].every(value => /^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/.test(value)) &&
        Math.round(accepted * 1000) + Math.round(refused * 1000) === Math.round(Number(rows[index].quantity) * 1000) &&
        (refused === 0 || (line.refusalReason?.length ?? 0) >= 3)
    })
    if (!valid) {
      setError(fr ? "Répartissez toute la quantité entre accepté et refusé et indiquez le motif de chaque refus." :
        "Account for every dispatched unit and enter a reason for each refusal.")
      return
    }
    setError("")
    submit({ shipmentId: rows[0].shipmentId, recipientName: field("recipient"), proofReference: field("reference"), lines })
  }
  return <form onSubmit={confirm} aria-label={fr ? "Preuve de livraison" : "Proof of delivery"} className="space-y-3">
    <fieldset disabled={disabled} className="space-y-3">
      <legend className="font-medium">{fr ? "Preuve de livraison" : "Proof of delivery"}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">{fr ? "Nom du destinataire" : "Recipient name"}<Input name="recipient" required minLength={3} maxLength={160}/></label>
        <label className="grid gap-1">{fr ? "Référence du justificatif" : "Delivery proof reference"}<Input name="reference" required minLength={3} maxLength={160}/></label>
      </div>
      {rows.map(row => <fieldset key={row.id} className="grid gap-2 sm:grid-cols-3">
        <legend>{[lineNames[row.salesOrderLineId], row.serialNumber, row.batchNumber, row.expiryDate, row.quantity].filter(Boolean).join(" · ")}</legend>
        <label className="grid gap-1">{fr ? "Quantité acceptée" : "Accepted quantity"}<Input type="number" name={"accepted-" + row.id} min="0" max={row.quantity} step="0.001" required /></label>
        <label className="grid gap-1">{fr ? "Quantité refusée" : "Refused quantity"}<Input type="number" name={"refused-" + row.id} min="0" max={row.quantity} step="0.001" required /></label>
        <label className="grid gap-1">{fr ? "Motif du refus" : "Refusal reason"}<Input name={"reason-" + row.id} maxLength={160}/></label>
      </fieldset>)}
      {error && <p role="alert">{error}</p>}
      <Button type="submit">{fr ? "Enregistrer la preuve de livraison" : "Record delivery proof"}</Button>
    </fieldset>
  </form>
}
