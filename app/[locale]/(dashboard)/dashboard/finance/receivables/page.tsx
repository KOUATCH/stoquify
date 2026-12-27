import { getOpenItemsDashboardAction } from "@/actions/finance/open-items-dashboard.actions"
import { OpenItemsDashboard } from "@/components/finance/OpenItemsDashboard"
import { parseOpenItemsScope } from "@/lib/finance/open-items-navigation"

import { routeByKey, withFinanceSurfaceAccess } from "../finance-route-access"

export const metadata = {
  title: "Receivables | Stoquify",
  description: "Customer receivables, aging, collection, and ledger clearing surface.",
}

export default async function FinanceReceivablesPage({ params, searchParams }: {
  params: Promise<{ locale: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const surface = routeByKey("finance-receivables")

  if (!surface) {
    throw new Error("Missing finance route surface definition: finance-receivables")
  }

  return withFinanceSurfaceAccess({
    params,
    surface,
    onAllowed: async context => {
      const search = new URLSearchParams()
      for (const [key, value] of Object.entries(await searchParams)) {
        if (typeof value === "string") search.set(key, value)
        else if (value?.length) search.set(key, value[0])
      }
      const scope = parseOpenItemsScope(search, "receivables")
      const result = await getOpenItemsDashboardAction(scope)
      if (!result.success || result.data.organization.id !== context.orgId) return <OpenItemsDashboard view="receivables" />
      return <OpenItemsDashboard view="receivables" initialDocument={{
        userId: context.userId, permissionKey: [...context.permissions].sort().join("|"),
        scope, verifiedAt: Date.now(), report: result.data,
      }} />
    },
  })
}
