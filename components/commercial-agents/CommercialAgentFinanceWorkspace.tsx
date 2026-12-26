"use client"

import { useRef, useState, useTransition, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import { useAgentWorkspace } from "./useAgentWorkspace"
import {
  calculateCommercialAgentMonthlyCommission,
  findCommercialAgentReceiptEvidence,
  loadCommercialAgentFinanceWorkspace,
  postCommercialAgentSale,
  prepareCommercialAgentReceipt,
  reconcileCommercialAgentDeposit,
} from "@/actions/commercial-agents/commercial-agent-finance.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { Link } from "@/i18n/navigation"
import type { CommercialAgentFinanceWorkspaceData, CommercialAgentReceiptEvidence } from "@/services/commercial-agents/commercial-agent-finance.contracts"
import { commercialAgentFinanceCopy } from "./commercial-agent-finance-copy"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { AgentIdentity as FinanceIdentity, useAgentSubmission as useFinanceSubmission } from "./AgentIdentity"
import { AgentFinanceControls } from "./AgentFinanceControls"
import {
  controlClass, decimalInput, decimalUnits, Field, formGridClass, moneyText, SaveControls,
} from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentFinanceCopy
type FinanceData = CommercialAgentFinanceWorkspaceData
type PostedSettlement = FinanceData["settlements"][number] & { posting: NonNullable<FinanceData["settlements"][number]["posting"]> }
type PanelProps = { workspace: FinanceData; locale: Locale; refresh: (settlementId?: string) => void; refreshing: boolean }
type HistoryRequest = NonNullable<Parameters<typeof loadCommercialAgentFinanceWorkspace>[1]>
type ReceiptLookup = { state: "idle" | "loading" | "failed" } | { state: "ready"; records: CommercialAgentReceiptEvidence[] }

const panel = `${dashboardPanelClass} space-y-4 p-4 md:p-5`
const record = "rounded-lg border border-[var(--dash-border-subtle)]"
const summaryClass = "cursor-pointer break-words rounded-lg p-3 text-sm font-medium focus-visible:outline focus-visible:outline-2"
const hint = "text-sm text-[var(--dash-text-soft)]"
const tabClass = "min-h-11 whitespace-normal text-[var(--dash-text-soft)] data-[state=active]:bg-[var(--dash-surface-raised)] data-[state=active]:text-[var(--dash-text)]"
const tabPanelClass = "space-y-4 data-[state=inactive]:hidden"

const postingAccounts = [
  ["agentReceivableAccountId", "ASSET"], ["salesRevenueAccountId", "REVENUE"], ["outputTaxAccountId", "LIABILITY"],
  ["costOfGoodsSoldAccountId", "EXPENSE"], ["inventoryAssetAccountId", "ASSET"], ["depositClearingAccountId", "LIABILITY"],
] as const

function value(form: FormData, name: string) { return String(form.get(name) ?? "").trim() }

function amount(value: string, currency: string, locale: Locale) {
  return moneyText(decimalUnits(value, 2), currency, locale)
}

function SelectField({ label, name, placeholder, options, selected, onSelect, required = true }: {
  label: string; name: string; placeholder: string; options: { id: string; label: string }[]
  selected?: string; onSelect?: (id: string) => void; required?: boolean
}) {
  return (
    <Field label={label}>
      <select name={name} required={required} className={controlClass} value={selected} onChange={onSelect ? event => onSelect(event.target.value) : undefined}>
        <option value="">{placeholder}</option>
        {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </Field>
  )
}

function Facts({ fields }: { fields: [string, string][] }) {
  return (
    <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
      {fields.map(([label, value]) => <div key={label} className="min-w-0"><dt className={hint}>{label}</dt><dd className="break-words tabular-nums">{value}</dd></div>)}
    </dl>
  )
}

function hasPosting(settlement: FinanceData["settlements"][number]): settlement is PostedSettlement {
  return settlement.posting !== null
}

function settlementLabel(settlement: FinanceData["settlements"][number]) {
  return `${settlement.reference} · ${settlement.agentName} · ${settlement.businessDate}`
}

function pendingReview(locale: Locale, pending?: string) {
  return pending ? ` · ${commercialAgentsCopy[locale].submitted} · ${pending}` : ""
}

function saleStatus(locale: Locale, settlement: PostedSettlement) {
  const { pendingControl, revised } = settlement.posting
  const reversed = decimalUnits(settlement.gross, 2) === BigInt(0)
  const status = !revised ? "" : reversed ? locale === "fr" ? " · Contrepassée" : " · Reversed"
    : locale === "fr" ? " · Rectifiée" : " · Revised"
  return status + pendingReview(locale, pendingControl)
}

function statementStatus(locale: Locale, statement: FinanceData["statements"][number]) {
  const fr = locale === "fr"
  if (statement.stale) return fr ? " · À réviser" : " · Revision required"
  if (statement.accrued === undefined) return ""
  if (!statement.accrued) return fr ? " · Calculée" : " · Calculated"
  if (statement.outstanding != null && decimalUnits(statement.outstanding, 2) === BigInt(0)) return fr ? " · Réglée" : " · Paid"
  if (statement.paid != null && decimalUnits(statement.paid, 2) > BigInt(0)) return fr ? " · Partiellement réglée" : " · Partially paid"
  return fr ? " · À payer" : " · Payable"
}

function SalesPanel({ workspace, locale, refresh, refreshing }: PanelProps) {
  const copy = commercialAgentFinanceCopy[locale]
  const pending = workspace.settlements.filter(settlement => !settlement.posting)
  const [settlementId, selectSettlement] = useState("")
  const [taxAmount, setTaxAmount] = useState("")
  const [taxReference, setTaxReference] = useState("")
  const selected = pending.find(settlement => settlement.id === settlementId)
  const recording = useFinanceSubmission(postCommercialAgentSale, () => refresh(settlementId))

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected) return
    const form = new FormData(event.currentTarget)
    const outputTaxAccountId = value(form, "outputTaxAccountId")
    void recording.submit({
      settlementId: selected.id, taxAmount: decimalInput(taxAmount), taxEvidenceReference: taxReference.trim(),
      ...(selected.approvedCorrections ? { expectedCorrectionCount: selected.approvedCorrections } : {}),
      accounts: {
        agentReceivableAccountId: value(form, "agentReceivableAccountId"), salesRevenueAccountId: value(form, "salesRevenueAccountId"),
        ...(outputTaxAccountId ? { outputTaxAccountId } : {}), costOfGoodsSoldAccountId: value(form, "costOfGoodsSoldAccountId"),
        inventoryAssetAccountId: value(form, "inventoryAssetAccountId"), depositClearingAccountId: value(form, "depositClearingAccountId"),
      },
    })
  }

  const posted = workspace.settlements.filter(hasPosting)
  return (
    <>
      {workspace.capabilities.post && (pending.length || recording.locked || recording.feedback === "saved") ? (
        <form onSubmit={submit} className={panel}>
          <h2 className="font-semibold">{copy.approved}</h2>
          <p className={hint}>{copy.salesHelp}</p>
          <fieldset disabled={recording.locked || refreshing} className="space-y-4">
            <div className={formGridClass}>
              <SelectField label={copy.settlement} name="settlementId" placeholder={copy.selectSettlement} selected={selected?.id ?? ""}
                onSelect={id => { selectSettlement(id); setTaxAmount(""); setTaxReference("") }} options={pending.map(settlement => ({ id: settlement.id, label: settlementLabel(settlement) }))} />
              <Field label={copy.tax}>
                <Input className={controlClass} required inputMode="decimal" pattern="[0-9]{1,12}([.,][0-9]{1,2})?" value={taxAmount} onChange={event => setTaxAmount(event.target.value)} />
              </Field>
              <Field label={copy.taxReference}>
                <Input className={controlClass} required maxLength={160} value={taxReference} onChange={event => setTaxReference(event.target.value)} />
              </Field>
            </div>
            <p className={hint}>{copy.taxHelp}</p>
            {selected ? <Facts fields={[[copy.location, selected.locationName], [copy.gross, amount(selected.gross, selected.currency, locale)]]} /> : null}
            <fieldset className="space-y-2">
              <legend className="text-sm font-semibold">{copy.accounts}</legend>
              <div className={formGridClass}>
                {postingAccounts.map(([key, type]) => (
                  <SelectField key={key} label={copy[key]} name={key} placeholder={copy.selectAccount}
                    options={workspace.accounts.filter(account => account.type === type && (key !== "depositClearingAccountId" || account.allowManualPost))
                      .map(account => ({ id: account.id, label: `${account.code} · ${account.name}` }))}
                    required={key !== "outputTaxAccountId" || decimalUnits(taxAmount, 2) > BigInt(0)} />
                ))}
              </div>
            </fieldset>
          </fieldset>
          <FinanceIdentity recording={recording} locale={locale} />
          <SaveControls copy={commercialAgentsCopy[locale]} label={copy.postSale} saved={copy.salePosted} {...recording} disabled={!selected || refreshing || recording.needsAuth} />
        </form>
      ) : workspace.capabilities.post ? <p className={panel}>{copy.noUnposted}</p> : null}
      <section className={panel}>
        <h2 className="font-semibold">{copy.postedSales}</h2>
        {posted.length ? posted.map(settlement => (
          <details className={record} key={settlement.id}>
            <summary className={summaryClass}>{settlementLabel(settlement)} · {settlement.posting.journalNumber}
              {saleStatus(locale, settlement)}</summary>
            <div className="space-y-4 border-t border-[var(--dash-border-subtle)] p-3">
              <Facts fields={[[copy.location, settlement.locationName], [copy.gross, amount(settlement.gross, settlement.currency, locale)],
                [copy.net, amount(settlement.posting.net, settlement.currency, locale)], [copy.tax, amount(settlement.posting.tax, settlement.currency, locale)],
                [copy.cost, amount(settlement.posting.cost, settlement.currency, locale)]]} />
              <AgentFinanceControls target={{ settlementId: settlement.id }} scope={workspace.history.scope} locale={locale}
                refreshing={refreshing} refresh={() => refresh(settlement.id)} />
            </div>
          </details>
        )) : <p className={hint}>{copy.noPostedSales}</p>}
      </section>
    </>
  )
}

function DepositEvidence({ settlement, locale, refresh, refreshing }: Omit<PanelProps, "workspace"> & { settlement: PostedSettlement }) {
  const copy = commercialAgentFinanceCopy[locale]
  const [lookup, setLookup] = useState<ReceiptLookup>({ state: "idle" })
  const [evidence, setEvidence] = useState("")
  const recording = useFinanceSubmission(reconcileCommercialAgentDeposit, () => { setLookup({ state: "idle" }); setEvidence(""); refresh(settlement.id) })
  const outstanding = decimalUnits(settlement.posting.outstanding, 2) > BigInt(0)
  const canReconcile = !!settlement.receiptReference && outstanding

  async function findEvidence() {
    setLookup({ state: "loading" })
    setEvidence("")
    try {
      const result = await findCommercialAgentReceiptEvidence({ settlementId: settlement.id })
      setLookup(result.success ? { state: "ready", records: result.data } : { state: "failed" })
    } catch {
      setLookup({ state: "failed" })
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!evidence) return
    void recording.submit({ settlementId: settlement.id, evidenceJournalLineId: evidence,
      requestKey: `deposit:${settlement.id}:${evidence}`, reason: value(new FormData(event.currentTarget), "reason"),
    })
  }

  if (!outstanding && !recording.feedback && !recording.identity) return null

  return (
    <form onSubmit={submit} className="space-y-3 border-t border-[var(--dash-border-subtle)] pt-3">
      <h3 className="font-semibold">{copy.evidence}</h3>
      {!settlement.receiptReference ? <p className={hint}>{copy.missingReceipt}</p> : null}
      {canReconcile && !recording.locked ? (
        <Button type="button" variant="outline" className="dashboard-button-secondary min-h-11 whitespace-normal" aria-busy={lookup.state === "loading"}
          disabled={lookup.state === "loading" || refreshing} onClick={() => void findEvidence()}>
          {lookup.state === "loading" ? copy.loadingEvidence : copy.findEvidence}
        </Button>
      ) : null}
      {lookup.state === "failed" ? <p className={hint} role="alert">{copy.evidenceFailed}</p> : null}
      {lookup.state === "ready" && !lookup.records.length ? <p className={hint} role="status">{copy.emptyEvidence}</p> : null}
      {lookup.state === "ready" && lookup.records.length ? (
        <fieldset disabled={recording.locked || refreshing} className={formGridClass}>
          <SelectField label={copy.chooseEvidence} name="evidenceJournalLineId" placeholder={copy.selectEvidence} selected={evidence} onSelect={setEvidence}
            options={lookup.records.map(row => ({ id: row.id, label: [row.journalNumber, row.date, row.reference, amount(row.amount, row.currency, locale)].filter(Boolean).join(" · ") }))} />
          <Field label={copy.reason}>
            <Textarea className={controlClass} name="reason" required minLength={3} maxLength={500} />
          </Field>
        </fieldset>
      ) : null}
      <FinanceIdentity recording={recording} locale={locale} />
      {(lookup.state === "ready" && lookup.records.length > 0 || recording.feedback) ? (
        <SaveControls copy={commercialAgentsCopy[locale]} label={copy.reconcile} saved={copy.depositVerified} {...recording} disabled={!evidence || refreshing || !canReconcile || recording.needsAuth} />
      ) : null}
    </form>
  )
}

function ReceiptDraft({ settlement, books, locale, refreshing }: {
  settlement: PostedSettlement; books: NonNullable<FinanceData["receiptBooks"]>; locale: Locale; refreshing: boolean
}) {
  const copy = commercialAgentFinanceCopy[locale]
  const [entryNumber, setEntryNumber] = useState("")
  const requestKey = useRef("")
  const recording = useFinanceSubmission(async (input: unknown) => {
    const result = await prepareCommercialAgentReceipt(input)
    if (result.success) setEntryNumber(result.data.entryNumber)
    return result
  }, () => { /* Draft creation leaves the verified balance unchanged. */ })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (entryNumber) return
    const form = new FormData(event.currentTarget)
    requestKey.current ||= crypto.randomUUID()
    void recording.submit({ settlementId: settlement.id, requestKey: requestKey.current, journalId: value(form, "journalId"),
      amount: decimalInput(value(form, "amount")), entryDate: value(form, "entryDate") })
  }

  return <div className="space-y-3 border-t border-[var(--dash-border-subtle)] pt-3">
    {entryNumber ? <p role="status" className="break-words text-sm"><strong>{entryNumber}</strong> · {copy.receiptSaved}</p>
      : !books.length ? <p className={hint}>{copy.receiptSetup}</p> : (
        <form className="space-y-3" onSubmit={submit}>
          <p className={hint}>{copy.receiptHelp}</p>
          <fieldset disabled={recording.locked || refreshing} className={formGridClass}>
            <SelectField name="journalId" label={copy.receiptJournal} placeholder="—" options={books} />
            <Field label={copy.receiptDate}>
              <Input className={controlClass} name="entryDate" type="date" min={settlement.businessDate} required />
            </Field>
            <Field label={`${copy.receiptAmount} (${settlement.currency})`}>
              <Input className={controlClass} name="amount" inputMode="decimal" required pattern="[0-9]{1,12}([.,][0-9]{1,2})?" />
            </Field>
          </fieldset>
          <FinanceIdentity recording={recording} locale={locale} />
          <SaveControls copy={{ ...commercialAgentsCopy[locale], stale: copy.receiptConflict }} label={copy.prepareReceipt}
            saved={copy.receiptSaved} {...recording} disabled={refreshing || recording.needsAuth} />
        </form>
      )}
    <Link href="/dashboard/accounting/journals" className="inline-flex min-h-11 items-center text-sm underline focus-visible:outline focus-visible:outline-2">{copy.journalQueue}</Link>
  </div>
}

function DepositsPanel({ workspace, locale, ...props }: PanelProps) {
  const copy = commercialAgentFinanceCopy[locale]
  const records = workspace.settlements.filter(hasPosting)
  return (
    <section className={panel}>
      <h2 className="font-semibold">{copy.deposits}</h2>
      <p className={hint}>{copy.evidenceHelp}</p>
      {records.length ? records.map(settlement => (
        <details key={settlement.id} className={record}>
          <summary className={summaryClass}>{settlementLabel(settlement)} · {copy.outstanding} {amount(settlement.posting.outstanding, settlement.currency, locale)}
            {saleStatus(locale, settlement)}</summary>
          <div className="space-y-4 border-t border-[var(--dash-border-subtle)] p-3">
            <Facts fields={[[copy.location, settlement.locationName], [copy.receiptReference, settlement.receiptReference ?? "—"],
              [copy.depositClearingAccountId, settlement.posting.clearingCode ?? "—"],
              [copy.counted, settlement.countedCash ? amount(settlement.countedCash, settlement.currency, locale) : "—"],
              [copy.verified, amount(settlement.posting.verified, settlement.currency, locale)], [copy.outstanding, amount(settlement.posting.outstanding, settlement.currency, locale)]]} />
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">{copy.allocations}</h3>
              {settlement.posting.allocations.length ? <ul className="space-y-2 text-sm">
                {settlement.posting.allocations.map(allocation => <li key={allocation.id} className="break-words tabular-nums">
                  {amount(allocation.amount, settlement.currency, locale)} · {allocation.verifiedAt.slice(0, 10)} · {allocation.proofNumber} → {allocation.journalNumber}
                </li>)}
              </ul> : <p className={hint}>{copy.noAllocations}</p>}
            </section>
            {workspace.receiptBooks && !settlement.posting.pendingControl && decimalUnits(settlement.posting.outstanding, 2) > BigInt(0) ?
              <ReceiptDraft key={settlement.posting.verified} settlement={settlement} books={workspace.receiptBooks} locale={locale} refreshing={props.refreshing} /> : null}
            {workspace.capabilities.reconcile && !settlement.posting.pendingControl ? <DepositEvidence settlement={settlement} locale={locale} {...props} /> : null}
            <AgentFinanceControls target={{ settlementId: settlement.id }} scope={workspace.history.scope} locale={locale}
              refreshing={props.refreshing} refresh={() => props.refresh(settlement.id)} />
          </div>
        </details>
      )) : <p className={hint}>{copy.noPostedSales}</p>}
    </section>
  )
}

function CommissionsPanel({ workspace, locale, refresh, refreshing }: PanelProps) {
  const copy = commercialAgentFinanceCopy[locale]
  const recording = useFinanceSubmission(calculateCommercialAgentMonthlyCommission, refresh)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    void recording.submit({ agentId: value(form, "agentId"), month: value(form, "month"), ratePercent: decimalInput(value(form, "ratePercent")) })
  }

  return (
    <>
      {workspace.capabilities.commission ? <form onSubmit={submit} className={panel}>
        <h2 className="font-semibold">{copy.commissions}</h2>
        <p className={hint}>{copy.commissionHelp}</p>
        <fieldset disabled={recording.locked || refreshing} className={formGridClass}>
          <SelectField label={copy.agent} name="agentId" placeholder={copy.selectAgent}
            options={workspace.agents.map(agent => ({ id: agent.id, label: `${agent.name} · ${agent.code}` }))} />
          <Field label={copy.month}><Input className={controlClass} name="month" type="month" required defaultValue={workspace.defaultMonth} /></Field>
          <Field label={copy.rate}><Input className={controlClass} name="ratePercent" inputMode="decimal" required pattern="[0-9]{1,3}([.,][0-9]{1,4})?" /></Field>
        </fieldset>
        <FinanceIdentity recording={recording} locale={locale} />
        <SaveControls copy={commercialAgentsCopy[locale]} label={copy.calculate} saved={copy.commissionSaved} {...recording} disabled={refreshing || !workspace.agents.length || recording.needsAuth} />
      </form> : null}
      <section className={panel}>
        <h2 className="font-semibold">{copy.statements}</h2>
        {workspace.statements.length ? workspace.statements.map(statement => (
          <details key={statement.id} className={record}>
            <summary className={summaryClass}>{statement.agentName} · {statement.month} · {amount(statement.commissionAmount, statement.currency, locale)}
              {statementStatus(locale, statement)}{pendingReview(locale, statement.pendingControl)}</summary>
            <div className="space-y-4 border-t border-[var(--dash-border-subtle)] p-3">
              <Facts fields={[[copy.net, amount(statement.netSales, statement.currency, locale)], [copy.rate, `${statement.ratePercent} %`],
                [copy.eligible, String(statement.eligibleSettlementCount)], [copy.commissionAmount, amount(statement.commissionAmount, statement.currency, locale)]]} />
              {statement.accrued && <Facts fields={[
                [locale === "fr" ? "Règlements enregistrés" : "Payments recorded", statement.paid == null ? "—" : amount(statement.paid, statement.currency, locale)],
                [locale === "fr" ? "Reste à payer" : "Amount due", statement.outstanding == null ? "—" : amount(statement.outstanding, statement.currency, locale)],
              ]} />}
              <AgentFinanceControls target={{ statementId: statement.id }} scope={workspace.history.scope} locale={locale}
                refreshing={refreshing} refresh={() => refresh(statement.id)} />
            </div>
          </details>
        )) : <p className={hint}>{copy.noStatements}</p>}
      </section>
    </>
  )
}

export function CommercialAgentFinanceWorkspace({ workspace, locale }: { workspace: FinanceData; locale: Locale }) {
  return <FinanceWorkspace key={workspace.history.scope} workspace={workspace} locale={locale} />
}

function FinanceWorkspace({ workspace: initial, locale }: { workspace: FinanceData; locale: Locale }) {
  const router = useRouter()
  const [readingHistory, startTransition] = useTransition()
  const snapshot = useAgentWorkspace<FinanceData>(initial, locale, () => loadCommercialAgentFinanceWorkspace(locale),
    next => next.history.scope === initial.history.scope)
  const { workspace } = snapshot
  const refreshing = readingHistory || snapshot.refreshing
  const copy = commercialAgentFinanceCopy[locale]
  const initialTab = workspace.capabilities.post ? "sales" : workspace.capabilities.reconcile || workspace.receiptBooks ? "deposits" : workspace.capabilities.commission ? "commissions" : "sales"
  const [tab, setTab] = useState(initialTab)
  const [older, setOlder] = useState<Partial<Pick<FinanceData, "settlements" | "statements">>>({})
  const [more, setMore] = useState<{ settlements?: boolean; statements?: boolean }>({})
  const [failed, setFailed] = useState<HistoryRequest>()
  if (snapshot.failure) return snapshot.failure
  const settlements = [...workspace.settlements, ...(older.settlements ?? []).filter(row => !workspace.settlements.some(item => item.id === row.id))]
  const statements = [...workspace.statements, ...(older.statements ?? []).filter(row => !workspace.statements.some(item => item.id === row.id))]

  // Append instead of replacing mounted forms, including pending identity checks and exact-payload retries.
  function readHistory(request: HistoryRequest) {
    startTransition(async () => {
      try {
        const result = await loadCommercialAgentFinanceWorkspace(locale, request)
        if (!result.success || result.data.history.scope !== workspace.history.scope) {
          if (result.success || result.status === 401 || result.status === 403) router.refresh()
          setFailed(request)
          return
        }
        const { data } = result
        if (request.kind === "settlement") {
          const updated = data.settlements.find(row => row.id === request.id)
          if (!updated) { setFailed(request); return }
          setOlder(previous => ({ ...previous, settlements: previous.settlements?.map(row => row.id === updated.id ? updated : row) }))
        } else if (request.kind === "statement") {
          const updated = data.statements.find(row => row.id === request.id)
          if (!updated) { setFailed(request); return }
          setOlder(previous => ({ ...previous, statements: previous.statements?.map(row => row.id === updated.id ? updated : row) }))
        } else {
          const { kind } = request
          setOlder(previous => ({ ...previous, [kind]: [...(previous[kind] ?? []), ...data[kind]] }))
          setMore(previous => ({ ...previous, [kind]: kind === "settlements" ? data.history.moreSettlements : data.history.moreStatements }))
        }
        setFailed(undefined)
      } catch {
        setFailed(request)
      }
    })
  }

  function refresh(settlementId?: string) {
    if (settlementId && older.settlements?.some(row => row.id === settlementId)) readHistory({ kind: "settlement", id: settlementId })
    // A sale correction or reversed collection can invalidate older statements.
    if (settlementId && older.statements?.length) {
      setOlder(previous => ({ ...previous, statements: undefined }))
      setMore(previous => ({ ...previous, statements: undefined }))
    }
    void snapshot.refresh()
  }
  function refreshStatements(statementId?: string) {
    if (statementId) {
      if (older.statements?.some(row => row.id === statementId)) readHistory({ kind: "statement", id: statementId })
      return refresh()
    }
    // A backdated statement can enter any page, including the middle of the loaded history.
    setOlder(previous => ({ ...previous, statements: undefined }))
    setMore(previous => ({ ...previous, statements: undefined }))
    refresh()
  }
  const props = { workspace: { ...workspace, settlements, statements }, locale, refreshing: refreshing || !!failed, refresh }
  const kind = tab === "commissions" ? "statements" : "settlements"
  const hasMore = more[kind] ?? (kind === "statements" ? workspace.history.moreStatements : workspace.history.moreSettlements)
  const anchor = props.workspace[kind].at(-1)?.id

  return (
    <div className="dashboard-landing-theme dark min-h-full bg-[var(--dash-canvas)] text-[var(--dash-text)]">
      <div className="dashboard-landing-content mx-auto w-full max-w-[1920px] space-y-4 px-4 py-5 md:px-6 lg:px-8">
        <header className={`${dashboardPanelClass} flex flex-wrap items-center justify-between gap-4 p-4 md:p-5`}>
          <h1 className="text-2xl font-semibold md:text-3xl">{copy.title}</h1>
          <Link href="/dashboard/commercial-agents" className="text-sm underline focus-visible:outline focus-visible:outline-2">{copy.operations}</Link>
        </header>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="flex h-auto flex-wrap justify-start gap-1 bg-[var(--dash-surface)] p-1" aria-label={copy.title}>
            <TabsTrigger value="sales" className={tabClass}>{copy.sales}</TabsTrigger>
            <TabsTrigger value="deposits" className={tabClass}>{copy.deposits}</TabsTrigger>
            <TabsTrigger value="commissions" className={tabClass}>{copy.commissions}</TabsTrigger>
          </TabsList>
          {failed || (hasMore && anchor) ? (
            <div className="mt-3 flex flex-wrap items-center gap-3" aria-busy={refreshing}>
              {failed ? <p className={hint} role="alert">{copy.historyFailed}</p> : null}
              <Button type="button" variant="outline" className="dashboard-button-secondary min-h-11 whitespace-normal"
                disabled={refreshing} onClick={() => { if (failed) readHistory(failed); else if (anchor) readHistory({ kind, id: anchor }) }}>
                {refreshing ? copy.loadingHistory : failed ? copy.retryHistory : kind === "statements" ? copy.olderStatements : copy.olderSettlements}
              </Button>
            </div>
          ) : null}
          <TabsContent value="sales" forceMount hidden={tab !== "sales"} className={tabPanelClass}><SalesPanel {...props} /></TabsContent>
          <TabsContent value="deposits" forceMount hidden={tab !== "deposits"} className={tabPanelClass}><DepositsPanel {...props} /></TabsContent>
          <TabsContent value="commissions" forceMount hidden={tab !== "commissions"} className={tabPanelClass}><CommissionsPanel {...props} refresh={refreshStatements} /></TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
