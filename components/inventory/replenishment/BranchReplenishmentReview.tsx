import { Link } from "@/i18n/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { BranchReplenishmentResult } from "@/services/inventory/branch-replenishment.contracts"
import { branchReplenishmentCopy } from "./BranchReplenishmentCopy"
import { BranchReplenishmentGroupConfirmation } from "./BranchReplenishmentGroupConfirmation"

const workbenchPath = "/dashboard/inventory/replenishment"
const compact = "text-sm text-[var(--dash-text-soft)]"

export function BranchReplenishmentReview({ result, locale, search = "", itemIds, after }: {
  result: BranchReplenishmentResult; locale: "en" | "fr"; search?: string; itemIds?: string[]; after?: string
}) {
  const copy = branchReplenishmentCopy(locale)
  const quantityFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 })
  const priceFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: result.timeZone })
  const quantity = (value: number | null | undefined) => value == null ? copy.unavailable : quantityFormat.format(value)
  const date = (value: string | null) => value ? value.slice(0, 10) : copy.notRecorded
  const price = (value: string | null) => value == null ? copy.notRecorded : `${priceFormat.format(Number(value))} ${result.currency}`
  const pager = (next?: string) => {
    const params = new URLSearchParams()
    if (result.destination) params.set("location", result.destination.id)
    if (search) params.set("q", search)
    params.set("cutoff", result.cutoff)
    if (next) params.set("after", next)
    return `${workbenchPath}?${params}`
  }

  return <main className="min-w-0 space-y-6 text-[var(--dash-text)]">
    <header className="space-y-2">
      <Link href="/dashboard/inventory/items" className="text-sm underline">{copy.back}</Link>
      <h1 className="text-2xl font-semibold">{copy.title}</h1>
      <p className={compact}>{copy.intro}</p>
    </header>
    {!!result.locations.length && <form method="get" action={`/${locale}${workbenchPath}`} className="flex flex-wrap items-end gap-3 rounded-lg border border-[var(--dash-border)] p-4">
      <div className="w-full min-w-0 sm:w-auto">
        <Label htmlFor="replenishment-branch">{copy.branch}</Label>
        <select id="replenishment-branch" className="dashboard-select w-full" name="location" defaultValue={result.destination?.id ?? ""} required>
          <option value="">{copy.choose}</option>
          {result.locations.map(location => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select>
      </div>
      <div>
        <Label htmlFor="replenishment-cutoff">{copy.cutoff}</Label>
        <Input id="replenishment-cutoff" className="dashboard-control" type="date" name="cutoff" min={result.businessDay} defaultValue={result.cutoff} />
      </div>
      {itemIds?.length ? itemIds.map(id => <input key={id} type="hidden" name="item" value={id} />) : <div className="w-full min-w-0 sm:flex-1">
        <Label htmlFor="replenishment-search">{copy.search}</Label>
        <Input id="replenishment-search" className="dashboard-control" type="search" name="q" defaultValue={search} maxLength={120} />
      </div>}
      <Button type="submit" className="dashboard-button-primary">{copy.review}</Button>
      {result.locationsLimited && <p className={`w-full ${compact}`}>{copy.allBranches}</p>}
    </form>}
    {!result.destination && <p role="status">{result.locations.length ? copy.chooseBranch : copy.noBranches}</p>}
    {result.destination && <>
      <section className="space-y-3" aria-label={copy.rows}>
        <h2 className="text-lg font-semibold">{result.destination.name}</h2>
        <p className={compact}>{copy.checked} <time dateTime={result.asOf}>{time.format(new Date(result.asOf))}</time> · {copy.rows} {result.rows.length}</p>
        {!!result.rows.length && <dl className="flex flex-wrap gap-3">
          {Object.entries(result.counts).map(([state, count]) => <div className="rounded-lg border border-[var(--dash-border)] px-3 py-2" key={state}>
            <dt className={compact}>{copy.states[state as keyof typeof copy.states]}</dt><dd className="tabular-nums">{count}</dd>
          </div>)}
        </dl>}
        {!result.rows.length && <p role="status">{copy.noProducts}</p>}
        {!!result.rows.length && <div className="dashboard-table-shell overflow-x-auto rounded-lg border border-[var(--dash-border)]" role="region" aria-label={copy.rows} tabIndex={0}>
          <table className="w-full min-w-[58rem] text-left text-sm">
            <thead>
              <tr className="border-b border-[var(--dash-border)]">
                {[copy.product, copy.available, copy.threshold, copy.purchasing, copy.transfer, copy.projected, copy.shortage, copy.evidence].map(label =>
                  <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>)}
              </tr>
            </thead>
            <tbody>{result.rows.map(row => <tr key={row.id} className="border-b border-[var(--dash-border)] last:border-0">
              <th scope="row" className="px-3 py-3 align-top font-medium">
                {locale === "fr" ? row.nameFr || row.nameEn : row.nameEn}
                <p className={compact}>{row.sku} · {row.unit ?? copy.notRecorded}</p>
              </th>
              {[row.review.available, row.review.policy?.threshold, row.review.purchaseDue, row.review.transferInTransit, row.review.projectedAvailable, row.review.shortfall].map((value, index) =>
                <td key={index} className="px-3 py-3 align-top tabular-nums">{quantity(value)}</td>)}
              <td className="min-w-56 space-y-2 px-3 py-3 align-top">
                <p className="font-medium">{copy.states[row.review.state]}</p>
                {!!row.exceptions.length && <ul className={`space-y-1 ${compact}`}>{row.exceptions.map(exception => <li key={exception}>{copy.exceptions[exception]}</li>)}</ul>}
                <details>
                  <summary className="cursor-pointer underline">{copy.evidence}</summary>
                  <dl className={`my-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 ${compact}`}>
                    {([
                      [copy.reserved, row.review.reserved], [copy.overdue, row.overdue], [copy.late, row.supplyAfterCutoff],
                      [copy.held, row.review.held], [copy.rejected, row.review.rejected], [copy.unassigned, row.review.unassignedPurchase],
                      [copy.uncertain, row.review.transferUncertain],
                    ] as const).map(([label, value]) => <div key={label} className="contents"><dt>{label}</dt><dd className="tabular-nums">{quantity(value)}</dd></div>)}
                  </dl>
                  {row.supplier && <p className={compact}>{row.supplier.name} · {copy.price} {price(row.supplier.unitCost)} · {copy.priceDate} {date(row.supplier.lastPurchaseDate)}</p>}
                  {!!row.donors.length && <ul className={`my-2 space-y-1 ${compact}`}>{row.donors.map(donor => <li key={donor.id}>{donor.name} · {copy.donor} {quantity(donor.headroom)} · {copy.floor} {quantity(donor.floor)} · {copy.pending} {quantity(donor.pending)}</li>)}</ul>}
                  {row.proposal && <p className="my-2">{copy.proposed} {quantity(row.proposal.quantity)} · {copy.remaining} {quantity(row.proposal.remaining)}</p>}
                  <Link href={`/dashboard/inventory/items/${encodeURIComponent(row.id)}`} className="underline">{copy.native}</Link>
                </details>
              </td>
            </tr>)}</tbody>
          </table>
        </div>}
        {(after || result.next) && <nav className="flex flex-wrap gap-3" aria-label={copy.rows}>
          {after && <Link href={pager()} className="underline">{copy.first}</Link>}
          {result.next && <Link href={pager(result.next)} className="underline">{copy.next}</Link>}
        </nav>}
      </section>
      {!!result.rows.length && <section className="space-y-3" aria-labelledby="replenishment-groups">
        <h2 id="replenishment-groups" className="text-lg font-semibold">{copy.groups}</h2>
        {!result.groups.length && <p>{copy.noGroups}</p>}
        {result.groups.map(group => <article className="space-y-2 rounded-lg border border-[var(--dash-border)] p-4" key={group.key}>
          <h3 className="font-medium">{group.kind === "PURCHASE_ORDER" ? copy.purchaseGroup : copy.transferGroup} · {group.sourceName} · {group.date}</h3>
          {group.estimatedSubtotal !== null && <p className={compact}>{copy.subtotal} {price(group.estimatedSubtotal)}</p>}
          <ul className="space-y-1 text-sm">{group.lines.map(line => <li key={line.itemId}>{line.sku} · {quantity(line.quantity)} {line.unit ?? copy.notRecorded} · {copy.remaining} {quantity(line.remaining)}</li>)}</ul>
        </article>)}
      </section>}
      {result.draftConfirmation && <BranchReplenishmentGroupConfirmation
        key={JSON.stringify([result.draftConfirmation.organizationId, result.draftConfirmation.actorId, result.destination.id])}
        confirmation={result.draftConfirmation} groups={result.groups} rows={result.rows} locationId={result.destination.id}
        currency={result.currency} cutoff={result.cutoff} businessDay={result.businessDay} locale={locale}
      />}
    </>}
  </main>
}
