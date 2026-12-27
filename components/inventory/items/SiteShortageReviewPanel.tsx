"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { getSiteShortageReview } from "@/actions/inventory/siteShortageReviewActions"
import type { SiteShortageReview } from "@/types/siteShortageReview"
import type { Locale } from "@/types/bilingual"
import { SiteShortageDraftPanel } from "./SiteShortageDraftPanel"

const stateLabels: Record<SiteShortageReview["state"], [string, string]> = {
  SHORTFALL: ["Projected supply is below the reorder threshold.", "Le disponible prévisionnel est inférieur au seuil de réapprovisionnement."],
  AT_THRESHOLD: ["Projected supply is at the reorder threshold.", "Le disponible prévisionnel atteint le seuil de réapprovisionnement."],
  COVERED: ["Projected supply exceeds the reorder threshold.", "Le disponible prévisionnel dépasse le seuil de réapprovisionnement."],
  MISSING_SITE_LEVEL: ["A site stock record is needed to calculate the shortage.", "Un relevé de stock du site est nécessaire pour calculer le manque."],
  PURCHASING_UNAVAILABLE: ["Purchasing access is required to review expected supply.", "Un accès aux achats est nécessaire pour vérifier les approvisionnements attendus."],
  UNCONFIRMED_THRESHOLD: ["Confirm the site's historical zero threshold before planning a replenishment.", "Confirmez l’ancien seuil à zéro du site avant de planifier le réapprovisionnement."],
}

export function SiteShortageReviewPanel({ organizationId,itemId,locationId,locale }: {
  organizationId:string; itemId:string; locationId:string; locale:Locale
}) {
  const [review,setReview] = useState<SiteShortageReview | null>(null)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState(false)
  const fr=locale==="fr"
  const quantity=new Intl.NumberFormat(locale,{maximumFractionDigits:3})
  const label=fr?"Vérifier le besoin de réapprovisionnement":"Review replenishment need"
  async function load() {
    if (busy) return
    setBusy(true)
    setError(false)
    setReview(null)
    try {
      const result=await getSiteShortageReview({organizationId,itemId,locationId})
      if (result.success && result.data && result.data.organizationId===organizationId && result.data.itemId===itemId && result.data.locationId===locationId) setReview(result.data)
      else setError(true)
    } catch { setError(true) } finally { setBusy(false) }
  }
  return <div className="space-y-2 border-t border-[var(--dash-border-subtle)] pt-3 text-sm">
    <Button variant="outline" disabled={busy} onClick={load}>{label}</Button>
    {busy && <p role="status">{fr?"Vérification…":"Checking…"}</p>}
    {error && <p role="alert">{fr?"Le besoin de réapprovisionnement est indisponible.":"The replenishment review is unavailable."}</p>}
    {review && <section aria-label={label} aria-live="polite">
      <p className="font-medium">{stateLabels[review.state][fr?1:0]}</p>
      <dl className="mt-2 grid grid-cols-2 gap-3">
        {review.projectedAvailable!=null && <div><dt>{fr?"Disponible au moment de la vérification":"Projected available at review"}</dt><dd>{quantity.format(review.projectedAvailable)}</dd></div>}
        {review.policy && <div><dt>{fr?"Seuil de déclenchement":"Reorder threshold"}</dt><dd>{quantity.format(review.policy.threshold)}</dd></div>}
        {review.shortfall!=null && <div><dt>{fr?"Quantité manquante au seuil":"Quantity below threshold"}</dt><dd>{quantity.format(review.shortfall)}</dd></div>}
        <div><dt>{fr?"Quantité de commande configurée":"Configured order quantity"}</dt><dd>{review.configuredOrderQuantity==null ? (fr?"Non définie":"Unset") : quantity.format(review.configuredOrderQuantity)}</dd></div>
      </dl>
      <SiteShortageDraftPanel locale={locale} review={review} onReview={setReview} />
    </section>}
  </div>
}
