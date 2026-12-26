import { routeByKey, withSalesSurfaceAccess } from "./sales-route-access"
import { getLocale } from "next-intl/server"

import SalesClientPage from "./SalesClientPage"

export default async function SalesPage({
  params,
}: {
  params?: Promise<{ locale: string }>
}) {
  const routeParams = params ?? getLocale().then((locale) => ({ locale }))
  const surface = routeByKey("sales-dashboard")

  if (!surface) {
    throw new Error("Missing sales route surface definition: sales-dashboard")
  }

  return withSalesSurfaceAccess({
    params: routeParams,
    surface,
    onAllowed: async (context, locale) => {
      if (process.env.STOQUIFY_TRANSFORMATION_ENABLED !== "1") return <SalesClientPage />
      const { requireSession } = await import("@/lib/security/auth-session")
      const { canAccessTradeQuotes } = await import("@/services/order-to-cash/trade-quote-workbench.service")
      const { claims } = await requireSession()
      if (claims.userId !== context.userId || claims.tenantId !== context.orgId) return <SalesClientPage />
      const allowed = await canAccessTradeQuotes({ organizationId: context.orgId, actorId: claims.userId,
        sessionId: claims.sessionId, sessionToken: claims.sessionToken })
      return <SalesClientPage quoteLocale={allowed ? locale : undefined} />
    },
  })
}
