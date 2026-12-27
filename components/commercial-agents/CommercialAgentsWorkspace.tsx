"use client"

import { useRef, useState, type FormEvent } from "react"
import { useAgentWorkspace } from "./useAgentWorkspace"

import {
  createCommercialAgent,
  dispatchCommercialAgentStock,
  loadCommercialAgentWorkspace,
  loadCommercialAgentTraceOptions,
  submitCommercialAgentSettlement,
} from "@/actions/commercial-agents/commercial-agent.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { Link } from "@/i18n/navigation"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"

import { commercialAgentsCopy } from "./commercial-agents-copy"
import {
  actionFeedback,
  controlClass,
  DecimalField,
  decimalInput,
  decimalUnits,
  Field,
  formGridClass,
  moneyText,
  SaveControls,
  useRecordSubmission,
} from "./commercial-agents-form-controls"
import { CommercialAgentsHistory } from "./CommercialAgentsHistory"
import { AgentActivityControl, AgentAssignmentControl } from "./AgentActivityControl"
import { AgentQuantityConverter } from "./AgentQuantityConverter"
import { allocateProduct, allowedOutcomes, decimalText, groupForSettlement, preservesPhysicalReturns, quantityFields, type Allocation, type ProductDraft } from "./commercial-agent-settlement-draft"

type Locale = keyof typeof commercialAgentsCopy
type FormProps = { workspace: CommercialAgentWorkspace; locale: Locale; refresh: () => void; refreshing: boolean }
type SelectOption = { id: string; label: string }

const tabPanelClass = "data-[state=inactive]:hidden"
const tabTriggerClass = "min-h-10 whitespace-normal text-[var(--dash-text-soft)] data-[state=active]:bg-[var(--dash-surface-raised)] data-[state=active]:text-[var(--dash-text)]"
const panelClass = `${dashboardPanelClass} space-y-4 p-4 md:p-5`
const subtleText = "text-sm text-[var(--dash-text-soft)]"

export function CommercialAgentsWorkspace({ workspace: initial, locale }: { workspace: CommercialAgentWorkspace; locale: Locale }) {
  const { workspace, refresh, refreshing, failure } = useAgentWorkspace<CommercialAgentWorkspace>(
    initial, locale, loadCommercialAgentWorkspace,
    next => next.userId === initial.userId && next.historyScope === initial.historyScope,
  )
  const { capabilities } = workspace
  const copy = commercialAgentsCopy[locale]
  const formProps = { workspace, locale, refresh, refreshing }
  const defaultTab = capabilities.intake ? "settlement" : capabilities.dispatch ? "dispatch" : capabilities.review ? "history" : "agents"
  const [selectedTab, setSelectedTab] = useState(defaultTab)
  if (failure) return failure
  const selectedTabAvailable = (selectedTab !== "settlement" || capabilities.intake) &&
    (selectedTab !== "dispatch" || capabilities.dispatch)
  const activeTab = !selectedTabAvailable
    ? defaultTab
    : selectedTab

  return (
    <div className="dashboard-landing-theme dark min-h-full bg-[var(--dash-canvas)] text-[var(--dash-text)]">
      <div className="dashboard-landing-content mx-auto w-full max-w-[1920px] space-y-4 px-4 py-5 md:px-6 lg:px-8">
        <header className={`${dashboardPanelClass} flex flex-wrap items-start justify-between gap-4 p-4 md:p-5`}>
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-normal text-[var(--dash-text)] md:text-3xl">{copy.title}</h1>
            <p className={`mt-2 ${subtleText}`}>{copy.description}</p>
          </div>
          <Button type="button" variant="outline" className="dashboard-button-secondary" onClick={refresh} disabled={refreshing} aria-busy={refreshing}>
            {copy.refresh}
          </Button>
        </header>
        <Tabs value={activeTab} onValueChange={setSelectedTab}>
          <TabsList className="flex h-auto flex-wrap justify-start gap-1 bg-[var(--dash-surface)] p-1" aria-label={copy.title}>
            {capabilities.intake ? <TabsTrigger value="settlement" className={tabTriggerClass}>{copy.settlements}</TabsTrigger> : null}
            {capabilities.dispatch ? <TabsTrigger value="dispatch" className={tabTriggerClass}>{copy.dispatches}</TabsTrigger> : null}
            <TabsTrigger value="agents" className={tabTriggerClass}>{copy.agents}</TabsTrigger>
            <TabsTrigger value="history" className={tabTriggerClass}>{copy.history}</TabsTrigger>
          </TabsList>
          {capabilities.intake ? (
            <TabsContent value="settlement" hidden={activeTab !== "settlement"} className={tabPanelClass} forceMount>
              <SettlementForm {...formProps} />
            </TabsContent>
          ) : null}
          {capabilities.dispatch ? (
            <TabsContent value="dispatch" hidden={activeTab !== "dispatch"} className={tabPanelClass} forceMount>
              <DispatchForm {...formProps} />
            </TabsContent>
          ) : null}
          <TabsContent value="agents" hidden={activeTab !== "agents"} className={tabPanelClass} forceMount>
            <AgentsPanel {...formProps} />
          </TabsContent>
          <TabsContent value="history" hidden={activeTab !== "history"} className={tabPanelClass} forceMount>
            <CommercialAgentsHistory {...formProps} />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}

function SelectField({ label, placeholder, options, name, value, onChange, disabled }: {
  label: string
  placeholder: string
  options: SelectOption[]
  name?: string
  value?: string
  onChange?: (value: string) => void
  disabled?: boolean
}) {
  return (
    <Field label={label}>
      <select
        name={name}
        className={controlClass}
        value={value}
        onChange={onChange && ((event) => onChange(event.target.value))}
        disabled={disabled}
        required={Boolean(name)}
      >
        <option value="">{placeholder}</option>
        {options.map(({ id, label: text }) => <option value={id} key={id}>{text}</option>)}
      </select>
    </Field>
  )
}

function formValue(form: FormData, name: string) {
  return String(form.get(name) ?? "").trim()
}

function AgentsPanel({ workspace, locale, refresh }: FormProps) {
  const copy = commercialAgentsCopy[locale]
  const form = useRef<HTMLFormElement>(null)
  const recording = useRecordSubmission(async (input: { name: string; code: string }) =>
    actionFeedback(await createCommercialAgent(input)), () => {
    form.current?.reset()
    refresh()
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    void recording.submit({ name: formValue(values, "name"), code: formValue(values, "code") })
  }

  return (
    <div className="space-y-4">
      {workspace.capabilities.createAgent ? (
        <form ref={form} onSubmit={submit} onChange={recording.clearFeedback} className={panelClass}>
          <h2 className="font-semibold">{copy.newAgent}</h2>
          <fieldset disabled={recording.locked} className={formGridClass}>
            <Field label={copy.name}><Input name="name" required maxLength={120} className={controlClass} /></Field>
            <Field label={copy.code}><Input name="code" required maxLength={100} className={controlClass} /></Field>
          </fieldset>
          <SaveControls copy={copy} label={copy.addAgent} saved={copy.savedAgent} {...recording} />
        </form>
      ) : null}
      <section className={panelClass}>
        <h2 className="font-semibold">{copy.registeredAgents}</h2>
        {workspace.agents.length ? (
          <ul className="divide-y divide-[var(--dash-border-subtle)]">
            {workspace.agents.map((agent) => (
              <li key={agent.id} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
                <span className="min-w-0 break-words">{agent.name} <span className="text-[var(--dash-text-soft)]">· {agent.code}</span></span>
                <span className="text-[var(--dash-text-soft)]">{agent.isActive ? copy.active : copy.inactive}</span>
                <AgentActivityControl agent={agent} workspace={workspace} locale={locale} refresh={refresh} />
                <AgentAssignmentControl agent={agent} workspace={workspace} locale={locale} refresh={refresh} />
              </li>
            ))}
          </ul>
        ) : <p className={subtleText}>{copy.noAgents}</p>}
      </section>
    </div>
  )
}

type Trace = { serialNumber: string | null; batchNumber: string | null; expiryDate: string | null; quantity: string }
type DispatchRow = { id: number; itemId: string; quantity: string; traceId: string }
type DispatchItem = CommercialAgentWorkspace["items"][number]
type Catalog = Record<string, Trace[] | "loading" | "failed">
type DispatchInput = {
  agentId: string
  sourceLocationId: string
  businessDate: string
  reference: string
  acknowledgement: string
  notes?: string
  lines: { itemId: string; quantity: string; batchNumber?: string; expiryDate?: string; serialNumber?: string }[]
}

function tracked(item: DispatchItem) {
  return item.trackBatches || item.trackSerialNumbers || item.trackExpiry
}

function traceId(trace: Trace) {
  return JSON.stringify([trace.serialNumber, trace.batchNumber, trace.expiryDate])
}

function traceText(trace: Partial<Trace>, copy: typeof commercialAgentsCopy.en) {
  return [
    trace.serialNumber && copy.serialNumber + " " + trace.serialNumber,
    trace.batchNumber && copy.batchNumber + " " + trace.batchNumber,
    trace.expiryDate && copy.expiryDate + " " + trace.expiryDate,
  ].filter(Boolean).join(" · ")
}

function newRow(id: number, item?: DispatchItem): DispatchRow {
  return { id, itemId: item?.id ?? "", quantity: item?.trackSerialNumbers ? "1" : "", traceId: "" }
}

function DispatchForm({ workspace, locale, refresh, refreshing }: FormProps) {
  const copy = commercialAgentsCopy[locale]
  const form = useRef<HTMLFormElement>(null)
  const nextRow = useRef(1)
  const [rows, setRows] = useState([newRow(0)])
  const [agentId, setAgentId] = useState("")
  const [locationId, setLocationId] = useState("")
  const [catalog, setCatalog] = useState<Catalog>({})
  const catalogRevision = useRef(0)
  const items = new Map(workspace.items.map(item => [item.id, item]))
  const options = workspace.items.map(item => ({ id: item.id, label: [locale === "fr" ? item.nameFr || item.nameEn : item.nameEn, item.sku, item.unitLabel || copy.baseUnit].join(" · ") }))
  const used = new Set(rows.map(row => row.itemId))
  const selectedTraces = new Set(rows.map(row => row.itemId + ":" + row.traceId))
  const agents = workspace.agents.filter((agent) => agent.isActive).map((agent) => ({ id: agent.id, label: `${agent.name} · ${agent.code}` }))
  const source = workspace.agents.find(agent => agent.id === agentId)?.assignments?.[0]?.sourceLocationId
  const locations = workspace.locations.filter((location) => location.canDispatch && (!source || location.id === source))
    .map((location) => ({ id: location.id, label: `${location.name} · ${location.code}` }))
  const recording = useRecordSubmission(async (input: DispatchInput) =>
    actionFeedback(await dispatchCommercialAgentStock(input)), () => {
    form.current?.reset()
    setRows([newRow(0)])
    setLocationId("")
    setAgentId("")
    catalogRevision.current++
    setCatalog({})
    refresh()
  })

  function update(id: number, changes: Partial<DispatchRow>) {
    setRows(current => current.map(row => row.id === id ? { ...row, ...changes } : row))
  }

  async function loadTraces(location: string, itemId: string) {
    const revision = catalogRevision.current
    setCatalog(current => ({ ...current, [itemId]: "loading" }))
    try {
      const result = await loadCommercialAgentTraceOptions({ locationId: location, itemId })
      if (!result.success || !result.data) throw new Error()
      const choices = result.data
      if (catalogRevision.current === revision) setCatalog(current => ({ ...current, [itemId]: choices }))
    } catch {
      if (catalogRevision.current === revision) setCatalog(current => ({ ...current, [itemId]: "failed" }))
    }
  }

  function changeLocation(location: string) {
    catalogRevision.current++
    setLocationId(location)
    setRows(current => current.map(row => ({ ...row, traceId: "" })))
    setCatalog({})
    if (location) for (const itemId of used) {
      const item = items.get(itemId)
      if (item && tracked(item)) void loadTraces(location, itemId)
    }
  }

  const selections = rows.map(row => {
    const item = items.get(row.itemId)
    const lookup = catalog[row.itemId]
    const choices = Array.isArray(lookup) ? lookup : []
    const trace = choices.find(option => traceId(option) === row.traceId)
    const quantity = decimalUnits(row.quantity, 3)
    const exceedsStock = trace && quantity > decimalUnits(trace.quantity, 3)
    const invalid = !item || quantity <= BigInt(0) || (tracked(item) && !trace) || exceedsStock
    return { row, item, lookup, choices, trace, exceedsStock, invalid }
  })
  const invalid = selections.some(selection => selection.invalid) || !agents.some(agent => agent.id === agentId) ||
    !locations.some(site => site.id === locationId)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (invalid) return
    const values = new FormData(event.currentTarget)
    const notes = formValue(values, "notes")
    void recording.submit({
      agentId: formValue(values, "agentId"),
      sourceLocationId: formValue(values, "sourceLocationId"),
      businessDate: formValue(values, "businessDate"),
      reference: formValue(values, "reference"),
      acknowledgement: formValue(values, "acknowledgement"),
      ...(notes ? { notes } : {}),
      lines: selections.map(({ row, trace }) => ({
        itemId: row.itemId, quantity: decimalInput(row.quantity),
        ...(trace?.batchNumber ? { batchNumber: trace.batchNumber } : {}),
        ...(trace?.expiryDate ? { expiryDate: trace.expiryDate } : {}),
        ...(trace?.serialNumber ? { serialNumber: trace.serialNumber } : {}),
      })),
    })
  }

  return (
    <form ref={form} onSubmit={submit} onChange={recording.clearFeedback} className={panelClass}>
      <div>
        <h2 className="font-semibold">{copy.newDispatch}</h2>
        <p className={`mt-1 ${subtleText}`}>{copy.dispatchInstructions}</p>
      </div>
      <fieldset disabled={recording.locked || refreshing} className="min-w-0 space-y-4">
        <div className={formGridClass}>
          <SelectField name="agentId" label={copy.agent} placeholder={copy.selectAgent} options={agents} value={agentId} onChange={id => {
            setAgentId(id)
            const allowed = workspace.agents.find(agent => agent.id === id)?.assignments?.[0]?.sourceLocationId
            if (allowed && locationId && allowed !== locationId) changeLocation("")
          }} />
          <SelectField name="sourceLocationId" label={copy.sourceLocation} placeholder={copy.selectLocation} options={locations} value={locationId} onChange={changeLocation} />
          <Field label={copy.dispatchDate}><Input type="date" name="businessDate" required defaultValue={workspace.businessDate} max={workspace.businessDate} className={controlClass} /></Field>
          <Field label={copy.paperReference}><Input name="reference" required maxLength={100} className={controlClass} /></Field>
          <Field label={copy.acknowledgement}><Input name="acknowledgement" required maxLength={100} className={controlClass} /></Field>
          <Field label={copy.dispatchNotes}><Textarea name="notes" maxLength={1000} className={controlClass} /></Field>
        </div>
        <p className={subtleText}>{copy.acknowledgementHelp}</p>
        <div>
          <h3 className="text-sm font-semibold">{copy.lines}</h3>
          <p className={`mt-1 ${subtleText}`}>{copy.dispatchItemScope}</p>
          {!workspace.items.length ? <p className={`mt-2 ${subtleText}`}>{copy.noEligibleItems}</p> : null}
        </div>
        <ul className="space-y-3">
          {selections.map(({ row, item, lookup, choices, exceedsStock }) => (
            <li key={row.id} className="grid min-w-0 gap-3 rounded-lg border border-[var(--dash-border-subtle)] p-3 sm:grid-cols-2 sm:items-end lg:grid-cols-3">
              <SelectField
                name={`item-${row.id}`}
                label={copy.product}
                placeholder={copy.selectProduct}
                value={row.itemId}
                options={options.filter(({ id }) => id === row.itemId || !used.has(id) || tracked(items.get(id)!))}
                onChange={(itemId) => {
                  const next = items.get(itemId)
                  update(row.id, newRow(row.id, next))
                  if (locationId && next && tracked(next) && !catalog[itemId]) void loadTraces(locationId, itemId)
                }}
              />
              {item && tracked(item) ? (
                <div className="min-w-0 space-y-2">
                  {!locationId ? <p className={subtleText}>{copy.selectLocation}</p>
                    : lookup === "loading" ? <p className={subtleText} role="status">{copy.traceLoading}</p>
                    : (
                      <>
                        {choices.length ? (
                          <SelectField
                            name={`trace-${row.id}`} label={copy.traceStock} placeholder={copy.selectTrace} value={row.traceId}
                            options={choices.filter(option => row.traceId === traceId(option) || !selectedTraces.has(row.itemId + ":" + traceId(option)))
                              .map(option => ({ id: traceId(option), label: `${traceText(option, copy)} · ${option.quantity} ${item.unitLabel || copy.baseUnit}` }))}
                            onChange={id => update(row.id, { traceId: id })}
                          />
                        ) : <p className={subtleText} role="alert">{lookup === "failed" ? copy.traceFailed : copy.noTraces}</p>}
                        {rows.find(other => other.itemId === row.itemId)?.id === row.id ? (
                          <Button type="button" variant="outline" className="dashboard-button-secondary h-auto min-h-10 whitespace-normal" onClick={() => {
                            setRows(current => current.map(entry => entry.itemId === item.id ? { ...entry, traceId: "" } : entry))
                            void loadTraces(locationId, item.id)
                          }}>{copy.reloadTraces}</Button>
                        ) : null}
                      </>
                    )}
                </div>
              ) : null}
              <div className="min-w-0 space-y-1">
                <DecimalField label={copy.quantity} value={row.quantity} required readOnly={item?.trackSerialNumbers} change={quantity => update(row.id, { quantity })} />
                {item && !item.trackSerialNumbers ? (
                  <AgentQuantityConverter key={item.id} unit={item} locale={locale} targets={[
                    { id: "dispatch", label: copy.quantity, apply: quantity => update(row.id, { quantity }) },
                  ]} />
                ) : item?.unitLabel && item.baseUnit && item.conversionRate ? (
                  <p className={subtleText}>1 {item.unitLabel} = {item.conversionRate} {item.baseUnit}</p>
                ) : null}
                {exceedsStock ? <p className="text-sm text-[var(--dash-danger)]" role="alert">{copy.exceedsSource}</p> : null}
              </div>
              {rows.length > 1 ? (
                <Button type="button" variant="outline" className="dashboard-button-secondary h-auto min-h-10 whitespace-normal" onClick={() => setRows((current) => current.filter((entry) => entry.id !== row.id))}>
                  {copy.removeLine}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        {rows.length < 500 && workspace.items.some(item => !used.has(item.id) || tracked(item)) ? (
          <Button type="button" variant="outline" className="dashboard-button-secondary" onClick={() => {
            const id = nextRow.current++
            setRows((current) => [...current, newRow(id)])
          }}>
            {copy.addLine}
          </Button>
        ) : null}
      </fieldset>
      <SaveControls copy={copy} label={copy.saveDispatch} saved={copy.savedDispatch} {...recording} disabled={refreshing || invalid || !agents.length || !locations.length} />
      {!agents.length ? <p className={subtleText}>{copy.noActiveAgents}</p> : null}
      {!locations.length ? <p className={subtleText}>{copy.noLocations}</p> : null}
    </form>
  )
}

type SettlementInput = {
  agentId: string
  posSessionId: string
  businessDate: string
  reference: string
  declaredCash: string
  countedCash: string
  cashReceiptReference?: string
  exceptionNote?: string
  inspected?: true
  replacesId?: string
  evidenceReference?: string
  lines: Allocation[]
}

const zero = BigInt(0)

function SettlementForm({ workspace, locale, refresh, refreshing }: FormProps) {
  const copy = commercialAgentsCopy[locale]
  const form = useRef<HTMLFormElement>(null)
  const [agentId, setAgent] = useState("")
  const [businessDate, setBusinessDate] = useState(workspace.businessDate)
  const [sessionId, setSession] = useState("")
  const [declaredCash, setDeclaredCash] = useState("")
  const [cashEntry, setCountedCash] = useState("")
  const [replacesId, setReplacesId] = useState("")
  const [inspected, setInspected] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, ProductDraft>>({})
  const locations = new Map(workspace.locations.map((location) => [location.id, location.name]))
  const agents = workspace.agents.map((agent) => ({ id: agent.id, label: `${agent.name} · ${agent.code}${agent.isActive ? "" : ` · ${copy.inactive}`}` }))
  const assignedSite = workspace.agents.find(agent => agent.id === agentId)?.assignments?.[0]?.locationId
  const sessions = workspace.sessions.filter(session => !assignedSite || assignedSite === session.locationId)
    .map((session) => ({ id: session.id, locationId: session.locationId, label: `${locations.get(session.locationId) ?? copy.location} · ${session.sessionNumber}` }))
  const siteId = sessions.find(session => session.id === sessionId)?.locationId
  const rejected = workspace.settlements.filter(record => record.status === "REJECTED" && record.awaitingCorrection && !record.replacementReference &&
    record.agentId === agentId && record.locationId === siteId)
  const replacement = rejected.find(record => record.id === replacesId)
  const countedCash = replacement?.countedCash ?? cashEntry
  const products = groupForSettlement(workspace.dispatches, agentId, businessDate, replacement, workspace.businessDate)
  const checked = products.filter(product => drafts[product.key])
  const unavailableSelections = Object.keys(drafts).length !== checked.length
  const checks = new Map(checked.map(product => [product.key, allocateProduct(product, drafts[product.key], workspace.businessDate)]))
  const results = [...checks.values()]
  const salesComplete = checked.every(({ key, retainedSale }) => retainedSale || !checks.get(key)?.sold || drafts[key].amount !== "")
  const total = results.reduce((sum, result) => sum + result.sales, zero)
  const expected = results.reduce((sum, result) => sum + result.expected, zero)
  const cash = decimalUnits(countedCash, 2)
  const declared = decimalUnits(declaredCash, 2)
  const receiptRequired = cash > zero
  const exceptionRequired = total !== declared || declared !== cash || results.some(result => result.exception)
  const requiresInspection = results.some(result => result.returns)
  const awaiting = results.some(result => result.awaiting)
  const needsEvidence = awaiting || results.some(result => result.quality)
  const lines = results.flatMap(result => result.allocations.map(allocation => allocation.line))
  const returnMismatch = Boolean(replacement && !preservesPhysicalReturns(replacement, lines))
  const invalid = !siteId || Boolean(replacesId && !replacement) || returnMismatch || !checked.length || unavailableSelections ||
    results.some(result => result.invalid) || lines.length > 500 || (requiresInspection && !inspected)

  function clearDraft() {
    form.current?.reset()
    setDrafts({})
    setReplacesId("")
    setInspected(false)
    setDeclaredCash("")
    setCountedCash("")
    setBusinessDate(workspace.businessDate)
  }

  const recording = useRecordSubmission(async (input: SettlementInput) =>
    actionFeedback(await submitCommercialAgentSettlement(input)), () => {
    clearDraft()
    refresh()
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (invalid) return
    const values = new FormData(event.currentTarget)
    const cashReceiptReference = formValue(values, "cashReceiptReference")
    const exceptionNote = formValue(values, "exceptionNote")
    const evidenceReference = formValue(values, "evidenceReference")
    void recording.submit({
      agentId,
      posSessionId: sessionId,
      businessDate,
      reference: formValue(values, "reference"),
      declaredCash: decimalInput(declaredCash),
      countedCash: decimalInput(countedCash),
      ...(cashReceiptReference ? { cashReceiptReference } : {}),
      ...(exceptionNote ? { exceptionNote } : {}),
      ...(evidenceReference ? { evidenceReference } : {}),
      ...(requiresInspection ? { inspected: true } : {}),
      ...(replacement ? { replacesId: replacement.id } : {}),
      lines,
    })
  }

  function selectProduct(key: string, selected: boolean) {
    setInspected(false)
    setDrafts(current => {
      const entries = { ...current }
      if (selected) entries[key] = { amount: "", quantities: {} }
      else delete entries[key]
      return entries
    })
  }

  function setQuantities(key: string, partId: string, quantities: ProductDraft["quantities"][string]) {
    setInspected(false)
    setDrafts(current => ({
      ...current, [key]: { ...current[key], quantities: { ...current[key].quantities, [partId]: quantities } },
    }))
  }

  function changeAgent(id: string) {
    if (agentId) clearDraft()
    const assignment = workspace.agents.find(agent => agent.id === id)?.assignments?.[0]
    if (assignment?.locationId && siteId !== assignment.locationId) setSession("")
    setAgent(id)
  }

  const amount = (value: bigint) => moneyText(value, workspace.currency, locale)

  return (
    <form ref={form} onSubmit={submit} onChange={recording.clearFeedback} className={panelClass}>
      <div>
        <h2 className="font-semibold">{copy.newSettlement}</h2>
        <p className={`mt-1 ${subtleText}`}>{copy.settlementInstructions}</p>
        <p className={`mt-1 ${subtleText}`}>{copy.pendingStockReview}</p>
      </div>
      <fieldset disabled={recording.locked || refreshing} className="min-w-0 space-y-4">
        <div className={formGridClass}>
          <SelectField name="agentId" label={copy.agent} placeholder={copy.selectAgent} options={agents} value={agentId} onChange={changeAgent} />
          <SelectField name="posSessionId" label={copy.register} placeholder={copy.selectRegister} options={sessions} value={sessionId}
            onChange={id => {
              if (replacesId) clearDraft()
              setSession(id)
              setInspected(false)
            }} />
          {rejected.length || replacesId ? (
            <SelectField label={copy.correction} placeholder={copy.newEntry} value={replacesId}
              options={[
                ...(replacesId && !replacement ? [{ id: replacesId, label: copy.unavailable }] : []),
                ...rejected.map(record => ({ id: record.id, label: `${record.reference} · ${record.businessDate}` })),
              ]}
              onChange={id => {
                clearDraft()
                setReplacesId(id)
                setBusinessDate(rejected.find(record => record.id === id)?.businessDate ?? workspace.businessDate)
              }}
            />
          ) : null}
          <Field label={copy.businessDate}>
            <Input type="date" name="businessDate" value={businessDate} onChange={event => setBusinessDate(event.target.value)}
              readOnly={products.some(product => product.retainedSale)} max={workspace.businessDate} required className={controlClass} />
          </Field>
          <Field label={copy.paperReference}><Input name="reference" maxLength={100} required className={controlClass} /></Field>
        </div>
        {agentId ? <p className={subtleText}>{copy.agentChangeClearsDraft}</p> : null}
        {replacesId && !replacement ? <p role="alert" className={subtleText}>{copy.correctionUnavailable}</p> : null}
        {replacement ? (
          <div className={`break-words ${subtleText}`}>
            <p>{copy.correctionHelp}</p>
            {replacement.reviewNote ? <p>{copy.rejectionReason} · {replacement.reviewNote}</p> : null}
          </div>
        ) : null}
        {!sessions.length ? (
          <p className={subtleText}>{copy.noRegisters} <Link href="/dashboard/pos" className="underline focus-visible:outline focus-visible:outline-2">{copy.openPos}</Link></p>
        ) : null}
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{copy.lines}</h3>
          <p className={subtleText}>{copy.incidentHelp}</p>
          {unavailableSelections ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <p role="alert">{copy.selectionUnavailable}</p>
              <Button type="button" variant="outline" className="dashboard-button-secondary h-auto min-h-10 whitespace-normal" onClick={() => {
                setDrafts(Object.fromEntries(checked.map(({ key }) => [key, drafts[key]])))
                setInspected(false)
              }}>{copy.clearUnavailable}</Button>
            </div>
          ) : null}
          {products.length ? (
            <ul className="space-y-2">
              {products.map(({ item, parts, key, available, retainedSale }) => {
                const draft = drafts[key]
                const check = checks.get(key)
                const sources = parts.flatMap(part => part.sources)
                const unit = item.unitLabel || copy.baseUnit
                return (
                  <li key={key} className="min-w-0 rounded-lg border border-[var(--dash-border-subtle)] p-3">
                    <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1 h-5 w-5 shrink-0 focus-visible:outline focus-visible:outline-2"
                        checked={draft !== undefined}
                        onChange={event => selectProduct(key, event.target.checked)}
                      />
                      <span className="min-w-0 break-words">
                        <span className="font-semibold">{item.itemName} · {item.sku}</span>
                        {sources.map(({ line, dispatch }) => (
                          <span key={line.id} className={`block tabular-nums ${subtleText}`}>
                            {dispatch.reference} · {dispatch.businessDate} · {locations.get(dispatch.sourceLocationId) ?? copy.location}
                            {traceText(line, copy) && ` · ${traceText(line, copy)}`}
                            {sources.length > 1 && ` · ${line.availableQuantity} ${unit}`}
                            {!replacement && line.availableQuantity !== line.remainingQuantity && ` · ${copy.heldForReview}`}
                            {line.recalled ? <span className="block font-semibold text-[var(--dash-warning)]">{copy.recalledStock}</span> : null}
                            <span className="block">
                              {copy.opening} {businessDate === workspace.businessDate ? line.opening ?? copy.noValue : copy.noValue}
                              {" · "}{copy.issued} {dispatch.businessDate !== businessDate ? "0" : businessDate === workspace.businessDate ? line.issued ?? line.quantity : line.quantity}
                              {" · "}{copy.authorizedCarryover} {businessDate === workspace.businessDate ? line.authorizedCarryover ?? copy.noValue : copy.noValue}
                              {" · "}{unit}
                            </span>
                          </span>
                        ))}
                        <span className={`block tabular-nums ${subtleText}`}>
                          {copy.availableQuantity} {decimalText(available, 3)} {unit} · {copy.referenceUnitPrice} {item.unitPrice} {workspace.currency}
                        </span>
                      </span>
                    </label>
                    {draft && check ? (
                      <fieldset className="mt-3 min-w-0 space-y-3">
                        <legend className="sr-only">{item.itemName} · {item.sku} · {item.unitPrice} {workspace.currency}</legend>
                        {parts.map(part => {
                          const { line, dispatch, received } = part.sources[0]
                          const quantities = draft.quantities[part.id] ?? {}
                          const outcomes = allowedOutcomes(line, workspace.businessDate)
                          const trace = traceText(line, copy)
                          return (
                            <fieldset key={part.id} className="min-w-0 space-y-1">
                              {trace || received ? (
                                <legend className="max-w-full break-words text-sm font-medium">
                                  {[dispatch.reference, trace, `${line.availableQuantity} ${unit}`,
                                    received && `${copy.receivedBefore} ${received} ${unit}`].filter(Boolean).join(" · ")}
                                </legend>
                              ) : null}
                              {line.expiryDate && line.expiryDate < workspace.businessDate ? <p className={subtleText}>{copy.expiredStock}</p> : null}
                              {retainedSale ? (
                                <>
                                  <p className={subtleText}>{copy.retainedSale}</p>
                                  <Field label={copy.sold}>
                                    <Input className={controlClass} value={retainedSale.soldQuantity} readOnly />
                                  </Field>
                                </>
                              ) : null}
                              {line.serialNumber && !retainedSale ? (
                                <SelectField label={`${copy.outcome} · ${line.serialNumber}`} placeholder={copy.stillHeld}
                                  options={outcomes.map(field => ({ id: field.key, label: copy[field.label] }))}
                                  value={Object.keys(quantities)[0] ?? ""}
                                  onChange={field => setQuantities(key, part.id, field ? { [field]: "1" } : {})}
                                />
                              ) : null}
                              {!line.serialNumber && (
                                <div className={formGridClass}>
                                  {outcomes.map(field => (
                                    <DecimalField key={field.key} label={copy[field.label]} value={quantities[field.key] ?? ""}
                                      change={value => setQuantities(key, part.id, { ...quantities, [field.key]: value })}
                                    />
                                  ))}
                                </div>
                              )}
                              {!line.serialNumber && (
                                <AgentQuantityConverter unit={line} locale={locale} targets={outcomes.map(field => ({
                                  id: field.key, label: copy[field.label],
                                  apply: value => setQuantities(key, part.id, { ...quantities, [field.key]: value }),
                                }))} />
                              )}
                              {check.overdrawn.has(part.id) ? <p className="text-sm text-[var(--dash-danger)]" role="alert">{copy.exceedsAvailable}</p> : null}
                            </fieldset>
                          )
                        })}
                        <div className={formGridClass}>
                          <DecimalField label={`${copy.salesAmount} (${workspace.currency})`} value={retainedSale?.lineAmount ?? draft.amount}
                            readOnly={Boolean(retainedSale)} money required={check.sold > zero}
                            change={value => setDrafts(current => ({ ...current, [key]: { ...current[key], amount: value } }))}
                          />
                        </div>
                        {check.invalidOutcome ? <p className={subtleText} role="alert">{copy.outcomeUnavailable}</p> : null}
                        {check.amountWithoutSale ? <p className={subtleText} role="alert">{copy.amountNeedsSale}</p> : null}
                        {!check.allocations.length ? <p className={subtleText}>{copy.enterDisposition}</p> : null}
                        {(retainedSale || draft.amount) && check.sales !== check.expected ? <p className={subtleText}>{copy.priceDifference} {amount(check.expected)}</p> : null}
                        {sources.length > 1 && check.allocations.length > 0 && !check.overdrawn.size ? (
                          <div className={`space-y-1 tabular-nums ${subtleText}`}>
                            <p className="font-medium">{copy.allocation}</p>
                            {check.allocations.map(({ source, line }) => (
                              <p key={line.dispatchLineId} className="break-words">
                                {[source.dispatch.reference, traceText(source.line, copy),
                                  ...quantityFields.filter(field => line[field.key] !== "0").map(field => `${copy[field.label]} ${line[field.key]} ${unit}`),
                                  line.soldQuantity !== "0" && !draft.amount ? copy.noValue : amount(decimalUnits(line.lineAmount, 2))].filter(Boolean).join(" · ")}
                              </p>
                            ))}
                          </div>
                        ) : null}
                        {!check.overdrawn.size ? <p className={`tabular-nums ${subtleText}`}>{copy.remaining} {decimalText(check.remaining, 3)} {unit}</p> : null}
                      </fieldset>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : <p className={subtleText}>{agentId ? copy.noOpenLines : copy.chooseSettlementAgent}</p>}
          {lines.length > 500 ? <p className={subtleText} role="alert">{copy.lineLimit}</p> : null}
          {returnMismatch ? <p className={subtleText} role="alert">{copy.returnMismatch}</p> : null}
          {checked.length ? <p className={subtleText}>{copy.carryHelp}</p> : null}
          {awaiting ? <p className={subtleText} role="status">{copy.awaitingHelp}</p> : null}
          {requiresInspection ? (
            <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
              <input type="checkbox" required checked={inspected} onChange={event => setInspected(event.target.checked)}
                className="h-5 w-5 shrink-0 focus-visible:outline focus-visible:outline-2" />
              {awaiting ? copy.inspectedPart : copy.inspected}
            </label>
          ) : null}
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{copy.cashHandover}</h3>
          <p className={subtleText}>{copy.registerHelp}</p>
          <div className={formGridClass}>
            <DecimalField label={`${copy.declared} (${workspace.currency})`} value={declaredCash} money required change={setDeclaredCash} />
            <DecimalField label={`${copy.count} (${workspace.currency})`} value={countedCash} money required readOnly={Boolean(replacement)} change={setCountedCash} />
            <Field label={copy.receiptReference}>
              <Input key={replacesId} name="cashReceiptReference" required={receiptRequired} disabled={!receiptRequired}
                defaultValue={replacement?.cashReceiptReference ?? ""} readOnly={Boolean(replacement)} maxLength={100} className={controlClass} />
            </Field>
          </div>
          {checked.length ? (
            <dl className={`${formGridClass} rounded-lg border border-[var(--dash-border-subtle)] p-3 text-sm tabular-nums`}>
              {[
                [copy.expectedSales, amount(expected)],
                [copy.draftSales, salesComplete ? amount(total) : copy.noValue],
                [copy.priceVariance, salesComplete ? amount(total - expected) : copy.noValue],
                [copy.declaredAgainstSales, salesComplete && declaredCash ? amount(declared - total) : copy.noValue],
                [copy.countedAgainstDeclared, countedCash && declaredCash ? amount(cash - declared) : copy.noValue],
                [copy.countedAgainstSales, salesComplete && countedCash ? amount(cash - total) : copy.noValue],
              ].map(([label, value]) => <div key={label}><dt className={subtleText}>{label}</dt><dd className="break-words font-medium">{value}</dd></div>)}
            </dl>
          ) : null}
          {receiptRequired ? <p className={subtleText}>{copy.receiptRequired}</p> : null}
          <Field label={copy.evidenceReference}><Input className={controlClass} name="evidenceReference" maxLength={100} required={needsEvidence} /></Field>
          {needsEvidence ? <p className={subtleText}>{copy.evidenceHelp}</p> : null}
          <Field label={copy.varianceReason}><Textarea name="exceptionNote" required={exceptionRequired} maxLength={1000} className={controlClass} /></Field>
          <p className={subtleText}>{copy.reasonHelp}</p>
        </div>
      </fieldset>
      <SaveControls copy={copy} label={copy.saveSettlement} saved={copy.savedSettlement} {...recording} disabled={refreshing || invalid} />
    </form>
  )
}
