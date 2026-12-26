"use client"

import { useState, type FormEvent } from "react"
import { approveCommercialAgentCarryover, loadCommercialAgentRegister, registerCommercialAgentRecall } from "@/actions/commercial-agents/commercial-agent.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { AgentDay, CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { actionFeedback, controlClass, decimalUnits, Field, moneyText, SaveControls, useRecordSubmission } from "./commercial-agents-form-controls"
import { decimalText } from "./commercial-agent-settlement-draft"

const copy = {
  en: {
    title: "Daily custody register", date: "Business date", show: "View day", today: "Today", empty: "No stock in custody on this day.",
    intro: "Closing custody includes pending submissions and corrections. Goods already received at the sales point are shown separately within those holds. Missing units and quality holds stay under review.",
    status: { ACCOUNTED: "All units classified", PENDING: "Awaiting review", OPEN: "Open", OVERDUE: "Overdue", CARRIED: "Overnight custody approved" },
    reclassified: "Previously missing units reclassified as sales, returns or quarantine appear separately from new dispatches. Closing equals opening plus dispatched and reclassified units, less sales, restocks, quarantined units and reported shortages.",
    labels: { opening: "Opening", authorized: "Of which carried", issued: "Dispatched", entrusted: "Entrusted", fromMissing: "Reclassified from missing", sold: "Sold",
      restocked: "Restocked", damaged: "Damaged", expired: "Expired", quality: "Quality rejected", missing: "Missing", closing: "Closing",
      pending: "Reserved", received: "Received on hold", unreported: "Outside submissions" },
    overview: "Day overview", scope: "Authorized sites only. The archive filters below do not change these figures.", sites: "Dispatch sites",
    dispatched: "Agents dispatched", returned: "Agents reporting", outstanding: "Agents with unsettled stock", overdue: "Overdue",
    pendingCount: "Pending settlements", corrections: "Corrections needed", unresolved: "Open exceptions", carried: "Approved carryovers",
    products: "Product totals", estimate: "Dispatch estimate", estimateHelp: "Estimates use the issue price. Older slips without a currency use the current organization currency.",
    money: "Approved settlements only", noMoney: "No approved settlements.", partial: "Some totals are unavailable.",
    age: "Age in days", supervisor: "Current supervisor", noReport: "No report this day", unitPrice: "Issue price",
    recall: "Record batch recall", recallRef: "Recall reference", recallReason: "Reason for recall",
    recallAction: "Place batch on hold", recallSaved: "Batch hold recorded.",
    recallHelp: "This hold blocks agent dispatch, sale, restocking and overnight carry for this product and batch across the organization. Manage ordinary POS sales and warehouse recalls separately.",
    reason: "Custody confirmation and reason", approve: "Approve overnight custody", saved: "Overnight balance recorded.",
    help: "Confirm each closing quantity with the agent. Approval locks this agent’s day and keeps the same stock in custody until tomorrow.",
    denied: "An independent reviewer must confirm the balance. Return recalled units and goods expiring before tomorrow.",
    error: "Could not load this date. Check your access and retry.",
  },
  fr: {
    title: "Registre journalier des stocks confiés", date: "Date d’activité", show: "Afficher", today: "Aujourd’hui", empty: "Aucun stock confié ce jour.",
    intro: "Le solde final inclut les saisies en attente et à corriger. Les retours déjà reçus au point de vente figurent séparément parmi ces réservations. Les manquants et les rejets qualité restent à examiner.",
    status: { ACCOUNTED: "Toutes les unités classées", PENDING: "À examiner", OPEN: "En cours", OVERDUE: "En retard", CARRIED: "Report approuvé" },
    reclassified: "Les manquants reclassés en ventes, retours ou mises en quarantaine figurent à part des expéditions. Pour obtenir le solde final, ajoutez au solde initial les expéditions et les unités reclassées, puis déduisez les ventes, remises en stock, quarantaines et manquants déclarés.",
    labels: { opening: "Solde initial", authorized: "Dont reporté", issued: "Expédié", entrusted: "Confié", fromMissing: "Manquants reclassés", sold: "Vendu",
      restocked: "Remis en stock", damaged: "Endommagé", expired: "Périmé", quality: "Rejet qualité", missing: "Manquant", closing: "Solde final",
      pending: "Réservé", received: "Reçu en attente", unreported: "Hors saisies" },
    overview: "Vue du jour", scope: "Sites autorisés uniquement. Les filtres des archives ne modifient pas ces chiffres.", sites: "Sites de départ",
    dispatched: "Agents approvisionnés", returned: "Agents ayant fait un retour", outstanding: "Agents avec solde à rapprocher", overdue: "En retard",
    pendingCount: "Rapprochements en attente", corrections: "Corrections requises", unresolved: "Exceptions ouvertes", carried: "Reports approuvés",
    products: "Totaux par produit", estimate: "Valeur estimée des sorties", estimateHelp: "Estimations au prix de sortie. Les anciens bons sans devise utilisent la devise actuelle de l’organisation.",
    money: "Rapprochements approuvés uniquement", noMoney: "Aucun rapprochement approuvé.", partial: "Certains totaux sont indisponibles.",
    age: "Ancienneté en jours", supervisor: "Responsable actuel", noReport: "Aucune déclaration ce jour", unitPrice: "Prix de sortie",
    recall: "Enregistrer un rappel de lot", recallRef: "Référence du rappel", recallReason: "Motif du rappel",
    recallAction: "Bloquer le lot", recallSaved: "Blocage du lot enregistré.",
    recallHelp: "Le blocage s’applique aux sorties, ventes, remises en stock et reports des agents de toute l’organisation pour ce produit et ce lot. Gérez séparément les ventes en caisse et les rappels d’entrepôt.",
    reason: "Confirmation de garde et motif", approve: "Approuver le report", saved: "Report enregistré.",
    help: "Confirmez chaque solde avec l’agent. L’approbation clôt sa journée et maintient le stock sous sa garde jusqu’à demain.",
    denied: "Une personne indépendante doit confirmer le solde. Retournez les lots rappelés et les produits qui expirent avant demain.",
    error: "Impossible de charger cette date. Vérifiez vos droits et réessayez.",
  },
}

type Props = { workspace: CommercialAgentWorkspace; locale: "en" | "fr"; refresh: () => void; refreshing: boolean }
const muted = "text-sm text-[var(--dash-text-soft)]"
type Line = AgentDay["lines"][number]
type Locale = Props["locale"]
const quantityKeys = Object.keys(copy.en.labels) as (keyof typeof copy.en.labels)[]
const batchKey = (line: Line) => JSON.stringify([line.itemId, line.batchNumber])

function Figures({ values }: { values: [string, string | number | undefined][] }) {
  return (
    <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4 xl:grid-cols-8">
      {values.map(([label, value]) => (
        <div className="min-w-0" key={label}>
          <dt className={muted}>{label}</dt>
          <dd className="break-words font-medium tabular-nums">{value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  )
}

// A server-side aggregate can exceed the maximum size of a single receipt.
function cents(value: string) {
  const [whole, fraction = ""] = value.split(".")
  return BigInt(whole + fraction.padEnd(2, "0"))
}

function Cash({ rows, locale }: { rows: AgentDay[]; locale: Locale }) {
  const t = copy[locale]
  const c = commercialAgentsCopy[locale]
  if (rows.some(day => !day.cash)) return <p className={muted}>{t.partial}</p>
  const sums = new Map<string, { reported: bigint; declared: bigint; counted: bigint }>()
  for (const day of rows) {
    for (const cash of day.cash ?? []) {
      const sum = sums.get(cash.currency) ?? { reported: BigInt(0), declared: BigInt(0), counted: BigInt(0) }
      sum.reported += cents(cash.reported)
      sum.declared += cents(cash.declared)
      sum.counted += cents(cash.counted)
      sums.set(cash.currency, sum)
    }
  }
  if (!sums.size) return <p className={muted}>{t.noMoney}</p>
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{t.money}</p>
      {[...sums].map(([currency, { reported, declared, counted }]) => {
        const show = (amount: bigint) => moneyText(amount, currency, locale)
        return <Figures key={currency} values={[
          [c.recordedSales, show(reported)], [c.declared, show(declared)], [c.count, show(counted)],
          [c.declaredAgainstSales, show(declared - reported)], [c.countedAgainstDeclared, show(counted - declared)],
          [c.countedAgainstSales, show(counted - reported)],
        ]} />
      })}
    </div>
  )
}

function Overview({ rows, sites, currency, locale }: {
  rows: AgentDay[]; sites: Map<string, string>; currency: string; locale: Locale
}) {
  const t = copy[locale]
  const c = commercialAgentsCopy[locale]
  const siteNames = new Set<string>()
  const products = new Map<string, { name: string; amounts: bigint[]; estimate: bigint; currency: string }>()
  for (const day of rows) {
    for (const line of day.lines) {
      siteNames.add(sites.get(line.sourceLocationId) ?? c.noValue)
      const key = JSON.stringify([line.itemId, line.sku, line.unitLabel, line.currency ?? currency])
      const product = products.get(key) ?? {
        currency: line.currency ?? currency,
        name: [line.itemName, line.sku, line.unitLabel || c.baseUnit].join(" · "),
        amounts: quantityKeys.map(() => BigInt(0)), estimate: BigInt(0),
      }
      quantityKeys.forEach((field, index) => { product.amounts[index] += decimalUnits(line[field] ?? "0", 3) })
      product.estimate += (decimalUnits(line.issued, 3) * cents(line.unitPrice) + BigInt(500)) / BigInt(1000)
      products.set(key, product)
    }
  }
  const count = (key: "unresolved" | "corrections" | "pendingCount") =>
    rows.every(day => day[key] != null) ? rows.reduce((sum, day) => sum + (day[key] ?? 0), 0) : undefined
  return (
    <section aria-label={t.overview} className="space-y-3 rounded-lg border border-[var(--dash-border-subtle)] p-3">
      <h3 className="font-semibold">{t.overview}</h3>
      <p className={`break-words ${muted}`}>{t.scope} {t.sites} · {[...siteNames].join(", ")}</p>
      <Figures values={[
        [t.dispatched, rows.filter(day => day.lines.some(line => decimalUnits(line.issued, 3) > BigInt(0))).length],
        [t.returned, rows.every(day => day.returned !== undefined) ? rows.filter(day => day.returned).length : undefined],
        [t.outstanding, rows.filter(day => day.lines.some(line => decimalUnits(line.closing, 3) > BigInt(0))).length],
        [t.overdue, rows.filter(day => day.status === "OVERDUE").length], [t.pendingCount, count("pendingCount")],
        [t.corrections, count("corrections")], [t.unresolved, count("unresolved")], [t.carried, rows.filter(day => day.status === "CARRIED").length],
      ]} />
      <Cash rows={rows} locale={locale} />
      {rows.some(day => day.lines.some(line => decimalUnits(line.fromMissing ?? "0", 3) > BigInt(0))) &&
        <p className={muted}>{t.reclassified}</p>}
      <details className="space-y-2">
        <summary className="min-h-10 cursor-pointer py-2 text-sm font-medium focus-visible:outline">{t.products}</summary>
        <p className={muted}>{t.estimateHelp}</p>
        {[...products].map(([key, product]) => (
          <div key={key} className="space-y-2 border-t border-[var(--dash-border-subtle)] pt-2">
            <h4 className="break-words text-sm font-medium">{product.name}</h4>
            <Figures values={[
              ...quantityKeys.map((field, index): [string, string] => [t.labels[field], decimalText(product.amounts[index], 3)]),
              [t.estimate, moneyText(product.estimate, product.currency, locale)],
            ]} />
          </div>
        ))}
      </details>
    </section>
  )
}

function RecallForm({ line, locale, refreshing, onSaved }: { line: Line; locale: Locale; refreshing: boolean; onSaved: () => void }) {
  const t = copy[locale]
  const request = useRecordSubmission(async (input: { dispatchLineId: string; reference: string; reason: string }) =>
    actionFeedback(await registerCommercialAgentRecall(input)), onSaved)
  return (
    <details>
      <summary className="min-h-10 cursor-pointer py-2 font-medium focus-visible:outline">{t.recall}</summary>
      <form className="space-y-3" onChange={request.clearFeedback} onSubmit={event => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        void request.submit({ dispatchLineId: line.dispatchLineId, reference: String(data.get("reference")).trim(), reason: String(data.get("reason")).trim() })
      }}>
        <p className={muted}>{t.recallHelp}</p>
        <fieldset disabled={refreshing || request.locked} className="grid min-w-0 gap-3 md:grid-cols-2">
          <Field label={t.recallRef}><Input required className={controlClass} maxLength={100} name="reference" /></Field>
          <Field label={t.recallReason}><Input required className={controlClass} maxLength={1000} name="reason" /></Field>
        </fieldset>
        <SaveControls copy={commercialAgentsCopy[locale]} {...request} label={t.recallAction} saved={t.recallSaved} disabled={refreshing} />
      </form>
    </details>
  )
}

export function AgentDailyRegister(props: Props) {
  const { workspace } = props
  if (!workspace.capabilities.register) return null
  return <Register key={workspace.historyScope + workspace.businessDate} {...props} />
}

function Register({ workspace, locale, refresh, refreshing }: Props) {
  const t = copy[locale]
  const [date, setDate] = useState(workspace.businessDate)
  const [history, setHistory] = useState<{ date: string; rows: AgentDay[] }>()
  const [state, setState] = useState<"loading" | "error" | "ready">("ready")
  const [confirmedHolds, setConfirmedHolds] = useState<Set<string>>(new Set())
  const recalled = (line: Line) => line.recalled || confirmedHolds.has(batchKey(line))
  const c = commercialAgentsCopy[locale]
  const rows = history?.rows ?? workspace.register ?? []
  const sites = new Map(workspace.locations.map(site => [site.id, site.name]))
  const agents = new Map(workspace.agents.map(agent => [agent.id, agent]))
  async function load(event: FormEvent) {
    event.preventDefault()
    if (state === "loading") return
    if (date === workspace.businessDate) {
      setHistory(undefined)
      setState("ready")
      refresh()
      return
    }
    setState("loading")
    try {
      const result = await loadCommercialAgentRegister({ businessDate: date })
      if (!result.success) { setState("error"); return }
      setHistory({ date, rows: result.data })
      setState("ready")
    } catch { setState("error") }
  }
  return (
    <section className={`${dashboardPanelClass} space-y-3 p-4 md:p-5`}>
      <h2 className="font-semibold">{t.title} · {history?.date ?? workspace.businessDate}</h2>
      <p className={muted}>{t.intro}</p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={load} aria-busy={state === "loading"}>
        <Field label={t.date}>
          <Input type="date" className={controlClass} required value={date} max={workspace.businessDate}
            disabled={state === "loading"} onChange={event => setDate(event.target.value)} />
        </Field>
        <Button type="submit" variant="outline" className="dashboard-button-secondary min-h-10" disabled={refreshing || state === "loading"}>
          {state === "loading" ? commercialAgentsCopy[locale].refresh + "…" : t.show}
        </Button>
        {history && <Button type="button" variant="ghost" disabled={state === "loading"} onClick={() => {
          setHistory(undefined); setState("ready"); setDate(workspace.businessDate); refresh()
        }}>{t.today}</Button>}
      </form>
      {state === "ready" && rows.length > 0 && <Overview rows={rows} sites={sites} locale={locale} currency={workspace.currency} />}
      {state === "error" ? <p role="alert">{t.error}</p> : state === "ready" && (rows.length ? rows.map(day => {
        const agent = agents.get(day.agentId)
        return (
          <details key={day.agentId + day.businessDate} className="rounded-lg border border-[var(--dash-border-subtle)] text-sm">
            <summary className="cursor-pointer break-words p-3 font-medium focus-visible:outline">
              {agent?.name} · {agent?.code} · {t.status[day.status]}
              {day.returned === false && ` · ${t.noReport}`}
              {day.supervisor && ` · ${t.supervisor} ${day.supervisor}`}
              {day.unresolved ? ` · ${t.unresolved} ${day.unresolved}` : null}
              {day.corrections ? ` · ${t.corrections} ${day.corrections}` : null}
            </summary>
            <div className="space-y-3 px-3 pb-3">
              <Figures values={[
                [t.supervisor, day.supervisor ?? c.unassigned], [t.pendingCount, day.pendingCount],
                [t.corrections, day.corrections], [t.unresolved, day.unresolved],
              ]} />
              <Cash locale={locale} rows={[day]} />
              {day.lines.map(line => (
                <div className="space-y-2 border-t border-[var(--dash-border-subtle)] pt-3" key={line.dispatchLineId}>
                  <p className="break-words font-medium">{[line.itemName, line.sku, line.unitLabel || c.baseUnit, line.reference, sites.get(line.sourceLocationId),
                    line.batchNumber && `${c.batchNumber} ${line.batchNumber}`, line.expiryDate && `${c.expiryDate} ${line.expiryDate}`,
                    line.serialNumber && `${c.serialNumber} ${line.serialNumber}`].filter(Boolean).join(" · ")}</p>
                  <p className={`break-words ${muted}`}>
                    {line.issuedOn} · {t.age} {line.age} · {t.unitPrice} {moneyText(cents(line.unitPrice), line.currency ?? workspace.currency, locale)}
                  </p>
                  <Figures values={quantityKeys.map(key => [t.labels[key], line[key] ?? "0"])} />
                  {recalled(line) ? <p role="status" className="font-medium text-[var(--dash-warning)]">{c.recalledStock}</p>
                    : line.batchNumber && workspace.capabilities.review ? (
                      <RecallForm line={line} locale={locale} refreshing={refreshing || date !== day.businessDate}
                        onSaved={() => {
                          setConfirmedHolds(current => new Set(current).add(batchKey(line)))
                          refresh()
                        }} />
                    ) : null}
                </div>
              ))}
              {day.carryover && <p className={`${muted} break-words`}>{day.carryover.reason} · {day.carryover.approvedById} · {day.carryover.approvedAt}</p>}
              {!history && workspace.capabilities.review && ["OPEN", "OVERDUE"].includes(day.status) && (
                day.canCarry && !day.lines.some(line => recalled(line) && decimalUnits(line.closing, 3) > BigInt(0))
                  ? <CarryForm day={day} refresh={refresh} refreshing={refreshing || date !== day.businessDate} locale={locale} /> : <p className={muted}>{t.denied}</p>
              )}
            </div>
          </details>
        )
      }) : <p className={muted}>{t.empty}</p>)}
    </section>
  )
}

function CarryForm({ day, locale, refresh, refreshing }: Omit<Props, "workspace"> & { day: AgentDay }) {
  const t = copy[locale]
  const request = useRecordSubmission(async (input: { reason: string; agentId: string; businessDate: string; lines: { dispatchLineId: string; quantity: string }[] }) =>
    actionFeedback(await approveCommercialAgentCarryover(input)), refresh)
  return (
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault()
      void request.submit({
        agentId: day.agentId, businessDate: day.businessDate, reason: String(new FormData(event.currentTarget).get("reason")).trim(),
        lines: day.lines.filter(line => line.closing !== "0").map(({ dispatchLineId, closing }) => ({ dispatchLineId, quantity: closing })),
      })
    }}>
      <p className={muted}>{t.help}</p>
      <Field label={t.reason}>
        <Input name="reason" className={controlClass} maxLength={1000} required disabled={request.locked || refreshing} />
      </Field>
      <SaveControls copy={commercialAgentsCopy[locale]} {...request} label={t.approve} saved={t.saved} disabled={refreshing} />
    </form>
  )
}
