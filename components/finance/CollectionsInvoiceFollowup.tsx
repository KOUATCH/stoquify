"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { readCollectionsFollowupAction, saveCollectionsFollowupAction } from "@/actions/finance/collections-followup.actions"
import { collectionsFollowupCommandSchema, type CollectionsFollowupCommand, type CollectionsFollowupView } from "@/services/finance/collections-followup.contract"

export type CollectionsActor = { organizationId: string; userId: string }
export function CollectionsInvoiceFollowup({ scope, customerId, documentId, locale, onSaved }: {
  scope: CollectionsActor; customerId: string; documentId: string; locale: string; onSaved?: () => void
}) {
  const fr = locale === "fr"
  const key = "stoquify:collections-followup:" + JSON.stringify([scope.organizationId, scope.userId, customerId, documentId])
  const [view, setView] = useState<CollectionsFollowupView | null>(null)
  const [pending, setPending] = useState<CollectionsFollowupCommand | null>(null)
  const [busy, setBusy] = useState(false), [password, setPassword] = useState(""), [fresh, setFresh] = useState(false)
  const [error, setError] = useState(""), [saved, setSaved] = useState(false)
  const [collectorSearch, setCollectorSearch] = useState("")
  const active = useRef(false), mounted = useRef(false), sequence = useRef(0)
  const load = useCallback(async (search?: string) => {
    const attempt = ++sequence.current
    setError("")
    try {
      const result = await readCollectionsFollowupAction({ customerId, documentId, ...(search ? { collectorSearch: search } : {}) })
      if (!mounted.current || attempt !== sequence.current) return
      if (!result.success) { setView(null); setError(result.error); return }
      if (result.organizationId !== scope.organizationId || result.actorId !== scope.userId ||
        result.data.documentId !== documentId || result.data.customerId !== customerId) throw new Error()
      setView(result.data)
    } catch {
      if (mounted.current && attempt === sequence.current) {
        setView(null)
        setError(fr ? "Le suivi est indisponible." : "This follow-up is unavailable.")
      }
    }
  }, [customerId, documentId, scope.organizationId, scope.userId, fr])
  useEffect(() => {
    mounted.current = true
    try {
      const raw = sessionStorage.getItem(key)
      if (raw) {
        const command = collectionsFollowupCommandSchema.parse(JSON.parse(raw))
        if (command.customerId !== customerId || command.documentId !== documentId) throw new Error()
        setPending(command)
      }
      void load()
    } catch {
      setError(fr ? "Vérifiez le suivi avant de reprendre." : "Check the follow-up before retrying the saved request.")
    }
    const invalidate = () => { mounted.current = false; sequence.current++ }
    return invalidate
  }, [key, customerId, documentId, load, fr])
  async function save(command: CollectionsFollowupCommand) {
    if (active.current || !view) return
    active.current = true; setBusy(true); setError(""); setSaved(false)
    try {
      sessionStorage.setItem(key, JSON.stringify(command))
      setPending(command)
      const result = await saveCollectionsFollowupAction(command)
      if (!mounted.current) return
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") setFresh(true)
        else if (result.status < 500 && result.status !== 429) {
          sessionStorage.removeItem(key); setPending(null); await load()
        }
        if (mounted.current) setError(result.error)
        return
      }
      if (result.organizationId !== scope.organizationId || result.actorId !== scope.userId) throw new Error()
      sessionStorage.removeItem(key); setPending(null); setFresh(false); setSaved(true)
      await load()
      onSaved?.()
    } catch {
      if (mounted.current) setError(fr ? "Vérifiez le suivi et reprenez la demande conservée." : "Check the follow-up and retry the saved request.")
    } finally { active.current = false; if (mounted.current) setBusy(false) }
  }
  async function verify() {
    if (!password || active.current) return
    active.current = true; setBusy(true); setError("")
    try {
      const result = await stepUpWithPasswordAction({ password })
      if (mounted.current) {
        if (result.success) setFresh(false)
        else setError(result.error)
      }
    } catch { if (mounted.current) setError(fr ? "Vérification indisponible." : "Identity verification is unavailable.") }
    finally { active.current = false; if (mounted.current) { setBusy(false); setPassword("") } }
  }
  const followup = view?.followup, cash = view?.cash
  return <section aria-label={fr ? "Suivi de la facture" : "Invoice follow-up"} className="space-y-3 rounded-md border border-[var(--dash-border)] p-3">
    {error && <p role="alert">{error}</p>}
    {!view && !error && <p role="status">{fr ? "Chargement du suivi…" : "Loading follow-up…"}</p>}
    {!view && error && <Button variant="outline" onClick={() => load()}>{fr ? "Actualiser" : "Refresh follow-up"}</Button>}
    {saved && <p role="status">{fr ? "Suivi enregistré." : "Follow-up saved."}</p>}
    {view && !view.available && <p>{fr ? "Le suivi des factures est indisponible dans cet espace." : "Invoice follow-up is unavailable in this workspace."}</p>}
    {view?.available && <>
      <h3 className="font-semibold">{view.documentNumber} · {view.customerName}</h3>
      <p>{fr ? "Solde à recevoir" : "Invoice balance"} · {view.openAmount} {view.currency}</p>
      {view.invoicePaidByCash && <p>{fr ? "Facture payée" : "Invoice paid"}</p>}
      {followup && <p>{followup.ownerName} · {fr ? "Prochain contact" : "Next contact"} {followup.nextContactDate}</p>}
      {view.canManage && !pending && <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); void load(collectorSearch.trim()) }}>
        <label>{fr ? "Nom du responsable" : "Collector name"}<Input value={collectorSearch} maxLength={120} onChange={e => setCollectorSearch(e.target.value)}/></label>
        <Button type="submit" variant="outline" disabled={busy}>{fr ? "Rechercher" : "Find collectors"}</Button>
      </form>}
      {view.responses.map(response => <p key={response.id}>
        {response.type === "DISPUTE" ? (fr ? "Litige" : "Dispute") : (fr ? "Promesse" : "Promise")} · {response.amount} {view.currency}
        {response.promisedFor && " · " + response.promisedFor}{response.reviewReason && " · " + response.reviewReason}
      </p>)}
      {cash && <div className="space-y-1"><dl className="flex flex-wrap gap-4 tabular-nums">
        {[[fr ? "Payé à temps" : "Paid on time", cash.byDeadline], [fr ? "Payé en retard" : "Paid late", cash.afterDeadline],
          [fr ? "Annulé" : "Reversed", cash.reversed]].map(([label, amount]) => <div key={label}><dt>{label}</dt><dd>{amount} {view.currency}</dd></div>)}
      </dl>
        {cash.fulfilledOnTime && <p>{fr ? "Promesse tenue à l’échéance" : "Promise paid in full on time"}</p>}
        <p>{view.businessDate} · {view.timezone}</p>
        <ul>{cash.entries.map(row => <li key={row.allocationId}>{row.settlementNumber} · {row.settlementDate} · {row.amount} {view.currency}
          {row.reversalDate && " · " + (fr ? "Annulé le " : "Reversed on ") + row.reversalDate}</li>)}</ul>
      </div>}
      {pending ? <div className="space-y-2">{fresh ? <>
        <label>{fr ? "Mot de passe actuel" : "Current password"}<Input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/></label>
        <Button disabled={busy || !password} onClick={verify}>{fr ? "Vérifier mon identité" : "Verify my identity"}</Button></> :
        <Button disabled={busy} onClick={() => save(pending)}>{fr ? "Reprendre le suivi" : "Retry the saved follow-up"}</Button>}</div> : view.writesPaused ?
        <p>{fr ? "Les mises à jour du suivi sont suspendues." : "Follow-up updates are paused."}</p> :
        <form key={followup?.revision ?? 0} aria-label={fr ? "Mettre à jour le suivi" : "Update invoice follow-up"} onSubmit={e => {
          e.preventDefault()
          const form = new FormData(e.currentTarget)
          void save({ customerId, documentId, ownerId: view.canManage ? String(form.get("owner")) : scope.userId,
            responseId: view.canManage ? String(form.get("response") ?? "") || null : followup?.responseId ?? null,
            nextContactDate: String(form.get("contact")), note: String(form.get("note")).trim(),
            expectedRevision: followup?.revision ?? 0, requestId: crypto.randomUUID() })
        }}><fieldset disabled={busy} className="grid gap-2">
          {view.canManage && <><label className="grid gap-1">{fr ? "Responsable du suivi" : "Assigned collector"}
            <select required name="owner" className="rounded border p-2" defaultValue={followup?.ownerId ?? ""}>
              <option value="">{fr ? "Choisir un responsable" : "Choose a collector"}</option>
              {view.collectors.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
            <label className="grid gap-1">{fr ? "Réponse liée à la facture" : "Linked invoice response"}
              <select name="response" className="rounded border p-2" defaultValue={followup?.responseId ?? ""}>
                <option value="">{fr ? "Aucune" : "None"}</option>
                {view.responses.filter(r => r.eligible).map(r => <option value={r.id} key={r.id}>
                  {r.type === "DISPUTE" ? (fr ? "Litige" : "Dispute") : (fr ? "Promesse" : "Promise")} · {r.amount} {view.currency} · {r.promisedFor ?? r.id}</option>)}</select></label></>}
          <label>{fr ? "Date du prochain contact" : "Next contact date"}<Input name="contact" type="date" defaultValue={followup?.nextContactDate} required/></label>
          <label>{fr ? "Note de suivi" : "Follow-up note"}<Input name="note" required minLength={3} maxLength={1000}/></label>
          <Button type="submit">{fr ? "Enregistrer le suivi" : "Save follow-up"}</Button>
        </fieldset></form>}
      {view.history.length > 0 && <details><summary>{fr ? "Historique des affectations" : "Assignment history"}</summary>
        <ol>{view.history.map(h => <li key={h.revision}>{h.recordedAt} · {h.actorName} → {h.ownerName} · {h.nextContactDate} · {h.note}</li>)}</ol>
      </details>}
    </>}
  </section>
}
