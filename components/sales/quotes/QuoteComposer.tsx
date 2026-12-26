"use client"

import { useState } from "react"
import { Calculator, Plus, Send, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { previewTradeQuoteAction, saveTradeQuoteAction } from "@/actions/order-to-cash/trade-quote.actions"
import type { QuoteDraft, QuoteLine, QuotePreview, QuoteWorkbench, WorkbenchQuote } from "@/services/order-to-cash/trade-quote-workbench.types"
import { decimalInput, formats } from "./quote-view"
import s from "./quotes.module.css"

type Props = {
  data: QuoteWorkbench
  existing?: WorkbenchQuote
  locale: "en" | "fr"
  onCancel: () => void
  onDenied: () => Promise<void>
  onDone: (id: string) => Promise<void>
}

const empty = { itemId: "", quantity: "1", unitPrice: "", tax: "0" }
export function QuoteComposer({ data, existing, locale, onCancel, onDone, onDenied }: Props) {
  const { t, money } = formats(locale, data.timezone)
  const last = existing?.revisions[0]
  const [customerId, setCustomer] = useState(existing?.customerId ?? "")
  const [reason, setReason] = useState(last?.reason ?? "")
  const [lines, setLines] = useState<QuoteLine[]>(last?.lines.length ? last.lines : [empty])
  const [checked, setChecked] = useState<{ draft: QuoteDraft; preview: QuotePreview }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [uncertain, setUncertain] = useState(false)
  const negotiated = lines.some(line => {
    const item = data.items.find(i => i.id === line.itemId)
    return item && Number(item.unitPrice) !== Number(decimalInput(line.unitPrice))
  })
  const update = (idx: number, patch: Partial<QuoteLine>) =>
    setLines(rows => rows.map((row, i) => i === idx ? { ...row, ...patch } : row))

  async function submit() {
    if (busy) return
    setError("")
    setBusy(true)
    try {
      if (checked) {
        const { draft, preview } = checked
        const saved = await saveTradeQuoteAction({ ...draft, pricingHash: preview.pricingHash,
          lines: preview.lines.map(({ itemId, quantity, unitPrice, tax }) => ({ itemId, quantity, unitPrice, tax })) })
        if (saved.success) { await onDone(saved.data.quoteId); return }
        if (saved.status === 401 || saved.status === 403) return await onDenied()
        if (uncertain || saved.status >= 500) throw new Error()
        setChecked(undefined)
        setError(t("The price, access or revision changed. Check the quote again before submitting.",
          "Le prix, les droits ou la version ont changé. Vérifiez à nouveau le devis avant l’envoi."))
        return
      }
      const draft: QuoteDraft = {
        locationId: data.locationId, currency: data.currency, customerId, reason: reason.trim(),
        quoteId: existing?.quoteId ?? "Q-" + crypto.randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(),
        commandId: crypto.randomUUID(), expectedVersion: existing?.version ?? 0,
        lines: lines.map(({ itemId, quantity, unitPrice }) =>
          ({ itemId, quantity: decimalInput(quantity), unitPrice: decimalInput(unitPrice), tax: "0" })),
      }
      const result = await previewTradeQuoteAction(draft)
      if (result.status === 401 || result.status === 403) return await onDenied()
      if (result.success) setChecked({ draft, preview: result.data })
      else setError(t("Check the item, quantity, permitted price and reason. Refresh if another revision was saved.",
        "Vérifiez l’article, la quantité, le prix autorisé et le motif. Actualisez si une autre version a été enregistrée."))
    } catch {
      if (checked) setUncertain(true)
      setError(checked ? t("Save unconfirmed. Retry the same submission or check the list before creating another quote.",
        "Enregistrement incertain. Réessayez le même envoi ou consultez la liste avant de créer un autre devis.")
        : t("Pricing unavailable. Retry the check.", "Tarification indisponible. Relancez la vérification."))
    } finally { setBusy(false) }
  }
  return <form className={s.stack} onSubmit={e => { e.preventDefault(); void submit() }}
    onChange={() => { if (!uncertain) { setChecked(undefined); setError("") } }}>
    <header className={s.between}>
      <h2>{existing ? t("Revise quote", "Modifier le devis") : t("New quote", "Nouveau devis")}</h2>
      <span className={s.pill}>V{(existing?.version ?? 0) + 1} · {data.currency}</span>
    </header>
    <fieldset className={s.stack} disabled={busy || uncertain}>
      <label>{t("Customer", "Client")}
        <select value={customerId} required disabled={!!existing} onChange={e => setCustomer(e.target.value)}>
          <option value="">{t("Choose a customer", "Choisir un client")}</option>
          {existing ? <option value={customerId}>{existing.customerName}</option>
            : data.customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      {lines.map((line, i) => <div key={i} className={s.lineEditor}>
        <label>{t("Item", "Article")} {i + 1}
          <select required value={line.itemId} onChange={e => {
            const item = data.items.find(a => a.id === e.target.value)
            update(i, { itemId: item?.id ?? "", unitPrice: item?.unitPrice ?? "" })
          }}>
            <option value="">{t("Choose an item", "Choisir un article")}</option>
            {line.itemId && !data.items.some(a => a.id === line.itemId) &&
              <option disabled value={line.itemId}>{t("Unavailable", "Indisponible")}</option>}
            {data.items.map(a => <option key={a.id} value={a.id} disabled={lines.some((l, n) => n !== i && l.itemId === a.id)}>
              {locale === "fr" ? a.nameFr || a.nameEn : a.nameEn} · {a.sku}
            </option>)}
          </select>
        </label>
        <label>{t("Quantity", "Quantité")}
          <input required inputMode="decimal" maxLength={13} pattern="[0-9]+([.,][0-9]{1,3})?" value={line.quantity}
            onChange={e => update(i, { quantity: e.target.value })} />
        </label>
        <label>{t("Unit price", "Prix unitaire")}
          <input required inputMode="decimal" maxLength={15} pattern="[0-9]+([.,][0-9]{1,2})?" value={line.unitPrice}
            onChange={e => update(i, { unitPrice: e.target.value })} />
        </label>
        <Button type="button" variant="outline" aria-label={t("Remove item ", "Retirer l’article ") + (i + 1)}
          disabled={lines.length === 1} onClick={() => { setChecked(undefined); setLines(lines.filter((_, n) => n !== i)) }}>
          <Trash2 size={16} aria-hidden />
        </Button>
        {line.itemId && <small>{data.items.find(item => item.id === line.itemId)?.sku}
          {checked && <> · {t("Net", "HT")} {money(checked.preview.lines[i].net)} · {t("Tax", "Taxe")} {money(checked.preview.lines[i].tax)}</>}
        </small>}
      </div>)}
      <div>
        <Button variant="outline" type="button" disabled={lines.length >= Math.min(200, data.items.length)}
          onClick={() => { setChecked(undefined); setLines([...lines, empty]) }}><Plus size={16} aria-hidden />{t("Add item", "Ajouter un article")}</Button>
      </div>
      <label>{negotiated ? t("Reason for negotiated price", "Motif du prix négocié") : t("Notes for review (optional)", "Note de révision (facultatif)")}
        <textarea maxLength={256} rows={2} value={reason} required={negotiated} onChange={e => setReason(e.target.value)} />
      </label>
    </fieldset>
    {!!last && <p>{t("Previous total", "Total précédent")} · {money(last.total, existing?.currency)}</p>}
    <div role="status">{checked ? <div className={s.callout}>
      <p>{t("Net", "HT")} {money(checked.preview.subtotal)} · {t("Tax", "Taxe")} {money(checked.preview.tax)}</p>
      <strong>{t("Total", "Total TTC")} · {money(checked.preview.total, data.currency)}</strong>
    </div> : <p>{t("Check prices to calculate tax and totals before submitting for independent review.",
      "Vérifiez les prix pour calculer la taxe et le total avant la validation indépendante.")}</p>}</div>
    {error && <p role="alert">{error}</p>}
    <div className={s.actions}>
      <Button type="submit" disabled={busy} className={s.primary}>
        {checked ? <Send size={16} aria-hidden /> : <Calculator size={16} aria-hidden />}
        {busy ? t("Checking…", "Vérification…") : uncertain ? t("Retry submission", "Réessayer l’envoi")
          : checked ? t("Submit for review", "Soumettre pour validation") : t("Check prices", "Vérifier les prix")}
      </Button>
      <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>{t("Cancel", "Annuler")}</Button>
    </div>
  </form>
}
