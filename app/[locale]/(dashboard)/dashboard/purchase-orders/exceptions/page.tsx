import { getTranslations } from "next-intl/server"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { Button } from "@/components/ui/button"
import { Link } from "@/i18n/navigation"
import { localizePath } from "@/i18n/routing"
import { formatCurrency } from "@/lib/i18n/formatters"
import { moduleVisibleInNavigation } from "@/lib/modules/navigation"
import { prepareReceiptInvoiceHref, purchaseReceiptHref, supplierInvoiceExceptionHref, supplierInvoiceHistoryHref } from "@/lib/purchasing/purchase-handoffs"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import type { PurchaseExceptionRow } from "@/services/purchase-order/purchase-exceptions.contracts"
import { loadPurchaseExceptions } from "@/services/purchase-order/purchase-exceptions.service"
import { routeByKey, withPurchaseOrdersSurfaceAccess } from "../purchase-orders-route-access"

const register = "/dashboard/purchase-orders"
const payables = "/dashboard/purchases/payables"
const exceptions = `${register}/exceptions`

function nextAction(row: PurchaseExceptionRow, permissions: readonly string[], canPrepareInvoice: boolean) {
  const order = row.orderId ? `${register}/${encodeURIComponent(row.orderId)}` : register
  switch (row.kind) {
    case "lateDelivery":
      return { path: order, label: "openOrder" } as const
    case "awaitingAcknowledgment":
      return { path: `${order}/supplier-acknowledgement`, label: "openAcknowledgment" } as const
    case "heldReceipt":
      return row.orderId && row.receiptId
        ? { path: purchaseReceiptHref(row.orderId, row.receiptId), label: "openReceiving" } as const
        : null
    case "invoiceMismatch":
      if (!row.invoiceId) return null
      if (row.canReview && hasRbacPermission(permissions, "purchasing.ap.match.review")) {
        return { path: supplierInvoiceExceptionHref(row.invoiceId, "review"), label: "openMatchReview" } as const
      }
      if (!row.reviewRequested && row.canRequestReview && canPrepareInvoice) {
        return { path: supplierInvoiceExceptionHref(row.invoiceId, "request"), label: "requestMatchReview" } as const
      }
      return hasRbacPermission(permissions, "purchasing.ap.invoice.view")
        ? { path: supplierInvoiceHistoryHref(row.invoiceId), label: "openInvoiceEvidence" } as const
        : null
    case "receiptToInvoice": {
      if (!canPrepareInvoice || !row.supplierId || !row.receiptId) return null
      return { path: prepareReceiptInvoiceHref(row.supplierId, row.receiptId), label: "prepareInvoice" } as const
    }
  }
}

export default async function PurchaseExceptionsPage({ params }: { params: Promise<{ locale: string }> }) {
  const surface = routeByKey("purchase-orders-exceptions")
  if (!surface) throw new Error("Missing purchasing exceptions route")

  return withPurchaseOrdersSurfaceAccess({
    params,
    surface,
    onAllowed: async (context, locale) => {
      const t = await getTranslations({ locale, namespace: "purchaseExceptions" })
      const canPrepareInvoice = hasRbacPermission(context.permissions, "purchasing.ap.invoice.prepare") &&
        moduleVisibleInNavigation(await getModuleNavigationSnapshot(context.orgId), {
          href: `${payables}/prepare`, accessIntent: "write",
        })
      const home = hasRbacPermission(context.permissions, "purchases.orders.read")
        ? { path: register, label: "openRegister" } as const
        : hasRbacPermission(context.permissions, "purchasing.ap.invoice.view")
          ? { path: payables, label: "openPayables" } as const
          : null
      let result: Awaited<ReturnType<typeof loadPurchaseExceptions>>
      try {
        result = await loadPurchaseExceptions({ organizationId: context.orgId, actorId: context.userId, permissions: context.permissions })
      } catch {
        return <DashboardRouteState kind="error" title={t("unavailable")} message={t("retryHint")}
          primaryHref={localizePath(exceptions, locale)} primaryLabel={t("retry")} locale={locale} />
      }
      const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" })
      const timestamp = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })
      const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 })

      return (
        <div className="dashboard-landing-theme dark min-h-screen">
          <main className="dashboard-landing-content mx-auto w-full min-w-0 max-w-6xl space-y-5 px-4 py-5 text-[var(--dash-text)] sm:px-6">
            <header className="dashboard-glass-panel space-y-4 rounded-lg p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-semibold sm:text-3xl">{t("title")}</h1>
                  <p className="mt-1 max-w-2xl text-sm text-[var(--dash-text-soft)]">{t("description")}</p>
                </div>
                {home && (
                  <Button asChild variant="outline" className="dashboard-button-secondary min-h-10">
                    <Link href={home.path}>{t(home.label)}</Link>
                  </Button>
                )}
              </div>
              <p className="text-xs text-[var(--dash-text-soft)]">
                {t("asOf", { time: timestamp.format(new Date(result.asOf)) })}
              </p>
              <nav aria-label={t("jumpTo")} className="flex flex-wrap gap-2">
                {result.queues.map(({ kind }) => (
                  <a key={kind} href={`#${kind}`} className="dashboard-filter-chip flex min-h-10 items-center rounded-lg px-3 text-sm focus-visible:outline">
                    {t(`queues.${kind}.title`)}
                  </a>
                ))}
              </nav>
            </header>

            {result.queues.map(({ kind, rows, hasMore, unverifiedCount }) => (
              <section key={kind} id={kind} aria-labelledby={`${kind}-title`} className="dashboard-glass-panel scroll-mt-24 rounded-lg p-4 sm:p-5">
                <h2 id={`${kind}-title`} className="text-lg font-semibold">{t(`queues.${kind}.title`)}</h2>
                <p className="mt-1 text-sm text-[var(--dash-text-soft)]">{t(`queues.${kind}.description`)}</p>
                {hasMore && <p className="mt-2 text-sm text-[var(--dash-text-soft)]">{t("more", { count: rows.length })}</p>}
                {Boolean(unverifiedCount) && <p className="mt-2 text-sm text-[var(--dash-warning)]">{t("unverified")}</p>}
                {rows.length === 0 ? (
                  !unverifiedCount && <p className="mt-3 rounded-lg border border-[var(--dash-border-subtle)] p-3 text-sm">{t("empty")}</p>
                ) : (
                  <ul className="mt-3 divide-y divide-[var(--dash-border-subtle)]">
                    {rows.map(row => {
                      const action = nextAction(row, context.permissions, canPrepareInvoice)
                      const actionLabel = action?.label === "openInvoiceEvidence"
                        ? locale === "fr" ? "Ouvrir les justificatifs de la facture" : "Open invoice evidence"
                        : action?.label === "requestMatchReview"
                          ? locale === "fr" ? "Demander un examen de l’écart" : "Request a match review"
                          : action && t(action.label)
                      const days = row.since ? Math.max(0, Math.floor((Date.parse(result.asOf) - Date.parse(row.since)) / 86_400_000)) : null
                      return (
                        <li key={row.id} className="grid min-w-0 gap-3 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto] sm:items-center">
                          <div className="min-w-0 break-words">
                            <p className="font-medium">{row.reference}</p>
                            <p className="text-sm text-[var(--dash-text-soft)]">{row.supplierName}</p>
                            {row.itemName && <p className="text-sm text-[var(--dash-text-soft)]">{locale === "fr" ? row.itemName.fr || row.itemName.en : row.itemName.en}</p>}
                          </div>
                          <div className="min-w-0 break-words text-sm text-[var(--dash-text-soft)]">
                            <p>{t(`queues.${kind}.role`)}{row.ownerName ? ` · ${row.ownerName}` : ""}</p>
                            <p>
                              {row.since && days !== null
                                ? t("age", { days, date: date.format(new Date(row.since)) })
                                : t("dateUnavailable")}
                            </p>
                            {row.quantity && <p className="tabular-nums">{t("quantity", { quantity: number.format(Number(row.quantity)) })}</p>}
                            {row.amount && <p className="tabular-nums">{formatCurrency(Number(row.amount.value), locale, row.amount.currency)}</p>}
                          </div>
                          {action && actionLabel && (
                            <Button asChild variant="outline" className="dashboard-button-secondary min-h-10 justify-self-start whitespace-normal text-left">
                              <Link href={action.path} aria-label={t("openRecord", { action: actionLabel, reference: row.reference })}>
                                {actionLabel}
                              </Link>
                            </Button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </section>
            ))}
          </main>
        </div>
      )
    },
  })
}
