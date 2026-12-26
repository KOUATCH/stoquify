"use client"

import { useRef, useState, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { setSiteReorderPoint } from "@/actions/inventory/siteReorderPointActions"
import type { SiteShortage } from "@/services/inventory/site-shortage"
import type { Locale } from "@/types/bilingual"

export function SiteReorderPointEditor({ organizationId, levelId, revision, shortage, locale }: {
  organizationId: string
  levelId: string
  revision: number
  shortage: SiteShortage
  locale: Locale
}) {
  const fr = locale === "fr"
  const router = useRouter()
  const [reviewed, setReviewed] = useState<number | null>(null)
  const [mode, setMode] = useState<"INHERIT" | "OVERRIDE">("INHERIT")
  const [quantity, setQuantity] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(false)
  const request = useRef<{ signature: string; id: string } | null>(null)
  const invalid = mode === "OVERRIDE" && !/^\d{1,9}([.,]\d{1,3})?$/.test(quantity)
  const stale = reviewed !== null && reviewed !== revision
  const id = "site-reorder-" + levelId

  function open() {
    setReviewed(revision)
    setMode(shortage.source === "ITEM_DEFAULT" ? "INHERIT" : "OVERRIDE")
    setQuantity(String(shortage.threshold))
    setError("")
    setSaved(false)
    request.current = null
  }
  async function save(event: FormEvent) {
    event.preventDefault()
    if (reviewed === null || invalid || pending || stale) return
    const value = mode === "OVERRIDE" ? quantity.replace(",", ".") : undefined
    const signature = JSON.stringify([reviewed, mode, value])
    if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() }
    setPending(true)
    setError("")
    try {
      const result = await setSiteReorderPoint({ organizationId, levelId, expectedRevision: reviewed,
        requestId: request.current.id, mode, ...(value !== undefined ? { reorderPoint: value } : {}) })
      if (!result.success) {
        setError(result.error?.userMessage || (fr ? "La modification a échoué." : "The change could not be saved."))
        return
      }
      setReviewed(null)
      setSaved(true)
      router.refresh()
    } catch {
      setError(fr ? "Réponse indisponible. Réessayez pour vérifier la modification." : "Response unavailable. Retry to confirm the change.")
    } finally {
      setPending(false)
    }
  }

  return <div className="mt-3 space-y-2">
    {saved && <p role="status">{fr ? "Seuil enregistré." : "Threshold saved."}</p>}
    {reviewed === null ? <Button type="button" variant="outline" size="sm" onClick={open}>
      {fr ? "Modifier le seuil" : "Edit threshold"}
    </Button> : <form onSubmit={save} className="space-y-3">
      <div><Label htmlFor={id + "-mode"}>{fr ? "Règle de réapprovisionnement" : "Reorder rule"}</Label>
        <select id={id + "-mode"} className="dashboard-control block w-full" value={mode} disabled={pending}
          onChange={e => { setMode(e.target.value === "OVERRIDE" ? "OVERRIDE" : "INHERIT"); setError("") }}>
          <option value="INHERIT">{fr ? "Utiliser le seuil de l’article" : "Use item default"}</option>
          <option value="OVERRIDE">{fr ? "Fixer un seuil pour ce site" : "Set a site threshold"}</option>
        </select></div>
      {mode === "OVERRIDE" && <div><Label htmlFor={id}>{fr ? "Seuil du site" : "Site threshold"}</Label>
        <Input id={id} type="text" inputMode="decimal" value={quantity} disabled={pending}
          aria-invalid={invalid} aria-describedby={invalid ? id + "-error" : undefined}
          onChange={e => { setQuantity(e.target.value); setError("") }} />
        {invalid && <p id={id + "-error"} className="text-sm text-[var(--dash-danger)]">{fr
          ? "Saisissez une quantité positive ou nulle, avec trois décimales maximum."
          : "Enter zero or a positive quantity with up to three decimal places."}</p>}</div>}
      {(stale || error) && <div role="alert" className="space-y-2">
        <p>{stale ? (fr ? "Le seuil a changé depuis son ouverture." : "The threshold changed after you opened it.") : error}</p>
        <Button type="button" variant="outline" disabled={pending} onClick={() => { setReviewed(null); router.refresh() }}>
          {fr ? "Actualiser le seuil" : "Reload threshold"}
        </Button></div>}
      <div className="flex flex-wrap gap-2"><Button type="submit" disabled={pending || invalid || stale}>
        {fr ? "Enregistrer le seuil" : "Save threshold"}</Button>
        <Button type="button" variant="outline" disabled={pending} onClick={() => setReviewed(null)}>{fr ? "Annuler" : "Cancel"}</Button></div>
    </form>}
  </div>
}
