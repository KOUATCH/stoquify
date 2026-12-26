"use client"

import { useState } from "react"
import { Check, ClipboardCheck, Pencil, Clock3 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { approveTradeQuoteAction, loseTradeQuoteAction, reviewTradeQuoteAction } from "@/actions/order-to-cash/trade-quote.actions"
import type { QuoteLossReason, QuoteReview, QuoteStage, QuoteWorkbench, WorkbenchQuote } from "@/services/order-to-cash/trade-quote-workbench.types"
import { approvalDeadline, compareLines, formats } from "./quote-view"
import { QuotePublicationControls } from "./QuotePublicationControls"
import { QuoteConversionControls } from "./QuoteConversionControls"
import s from "./quotes.module.css"

type Locale = "en" | "fr"
const losses: Record<QuoteLossReason, [string, string]> = {
  PRICE: ["Price", "Prix"], TIMING: ["Timing", "Délai"], COMPETITOR: ["Competitor", "Concurrence"],
  NO_RESPONSE: ["No response", "Sans réponse"], OTHER: ["Other", "Autre"],
}
const stages: Record<QuoteStage, [string, string]> = {
  PENDING: ["In review", "En attente"], APPROVED: ["Approval recorded", "Validation enregistrée"], EXPIRED: ["Expired", "Expiré"],
  REVOKED: ["Revoked", "Révoqué"], DECLINED: ["Declined", "Refusé"], ACCEPTED: ["Accepted", "Accepté"],
  CHANGES_REQUESTED: ["Changes requested", "Modifications demandées"],
  CONVERTED: ["Converted", "Converti"],
  REPRICE: ["Reprice", "À recalculer"], LOST: ["Lost", "Perdu"],
}
export function Stage({ quote, locale }: { quote: WorkbenchQuote; locale: Locale }) {
  return <span className={s.pill} data-stage={quote.stage}>{stages[quote.stage][locale === "fr" ? 1 : 0]}</span>
}

type Props = {
  quote: WorkbenchQuote
  data: QuoteWorkbench
  locale: Locale
  edit: () => void
  busy: boolean
  setBusy: (v: boolean) => void
  done: (message: string) => Promise<void>
}

export function QuoteDetail({ quote: q, data, locale, edit, busy, setBusy, done }: Props) {
  const { t, money, date } = formats(locale, data.timezone)
  const [compare, setCompare] = useState(q.revisions[1]?.version)
  const [review, setReview] = useState<QuoteReview>()
  const [loss, setLoss] = useState(false)
  const [reason, setReason] = useState<QuoteLossReason | "">("")
  const [hours, setHours] = useState(24)
  const [message, setMessage] = useState("")
  const [retry, setRetry] = useState<{ commandId: string; expiresAt: string | null }>()
  const current = q.revisions[0]
  const before = q.revisions.find(r => r.version === compare)
  const target = { quoteId: q.quoteId, version: q.version, locationId: q.locationId }
  function accessLost() {
    setReview(undefined)
    setRetry(undefined)
    setLoss(false)
    return done(t("Access changed. Check your permissions.", "Les droits ont changé. Vérifiez vos accès."))
  }
  const name = (id: string) => {
    const item = data.items.find(i => i.id === id)
    return item ? (locale === "fr" ? item.nameFr || item.nameEn : item.nameEn) : id
  }
  async function decide(action: "review" | "approve" | "loss") {
    if (busy) return
    setMessage("")
    setBusy(true)
    try {
      if (action === "review") {
        const result = await reviewTradeQuoteAction(target)
        if (result.status === 401 || result.status === 403) return await accessLost()
        if (!result.success) throw new Error()
        setReview(result.data)
        return
      }
      const command = retry ?? { commandId: crypto.randomUUID(),
        expiresAt: review ? approvalDeadline(Date.now(), hours, review.validUntil) : null }
      if (action === "approve" && (!command.expiresAt || !review)) throw new Error()
      setRetry(command)
      const result = action === "loss"
        ? await loseTradeQuoteAction({ ...target, reason, commandId: command.commandId })
        : await approveTradeQuoteAction({ ...target, ...command, pricingHash: review?.pricingHash })
      if (!result.success) {
        if (result.status === 401 || result.status === 403) return await accessLost()
        if (result.status < 500 && !retry) setRetry(undefined)
        throw new Error()
      }
      await done(action === "loss" ? t("Quote marked as lost.", "Devis classé comme perdu.") : t("Quote approved.", "Devis validé."))
    } catch {
      setMessage(t("Decision unconfirmed. Refresh to verify the latest version and permissions before continuing.",
        "Décision non confirmée. Actualisez pour vérifier la version et les droits avant de continuer."))
    } finally { setBusy(false) }
  }

  return <article className={s.stack}>
    <header className={s.between}>
      <div><small>{q.quoteId} · V{q.version}</small><h2>{q.customerName}</h2></div>
      <Stage quote={q} locale={locale} />
    </header>
    <div className={s.between}>
      <p>{q.authorName || t("Sales team", "Équipe commerciale")} · {date(current.createdAt)}</p>
      <strong className={s.amount}>{money(current.total, q.currency)}</strong>
    </div>
    {q.expiresAt && (q.stage === "APPROVED" || q.stage === "EXPIRED") && <p className={q.expiringSoon ? s.notice : undefined}><Clock3 size={16} aria-hidden />{" "}
      {q.expiringSoon ? t("Expires soon", "Expire bientôt") : t("Expiry", "Échéance")} · {date(q.expiresAt)} ({data.timezone})</p>}
    {q.stage === "APPROVED" && <small>{t("Prices and permissions must be checked again before sharing.",
      "Les prix et les droits doivent être vérifiés à nouveau avant le partage.")}</small>}
    {q.lossReason && <p>{t("Reason for loss", "Motif de perte")} · {t(...losses[q.lossReason])}</p>}
    {current.reason && <p className={s.note}>{current.reason}</p>}
    <div className={s.between}>
      <h3>{t("Quoted items", "Articles du devis")}</h3>
      {before && <label className={s.inline}>{t("Compare with", "Comparer avec")}
        <select value={compare} onChange={e => setCompare(Number(e.target.value))}>
          {q.revisions.slice(1).map(r => <option key={r.version} value={r.version}>V{r.version} · {date(r.createdAt)}</option>)}
        </select>
      </label>}
    </div>
    <div className={s.lines}>
      {compareLines(current.lines, before?.lines ?? []).map(({ line, before: old, change }) =>
        <div key={line.itemId} className={s.item}>
          <div><b>{name(line.itemId)}</b>
            {before && change !== "same" && <small className={s.change}>{change === "added" ? t("Added", "Ajouté")
              : change === "removed" ? t("Removed", "Retiré") : t("Changed", "Modifié")}</small>}
            {old && change !== "same" && <p><s>{money(old.quantity)} × {money(old.unitPrice)} · {t("Tax", "Taxe")} {money(old.tax)}</s></p>}
            {change !== "removed" && <p>{money(line.quantity)} × {money(line.unitPrice)} · {t("Tax", "Taxe")} {money(line.tax)}</p>}
          </div>
          {change !== "removed" && <div className={s.end}><b>{money(line.net)}</b><small>{t("Net", "HT")} · {q.currency}</small></div>}
        </div>)}
      {!current.lines.length && <p>{t("Review the original terms and price a new version.", "Revoyez les conditions et recalculez une nouvelle version.")}</p>}
    </div>
    <div className={s.totals}>
      <div><span>{t("Revision", "Version")}</span>{before && <span>V{before.version}</span>}<b>V{q.version}</b></div>
      {(["subtotal", "tax", "total"] as const).map((field, i) =>
        <div key={field}><span>{[t("Net", "HT"), t("Tax", "Taxe"), t("Total", "Total TTC")][i]} · {q.currency}</span>
          {before && <span>{money(before[field])}</span>}<b>{money(current[field])}</b></div>)}
    </div>
    {before && current.reason !== before.reason && <small>{t("Previous note", "Note précédente")} · {before.reason || "—"}</small>}
    {!review && !loss && q.stage === "APPROVED" && q.publication && <QuotePublicationControls
      key={JSON.stringify([q.locationId, q.quoteId, q.version, q.publication, locale])}
      quote={q} locale={locale} busy={busy} setBusy={setBusy} done={done} />}
    {(q.stage === "CONVERTED" || q.stage === "ACCEPTED") && <QuoteConversionControls
      key={JSON.stringify([q.locationId, q.quoteId, q.version])}
      quote={q} locale={locale} busy={busy} setBusy={setBusy} done={done}
      branch={data.locations.find(site => site.id === q.locationId)?.name}
      amount={money(current.total, q.currency)} />}
    {!review && !loss && q.stage !== "CONVERTED" && q.stage !== "ACCEPTED" && <div className={s.actions}>
      {q.canReview && <Button className={s.primary} disabled={busy} onClick={() => void decide("review")}>
        <ClipboardCheck size={17} aria-hidden />{t("Review pricing", "Vérifier les tarifs")}</Button>}
      {q.canRevise && <Button className={s.primary} disabled={busy} onClick={edit}>
        <Pencil size={16} aria-hidden />{t("Revise quote", "Modifier le devis")}</Button>}
      {q.canLose && <Button variant="outline" disabled={busy} onClick={() => setLoss(true)}>{t("Mark as lost", "Classer comme perdu")}</Button>}
    </div>}
    {review && <section className={s.callout}>
      <h3>{t("Private pricing review", "Validation tarifaire confidentielle")}</h3>
      {review.lines.map(line => <div key={line.itemId}>
        <b>{name(line.itemId)} · {money(line.standardPrice)} → {money(line.unitPrice, q.currency)}</b>
        <p>{t("Unit cost", "Coût unitaire")} {money(line.costPrice)} · {t("Floor", "Plancher")} {money(line.floorPrice)}
          {" · "}{t("Margin", "Marge")} {money(line.marginPercent)}%</p>
      </div>)}
      <label>{t("Approval validity", "Durée de validité")}
        <select disabled={!!retry || busy} value={hours} onChange={e => setHours(Number(e.target.value))}>
          {[1, 24, 48, 168].map(n => <option key={n} value={n}>{n} h</option>)}
        </select>
      </label>
      <p>{t("Valid at most until", "Validité limitée au")} {date(review.validUntil)} ({data.timezone})</p>
      <div className={s.actions}>
        <Button disabled={busy} className={s.primary} onClick={() => void decide("approve")}><Check size={16} aria-hidden />
          {t("Approve", "Valider")} V{q.version}</Button>
        <Button variant="outline" disabled={busy} onClick={() => { setReview(undefined); setRetry(undefined) }}>{t("Close", "Fermer")}</Button>
      </div>
    </section>}
    {loss && <section className={s.callout}>
      <label>{t("Reason for loss", "Motif de perte")}
        <select value={reason} onChange={e => setReason(e.target.value as QuoteLossReason)} disabled={busy || !!retry}>
          <option value="">{t("Select a reason", "Choisir un motif")}</option>
          {(Object.keys(losses) as QuoteLossReason[]).map(key => <option key={key} value={key}>{t(...losses[key])}</option>)}
        </select>
      </label>
      <p>{t("This permanently closes the quote and cancels buyer access.", "Le devis sera définitivement clôturé et l’accès du client sera annulé.")}</p>
      <div className={s.actions}>
        <Button disabled={!reason || busy} onClick={() => void decide("loss")}>{t("Confirm loss", "Confirmer la perte")}</Button>
        <Button variant="outline" disabled={busy} onClick={() => { setLoss(false); setRetry(undefined) }}>{t("Cancel", "Annuler")}</Button>
      </div>
    </section>}
    {message && <p role="alert">{message}</p>}
  </article>
}
