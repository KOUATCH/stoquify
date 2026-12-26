"use client"

import { useEffect, useState, type FormEvent, type ReactNode } from "react"

import { loadCommercialAgentArchive } from "@/actions/commercial-agents/commercial-agent.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { CommercialAgentArchive, CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"

import { SalesFacts } from "./CommercialAgentHistoryDetails"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { controlClass, Field } from "./commercial-agents-form-controls"

type Query = { page: number; search?: string; agentId?: string; locationId?: string; businessDate?: string; dateTo?: string; status?: string }
type Records = Pick<CommercialAgentArchive, "settlements" | "dispatches">
type Result = { workspace: CommercialAgentWorkspace; query: Query } & (
  { data: CommercialAgentArchive } | { error: "denied" | "failed" | "session" }
)

const secondary = "dashboard-button-secondary min-h-11 h-auto whitespace-normal"

export function CommercialAgentArchiveFilters({ workspace, locale, disabled, children }: {
  workspace: CommercialAgentWorkspace
  locale: keyof typeof commercialAgentsCopy
  disabled: boolean
  children: (records: Records, archived: boolean) => ReactNode
}) {
  const copy = commercialAgentsCopy[locale]
  const fr = locale === "fr"
  const [query, setQuery] = useState<Query>()
  const [response, setResponse] = useState<Result>()
  // A server refresh changes the workspace. Never mix a previous snapshot with the new permissions or agent list.
  const current = response && response.workspace === workspace && response.query === query ? response : null
  const pending = !!query && !current
  const data = current && "data" in current ? current.data : null
  const error = current && "error" in current ? current.error : null

  useEffect(() => {
    if (!query) return
    let active = true
    async function load(request: Query) {
      try {
        const result = await loadCommercialAgentArchive(request)
        if (!active) return
        if (!result.success) {
          setResponse({ workspace, query: request, error: result.status === 401 ? "session" : result.status === 403 ? "denied" : "failed" })
        } else if (!workspace.historyScope || result.data.historyScope !== workspace.historyScope) {
          setResponse({ workspace, query: request, error: "session" })
        } else {
          setResponse({ workspace, query: request, data: result.data })
        }
      } catch {
        if (active) setResponse({ workspace, query: request, error: "failed" })
      }
    }
    void load(query)
    return () => { active = false }
  }, [query, workspace])

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const value = (name: string) => String(values.get(name) ?? "").trim() || undefined
    setQuery({ page: 0, search: value("search"), agentId: value("agentId"), locationId: value("locationId"),
      businessDate: value("businessDate"), dateTo: value("dateTo"), status: value("status") })
  }

  const applied = query && [
    query.search, query.businessDate, query.dateTo,
    query.status && ({ APPROVED: copy.approved, REJECTED: copy.rejected, SUBMITTED: copy.submitted } as Record<string, string>)[query.status],
    workspace.agents.find(agent => agent.id === query.agentId)?.name,
    workspace.locations.find(site => site.id === query.locationId)?.name,
  ].filter(Boolean).join(" · ")

  return (
    <>
      <section className={`${dashboardPanelClass} space-y-3 p-4 md:p-5`} aria-busy={pending}>
        <h2 className="font-semibold">{fr ? "Archives des agents" : "Agent archive"}</h2>
        <form onSubmit={search} onReset={() => { setQuery(undefined); setResponse(undefined) }} className="space-y-3">
          <fieldset disabled={disabled || pending} className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <Field label={fr ? "Référence, reçu, produit, lot ou série" : "Reference, receipt, product, batch or serial"}>
              <Input type="search" name="search" maxLength={100} className={controlClass} />
            </Field>
            <Field label={copy.agent}>
              <select name="agentId" className={controlClass}>
                <option value="">{fr ? "Tous les agents" : "All agents"}</option>
                {workspace.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {agent.code}</option>)}
              </select>
            </Field>
            <Field label={copy.location}>
              <select name="locationId" className={controlClass}>
                <option value="">{fr ? "Tous les sites" : "All locations"}</option>
                {workspace.locations.map(site => <option key={site.id} value={site.id}>{site.name} · {site.code}</option>)}
              </select>
            </Field>
            <Field label={fr ? "Date des archives" : "Archive business date"}>
              <Input type="date" name="businessDate" max={workspace.businessDate} className={controlClass} />
            </Field>
            <Field label={fr ? "Jusqu’au (facultatif)" : "Through date (optional)"}>
              <Input type="date" name="dateTo" max={workspace.businessDate} className={controlClass} />
            </Field>
            {workspace.settlementsVisible && <Field label={fr ? "État du rapprochement" : "Settlement status"}>
              <select name="status" className={controlClass}>
                <option value="">{fr ? "Tous les états" : "All statuses"}</option>
                <option value="SUBMITTED">{copy.submitted}</option>
                <option value="APPROVED">{copy.approved}</option>
                <option value="REJECTED">{copy.rejected}</option>
              </select>
            </Field>}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="dashboard-button-primary min-h-11 h-auto whitespace-normal" disabled={disabled || pending}>
              {fr ? "Rechercher dans les archives" : "Search archive"}
            </Button>
            <Button type="reset" variant="outline" className={secondary} disabled={disabled}>
              {fr ? "Effacer et revenir aux activités récentes" : "Clear and show recent activity"}
            </Button>
          </div>
        </form>
        {pending ? <p role="status">{fr ? "Recherche en cours…" : "Searching the archive…"}</p> : null}
        {error && query ? (
          <div className="space-y-2">
            <p role="alert">{error === "denied" ? copy.permissionDenied : error === "session" ? copy.staleSession :
              fr ? "Impossible de charger les archives." : "The archive could not be loaded."}</p>
            <Button variant="outline" type="button" className={secondary} disabled={disabled} onClick={() => setQuery({ ...query })}>
              {fr ? "Réessayer" : "Try again"}
            </Button>
          </div>
        ) : null}
        {data && query ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 break-words text-sm" role="status">
                {applied || (fr ? "Toutes les archives autorisées" : "All accessible records")} · Page {query.page + 1}
              </p>
              <Button variant="outline" type="button" className={secondary} disabled={disabled || !query.page}
                onClick={() => setQuery({ ...query, page: query.page - 1 })}>{fr ? "Page précédente" : "Previous page"}</Button>
              <Button variant="outline" type="button" className={secondary} disabled={disabled || !data.hasMore}
                onClick={() => setQuery({ ...query, page: query.page + 1 })}>{fr ? "Page suivante" : "Next page"}</Button>
            </div>
            {workspace.settlementsVisible && data.totals.map(totals => (
              <div key={totals.currency} className="space-y-2 border-t border-[var(--dash-border-subtle)] pt-3">
                <h3 className="text-sm font-semibold">
                  {fr ? "Rapprochements approuvés sur toutes les pages" : "Approved settlements across all pages"} · {totals.count} · {totals.currency}
                </h3>
                <SalesFacts totals={totals} locale={locale} />
              </div>
            ))}
            {!data.dispatches.length && !data.settlements.length ?
              <p role="status">{fr ? "Aucun résultat. Modifiez ou effacez les filtres." : "No records match. Change or clear the filters."}</p> : null}
          </>
        ) : null}
      </section>
      {query ? data && (data.dispatches.length > 0 || data.settlements.length > 0) && children(data, true) : children(workspace, false)}
    </>
  )
}
