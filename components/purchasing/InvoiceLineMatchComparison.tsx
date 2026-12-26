import { useLocale, useTranslations } from "next-intl"
import type { InvoiceMatchComparison } from "@/services/purchasing/invoice-match-comparison"

export function InvoiceLineMatchComparison({ comparisons, currency }: { comparisons: InvoiceMatchComparison[] | null; currency: string }) {
  const t = useTranslations("invoiceMatchComparison")
  const locale = useLocale()
  if (!comparisons?.length) return <p className="mt-2 text-[var(--dash-text-soft)]">{t("unavailable")}</p>

  const format = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const money = (value: string) => `${format.format(Number(value))} ${currency}`

  return <div className="mt-2 space-y-2 border-t border-[var(--dash-border)] pt-2">
    {comparisons.length === 1 && <p className="text-[var(--dash-text-soft)]">{t("priceOnly")}</p>}
    <ul className="space-y-2" aria-label={t("title")}>
      {comparisons.map(row => <li key={row.kind} className="rounded border border-[var(--dash-border)] p-2">
        <p className="font-medium">{t(`kinds.${row.kind}`)}{row.difference !== "0.00" && <span className="ml-2 text-[var(--dash-warning)]">{t("hold")}</span>}</p>
        <dl className="grid gap-1 tabular-nums sm:grid-cols-3">
          <div><dt className="text-[var(--dash-text-soft)]">{t("expected")}</dt><dd>{money(row.expected)}</dd></div>
          <div><dt className="text-[var(--dash-text-soft)]">{t("invoiced")}</dt><dd>{money(row.invoiced)}</dd></div>
          <div><dt className="text-[var(--dash-text-soft)]">{t("difference")}</dt><dd>{money(row.difference)}</dd></div>
        </dl>
      </li>)}
    </ul>
  </div>
}
