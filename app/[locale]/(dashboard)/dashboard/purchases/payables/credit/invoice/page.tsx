import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { InvoiceOnlyCreditWorkbench } from "@/components/purchasing/InvoiceOnlyCreditWorkbench"
import { requireSession } from "@/lib/security/auth-session"
import { hasRbacPermission } from "@/lib/security/rbac"
import { invoiceOnlyCreditPermissions } from "@/services/purchasing/invoice-only-credit-authority"
import { loadInvoiceOnlyCreditWorkbench } from "@/services/purchasing/invoice-only-credit.service"
import { routeByKey, withPurchasesSurfaceAccess } from "../../../purchases-route-access"

export default async function InvoiceOnlyCreditPage({
  params, searchParams,
}: { params: Promise<{ locale: string }>; searchParams: Promise<{ mode?: string }> }) {
  const surface = routeByKey("purchases-invoice-only-credit")
  if (!surface) throw new Error("Missing invoice-only credit route definition")
  const mode = (await searchParams).mode
  return withPurchasesSurfaceAccess({
    params, surface, permissionOptions: { auditAllowed: false },
    onAllowed: async (context, locale) => {
      const access = {
        prepare: hasRbacPermission(context.permissions, invoiceOnlyCreditPermissions.prepare),
        approve: hasRbacPermission(context.permissions, invoiceOnlyCreditPermissions.approve),
      }
      const stage = mode === "approve" && access.approve || !access.prepare ? "approve" : "prepare"
      const backHref = `/${locale}/dashboard/purchases/payables`
      try {
        const { claims } = await requireSession()
        if (claims.userId !== context.userId || claims.tenantId !== context.orgId) throw new Error("Current invoice credit identity is required.")
        const data = await loadInvoiceOnlyCreditWorkbench({
          actorId: context.userId, organizationId: context.orgId, sessionId: claims.sessionId, sessionToken: claims.sessionToken,
        }, stage)
        return <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
          <div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-5xl px-4 py-5 sm:px-6">
            <InvoiceOnlyCreditWorkbench
              key={`${context.orgId}:${context.userId}:${stage}`}
              locale={locale} stage={stage} access={access} data={data} organizationId={context.orgId} actorId={context.userId}
            />
          </div>
        </div>
      } catch {
        return <DashboardRouteState kind="error"
          title={locale === "fr" ? "Les avoirs sans retour sont indisponibles" : "Invoice-only credits are unavailable"}
          primaryHref={backHref} primaryLabel={locale === "fr" ? "Comptes fournisseurs" : "AP workbench"} />
      }
    },
  })
}
