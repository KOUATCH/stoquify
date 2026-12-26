import Link from "next/link"

import { dashboardPanelClass } from "@/components/dashboard/primitives"
import { localizePath } from "@/i18n/routing"
import type { DashboardSetupProgress } from "@/services/dashboard/dashboard-read-model.service"
import type { WorkspaceEntry } from "@/services/dashboard/workspace-entry.service"

const setupPaths = {
  modules: "/dashboard/settings/modules",
  locations: "/dashboard/settings/locations",
  team: "/dashboard/settings/users",
  catalog: "/dashboard/inventory/items",
  imports: "/dashboard/settings/data-onboarding",
  terminals: "/dashboard/settings/terminals",
  openingPosition: "/dashboard/accounting/opening-position",
  pos: "/dashboard/pos",
  activity: "/dashboard/pos/activity",
}

const actionClass = "dashboard-button-secondary inline-flex min-h-11 max-w-full items-center rounded-lg px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--dash-brand)]"

export function FirstWorkingWeek({ entry, setup, locale }: {
  entry: WorkspaceEntry
  setup?: DashboardSetupProgress
  locale: "en" | "fr"
}) {
  if (!entry.firstSale) return null

  const fr = locale === "fr"
  const allows = (href: string) => entry.destinations.includes(href)
  if (entry.firstSale === "verified") {
    return <details className={`${dashboardPanelClass} space-y-2 p-4`}>
      <summary className="cursor-pointer rounded-md text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--dash-brand)]">
        {fr ? "Première vente vérifiée" : "First sale verified"}
      </summary>
      <p className="text-sm text-[var(--dash-text-soft)]">
        {entry.saleScope === "workspace"
          ? (fr ? "Une clôture de vente est enregistrée dans cet espace." : "A completed checkout is retained in this workspace.")
          : (fr ? "Votre propre clôture de vente est enregistrée." : "Your own completed checkout is retained.")}
      </p>
      {allows(setupPaths.activity) ? <Link className={actionClass} href={localizePath(setupPaths.activity, locale)}>
        {fr ? "Consulter l’activité de caisse" : "Review POS activity"}
      </Link> : null}
    </details>
  }
  const fromSetup = (key: DashboardSetupProgress["steps"][number]["key"]) => setup?.steps.find((step) => step.key === key)?.status
  const canPrepareWorkspace = [setupPaths.modules, setupPaths.imports, setupPaths.terminals].some(allows)
  const prerequisites = [
    { status: entry.canStartSale ? "complete" : undefined, href: setupPaths.modules, label: fr ? "Vérifier l’activation de la caisse" : "Check POS activation" },
    { status: fromSetup("locations"), href: setupPaths.locations, label: fr ? "Préparer un site de vente" : "Prepare a sales location" },
    { status: fromSetup("inventory_catalog"), href: allows(setupPaths.imports) ? setupPaths.imports : setupPaths.catalog, label: fr ? "Préparer le catalogue d’articles" : "Prepare the item catalog" },
    { status: fromSetup("pos_setup"), href: setupPaths.terminals, label: fr ? "Configurer un terminal" : "Set up a register" },
  ]
  const next = canPrepareWorkspace && setup ? prerequisites.find((step) => step.status !== "complete") : undefined
  const action = next ?? (entry.canStartSale ? {
    href: setupPaths.pos,
    label: fr ? "Ouvrir la caisse" : "Open the register",
  } : null)
  const optional = [
    { href: setupPaths.team, label: fr ? "Vérifier les accès de l’équipe" : "Review team access" },
    { href: setupPaths.openingPosition, label: fr ? "Vérifier la situation d’ouverture" : "Review opening balances" },
  ].filter(({ href }) => canPrepareWorkspace && allows(href) && href !== action?.href)

  return (
    <section aria-labelledby="first-week-title" className={`${dashboardPanelClass} space-y-3 p-4`}>
      <h2 id="first-week-title" className="text-base font-semibold">{fr ? "Première semaine" : "First working week"}</h2>
      <p className="text-sm text-[var(--dash-text-soft)]">
        {entry.firstSale === "unavailable"
          ? (fr ? "La preuve de vente n’est pas disponible dans votre périmètre actuel." : "Sale evidence is unavailable in your current scope.")
          : entry.saleScope === "workspace"
            ? (fr ? "La première vente sera vérifiée dès qu’une clôture de vente sera enregistrée dans cet espace." : "The first sale is verified once a completed checkout is retained in this workspace.")
            : (fr ? "La première vente sera vérifiée dès que votre propre clôture de vente sera enregistrée." : "Your first sale is verified once your own completed checkout is retained.")}
      </p>
      {canPrepareWorkspace && setup ? (
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {prerequisites.map(({ href, label, status }) => (
            <li key={href} className="min-w-0 rounded-lg border border-[var(--dash-border-subtle)] px-3 py-2 text-sm">
              <p>{label}</p>
              <span className="text-xs text-[var(--dash-text-soft)]">{status === "complete"
                ? (fr ? "Signal de configuration disponible" : "Setup confirmed")
                : (fr ? "À vérifier" : "Needs review")}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {action && allows(action.href) ? (
        <Link className={actionClass} href={localizePath(action.href, locale)}>{action.label}</Link>
      ) : (
        <p className="text-sm text-[var(--dash-text-soft)]">
          {fr ? "Demandez au responsable de la configuration de vérifier la prochaine étape." : "Ask your setup owner to confirm the next step."}
        </p>
      )}
      {optional.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {optional.map(({ href, label }) => <Link key={href} className={actionClass} href={localizePath(href, locale)}>{label}</Link>)}
        </div>
      ) : null}
    </section>
  )
}

export function CommandWorkHome({ entry, locale }: { entry: WorkspaceEntry; locale: "en" | "fr" }) {
  if (!entry.workHomePilot) return null
  const fr = locale === "fr"
  const digest = "/dashboard/daily-digest"
  const manager = "/dashboard/manager-action-center"
  const owner = "/dashboard/owner-war-room"
  const links = [
    { route: digest, href: `${digest}?followUpView=mine#work-follow-up`, label: fr ? "Mon travail" : "My work" },
    { route: digest, href: `${digest}?followUpView=waiting#work-follow-up`, label: fr ? "En attente d’une réponse" : "Waiting for a response" },
    { route: manager, href: manager, label: fr ? "Travail de l’équipe" : "Team work" },
    { route: owner, href: owner, label: fr ? "Risques de l’organisation" : "Business exposure" },
  ].filter(({ route }) => entry.destinations.includes(route))
  if (links.length === 0) return null

  return (
    <section aria-labelledby="work-home-title" className={`${dashboardPanelClass} space-y-3 p-4`}>
      <h2 id="work-home-title" className="text-base font-semibold">{fr ? "Travail et suivi" : "Work and follow-up"}</h2>
      <div className="flex flex-wrap gap-2">
        {links.map(({ href, label }) => <Link key={href} className={actionClass} href={localizePath(href, locale)}>{label}</Link>)}
      </div>
    </section>
  )
}
