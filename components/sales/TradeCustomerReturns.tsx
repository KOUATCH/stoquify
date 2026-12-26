"use client"

import { useEffect, useRef, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { z } from "zod"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { approveBilledDeliveryReturnCreditAction, approveDeliveryChargePlanAction,
  prepareDeliveryChargePlanAction, receiveBilledDeliveryReturnAction } from "@/actions/order-to-cash/delivery-customer-return.actions"
import { DeliveryChargeTerms, BilledReturnReceipt, BilledReturnCredit,
  type ReturnWorkbench, type ReturnOperation, type DeliveryOrder } from "./TradeCustomerReturnForms"

const actions = { prepare: prepareDeliveryChargePlanAction, approve: approveDeliveryChargePlanAction,
  receive: receiveBilledDeliveryReturnAction, credit: approveBilledDeliveryReturnCreditAction }
const scope = z.object({ salesOrderId: z.string().min(1), commandId: z.string().uuid(), locationId: z.string().min(1).optional() }).passthrough()
const stored = z.object({ kind: z.enum(["prepare", "approve", "receive", "credit"]), input: scope })
type Command = z.infer<typeof stored>

export function TradeCustomerReturns({ data, order, locale, organizationId, locationId, actorId }: {
  data: ReturnWorkbench; order: DeliveryOrder; locale: "en" | "fr"; organizationId: string; locationId: string; actorId: string
}) {
  const fr = locale === "fr"
  const router = useRouter(), [refreshing, refresh] = useTransition()
  const key = "stoquify:delivery-return:" + JSON.stringify([organizationId, actorId, locationId, order.id])
  const [pending, setPending] = useState<Command | null>(null)
  const [ready, setReady] = useState(false), [busy, setBusy] = useState(false), [fresh, setFresh] = useState(false)
  const [error, setError] = useState(""), [message, setMessage] = useState(""), [password, setPassword] = useState("")
  const active = useRef(false), mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    try {
      const value = sessionStorage.getItem(key)
      if (value) {
        const command = stored.parse(JSON.parse(value))
        if (command.input.salesOrderId !== order.id || (command.input.locationId && command.input.locationId !== locationId)) throw new Error()
        setPending(command)
      }
      setReady(true)
    } catch {
      setError(fr ? "Vérifiez l’historique. La référence de reprise est indisponible." : "Check the order history. The saved command is unavailable.")
    }
    return () => { mounted.current = false }
  }, [key, order.id, locationId, fr])

  const allowed = { prepare: data.canPrepareCharges, approve: data.canApproveCharges,
    receive: data.canReceive, credit: data.canApproveCredit }
  async function execute(command: Command) {
    if (!ready || active.current || !allowed[command.kind]) return
    active.current = true
    setBusy(true)
    setError("")
    setMessage("")
    try {
      sessionStorage.setItem(key, JSON.stringify(command))
      setPending(command)
      const result = await actions[command.kind](command.input)
      if (!mounted.current) return
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") setFresh(true)
        else if (result.status >= 400 && result.status < 500 && result.status !== 429) {
          sessionStorage.removeItem(key)
          setPending(null)
          refresh(() => router.refresh())
        }
        setError(result.error)
        return
      }
      sessionStorage.removeItem(key)
      setPending(null)
      setFresh(false)
      const labels = { receive: fr ? "Retour enregistré." : "Return recorded.", credit: fr ? "Avoir comptabilisé." : "Credit posted.",
        prepare: fr ? "Frais soumis." : "Freight terms submitted.", approve: fr ? "Frais approuvés." : "Freight terms approved." }
      setMessage(labels[command.kind])
      refresh(() => router.refresh())
    } catch {
      if (mounted.current) setError(fr ? "Vérifiez l’historique et reprenez la même opération." : "Check the order history and retry the same command.")
    } finally {
      active.current = false
      if (mounted.current) setBusy(false)
    }
  }
  async function verify() {
    if (active.current || !password) return
    active.current = true
    setBusy(true)
    setError("")
    try {
      const result = await stepUpWithPasswordAction({ password })
      if (mounted.current) {
        if (result.success) setFresh(false)
        else setError(result.error)
      }
    } catch {
      if (mounted.current) setError(fr ? "Vérification indisponible." : "Identity verification is unavailable.")
    } finally {
      active.current = false
      if (mounted.current) { setPassword(""); setBusy(false) }
    }
  }
  const disabled = !ready || busy || refreshing || Boolean(pending)
  function submit(kind: ReturnOperation, fields: Record<string, unknown>) {
    if (disabled || !allowed[kind]) return
    void execute({ kind, input: { ...fields, salesOrderId: order.id, commandId: crypto.randomUUID(),
      ...((kind === "receive" || kind === "credit") ? { locationId } : {}) } })
  }
  const props = { fr, disabled, submit }
  if (!pending && !data.canPrepareCharges && !data.chargePlans.length && !data.returns.length && !(data.canReceive && data.eligibleLines.length)) return null
  return <section aria-label={fr ? "Transport et retours facturés" : "Freight and billed returns"} className="space-y-4 rounded-lg border border-[var(--dash-border)] p-4">
    <h2 className="text-lg font-semibold">{fr ? "Transport et retours facturés" : "Freight and billed returns"}</h2>
    {error && <p role="alert" className="text-[var(--dash-danger)]">{error}</p>}
    {message && <p role="status">{message}</p>}
    {pending && (fresh ? <div className="space-y-2">
      <label className="grid gap-1">{fr ? "Mot de passe actuel" : "Current password"}<Input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/></label>
      <Button disabled={busy || !password} onClick={verify}>{fr ? "Vérifier mon identité" : "Verify my identity"}</Button>
    </div> : <Button disabled={busy || !allowed[pending.kind]} onClick={() => execute(pending)}>
      {fr ? "Reprendre la même opération" : "Retry the saved command"}</Button>)}
    <DeliveryChargeTerms data={data} order={order} {...props}/>
    {data.canReceive && data.eligibleLines.map(line => <BilledReturnReceipt key={line.shipmentLineId} line={line} canRestock={data.canRestock} {...props}/>)}
    {data.returns.map(receipt => <BilledReturnCredit key={receipt.returnId} receipt={receipt} periods={data.openPeriods} {...props}/>)}
  </section>
}
