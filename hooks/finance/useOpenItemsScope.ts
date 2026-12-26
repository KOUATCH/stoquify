"use client"
import { useSearchParams, useRouter } from "next/navigation"
import { openItemsHref, parseOpenItemsScope, parseOpenItemsActivity, type OpenItemsActivityPeriod } from "@/lib/finance/open-items-navigation"
import type { OpenItemsScope } from "@/services/finance/open-items-dashboard.contract"

export function useOpenItemsScope(view: OpenItemsScope["view"], locale: "en" | "fr") {
  const params = useSearchParams(), router = useRouter()
  const search = new URLSearchParams(params.toString())
  const scope = parseOpenItemsScope(search, view)
  const period = parseOpenItemsActivity(search)
  function replaceScope(next: OpenItemsScope, activity?: OpenItemsActivityPeriod) {
    const href = openItemsHref(locale, next, activity)
    if (view === "receivables" && next.view === view) {
      // App Router updates useSearchParams through native history. The guarded
      // invoice query owns these filters and does not need a second route render.
      window.history.replaceState(null, "", href)
    } else {
      router.replace(href, { scroll: false })
    }
  }
  return [scope, (next: OpenItemsScope) => replaceScope(next, period), {
    period, setPeriod: (next: OpenItemsActivityPeriod) => replaceScope(scope, next),
  }] as const
}
