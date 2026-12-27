"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { listCollectionsFollowupsAction } from "@/actions/finance/collections-followup.actions"
import { type CollectionsFollowupDocument, type CollectionsFollowupQueue as Queue } from "@/services/finance/collections-followup.contract"
import { CollectionsInvoiceFollowup, type CollectionsActor } from "./CollectionsInvoiceFollowup"

export function CollectionsFollowupQueue({ scope, locale }: { scope: CollectionsActor; locale: string }) {
  const fr = locale === "fr"
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false)
  const [data, setData] = useState<Queue | null>(null), [error, setError] = useState("")
  const [selected, setSelected] = useState<CollectionsFollowupDocument | null>(null)
  const revision = useRef(0)
  useEffect(() => () => { revision.current++ }, [])
  async function load(after?: string) {
    const version = ++revision.current
    setBusy(true); setError("")
    try {
      const result = await listCollectionsFollowupsAction({ after, limit: 25 })
      if (version !== revision.current) return
      if (!result.success) { setData(null); setSelected(null); setError(result.error); return }
      if (result.organizationId !== scope.organizationId || result.actorId !== scope.userId) throw new Error()
      setData(result.data)
    } catch {
      if (version === revision.current) {
        setData(null); setSelected(null)
        setError(fr ? "La liste des suivis est indisponible." : "The follow-up list is unavailable.")
      }
    } finally { if (version === revision.current) setBusy(false) }
  }
  return <section aria-label={fr ? "Suivis de recouvrement" : "Collections follow-ups"} className="mx-4 my-3 space-y-3">
    <Button variant="outline" aria-expanded={open} onClick={() => {
      setOpen(!open)
      if (!open) void load()
      else { revision.current++; setData(null); setSelected(null); setError(""); setBusy(false) }
    }}>{fr ? "Suivis de recouvrement" : "Collections follow-ups"}</Button>
    {open && <div className="space-y-3 rounded-md border border-[var(--dash-border)] p-3">
      {busy && <p role="status">{fr ? "Chargement…" : "Loading follow-ups…"}</p>}
      {error && <p role="alert">{error}</p>}
      {data && !data.available && <p>{fr ? "Le suivi des factures est indisponible dans cet espace." : "Invoice follow-up is unavailable in this workspace."}</p>}
      {data?.available && <><p>{fr ? "Date de gestion" : "Business date"} · {data.businessDate}</p>
        {data.rows.length === 0 ? <p>{fr ? "Aucun suivi affecté." : "No assigned follow-ups."}</p> :
          <ul className="divide-y">{data.rows.map(row => <li key={row.documentId} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span>{row.customerName} · {row.ownerName} · {row.nextContactDate}</span>
            <Button variant="outline" onClick={() => setSelected({ customerId: row.customerId, documentId: row.documentId })}>{row.documentNumber}</Button>
          </li>)}</ul>}
      </>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} variant="outline" onClick={() => { setSelected(null); void load() }}>{fr ? "Actualiser les suivis" : "Refresh follow-ups"}</Button>
        {data?.nextCursor && <Button disabled={busy} variant="outline" onClick={() => { setSelected(null); void load(data.nextCursor!) }}>{fr ? "Suivis suivants" : "Next follow-ups"}</Button>}
      </div>
      {selected && <CollectionsInvoiceFollowup key={selected.documentId} scope={scope} locale={locale} {...selected} onSaved={() => load()}/>}
    </div>}
  </section>
}

export function InvoiceFollowupDisclosure({ scope, locale, customerId, documentId }: CollectionsFollowupDocument & { scope: CollectionsActor; locale: string }) {
  const [open, setOpen] = useState(false)
  return <div className="space-y-2"><Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
    {locale === "fr" ? "Suivi de cette facture" : "Invoice follow-up"}</Button>
    {open && <CollectionsInvoiceFollowup scope={scope} locale={locale} customerId={customerId} documentId={documentId}/>}
  </div>
}
