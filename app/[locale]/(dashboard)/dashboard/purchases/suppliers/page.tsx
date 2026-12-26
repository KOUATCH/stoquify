import SupplierManagementDashboard from "@/components/suppliers/SupplierManagementDashboard"
import { moduleVisibleInNavigation } from "@/lib/modules/navigation"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import { routeByKey, withPurchasesSurfaceAccess } from "../purchases-route-access"

export const metadata = {
  title: "Suppliers | Stoquify",
  description: "Manage suppliers, purchasing readiness, terms, balances, item links, and analytics.",
}

export default async function PurchaseSuppliersPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: rawLocale } = await params
  const surface = routeByKey("purchases-suppliers")

  if (!surface) {
    throw new Error("Missing purchases route surface definition: purchases-suppliers")
  }

  return withPurchasesSurfaceAccess({
    params: Promise.resolve({ locale: rawLocale }),
    surface,
    onAllowed: async (context, locale) => {
      const basePath = `/${locale}/dashboard/purchases/suppliers`
      const canCreate = hasRbacPermission(context.permissions, "purchases.suppliers.create") &&
        moduleVisibleInNavigation(await getModuleNavigationSnapshot(context.orgId), {
          href: `${basePath}/create`, accessIntent: "write",
        })

      return (
        <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
          <div className="dashboard-landing-content mx-auto flex w-full max-w-[92rem] min-w-0 flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
            <SupplierManagementDashboard
              organizationId={context.orgId}
              locale={locale}
              basePath={basePath}
              canCreate={canCreate}
              canExport={context.isSuperUser || context.permissions.includes("reports.export")}
              canExportSensitive={context.isSuperUser}
              canEdit={context.isSuperUser || context.permissions.includes("purchases.suppliers.update")}
            />
          </div>
        </div>
      )
    },
  })
}
