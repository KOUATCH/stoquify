"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowRight, FilePlus2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { tradeDeliveryPath } from "@/config/trade-deliveries"
import { convertTradeQuoteAction } from "@/actions/order-to-cash/trade-quote-conversion.actions"
import type { WorkbenchQuote } from "@/services/order-to-cash/trade-quote-workbench.types"
import s from "./quotes.module.css"

type Props = {
  quote: WorkbenchQuote
  locale: "en" | "fr"
  branch?: string
  amount: string
  busy: boolean
  setBusy: (value: boolean) => void
  done: (message: string) => Promise<void>
}

export function QuoteConversionControls({ quote, locale, branch, amount, busy, setBusy, done }: Props) {
  const t = (en: string, fr: string) => locale === "fr" ? fr : en
  const [step, setStep] = useState<"ready" | "confirm" | "retry" | "blocked">("ready")
  const pending = useRef(false)
  const confirmation = useRef<HTMLElement>(null)
  const { quoteId, locationId, version, convertedOrder } = quote
  const eligible = quote.stage === "ACCEPTED" && quote.canConvert && quote.revisions[0]?.version === version

  useEffect(() => {
    if (step === "confirm") confirmation.current?.focus()
  }, [step])

  if (convertedOrder) {
    const query = new URLSearchParams({ site: locationId, order: convertedOrder.id })
    return <section className={s.callout}>
      <h3>{t("Linked sales order", "Commande associée")} · {convertedOrder.orderNumber}</h3>
      <p>{t("This order was created as a draft from the accepted quote.",
        "Cette commande a été créée en brouillon à partir du devis accepté.")}</p>
      <a className={s.back} href={"/" + locale + tradeDeliveryPath + "?" + query}>
        {t("View current order status", "Voir l’état actuel de la commande")} <ArrowRight size={16} aria-hidden />
      </a>
    </section>
  }
  if (!eligible) return null

  async function convert() {
    if (busy || pending.current || (step !== "confirm" && step !== "retry")) return
    pending.current = true
    setBusy(true)
    try {
      // This revision is the retry key. Prices and customer identity stay server-owned.
      const result = await convertTradeQuoteAction({ quoteId, locationId, version })
      if (!result.success) {
        if (result.status === 401 || result.status === 403)
          return await done(t("Access changed. Check your permissions.", "Les droits ont changé. Vérifiez vos accès."))
        setStep(result.status >= 500 ? "retry" : "blocked")
        return
      }
      const message = result.data.replayed
        ? t("Existing sales order", "Commande existante")
        : t("Order draft created", "Brouillon de commande créé")
      await done(message + " · " + result.data.orderNumber)
    } catch {
      setStep("retry")
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return <section className={s.callout} tabIndex={-1} ref={confirmation} aria-label={t("Order draft", "Brouillon de commande")}>
    <div className={s.between}>
      <h3>{t("Accepted total", "Total accepté")} · V{version}</h3>
      <strong>{amount}</strong>
    </div>
    <p>{t("Creating a draft reserves no stock, issues no invoice and takes no payment.",
      "Créer un brouillon ne réserve aucun stock, n’émet aucune facture et ne déclenche aucun paiement.")}</p>
    {step === "confirm" && <p role="status">{t("Create one order draft for", "Créer un brouillon de commande pour")}{" "}
      <b>{quote.customerName}</b>{branch && " · " + branch} · {quoteId} · V{version}{t("?", " ?")}</p>}
    {step === "retry" && <p role="alert">{t("Result unconfirmed. Retry this version to retrieve the order or create it once.",
      "Résultat non confirmé. Réessayez avec cette version pour retrouver la commande ou la créer une seule fois.")}</p>}
    {step === "blocked" ? <p role="alert">{t("Conversion unavailable. Refresh the quote and check the current terms and stock.",
      "Conversion indisponible. Actualisez le devis et vérifiez les conditions et le stock.")}</p> : <div className={s.actions}>
      {step === "ready" ? <Button className={s.primary} disabled={busy} onClick={() => setStep("confirm")}>
        <FilePlus2 size={16} aria-hidden />{t("Create order draft", "Créer un brouillon de commande")}</Button> : <>
        <Button className={s.primary} disabled={busy} onClick={() => void convert()}>{step === "retry"
          ? t("Retry conversion", "Réessayer la conversion") : t("Confirm draft", "Confirmer le brouillon")}</Button>
        {step === "confirm" && <Button variant="outline" disabled={busy}
          onClick={() => setStep("ready")}>{t("Cancel", "Annuler")}</Button>}
      </>}
    </div>}
  </section>
}
