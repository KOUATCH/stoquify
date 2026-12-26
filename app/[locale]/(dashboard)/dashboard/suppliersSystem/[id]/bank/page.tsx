import { getTranslations } from "next-intl/server"
import { loadSupplierBankWorkbenchAction } from "@/actions/purchasing/ap-control.actions"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { SupplierBankWorkbench } from "@/components/purchasing/SupplierBankWorkbench"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { routeByKey, withSuppliersSystemSurfaceAccess } from "../../suppliers-system-route-access"

export default async function SupplierBankPage({ params, searchParams }: {
  params: Promise<{ locale: string; id: string }>
  searchParams: Promise<{ from?: string | string[] }>
}) {
  const [{ id }, { from }] = await Promise.all([params, searchParams])
  const surface = routeByKey("suppliers-system-bank")
  if (!surface) throw new Error("Missing supplier bank route definition")

  return withSuppliersSystemSurfaceAccess({
    params,
    surface,
    permissionOptions: { resourceId: id },
    onAllowed: async (context, locale) => {
      const fromPayment = from === "payment" && hasRbacPermission(context.permissions, "purchasing.ap.payment.request")
      const canReadSupplier = hasRbacPermission(context.permissions, "purchases.suppliers.read")
      const destination = fromPayment ? "purchases/payables/payments/request" : canReadSupplier ? `purchases/suppliers/${encodeURIComponent(id)}` : ""
      const backHref = `/${locale}/dashboard${destination ? `/${destination}` : ""}`
      const backLabel = fromPayment ? "backPayment" : canReadSupplier ? "backSupplier" : "backDashboard"
      const t = await getTranslations({ locale, namespace: "supplierBank" })
      const result = await loadSupplierBankWorkbenchAction(id)
      if (!result.success || result.data.supplier.id !== id || result.data.actorId !== context.userId) {
        const code = result.success ? "FORBIDDEN" : result.code
        const kind = code === "NOT_FOUND" ? "not_found" : code === "AUTH_REQUIRED" ? "stale_session" : code === "FORBIDDEN" ? "permission_denied" : "error"
        return <DashboardRouteState kind={kind} title={t("title")} message={t(kind === "error" ? "loadFailed" : "unavailable")} primaryHref={backHref} primaryLabel={t(backLabel)} locale={locale} />
      }
      return (
        <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
          <div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-5xl px-4 py-5 sm:px-6">
            <SupplierBankWorkbench key={`${context.orgId}:${context.userId}:${id}`} initial={result.data} backHref={backHref} backLabel={t(backLabel)} />
          </div>
        </div>
      )
    },
  })
}
