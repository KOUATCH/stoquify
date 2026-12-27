import { loadCommercialAgentFinanceWorkspace } from "@/actions/commercial-agents/commercial-agent-finance.actions"
import { CommercialAgentFinanceWorkspace } from "@/components/commercial-agents/CommercialAgentFinanceWorkspace"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import { localizePath, pickLocale } from "@/i18n/routing"

export default async function CommercialAgentFinancePage({ params }: { params: Promise<{ locale: string }> }) {
  const locale = pickLocale((await params).locale)
  const result = await loadCommercialAgentFinanceWorkspace(locale)
  if (result.success) return <CommercialAgentFinanceWorkspace workspace={result.data} locale={locale} />
  if (result.status === 401) return <DashboardRouteState embedded kind="stale_session" locale={locale} primaryHref={localizePath("/login", locale)} />
  if (result.status === 403) return <DashboardRouteState embedded kind="permission_denied" locale={locale} primaryHref={localizePath("/dashboard", locale)} />
  return <DashboardRouteState embedded kind="error" locale={locale} primaryHref={localizePath("/dashboard/commercial-agents/finance", locale)} />
}
