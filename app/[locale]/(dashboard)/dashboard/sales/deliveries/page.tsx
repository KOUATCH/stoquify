import { z } from "zod"
import { requireSession } from "@/lib/security/auth-session"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { TradeDeliveryWorkspace } from "@/components/sales/TradeDeliveryWorkspace"
import { tradeDeliveryPath } from "@/config/trade-deliveries"
import { readTradeDeliveries } from "@/services/order-to-cash/delivery-workbench.service"
import { deliveryBulkIntakeEnabled } from "@/services/order-to-cash/delivery-bulk-intake.service"
import { ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { withSalesSurfaceAccess, routeByKey } from "../sales-route-access"

const query = z.object({
  site: z.string().min(1).max(191).optional(), order: z.string().min(1).max(191).optional(),
  customer: z.string().trim().max(100).optional(), item: z.string().trim().max(100).optional(),
  search: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).max(1000000).optional(),
})

export default async function TradeDeliveriesPage({ params, searchParams }: {
  params: Promise<{ locale: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const surface = routeByKey("trade-deliveries")
  if (!surface) throw new Error("Missing trade delivery route")
  return withSalesSurfaceAccess({ params, surface, onAllowed: async (context, locale) => {
    const primaryHref = "/" + locale + tradeDeliveryPath
    const raw = await searchParams
    const parsed = query.safeParse(raw)
    if (!parsed.success) return <DashboardRouteState kind="not_found" locale={locale} primaryHref={primaryHref} />
    const { claims } = await requireSession()
    if (claims.userId !== context.userId || claims.tenantId !== context.orgId) return <DashboardRouteState kind="stale_session" primaryHref={primaryHref} locale={locale}/>
    try {
      const data = await readTradeDeliveries({ organizationId: context.orgId, actorId: claims.userId,
        sessionId: claims.sessionId, sessionToken: claims.sessionToken }, parsed.data)
      return <TradeDeliveryWorkspace filters={parsed.data} data={data} shipments={data.shipments} locale={locale} organizationId={context.orgId} actorId={claims.userId}
        bulkIntakeEnabled={deliveryBulkIntakeEnabled()} openBulkIntake={raw.workflow === "bulk"}/>
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ForbiddenError)
        return <DashboardRouteState kind={error instanceof ForbiddenError ? "permission_denied" : "not_found"} locale={locale} primaryHref={primaryHref}/>
      throw error
    }
  } })
}
