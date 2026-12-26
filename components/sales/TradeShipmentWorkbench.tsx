"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { z } from "zod"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import {
  dispatchDeliveryShipmentAction, recordDeliveryProofAction, receiveRefusedDeliveryAction,
  cancelDeliveryBackorderAction, billAcceptedDeliveryProofAction,
} from "@/actions/order-to-cash/delivery-shipment.actions"
import type { DeliveryShipmentWorkbench } from "@/services/order-to-cash/delivery-shipment.schemas"
import type { DeliveryWorkbenchData } from "@/services/order-to-cash/delivery-workbench.service"
import { TradeShipmentDispatchForm, type TradeShipmentOperation } from "./TradeShipmentDispatchForm"
import { TradeShipmentProofForm } from "./TradeShipmentProofForm"

const actions = { dispatch: dispatchDeliveryShipmentAction, proof: recordDeliveryProofAction, restock: receiveRefusedDeliveryAction,
  cancel: cancelDeliveryBackorderAction, bill: billAcceptedDeliveryProofAction }
const saved = z.object({
  kind: z.enum(["dispatch", "proof", "restock", "cancel", "bill"]),
  input: z.object({ salesOrderId: z.string().min(1), commandId: z.string().min(1), expectedVersion: z.number().int().nonnegative() }).passthrough(),
})
type Command = z.infer<typeof saved>

export function TradeShipmentWorkbench({ data, order, locale, organizationId, actorId, canBill }: {
  data: DeliveryShipmentWorkbench
  order: NonNullable<DeliveryWorkbenchData["detail"]>
  locale: "en" | "fr"
  organizationId: string
  actorId: string
  canBill: boolean
}) {
  const fr = locale === "fr", router = useRouter()
  const storageKey = "stoquify:delivery-shipment:" + JSON.stringify([organizationId, actorId, data.locationId, order.id])
  const [pending, setPending] = useState<Command | null>(null)
  const [message, setMessage] = useState(""), [error, setError] = useState("")
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false)
  const [fresh, setFresh] = useState(false), [password, setPassword] = useState("")
  const [completedVersion, setCompletedVersion] = useState<number | null>(null)
  const inFlight = useRef(false), mounted = useRef(false)
  const lineNames = Object.fromEntries(order.lines.map(line => [line.id, line.sku + " · " + ((fr && line.nameFr) || line.nameEn)]))
  const groups = new Map<string, typeof data.shipments>()
  for (const row of data.shipments) {
    const group = groups.get(row.shipmentId)
    if (group) group.push(row)
    else groups.set(row.shipmentId, [row])
  }
  const permissions = { dispatch: data.permissions.dispatch, proof: data.permissions.recordProof, restock: data.permissions.inspect,
    cancel: data.permissions.cancel, bill: canBill }
  const locked = !ready || busy || pending !== null || (completedVersion !== null && completedVersion === data.version)
  useEffect(() => {
    mounted.current = true
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (raw) {
        const command = saved.parse(JSON.parse(raw))
        if (command.input.salesOrderId !== order.id) throw new Error()
        setPending(command)
      }
      setReady(true)
    } catch {
      setError(fr ? "La référence conservée est indisponible. Vérifiez l’historique de la commande." :
        "The saved reference is unavailable. Check the order history before continuing.")
    }
    return () => { mounted.current = false }
  }, [storageKey, order.id, fr])
  async function execute(command: Command) {
    if (inFlight.current || !ready || !permissions[command.kind]) return
    inFlight.current = true; setBusy(true); setError(""); setMessage("")
    try {
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(command))
      } catch {
        setError(fr ? "Activez le stockage de session pour conserver la référence avant de confirmer." :
          "Enable session storage to retain the shipment reference before confirming.")
        return
      }
      setPending(command)
      const result = await actions[command.kind](command.input)
      if (!mounted.current) return
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") setFresh(true)
        else if (result.status >= 400 && result.status < 500 && result.status !== 429) {
          sessionStorage.removeItem(storageKey); setPending(null); router.refresh()
        }
        setError(result.error)
        return
      }
      sessionStorage.removeItem(storageKey); setPending(null); setFresh(false)
      if (!result.data.replayed) setCompletedVersion(command.input.expectedVersion)
      setMessage(fr ? "Opération enregistrée." : "Operation recorded.")
      router.refresh()
    } catch {
      if (mounted.current) setError(fr ? "Vérifiez la livraison et réessayez avec la référence conservée." :
        "Check the shipment and retry with the saved reference.")
    } finally { inFlight.current = false; if (mounted.current) setBusy(false) }
  }
  function submit(kind: Command["kind"], values: Record<string, unknown>) {
    if (locked) return
    void execute({ kind, input: { ...values, salesOrderId: order.id, commandId: crypto.randomUUID(), expectedVersion: data.version } })
  }
  async function verify() {
    if (inFlight.current || !password) return
    inFlight.current = true; setBusy(true); setError("")
    try {
      const result = await stepUpWithPasswordAction({ password })
      if (mounted.current) {
        if (result.success) setFresh(false)
        else setError(result.error)
      }
    } catch { if (mounted.current) setError(fr ? "Vérification indisponible." : "Identity verification is unavailable.") }
    finally { inFlight.current = false; if (mounted.current) { setPassword(""); setBusy(false) } }
  }
  const dispatchProps = { items: order.lines, custody: data, disabled: locked, locale,
    submit: (operation: TradeShipmentOperation) => {
      const { kind, ...values } = operation
      submit(kind, values)
    } }
  return <section aria-label={fr ? "Suivi des expéditions" : "Shipment fulfilment"} className="space-y-4 rounded-lg border border-[var(--dash-border)] p-4">
    <h2 className="text-lg font-semibold">{fr ? "Suivi des expéditions" : "Shipment fulfilment"}</h2>
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {pending && <div className="space-y-2">
      {fresh ? <label className="grid gap-1">{fr ? "Mot de passe actuel" : "Current password"}
        <Input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/></label> : null}
      {fresh ? <Button disabled={busy || !password} onClick={verify}>{fr ? "Vérifier mon identité" : "Verify my identity"}</Button> :
        <Button disabled={busy || !permissions[pending.kind]} onClick={() => execute(pending)}>{fr ? "Réessayer la même opération" : "Retry the same shipment command"}</Button>}
    </div>}
    <ul className="space-y-3">{data.lines.map(line => <li key={line.salesOrderLineId}>
      <h3 className="font-medium">{lineNames[line.salesOrderLineId]}</h3>
      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
        {[[fr ? "Commandé" : "Ordered", line.ordered], [fr ? "Non expédié" : "Unshipped", line.unshipped],
          [fr ? "Preuve attendue" : "Awaiting proof", line.awaitingProof], [fr ? "Accepté" : "Accepted", line.accepted],
          [fr ? "Facturé" : "Invoiced", line.billed], [fr ? "À remplacer" : "Replacement due", line.replacementDue],
          [fr ? "Retour attendu" : "Return due", line.returnDue], [fr ? "Reliquat annulé" : "Unshipped cancelled", line.cancelledUnshipped],
          [fr ? "Remplacement annulé" : "Replacement cancelled", line.cancelledReplacement]].map(([name, value]) =>
          <div key={name}><dt>{name}</dt><dd>{Number(value)}</dd></div>)}
      </dl>
    </li>)}</ul>
    {data.permissions.dispatch && data.enabled && <TradeShipmentDispatchForm key={"ship-" + data.version} {...dispatchProps} kind="dispatch"/>}
    {data.isSplit && data.permissions.cancel && <TradeShipmentDispatchForm key={"cancel-" + data.version} {...dispatchProps} kind="cancel"/>}
    {[...groups].map(([shipmentId, rows]) => {
      const first = rows[0]
      const invoice = order.invoices.find(item => item.id === first.billingOutcomeId)
      return <section key={shipmentId} className="space-y-3 border-t pt-3" aria-label={(fr ? "Expédition " : "Shipment ") + shipmentId}>
        <h3 className="break-all font-medium">{fr ? "Expédition" : "Shipment"} · {shipmentId}</h3>
        {first.proofId && <p>{first.recipientName} · {first.proofReference}</p>}
        {invoice && <p>{fr ? "Facture" : "Invoice"} · {invoice.number}</p>}
        <ul className="space-y-2">{rows.map(row => <li key={row.id} className="space-y-2">
          <p>{[lineNames[row.salesOrderLineId], row.serialNumber, row.batchNumber, row.expiryDate, row.quantity].filter(Boolean).join(" · ")}</p>
          {row.proofId && <p>{fr ? "Accepté" : "Accepted"} {Number(row.accepted)} · {fr ? "Refusé" : "Refused"} {Number(row.refused)}
            {row.refusalReason && " · " + row.refusalReason}</p>}
          {Number(row.refused) > 0 && row.returnDueValue && <p className="tabular-nums">
            {fr ? "Valeur en attente d’inspection" : "Value awaiting return inspection"} · {row.returnDueValue.amount} {row.returnDueValue.currency}
          </p>}
          {Number(row.returnDue) > 0 && <>
            <p>{fr ? "Le responsable logistique suit le retour. Un superviseur indépendant doit inspecter les articles." :
              "The fulfilment manager owns the return. An independent supervisor must inspect the goods."}</p>
            {row.canInspect && <form aria-label={fr ? "Inspection du retour" : "Return inspection"} onSubmit={e => {
              e.preventDefault()
              const form = new FormData(e.currentTarget)
              submit("restock", { shipmentLineId: row.id, quantity: String(form.get("quantity")), inspectionReference: String(form.get("reference")).trim() })
            }}><fieldset disabled={locked} className="flex flex-wrap items-end gap-2">
              <label className="grid gap-1">{fr ? "Quantité en état de vente" : "Inspected saleable quantity"}
                <Input name="quantity" required type="number" min="0.001" step="0.001" max={row.returnDue}/></label>
              <label className="grid gap-1">{fr ? "Référence d’inspection" : "Inspection reference"}<Input name="reference" required minLength={3} maxLength={160}/></label>
              <Button type="submit">{fr ? "Réintégrer le retour inspecté" : "Restock inspected return"}</Button>
            </fieldset></form>}
          </>}
          {Number(row.replacementDue) > 0 && <>
            <p>{fr ? "Le responsable commercial décide du remplacement ou de l’annulation." :
              "The sales order owner decides whether to replace or cancel the refused quantity."}</p>
            {(["dispatch", "cancel"] as const).filter(kind => permissions[kind] && (kind !== "dispatch" || data.enabled)).map(kind =>
              <TradeShipmentDispatchForm key={kind + data.version} {...dispatchProps} kind={kind}
                replacement={{ lineId: row.salesOrderLineId, refusedLineId: row.id, due: row.replacementDue }}/>)}
          </>}
        </li>)}</ul>
        {!first.proofId && data.permissions.recordProof && <TradeShipmentProofForm rows={rows} lineNames={lineNames} disabled={locked}
          locale={locale} submit={proof => submit("proof", proof)}/>}
        {first.proofId && !first.billingOutcomeId && rows.some(row => Number(row.accepted) > 0) && canBill &&
          <Button disabled={locked} onClick={() => submit("bill", { proofId: first.proofId })}>{fr ? "Facturer les quantités acceptées" : "Invoice accepted quantities"}</Button>}
      </section>
    })}
  </section>
}
