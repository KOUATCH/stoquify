import Link from "next/link"
import { getTranslations } from "next-intl/server"
import SupplierManagementDashboard from "@/components/suppliers/SupplierManagementDashboard"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { routeByKey, withPurchasesSurfaceAccess } from "../../purchases-route-access"

interface PurchaseSupplierAnalyticsPageProps {
  params: Promise<{ locale: string; id: string }>
}

export const metadata = {
  title: "Supplier Analytics | Stoquify",
  description: "Review supplier purchase activity, payable ledger, item links, and exposure.",
}

export default async function PurchaseSupplierAnalyticsPage({ params }: PurchaseSupplierAnalyticsPageProps) {
  const { locale: rawLocale, id } = await params
  const surface = routeByKey("purchases-suppliers-detail")

  if (!surface) {
    throw new Error("Missing purchases route surface definition: purchases-suppliers-detail")
  }

  return withPurchasesSurfaceAccess({
    params: Promise.resolve({ locale: rawLocale }),
    surface,
    permissionOptions: {
      resourceId: id,
    },
    onAllowed: async (context, locale) => {
      const basePath = `/${locale}/dashboard/purchases/suppliers`
      const canManageBank = hasRbacPermission(context.permissions, "purchasing.supplier.bank.request") ||
        hasRbacPermission(context.permissions, "purchasing.supplier.bank.approve")
      const bankLabel = canManageBank ? (await getTranslations({ locale, namespace: "supplierBank" }))("open") : null

      return (
        <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
          <div className="dashboard-landing-content mx-auto flex w-full max-w-[92rem] min-w-0 flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
            {bankLabel && <Link prefetch={false} href={`/${locale}/dashboard/suppliersSystem/${encodeURIComponent(id)}/bank`} className="dashboard-button-secondary inline-flex min-h-11 items-center self-start rounded-lg border px-4 text-sm font-medium">{bankLabel}</Link>}
            <SupplierManagementDashboard
              organizationId={context.orgId}
              locale={locale}
              basePath={basePath}
              canExport={context.isSuperUser || context.permissions.includes("reports.export")}
              canExportSensitive={context.isSuperUser}
              canEdit={context.isSuperUser || context.permissions.includes("purchases.suppliers.update")}
              initialAnalyticsId={id}
            />
          </div>
        </div>
      )
    },
  })
}
