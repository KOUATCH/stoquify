import { loadCommercialAgentWorkspace } from "@/actions/commercial-agents/commercial-agent.actions"
import { CommercialAgentsWorkspace } from "@/components/commercial-agents/CommercialAgentsWorkspace"
import { commercialAgentsCopy } from "@/components/commercial-agents/commercial-agents-copy"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { localizePath, pickLocale } from "@/i18n/routing"

export default async function CommercialAgentsPage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = pickLocale((await params).locale)
  const copy = commercialAgentsCopy[locale]
  const result = await loadCommercialAgentWorkspace()
  if (result.success) return <CommercialAgentsWorkspace workspace={result.data} locale={locale} />

  if (result.status === 401) {
    return <DashboardRouteState embedded kind="stale_session" locale={locale} message={copy.staleSession} primaryHref={localizePath("/login", locale)} />
  }
  if (result.status === 403) {
    return <DashboardRouteState embedded kind="permission_denied" locale={locale} message={copy.permissionDenied} primaryHref={localizePath("/dashboard", locale)} />
  }
  return (
    <DashboardRouteState
      embedded
      kind="error"
      locale={locale}
      title={copy.unavailable}
      message={copy.unavailableHelp}
      primaryLabel={copy.refresh}
      primaryHref={localizePath("/dashboard/commercial-agents", locale)}
    />
  )
}
