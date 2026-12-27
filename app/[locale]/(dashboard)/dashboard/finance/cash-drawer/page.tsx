import CashDrawerManagementDashboard from "@/components/pos/CashDrawerManagementDashboard"
import { CashDrawerClosePostingReview } from "@/components/pos/CashDrawerClosePostingReview"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"

import { routeByKey, withFinanceSurfaceAccess } from "../finance-route-access"

export default async function FinanceCashDrawerPage({ params }: { params: Promise<{ locale: string }> }) {
  const surface = routeByKey("finance-cash-drawer")

  if (!surface) {
    throw new Error("Missing finance route surface definition: finance-cash-drawer")
  }

  return withFinanceSurfaceAccess({
    params,
    surface,
    onAllowed: (context, locale) => (
      <>
        {hasRbacPermission(context.permissions, "accounting.journal.post") && (
          <CashDrawerClosePostingReview locale={locale} />
        )}
        <CashDrawerManagementDashboard />
      </>
    ),
  })
}
