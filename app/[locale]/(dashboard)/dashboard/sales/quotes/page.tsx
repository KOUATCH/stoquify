import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { TradeQuoteWorkspace } from "@/components/sales/quotes/TradeQuoteWorkspace"
import { getTradeQuoteWorkbenchAction } from "@/actions/order-to-cash/trade-quote.actions"
import { routeByKey, withSalesSurfaceAccess } from "../sales-route-access"

export default async function TradeQuotesPage({ params }: { params: Promise<{ locale: string }> }) {
  const surface = routeByKey("trade-quotes")
  if (!surface) throw new Error("Missing quotation route")
  return withSalesSurfaceAccess({ params, surface, onAllowed: async (context, locale) => {
    const result = await getTradeQuoteWorkbenchAction({})
    if (!result.success) return <DashboardRouteState locale={locale} primaryHref={`/${locale}/dashboard/sales`}
      kind={result.status === 401 ? "stale_session" : result.status === 403 ? "permission_denied" : "error"} />
    return <TradeQuoteWorkspace key={JSON.stringify([context.orgId, context.userId])} initial={result.data} locale={locale} />
  } })
}
