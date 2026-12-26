import { getBranchReplenishmentReview } from "@/actions/inventory/branchReplenishmentActions"
import { branchReplenishmentCopy } from "@/components/inventory/replenishment/BranchReplenishmentCopy"
import { BranchReplenishmentReview } from "@/components/inventory/replenishment/BranchReplenishmentReview"
import { Link } from "@/i18n/navigation"
import { branchReplenishmentReviewEnabled } from "@/services/inventory/branch-replenishment-feature"
import { routeByKey, withInventorySurfaceAccess } from "../inventory-route-access"

type SearchParams = Record<string, string | string[] | undefined>
const scalar = (value: SearchParams[string]) => typeof value === "string" && value !== "" ? value : undefined

export default async function BranchReplenishmentPage({ params, searchParams }: {
  params: Promise<{ locale: string }>; searchParams?: Promise<SearchParams>
}) {
  const surface = routeByKey("inventory-branch-replenishment")
  if (!surface) throw new Error("Missing branch replenishment route definition")

  return withInventorySurfaceAccess({ params, surface, onAllowed: async (_context, locale) => {
    const raw = await searchParams ?? {}
    const copy = branchReplenishmentCopy(locale)
    const enabled = branchReplenishmentReviewEnabled()
    const itemIds = Array.isArray(raw.item) ? raw.item : raw.item ? [raw.item] : undefined
    const after = scalar(raw.after)
    const search = scalar(raw.q)
    const result = enabled ? await getBranchReplenishmentReview({
      locationId: scalar(raw.location), itemIds, after, search, cutoff: scalar(raw.cutoff),
    }) : null
    const denied = ["FORBIDDEN", "AUTH_REQUIRED", "NOT_FOUND", "TENANT_SCOPE_VIOLATION"].includes(result?.error?.code ?? "")

    return <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
      <div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-[88rem] px-4 py-6 sm:px-6">
        {result?.success && result.data ? (
          <BranchReplenishmentReview result={result.data} locale={locale} search={search} itemIds={itemIds} after={after} />
        ) : <main className="space-y-4 text-[var(--dash-text)]">
          <Link href="/dashboard/inventory/items" className="text-sm underline">{copy.back}</Link>
          <h1 className="text-2xl font-semibold">{copy.title}</h1>
          <p role={enabled ? "alert" : "status"}>{enabled ? denied ? copy.denied : copy.failed : copy.paused}</p>
          {enabled && <Link href="/dashboard/inventory/replenishment" className="underline">{copy.clear}</Link>}
        </main>}
      </div>
    </div>
  } })
}
