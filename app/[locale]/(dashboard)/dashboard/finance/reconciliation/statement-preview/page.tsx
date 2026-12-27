import { NativeBankStatementPreview } from "@/components/finance/NativeBankStatementPreview"
import { Link } from "@/i18n/navigation"
import { routeByKey, withFinanceSurfaceAccess } from "../../finance-route-access"

export default async function NativeStatementPreviewPage({ params }: { params: Promise<{ locale: string }> }) {
  const reconciliation = routeByKey("finance-reconciliation")
  if (!reconciliation?.module) throw new Error("Missing reconciliation route definition")
  const route = "/dashboard/finance/reconciliation/statement-preview"
  const surface = { ...reconciliation, route, resource: "NativeBankStatementPreview", module: { ...reconciliation.module, surface: route } }

  return withFinanceSurfaceAccess({ params, surface, onAllowed: (_context, locale) => (
    <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
      <div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-5xl space-y-4 px-4 py-6 sm:px-6">
        <Link href="/dashboard/finance/reconciliation" className="inline-flex min-h-11 items-center text-sm text-[var(--dash-text)] underline">
          {locale === "fr" ? "Retour au rapprochement" : "Back to reconciliation"}
        </Link>
        <NativeBankStatementPreview locale={locale} />
      </div>
    </div>
  ) })
}
