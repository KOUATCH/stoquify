"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TrackingSubmissionFields, submissionLines, type TrackingDrafts } from "@/components/inventory/transfers/TransferTrackingFields"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import {
  createDeliveryOrderAction, confirmDeliveryOrderAction, cancelDeliveryOrderAction,
  postDeliveryGoodsIssueAction, createDeliveryBillingOutcomeAction,
} from "@/actions/order-to-cash/delivery-order.actions"
import { deliveryCreditHoldLabels, tradeDeliveryPath } from "@/config/trade-deliveries"
import type { DeliveryWorkbenchData } from "@/services/order-to-cash/delivery-workbench.service"
import { z } from "zod"

const id = z.string().min(1).max(191)
const orderCommand = z.object({ commandId: id, salesOrderId: id, expectedVersion: z.number().int().nonnegative() })
const pickQuantity = z.number().finite().positive()
const scannedOrder = orderCommand.extend({
  picks: z.array(z.object({ lineId: id, quantity: pickQuantity, allocations: z.array(z.object({
    quantity: pickQuantity, serialNumbers: z.array(z.string().min(1).max(250)).optional(),
    batchNumber: z.string().min(1).max(250).optional(), expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })).min(1).optional() })).min(1).optional(),
})
const pendingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), data: z.object({ commandId: id, locationId: id, customerId: id,
    lines: z.array(z.object({ itemId: id, quantity: z.string().regex(/^\d+(?:\.\d{1,3})?$/) })).min(1),
    dueDate: z.string().optional(), externalReference: z.string().max(100).optional() }) }),
  z.object({ kind: z.literal("confirm"), data: scannedOrder.extend({ approvedChargePlanId: id.optional() }) }),
  z.object({ kind: z.literal("issue"), data: scannedOrder }),
  z.object({ kind: z.literal("bill"), data: orderCommand }),
  z.object({ kind: z.literal("cancel"), data: orderCommand.extend({ reason: z.string().min(3).max(500) }) }),
])
type Pending = z.infer<typeof pendingSchema>
const actions = { create: createDeliveryOrderAction, confirm: confirmDeliveryOrderAction, issue: postDeliveryGoodsIssueAction,
  bill: createDeliveryBillingOutcomeAction, cancel: cancelDeliveryOrderAction }

export function TradeDeliveryCommands({ data, locale, organizationId, actorId, shipmentMode }: {
  data: DeliveryWorkbenchData; locale: "en" | "fr"; organizationId: string; actorId: string; shipmentMode?: "new" | "existing"
}) {
  const fr = locale === "fr"
  const router = useRouter()
  const detail = data.detail
  const key = "stoquify:trade-order:" + JSON.stringify([organizationId, actorId])
  const [pending, setPending] = useState<Pending | null>(null)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const mounted = useRef(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const [password, setPassword] = useState("")
  const [fresh, setFresh] = useState(false)
  const [reason, setReason] = useState("")
  const [customer, setCustomer] = useState<{ id: string; name: string }>()
  const [item, setItem] = useState("")
  const [quantity, setQuantity] = useState("1")
  const [dueDate, setDueDate] = useState("")
  const [externalReference, setExternalReference] = useState("")
  const [lines, setLines] = useState<{ itemId: string; name: string; quantity: string }[]>([])
  const [trackingDrafts, setTrackingDrafts] = useState<TrackingDrafts>({})
  const scanLines = (detail?.lines ?? []).filter(line => line.tracked).map(line => ({
    id: line.id, requestedQuantity: Number(line.quantity), item: { ...line, name: (fr && line.nameFr) || line.nameEn },
  }))
  const scanned = scanLines.length ? submissionLines(scanLines, trackingDrafts) : []
  const wholeOrderAvailable = !shipmentMode && !data.returnWorkbench?.hasApprovedCharges
  const freightHeld = Boolean(data.returnWorkbench?.chargePlanHeld && detail?.status === "DRAFT")
  const trackedPaused = scanLines.length > 0 && !data.trackedReservationsEnabled && detail?.status === "DRAFT"
  const [committed, setCommitted] = useState<{ id: string; version: number } | null>(null)
  const words = fr ? { create:"Créer la commande", confirm:"Vérifier le crédit et réserver", issue:"Comptabiliser la sortie de stock",
    bill:"Comptabiliser la facture", cancel:"Annuler la commande" } : { create:"Create trade order", confirm:"Check credit and reserve stock",
    issue:"Post goods issue", bill:"Post invoice", cancel:"Cancel order" }
  useEffect(() => {
    mounted.current = true
    try {
      const saved = sessionStorage.getItem(key)
      if (saved) setPending(pendingSchema.parse(JSON.parse(saved)))
      setReady(true)
    } catch {
      setError(fr ? "La commande conservée est indisponible. Vérifiez l’historique avant de reprendre." : "The saved command is unavailable. Review the order history before continuing.")
    }
    return () => { mounted.current = false }
  }, [key, fr])
  useEffect(() => {
    if (committed && detail?.id === committed.id && detail.version >= committed.version) setCommitted(null)
  }, [committed, detail?.id, detail?.version])
  const locked = busy || !ready || Boolean(pending) || Boolean(committed && (!detail || detail.id !== committed.id || detail.version < committed.version))
  const enabled = (kind: Pending["kind"]) => kind === "cancel" ? data.can.confirm : data.can[kind]

  async function submit(command: Pending) {
    if (active.current || !ready || !enabled(command.kind)) return
    active.current = true
    setBusy(true); setError(""); setMessage("")
    try {
      try {
        sessionStorage.setItem(key, JSON.stringify(command))
      } catch {
        setError(fr ? "Activez le stockage de session pour conserver la référence avant de confirmer." : "Enable session storage to retain the reference before confirming.")
        return
      }
      setPending(command)
      const result = await actions[command.kind](command.data)
      if (!mounted.current) return
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") setFresh(true)
        else if (result.status && result.status < 500 && result.code !== "CONCURRENCY_CONFLICT" && result.status !== 429) {
          sessionStorage.removeItem(key)
          setPending(null)
          router.refresh()
        }
        setError(result.error)
        return
      }
      const {order, creditHold} = result.data
      if (command.kind === "create" ? command.data.locationId !== order.locationId : command.data.salesOrderId !== order.id)
        throw new Error("Unexpected delivery result")
      sessionStorage.removeItem(key)
      setPending(null); setFresh(false); setPassword(""); setCommitted({ id: order.id, version: order.version })
      setTrackingDrafts({})
      if (command.kind === "create") { setLines([]); setCustomer(undefined); setItem(""); setDueDate("") }
      if (creditHold) {
        setMessage((fr ? "Crédit bloqué" : "Credit hold") + " · " + deliveryCreditHoldLabels[creditHold.reason][fr ? 1 : 0])
      } else setMessage(order.orderNumber + " · " + (fr ? "Opération enregistrée" : "Operation recorded"))
      router.replace("/" + locale + tradeDeliveryPath + "?" + new URLSearchParams({ site: order.locationId, order: order.id }))
      router.refresh()
    } catch {
      if (mounted.current) setError(fr ? "Le résultat est incertain. Vérifiez la commande puis réessayez avec la même référence." : "The outcome is uncertain. Review the order and retry the same reference.")
    } finally {
      active.current = false; setBusy(false)
    }
  }
  async function verify() {
    if (!password || active.current) return
    active.current = true; setBusy(true); setError("")
    try {
      const result = await stepUpWithPasswordAction({ password })
      if (!mounted.current) return
      if (result.success) { setFresh(false); setMessage(fr ? "Identité vérifiée. Confirmez de nouveau." : "Identity verified. Confirm the original command again.") }
      else setError(result.error)
    } catch { setError(fr ? "Vérification indisponible." : "Password verification is unavailable.") }
    finally { setPassword(""); active.current = false; setBusy(false) }
  }
  function transition(kind: "confirm" | "issue" | "bill" | "cancel") {
    if (!detail || locked) return
    const command = { commandId: crypto.randomUUID(), salesOrderId: detail.id, expectedVersion: detail.version }
    if (kind === "confirm" || kind === "issue") {
      if (!scanned || trackedPaused) return
      const terms = kind === "confirm" ? data.returnWorkbench?.approvedChargePlanId : null
      void submit({ kind, data: { ...command, ...(scanned.length ? { picks: scanned } : {}), ...(terms ? { approvedChargePlanId: terms } : {}) } })
    } else void submit(kind === "cancel" ? { kind, data: { ...command, reason: reason.trim() } } : { kind, data: command })
  }
  function addItem() {
    const selected = data.items.find(i => i.id === item)
    if (!selected || !/^\d+(?:\.\d{1,3})?$/.test(quantity) || Number(quantity) <= 0 || lines.some(l => l.itemId === item)) return
    setLines([...lines, { itemId: item, name: (fr ? selected.nameFr : null) || selected.nameEn, quantity }]); setItem(""); setQuantity("1")
  }
  return <section className="space-y-4">
    {data.releasesPaused && <p role="status">{fr ? "Les nouvelles commandes, réservations et sorties sont suspendues. Les commandes déjà livrées peuvent être facturées." : "New orders, reservations and goods issues are paused. Issued orders can still be invoiced."}</p>}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {pending && <div className="space-y-2 rounded-lg border p-3">
      <p>{words[pending.kind]} · <span className="break-all">{pending.data.commandId}</span></p>
      {fresh && <label className="grid gap-1">{fr ? "Mot de passe" : "Password"}<Input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} /></label>}
      {fresh ? <Button disabled={busy || !password} onClick={verify}>{fr ? "Vérifier mon identité" : "Verify my identity"}</Button>
        : <Button disabled={busy || !enabled(pending.kind)} onClick={()=>submit(pending)}>{fr ? "Réessayer la même opération" : "Retry the same command"}</Button>}
    </div>}
    {freightHeld && <p role="status">{fr ? "Les frais approuvés exigent une réservation et une facturation au total convenu." : "The approved freight terms require reservation and invoicing at the agreed total."}</p>}
    {trackedPaused && <p role="status">{fr ? "Les nouvelles réservations d’articles suivis sont suspendues." : "New reservations for tracked items are paused."}</p>}
    {scanLines.length > 0 && !trackedPaused && !data.releasesPaused && ((detail?.status === "DRAFT" && data.can.confirm) || (wholeOrderAvailable && detail?.status === "CONFIRMED" && data.can.issue)) && <fieldset disabled={locked} className="space-y-2">
      <legend className="font-medium">{detail?.status === "DRAFT" ? (fr ? "Articles à réserver" : "Scan items to reserve") : (fr ? "Scanner les articles préparés" : "Scan picked items")}</legend>
      <TrackingSubmissionFields lines={scanLines} drafts={trackingDrafts} change={setTrackingDrafts}/>
    </fieldset>}
    {detail && <div className="flex flex-wrap items-end gap-2">
      {detail.status === "DRAFT" && data.can.confirm && !data.releasesPaused && <Button disabled={locked || freightHeld || trackedPaused || !scanned} onClick={()=>transition("confirm")}>{words.confirm}</Button>}
      {wholeOrderAvailable && detail.status === "CONFIRMED" && data.can.issue && !data.releasesPaused && <Button disabled={locked || !scanned} onClick={()=>transition("issue")}>{words.issue}</Button>}
      {wholeOrderAvailable && detail.status === "DELIVERED" && data.can.bill && <Button disabled={locked} onClick={()=>transition("bill")}>{words.bill}</Button>}
      {shipmentMode !== "existing" && ["DRAFT", "CONFIRMED"].includes(detail.status) && data.can.confirm && <details>
        <summary className="cursor-pointer py-2">{words.cancel}</summary>
        <label className="grid gap-1">{fr ? "Motif de l’annulation" : "Cancellation reason"}<Input maxLength={500} value={reason} onChange={e=>setReason(e.target.value)} /></label>
        <Button variant="outline" disabled={locked || reason.trim().length < 3} onClick={()=>transition("cancel")}>{fr ? "Confirmer l’annulation" : "Confirm cancellation"}</Button>
      </details>}
    </div>}
    {!detail && data.can.create && !data.releasesPaused && data.siteId && <fieldset disabled={locked} className="space-y-3 rounded-lg border p-4">
      <legend className="px-1 font-medium">{fr ? "Nouvelle commande de livraison" : "New trade delivery"}</legend>
      <label className="grid gap-1">{fr ? "Client" : "Customer"}
        <select className="dashboard-select" value={customer?.id ?? ""} onChange={e=>setCustomer(data.customers.find(c=>c.id===e.target.value))}>
          <option value="">{fr ? "Sélectionner le client" : "Select customer"}</option>
          {customer && !data.customers.some(c=>c.id===customer.id) && <option value={customer.id}>{customer.name}</option>}
          {data.customers.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1">{fr ? "Article à livrer" : "Item to deliver"}<select className="dashboard-select" value={item} onChange={e=>setItem(e.target.value)}>
          <option value="">{fr ? "Sélectionner l’article" : "Select item"}</option>{data.items.filter(i=>!lines.some(l=>l.itemId===i.id)).map(i=><option key={i.id} value={i.id}>{i.sku} · {(fr && i.nameFr) || i.nameEn}</option>)}
        </select></label>
        <label className="grid gap-1">{fr ? "Quantité" : "Quantity"}<Input type="number" min="0.001" step="0.001" value={quantity} onChange={e=>setQuantity(e.target.value)} /></label>
        <Button variant="outline" disabled={!item || !/^\d+(?:\.\d{1,3})?$/.test(quantity) || Number(quantity)<=0} onClick={addItem}>{fr ? "Ajouter l’article" : "Add item"}</Button>
      </div>
      <ul>{lines.map(line=><li key={line.itemId} className="flex items-center gap-2">{line.name} · {line.quantity}
        <Button variant="ghost" onClick={()=>setLines(lines.filter(l=>l.itemId!==line.itemId))}>{fr ? "Retirer" : "Remove"} {line.name}</Button>
      </li>)}</ul>
      <label className="grid gap-1">{fr ? "Échéance client (facultative)" : "Customer due date (optional)"}<Input type="date" value={dueDate} onChange={e=>setDueDate(e.target.value)}/></label>
      <label className="grid gap-1">{fr ? "Référence de commande du client (facultative)" : "Customer order reference (optional)"}<Input maxLength={100} value={externalReference} onChange={e=>setExternalReference(e.target.value)} /></label>
      <Button disabled={!customer || !lines.length} onClick={()=>{ if (customer && data.siteId) void submit({ kind:"create", data:{
        commandId:crypto.randomUUID(), locationId:data.siteId, customerId:customer.id, ...(dueDate?{dueDate}:{}),
        ...(externalReference.trim()?{externalReference:externalReference.trim()}:{}), lines:lines.map(({itemId,quantity})=>({itemId,quantity})),
      }}) }}>{words.create}</Button>
    </fieldset>}
  </section>
}
