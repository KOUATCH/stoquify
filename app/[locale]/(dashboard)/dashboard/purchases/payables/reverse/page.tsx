import { loadSupplierInvoiceReversalSources } from "@/actions/purchasing/supplier-invoice-reversal.actions"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { SupplierInvoiceReversalWorkbench } from "@/components/purchasing/SupplierInvoiceReversalWorkbench"
import { routeByKey, withPurchasesSurfaceAccess } from "../../purchases-route-access"

export default async function SupplierInvoiceReversalPage({
  params, searchParams,
}: { params: Promise<{ locale: string }>; searchParams: Promise<{ q?: string | string[] }> }) {
  const surface = routeByKey("purchases-invoice-reversal")
  if (!surface) throw new Error("Missing supplier invoice reversal route definition")
  const { q } = await searchParams
  const search = typeof q === "string" ? q.trim().slice(0, 80) : ""
  return withPurchasesSurfaceAccess({
    params, surface, permissionOptions: { auditAllowed: false },
    onAllowed: async (context, locale) => {
      const result = await loadSupplierInvoiceReversalSources(search)
      if (!result.success) return <DashboardRouteState kind="error"
        title={locale === "fr" ? "Les contrepassations sont indisponibles" : "Invoice reversals are unavailable"}
        message={locale === "fr" ? "Réessayez depuis les comptes fournisseurs." : "Retry from the AP workbench."}
        primaryHref={`/${locale}/dashboard/purchases/payables`} primaryLabel={locale === "fr" ? "Comptes fournisseurs" : "AP workbench"} />
      return <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
        <div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-5xl px-4 py-5 sm:px-6">
          <SupplierInvoiceReversalWorkbench data={result.data} locale={locale} search={search} organizationId={context.orgId} actorId={context.userId} />
        </div>
      </div>
    },
  })
}
