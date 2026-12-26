import type { QuoteOperations as Report } from "@/services/order-to-cash/trade-quote-operations"
import { Button } from "@/components/ui/button"
import { formats } from "./quote-view"
import s from "./quotes.module.css"

type Props = {
  report: Report
  locale: "en" | "fr"
  timezone: string
  open: (index: number) => void
}

export function QuoteOperations({ report, locale, timezone, open }: Props) {
  const { t, date } = formats(locale, timezone)
  const reasons = {
    INTEGRITY: t("Pause conversion and reconcile the approved offer, order and invoices.",
      "Suspendez la conversion et vérifiez le devis approuvé, la commande et les factures."),
    CREDIT: t("Review the credit hold.", "Vérifiez le blocage du crédit."),
    CHANGE: t("Review the change request.", "Examinez la demande de modification."),
    OVERDUE: t("Check the acceptance and order status.", "Vérifiez l’accord et la commande."),
    LINK_EXPIRED: t("The invitation expired. Verify the recipient before reissuing.",
      "Invitation expirée. Vérifiez le destinataire avant tout nouvel envoi."),
  }
  const owners = {
    SALES: t("Sales", "Ventes"), FINANCE: t("Finance", "Finance"),
    SALES_FINANCE: t("Sales and Finance", "Ventes et Finance"),
  }
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 })
  const metric = (name: string, rate: Report["acceptance"], target: string) => <div>
    <dt>{name}</dt>
    <dd>{rate.state === "MEASURED"
      ? <><strong>{percent.format(rate.numerator / rate.denominator)}</strong> · {rate.numerator}/{rate.denominator}</>
      : rate.state === "IMMATURE" ? t("Window open", "Période en cours") : t("Unknown", "Indisponible")}</dd>
    <dd><small>{t("Open", "En cours")} · {rate.immature} · {t("Proposed target", "Cible proposée")} {target}</small></dd>
  </div>
  const review = t("Review quote", "Examiner le devis")
  return <details className={`${s.panel} ${s.operations}`}>
    <summary>
      {t("Quote activity", "Activité des devis")} · {report.issued} {t("issued", "émis")} · {report.exceptions.length} {t("to investigate", "à vérifier")}
      {report.mode === "REHEARSAL" && <span className={s.notice}> · {t("Test data", "Données de test")}</span>}
    </summary>
    <div className={s.metricsBody}>
      <p>{t("All issued offers at this branch", "Tous les devis émis par cette agence")} · {date(report.asOf)} · {timezone}</p>
      {report.invalid > 0 && <p role="alert">{t("Evidence mismatch. Suspend conversion pending review.",
        "Preuves incohérentes. Suspendez la conversion en attendant la vérification.")}</p>}
      <dl className={s.metricGrid}>
        {metric(t("Buyer acceptance", "Acceptation"), report.acceptance, "+5 pts")}
        {metric(t("Confirmed within 7 days", "Confirmation sous 7 jours"), report.conversion, "80 %")}
        {metric(t("Merchant activation in 7 days", "Activation du marchand sous 7 jours"), report.activation, "70 %")}
      </dl>
      <p>{t("Verified", "Vérifiés")} {report.verified} · {t("Accepted", "Acceptés")} {report.acceptance.numerator} · {t("Converted", "Convertis")} {report.converted} · {t("Confirmed", "Confirmés")} {report.confirmed}</p>
      <p>{t("Pending", "En attente")} {report.pending} · {t("Expired", "Expirés")} {report.expired} · {t("Declined", "Refusés")} {report.declined} · {t("Change requests", "Modifications")} {report.changes} · {t("Withdrawn", "Retirés")} {report.withdrawn} · {t("Superseded revisions", "Versions remplacées")} {report.superseded} · {t("Cancelled orders", "Commandes annulées")} {report.reversed}</p>
      <small>{t("One offer per quote. Acceptance uses decisions and expiries. Seven-day rates exclude open windows. Activation requires a complete merchant view. Baseline and trend unavailable.",
        "Une offre par devis. L’acceptation tient compte des réponses et des expirations. Les taux sur sept jours excluent les périodes en cours. L’activation exige une vue complète du marchand. Référence et tendance indisponibles.")}</small>
      {!!report.exceptions.length && <ol>
        {report.exceptions.map(({ code, owner, index, since }, i) => <li key={i} className={s.between}>
          <div><b>{owners[owner]}</b> · {reasons[code]}<small>{date(since)}</small></div>
          {index !== null && <Button variant="outline" aria-label={`${review} ${i + 1} · ${owners[owner]}`}
            onClick={() => open(index)}>{review}</Button>}
        </li>)}
      </ol>}
    </div>
  </details>
}
