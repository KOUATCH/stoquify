"use client"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { previewCollectionsBatchEligibilityAction, readCollectionsBatchOptionsAction } from "@/actions/finance/collections-batch-preview.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

type Options = Extract<Awaited<ReturnType<typeof readCollectionsBatchOptionsAction>>, { success: true }>["data"]
type Sites = Extract<Options, { kind: "sites" }>
type CustomerOptions = Extract<Options, { kind: "customers" }>
type Customer = CustomerOptions["customers"][number]
type Preview = Extract<Awaited<ReturnType<typeof previewCollectionsBatchEligibilityAction>>, { success: true }>["data"]

const copy = {
  en: {
    title: "Collections batch review",
    introduction: "Check overdue balances, disputes and promises before preparing reminders. Sending stays on hold until consent can be verified.",
    site: "Site", chooseSite: "Choose a site", currency: "Currency code", siteLimit: "The first 100 active sites are shown.",
    noSites: "There are no active sites to review.", customerSearch: "Customer name or code", search: "Find customers", searching: "Finding customers…",
    customerLimit: "Showing up to 30 customers. Narrow the search to find others.", noCustomers: "No customers assigned exclusively to this site match your search.",
    pick: "Customers to review", selected: "Selected customers", max: "Select up to 25 customers.", remove: "Remove", review: "Check eligibility", reviewing: "Checking eligibility…",
    result: "Review results", businessDate: "Business date", checked: "Last checked", overdue: "Overdue amount", invoices: "Overdue invoices",
    customer: "Customer", holds: "Holds", consent: "Consent unverified", unavailable: "Unavailable",
    failedSearch: "Customer options could not be loaded. Check access and try again.", failedReview: "Eligibility could not be checked. Check access and try again.",
    reasons: { BALANCE_UNVERIFIED: "Balance could not be verified", STATEMENT_SCOPE_UNVERIFIED: "Statement scope could not be verified", NO_OVERDUE_BALANCE: "No overdue balance", RESPONSE_UNVERIFIED: "Statement response could not be verified", ACTIVE_DISPUTE: "Active dispute", ACTIVE_PROMISE: "Active promise to pay" },
  },
  fr: {
    title: "Revue groupée des relances",
    introduction: "Vérifiez les soldes échus, les litiges et les promesses avant de préparer des relances. L’envoi reste suspendu tant que le consentement reste à vérifier.",
    site: "Site", chooseSite: "Choisir un site", currency: "Code devise", siteLimit: "Les 100 premiers sites actifs sont affichés.",
    noSites: "Aucun site actif à examiner.", customerSearch: "Nom ou code client", search: "Rechercher des clients", searching: "Recherche de clients…",
    customerLimit: "Jusqu’à 30 clients sont affichés. Affinez la recherche pour trouver les autres.", noCustomers: "Aucun client rattaché uniquement à ce site ne correspond à la recherche.",
    pick: "Clients à examiner", selected: "Clients sélectionnés", max: "Sélectionnez jusqu’à 25 clients.", remove: "Retirer", review: "Vérifier l’admissibilité", reviewing: "Vérification en cours…",
    result: "Résultats de la revue", businessDate: "Date d’activité", checked: "Dernière vérification", overdue: "Montant échu", invoices: "Factures échues",
    customer: "Client", holds: "Motifs de blocage", consent: "Consentement à vérifier", unavailable: "Indisponible",
    failedSearch: "Impossible de charger les clients. Vérifiez votre accès, puis réessayez.", failedReview: "Impossible de vérifier l’admissibilité. Vérifiez votre accès, puis réessayez.",
    reasons: { BALANCE_UNVERIFIED: "Solde impossible à vérifier", STATEMENT_SCOPE_UNVERIFIED: "Périmètre du relevé impossible à vérifier", NO_OVERDUE_BALANCE: "Aucun solde échu", RESPONSE_UNVERIFIED: "Réponse au relevé impossible à vérifier", ACTIVE_DISPUTE: "Litige actif", ACTIVE_PROMISE: "Promesse de paiement active" },
  },
} as const

const selectClass = "min-h-11 w-full rounded-md border border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] px-3 text-sm text-[var(--dash-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--dash-brand)]"
const cellClass = "px-3 py-2 text-left align-top"

export function CollectionsBatchReview({ locale, options }: { locale: "en" | "fr"; options: Sites }) {
  const t = copy[locale]
  const [locationId, setLocationId] = useState("")
  const [currency, setCurrency] = useState(options.currency)
  const [search, setSearch] = useState("")
  const [customerOptions, setCustomerOptions] = useState<CustomerOptions | null>(null)
  const [selected, setSelected] = useState<Customer[]>([])
  const [preview, setPreview] = useState<Preview | null>(null)
  const [pending, setPending] = useState<"search" | "review" | null>(null)
  const [error, setError] = useState("")
  const generation = useRef(0)

  useEffect(() => () => { generation.current += 1 }, [])

  function clearReview() {
    generation.current += 1
    setPreview(null)
    setError("")
    setPending(null)
  }

  function changeSite(value: string) {
    clearReview()
    setLocationId(value)
    setSelected([])
    setCustomerOptions(null)
    setSearch("")
  }

  function toggleCustomer(customer: Customer) {
    clearReview()
    setSelected(current => current.some(item => item.id === customer.id)
      ? current.filter(item => item.id !== customer.id)
      : current.length < 25 ? [...current, customer] : current)
  }

  async function findCustomers(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!locationId || pending) return
    const request = ++generation.current
    setCustomerOptions(null)
    setError("")
    setPending("search")
    try {
      const response = await readCollectionsBatchOptionsAction({ locationId, search })
      if (generation.current !== request) return
      if (response.success && response.data.kind === "customers" && response.data.locationId === locationId
        && response.data.organizationId === options.organizationId && response.data.actorId === options.actorId) setCustomerOptions(response.data)
      else {
        setError(t.failedSearch)
        setSelected([])
        setPreview(null)
      }
    } catch {
      if (generation.current === request) {
        setError(t.failedSearch)
        setSelected([])
        setPreview(null)
      }
    } finally {
      if (generation.current === request) setPending(null)
    }
  }

  const canReview = Boolean(locationId && /^[A-Z]{3}$/.test(currency) && selected.length && !pending)

  async function runReview() {
    if (!canReview) return
    const request = ++generation.current
    setPreview(null)
    setError("")
    setPending("review")
    try {
      const response = await previewCollectionsBatchEligibilityAction({ locationId, currency, customerIds: selected.map(item => item.id) })
      if (generation.current !== request) return
      if (response.success && response.data.organizationId === options.organizationId && response.data.actorId === options.actorId
        && response.data.locationId === locationId && response.data.currency === currency) {
        setPreview(response.data)
      } else {
        setError(t.failedReview)
        setSelected([])
        setCustomerOptions(null)
      }
    } catch {
      if (generation.current === request) {
        setError(t.failedReview)
        setSelected([])
        setCustomerOptions(null)
      }
    } finally {
      if (generation.current === request) setPending(null)
    }
  }

  return (
    <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden text-[var(--dash-text)]">
      <div className="dashboard-landing-content mx-auto grid max-w-6xl gap-4 px-4 py-6 md:px-6">
        <header className="grid gap-2">
          <h1 className="text-2xl font-semibold">{t.title}</h1>
          <p className="text-sm text-[var(--dash-text-soft)]">{t.introduction}</p>
        </header>
        {options.sites.length === 0 ? <p role="status">{t.noSites}</p> : (
          <section aria-label={t.pick} className="dashboard-glass-panel grid gap-4 rounded-lg p-4">
            <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(7rem,1fr)]">
              <label className="grid gap-1 text-sm font-medium">
                {t.site}
                <select className={selectClass} value={locationId} onChange={event => changeSite(event.target.value)}>
                  <option value="">{t.chooseSite}</option>
                  {options.sites.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}
                </select>
              </label>
              <label className="grid gap-1 text-sm font-medium">
                {t.currency}
                <Input className="min-h-11 uppercase" value={currency} maxLength={3} autoComplete="off" onChange={event => {
                  clearReview()
                  setCurrency(event.target.value.toUpperCase())
                }} />
              </label>
            </div>
            {options.truncated && <p className="text-sm text-[var(--dash-text-soft)]">{t.siteLimit}</p>}
            <form className="flex flex-wrap items-end gap-2" onSubmit={findCustomers}>
              <label className="grid min-w-0 flex-1 gap-1 text-sm font-medium">
                {t.customerSearch}
                <Input className="min-h-11" value={search} maxLength={80} disabled={!locationId || pending === "search"} onChange={event => setSearch(event.target.value)} />
              </label>
              <Button className="min-h-11" type="submit" variant="outline" disabled={!locationId || Boolean(pending)}>{pending === "search" ? t.searching : t.search}</Button>
            </form>
            {customerOptions && (customerOptions.customers.length ? (
              <fieldset className="grid gap-1">
                <legend className="text-sm font-semibold">{t.pick}</legend>
                {customerOptions.truncated && <p className="text-sm text-[var(--dash-text-soft)]">{t.customerLimit}</p>}
                {customerOptions.customers.map(customer => {
                  const checked = selected.some(item => item.id === customer.id)
                  return (
                    <label key={customer.id} className="flex min-h-11 items-center gap-2 rounded-md px-2 text-sm focus-within:ring-2 focus-within:ring-[var(--dash-brand)]">
                      <input type="checkbox" className="h-4 w-4" checked={checked} disabled={!checked && selected.length >= 25} onChange={() => toggleCustomer(customer)} />
                      <span className="break-words">{customer.name}{customer.code ? ` (${customer.code})` : ""}</span>
                    </label>
                  )
                })}
              </fieldset>
            ) : <p role="status" className="text-sm text-[var(--dash-text-soft)]">{t.noCustomers}</p>)}
            <div className="grid gap-2">
              <p className="text-sm font-medium" aria-live="polite">{t.selected} ({selected.length}/25)</p>
              {selected.length === 25 && <p className="text-sm text-[var(--dash-text-soft)]">{t.max}</p>}
              {selected.length > 0 && (
                <ul className="flex flex-wrap gap-2">
                  {selected.map(customer => <li key={customer.id}><Button type="button" className="min-h-11 max-w-full whitespace-normal" variant="outline" onClick={() => toggleCustomer(customer)}>{t.remove} {customer.name}{customer.code ? ` (${customer.code})` : ""}</Button></li>)}
                </ul>
              )}
            </div>
            <div><Button type="button" className="min-h-11" disabled={!canReview} onClick={runReview}>{pending === "review" ? t.reviewing : t.review}</Button></div>
            {error && <p role="alert" className="text-sm text-[var(--dash-danger)]">{error}</p>}
          </section>
        )}
        {preview && (
          <section className="dashboard-glass-panel grid gap-3 rounded-lg p-4" aria-labelledby="collections-review-result">
            <h2 id="collections-review-result" className="text-lg font-semibold" aria-live="polite">{t.result}</h2>
            <p className="text-sm text-[var(--dash-text-soft)]">{t.businessDate} {preview.businessDate} · {t.checked} {new Date(preview.checkedAt).toLocaleString(locale)}</p>
            <div className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--dash-brand)]" role="region" aria-label={t.result} tabIndex={0}>
              <table className="w-full min-w-[34rem] text-sm">
                <thead className="text-[var(--dash-text-soft)]"><tr>{[t.customer, t.overdue, t.invoices, t.holds].map(title => <th key={title} scope="col" className={cellClass}>{title}</th>)}</tr></thead>
                <tbody>
                  {preview.candidates.map(candidate => (
                    <tr key={candidate.customerId} className="border-t border-[var(--dash-border-subtle)]">
                      <th scope="row" className={cellClass}>{selected.find(customer => customer.id === candidate.customerId)?.name ?? t.unavailable}</th>
                      <td className={`${cellClass} tabular-nums`}>{candidate.overdue ? `${candidate.overdue.amount} ${preview.currency}` : t.unavailable}</td>
                      <td className={`${cellClass} tabular-nums`}>{candidate.overdue?.invoiceCount ?? t.unavailable}</td>
                      <td className={cellClass}><ul className="grid gap-1"><li>{t.consent}</li>{candidate.holds.map(reason => <li key={reason}>{t.reasons[reason]}</li>)}</ul></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
