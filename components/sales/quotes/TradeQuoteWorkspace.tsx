"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowLeft, ChevronRight, Clock3, FileText, Plus, RefreshCw, Search } from "lucide-react"
import { Button } from "@/components/ui/button"
import { getTradeQuoteWorkbenchAction } from "@/actions/order-to-cash/trade-quote.actions"
import type { QuoteWorkbench, WorkbenchQuote } from "@/services/order-to-cash/trade-quote-workbench.types"
import { formats, quoteMatches } from "./quote-view"
import { QuoteComposer } from "./QuoteComposer"
import { QuoteDetail, Stage } from "./QuoteDetail"
import { QuoteOperations } from "./QuoteOperations"
import s from "./quotes.module.css"

type Filter = "all" | "review" | "soon" | "lost"
type Props = { initial: QuoteWorkbench; locale: "en" | "fr" }

export function TradeQuoteWorkspace({ initial, locale }: Props) {
  const [data, setData] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [filter, setFilter] = useState<Filter>("all")
  const [query, setQuery] = useState("")
  const [selected, setSelected] = useState<string | undefined>(initial.quotes[0]?.quoteId)
  const [editing, setEditing] = useState<WorkbenchQuote | "new">()
  const [message, setMessage] = useState("")
  const [generation, refresh] = useState(0)
  const [clock, setClock] = useState<number>()
  const detail = useRef<HTMLElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const { t, money, date } = formats(locale, data.timezone)
  useEffect(() => {
    const tick = () => setClock(Date.now())
    tick()
    const interval = setInterval(tick, 30000)
    return () => clearInterval(interval)
  }, [])
  const quotes = data.quotes.map(q => {
    if (clock === undefined || !q.expiresAt || q.stage !== "APPROVED") return q
    const ms = Date.parse(q.expiresAt) - clock
    return { ...q, expiringSoon: ms > 0 && ms <= 48 * 3600000, stage: ms <= 0 ? "EXPIRED" as const : q.stage }
  })
  const queues = {
    all: quotes, review: quotes.filter(q => q.canReview),
    soon: quotes.filter(q => q.expiringSoon).sort((a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!)),
    lost: quotes.filter(q => q.stage === "LOST"),
  }
  const names = { all: t("All", "Tous"), review: t("To review", "À valider"), soon: t("Due soon", "Échéances"), lost: t("Lost", "Perdus") }
  const list = queues[filter].filter(q => quoteMatches(q, query))
  const current = list.find(q => q.quoteId === selected) ?? list[0]
  const unavailable = !data.items.length || !data.customers.length
  const focus = () => requestAnimationFrame(() => detail.current?.focus())
  function compose(q: WorkbenchQuote | "new") {
    setMessage("")
    setEditing(q)
    focus()
  }
  async function reload(site: string, id?: string, notice = "") {
    setBusy(true)
    setMessage(notice)
    try {
      const result = await getTradeQuoteWorkbenchAction({ locationId: site })
      if (!result.success || result.data.locationId !== site) throw new Error()
      setData(result.data)
      setClock(Date.now())
      setBlocked(false)
      setSelected(id)
      setFilter("all")
      setQuery("")
      refresh(n => n + 1)
      if (id) focus()
    } catch {
      setBlocked(true)
    } finally {
      setEditing(undefined)
      setBusy(false)
    }
  }
  return <main className={`dashboard-landing-theme dark ${s.root}`} lang={locale}>
    <div className={s.shell}>
      <a href={`/${locale}/dashboard/sales`} className={s.back}><ArrowLeft size={15} aria-hidden /> {t("Sales", "Ventes")}</a>
      <div className={s.header}>
        <h1>{t("Quotes", "Devis")}</h1>
        {!blocked && <div className={s.actions}>
          <label className={s.inline}>{t("Branch", "Agence")}
            <select value={data.locationId} disabled={busy || !!editing} onChange={e => void reload(e.target.value)}>
              {data.locations.map(site => <option key={site.id} value={site.id}>{site.name}</option>)}
            </select>
          </label>
          {!editing && <Button variant="outline" aria-label={t("Refresh", "Actualiser")} disabled={busy}
            onClick={() => void reload(data.locationId, current?.quoteId)}><RefreshCw size={17} aria-hidden /></Button>}
          {!editing && data.canCreate && <Button className={s.primary} disabled={busy || unavailable} onClick={() => compose("new")}>
            <Plus size={18} aria-hidden />{t("New quote", "Nouveau devis")}</Button>}
        </div>}
      </div>
      <div role="status" className={s.status}>{busy ? t("Checking…", "Vérification…") : message}</div>
      {blocked ? <div className={s.callout}>
        <p role="alert">{t("The list could not be verified. Check your access and reload before retrying.",
          "Liste non vérifiée. Contrôlez vos droits et rechargez avant de réessayer.")}</p>
        <a className={s.back} href={`/${locale}/dashboard/sales/quotes`}>{t("Reload quotes", "Recharger les devis")}</a>
      </div> : <>
        {data.canCreate && unavailable && <p role="status" className={s.notice}>{t("This branch needs assigned customers and eligible items with a current pricing policy.",
          "Cette agence nécessite des clients affectés et des articles avec une politique tarifaire active.")}</p>}
        {!busy && !editing && data.operations && <QuoteOperations key={generation} locale={locale}
          report={data.operations} timezone={data.timezone} open={index => {
            const target = data.quotes[index]
            if (!target) return
            setQuery("")
            setFilter("all")
            setSelected(target.quoteId)
            setMessage("")
            focus()
          }} />}
        {editing ? <section ref={detail} tabIndex={-1} className={`${s.panel} ${s.composer}`}>
          <QuoteComposer data={data} locale={locale} existing={editing === "new" ? undefined : editing}
            onDenied={() => reload(data.locationId, undefined, t("Access changed. Check your permissions.", "Les droits ont changé. Vérifiez vos accès."))}
            onCancel={() => { setEditing(undefined); requestAnimationFrame(() => search.current?.focus()) }}
            onDone={id => reload(data.locationId, id, t("Submitted for independent review.", "Soumis pour validation indépendante."))} />
        </section> : <div className={s.columns}>
          <section className={`${s.panel} ${s.queue}`} aria-label={t("Quote list", "Liste des devis")}>
            <div className={s.search}>
              <Search size={17} aria-hidden />
              <input type="search" ref={search} aria-label={t("Search quotes", "Rechercher un devis")}
                placeholder={t("Customer or quote number", "Client ou numéro de devis")}
                value={query} onChange={e => setQuery(e.target.value)} disabled={busy} />
            </div>
            <div className={s.tabs}>
              {(Object.keys(names) as Filter[]).map(f => <button key={f} aria-pressed={filter === f} disabled={busy}
                onClick={() => { setFilter(f); setSelected(undefined); setMessage("") }}>
                {names[f]} <span>{queues[f].length}</span>
              </button>)}
            </div>
            {filter === "soon" && <p className={s.hint}>{t("Expiring in the next 48 hours.", "Échéance dans les 48 heures.")}</p>}
            <div className={s.list}>
              {list.map(q => <button className={s.row} key={q.quoteId} disabled={busy} aria-pressed={current?.quoteId === q.quoteId}
                onClick={() => { setSelected(q.quoteId); setMessage(""); focus() }}>
                <span className={s.between}><b>{q.customerName}</b><ChevronRight size={16} aria-hidden /></span>
                <small>{q.quoteId} · V{q.version}</small>
                <span className={s.between}><Stage quote={q} locale={locale} /><b>{money(q.revisions[0].total, q.currency)}</b></span>
                {q.expiringSoon && q.expiresAt && <span className={s.notice}><Clock3 size={14} aria-hidden /> {date(q.expiresAt)}</span>}
              </button>)}
              {!list.length && <p className={s.hint}>{t("No matching quotes.", "Aucun devis correspondant.")}</p>}
            </div>
          </section>
          <section ref={detail} tabIndex={-1} className={`${s.panel} ${s.detail}`} aria-label={t("Quote details", "Détails du devis")}>
            {current ? <QuoteDetail key={JSON.stringify([generation, current.quoteId, current.version])}
              quote={current} data={data} locale={locale} busy={busy} setBusy={setBusy}
              edit={() => compose(current)} done={text => reload(data.locationId, current.quoteId, text)} />
              : <div className={s.empty}><FileText size={32} aria-hidden />
                <h2>{t("No quotes here", "Aucun devis ici")}</h2>
                {filter !== "all" || query ? <Button variant="outline" onClick={() => { setQuery(""); setFilter("all") }}>{t("Clear filters", "Effacer les filtres")}</Button>
                  : <p>{t("Submitted quotes will appear here.", "Les devis soumis apparaîtront ici.")}</p>}
              </div>}
          </section>
        </div>}
      </>}
    </div>
  </main>
}
