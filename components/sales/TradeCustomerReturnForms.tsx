"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { readDeliveryReturnWorkbench } from "@/services/order-to-cash/delivery-return-workbench.service"
import type { DeliveryWorkbenchData } from "@/services/order-to-cash/delivery-workbench.service"

export type ReturnWorkbench = NonNullable<Awaited<ReturnType<typeof readDeliveryReturnWorkbench>>>
export type DeliveryOrder = NonNullable<DeliveryWorkbenchData["detail"]>
export type ReturnOperation = "prepare" | "approve" | "receive" | "credit"
type FormProps = { disabled: boolean; fr: boolean; submit: (kind: ReturnOperation, fields: Record<string, unknown>) => void }
const field = (form: FormData, key: string) => String(form.get(key) ?? "").trim()

export function DeliveryChargeTerms({ data, order, disabled, fr, submit }: FormProps & { data: ReturnWorkbench; order: DeliveryOrder }) {
  const currency = order.amounts?.currency
  return <>
    {data.canPrepareCharges && !data.hasApprovedCharges && currency && <details>
      <summary>{fr ? "Préparer les frais de transport" : "Prepare freight terms"}</summary>
      <form aria-label={fr ? "Frais de transport" : "Freight terms"} onSubmit={e => {
        e.preventDefault()
        const form = new FormData(e.currentTarget)
        submit("prepare", { reference: field(form, "reference"), agreedTotal: field(form, "total"), currency,
          lines: order.lines.map(line => ({ salesOrderLineId: line.id, freight: field(form, line.id + "-freight"),
            freightTax: field(form, line.id + "-tax"), taxReference: field(form, line.id + "-basis") })) })
      }}><fieldset disabled={disabled} className="space-y-3 py-2">
        <label className="grid gap-1">{fr ? "Référence de l’accord" : "Agreement reference"}<Input name="reference" required maxLength={191}/></label>
        {order.lines.map(line => <fieldset key={line.id} className="flex flex-wrap gap-2 rounded-md border p-2">
          <legend>{line.sku} · {(fr && line.nameFr) || line.nameEn}</legend>
          <label>{fr ? "Transport" : "Freight"} ({currency})<Input name={line.id + "-freight"} type="number" min="0" step="0.01" defaultValue="0.00" required/></label>
          <label>{fr ? "Taxe sur le transport" : "Freight tax"} ({currency})<Input name={line.id + "-tax"} type="number" min="0" step="0.01" defaultValue="0.00" required/></label>
          <label>{fr ? "Référence fiscale" : "Tax reference"}<Input name={line.id + "-basis"} maxLength={191}/></label>
        </fieldset>)}
        <label className="grid gap-1">{fr ? "Total convenu" : "Agreed invoice total"} ({currency})
          <Input name="total" type="number" min="0.01" step="0.01" required/></label>
        <Button type="submit">{fr ? "Soumettre les frais" : "Submit freight terms"}</Button>
      </fieldset></form>
    </details>}
    {data.chargePlans.map(plan => <div key={plan.planId} className="space-y-1">
      <p>{plan.reference} · {fr ? "Transport" : "Freight"} {plan.freight} · {fr ? "Taxe" : "Tax"} {plan.freightTax} · {fr ? "Total convenu" : "Agreed total"} {plan.agreedTotal} {plan.currency}</p>
      {plan.approved && <p>{fr ? "Frais approuvés" : "Freight terms approved"}</p>}
      {plan.canApprove && <Button disabled={disabled} onClick={() => submit("approve", { planId: plan.planId })}>
        {fr ? "Approuver les frais" : "Approve freight terms"}</Button>}
    </div>)}
  </>
}

export function BilledReturnReceipt({ line, canRestock, disabled, fr, submit }: FormProps & {
  line: ReturnWorkbench["eligibleLines"][number]; canRestock: boolean
}) {
  return <form className="border-t pt-2" aria-label={(fr ? "Retour sur facture " : "Return against invoice ") + line.invoiceNumber} onSubmit={e => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    submit("receive", { billingOutcomeId: line.billingOutcomeId, shipmentLineId: line.shipmentLineId, proofId: line.proofId,
      inspectionReference: field(form, "inspection"), quantity: field(form, "quantity"), disposition: field(form, "disposition") })
  }}><fieldset disabled={disabled} className="flex flex-wrap items-end gap-3">
    <legend>{[line.invoiceNumber, line.itemSku, (fr && line.itemNameFr) || line.itemNameEn,
      line.serialNumber, line.batchNumber, line.expiryDate].filter(Boolean).join(" · ")}</legend>
    <label>{fr ? "Quantité retournée" : "Returned quantity"}<Input type="number" name="quantity" min={line.serialNumber ? "1" : "0.001"}
      step={line.serialNumber ? "1" : "0.001"} max={line.remainingQuantity} defaultValue={line.serialNumber ? "1" : undefined} required/></label>
    <label>{fr ? "Référence d’inspection" : "Inspection reference"}<Input name="inspection" required maxLength={191}/></label>
    <label className="grid gap-1">{fr ? "Décision de réception" : "Receipt disposition"}
      <select name="disposition" className="rounded-md border p-2" defaultValue="HOLD">
        <option value="HOLD">{fr ? "Isoler pour inspection" : "Hold for inspection"}</option>
        {canRestock && <option value="RESTOCK">{fr ? "Réintégrer en stock après inspection" : "Restock inspected goods"}</option>}
      </select></label>
    <Button type="submit">{fr ? "Enregistrer le retour" : "Record billed return"}</Button>
  </fieldset></form>
}

export function BilledReturnCredit({ receipt, periods, disabled, fr, submit }: FormProps & {
  receipt: ReturnWorkbench["returns"][number]; periods: ReturnWorkbench["openPeriods"]
}) {
  const today = new Date().toISOString().slice(0, 10)
  const available = periods.filter(p => p.startDate > receipt.issuedAt && p.startDate <= today && p.endDate >= receipt.receivedDate)
  const [selected, setSelected] = useState("")
  const period = available.find(p => p.id === selected) ?? available[0]
  const status = { CREDITED: fr ? "Avoir comptabilisé" : "Credit posted", HELD: fr ? "En attente d’inspection" : "Held for inspection",
    AWAITING_FINANCE: fr ? "En attente de Finance" : "Awaiting Finance" }
  return <div className="space-y-2 border-t pt-2">
    <p>{receipt.inspectionReference} · {receipt.originInvoiceNumber} · {receipt.issuedAt} · {status[receipt.status]}</p>
    {receipt.merchandiseNet !== null && <dl className="flex flex-wrap gap-4 text-sm tabular-nums">
      {[[fr ? "Marchandises hors taxe" : "Merchandise net", receipt.merchandiseNet], [fr ? "Taxe sur marchandises" : "Merchandise tax", receipt.merchandiseTax],
        [fr ? "Transport conservé" : "Freight retained", receipt.retainedFreight], [fr ? "Taxe transport conservée" : "Freight tax retained", receipt.retainedFreightTax],
        [fr ? "Avoir sur marchandises" : "Item-only credit", receipt.creditAmount]].map(([label, amount]) =>
        <div key={label}><dt>{label}</dt><dd>{amount} {receipt.currency}</dd></div>)}
    </dl>}
    {receipt.creditId && <p>{fr ? "Référence de l’avoir" : "Credit reference"} · {receipt.creditId}</p>}
    {receipt.canApprove && (period ? <form aria-label={fr ? "Approbation de l’avoir" : "Item credit approval"} onSubmit={e => {
      e.preventDefault()
      const form = new FormData(e.currentTarget)
      submit("credit", { returnId: receipt.returnId, postingDate: field(form, "date"), reason: field(form, "reason") })
    }}><fieldset disabled={disabled} className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1">{fr ? "Période ouverte" : "Open accounting period"}<select value={period.id} onChange={e => setSelected(e.target.value)} className="rounded-md border p-2">
        {available.map(p => <option key={p.id} value={p.id}>{p.name} · {p.startDate} – {p.endDate}</option>)}</select></label>
      <label>{fr ? "Date comptable" : "Credit posting date"}<Input key={period.id} type="date" name="date" required
        min={period.startDate > receipt.receivedDate ? period.startDate : receipt.receivedDate} max={period.endDate < today ? period.endDate : today}/></label>
      <label>{fr ? "Motif de l’avoir" : "Credit reason"}<Input name="reason" minLength={3} maxLength={500} required/></label>
      <Button type="submit">{fr ? "Comptabiliser l’avoir sur marchandises" : "Post item-only credit"}</Button>
    </fieldset></form> : <p>{fr ? "Finance doit identifier une période ouverte pour cet avoir." : "Finance must identify an open posting period for this credit."}</p>)}
  </div>
}
