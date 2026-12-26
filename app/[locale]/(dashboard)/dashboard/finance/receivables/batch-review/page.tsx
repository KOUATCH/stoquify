import { readCollectionsBatchOptionsAction } from "@/actions/finance/collections-batch-preview.actions"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { CollectionsBatchReview } from "@/components/finance/CollectionsBatchReview"
import { localizePath, pickLocale } from "@/i18n/routing"
import { routeByKey, withFinanceSurfaceAccess } from "../../finance-route-access"

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }) {
  const locale = pickLocale((await params).locale)
  return { title: locale === "fr" ? "Revue groupée des relances | Stoquify" : "Collections batch review | Stoquify" }
}

export default async function CollectionsBatchReviewPage({ params }: { params: Promise<{ locale: string }> }) {
  const surface = routeByKey("finance-collections-batch-review")
  if (!surface) throw new Error("Missing collections batch review route surface")
  return withFinanceSurfaceAccess({
    params,
    surface,
    onAllowed: async (context, locale) => {
      const result = await readCollectionsBatchOptionsAction()
      if (result.success && result.data.kind === "sites" && result.data.organizationId === context.orgId && result.data.actorId === context.userId) {
        return <CollectionsBatchReview key={`${context.orgId}:${context.userId}`} locale={locale} options={result.data} />
      }
      return <DashboardRouteState
        embedded
        locale={locale}
        kind={!result.success && result.code === "FORBIDDEN" ? "permission_denied" : "error"}
        title={locale === "fr" ? "Revue groupée des relances indisponible" : "Collections batch review unavailable"}
        primaryHref={localizePath("/dashboard/finance/receivables", locale)}
        primaryLabel={locale === "fr" ? "Revenir aux créances clients" : "Back to receivables"}
      />
    },
  })
}
