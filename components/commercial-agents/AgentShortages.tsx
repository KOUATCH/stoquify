"use client"

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import {
  listCommercialAgentShortages, requestCommercialAgentShortage, reviewCommercialAgentShortage,
} from "@/actions/commercial-agents/commercial-agent-shortage.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import type {
  ShortageDecision, ShortageFilter, ShortageOperation, ShortagePage, ShortageRequest, ShortageReview, ShortageRow,
} from "@/services/commercial-agents/commercial-agent-shortage.contracts"
import { AgentIdentity, useAgentSubmission } from "./AgentIdentity"
import { Facts } from "./CommercialAgentHistoryDetails"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { controlClass, DecimalField, decimalInput, decimalUnits, Field, moneyText, SaveControls } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentsCopy
type Props = { workspace: CommercialAgentWorkspace; locale: Locale; refresh: () => void; refreshing: boolean; setBusy: (busy: boolean) => void }
type EntryProps = Omit<Props, "refresh"> & { row: ShortageRow; page: ShortagePage; saved: (message: string) => void }
type Line = ShortageRow["lines"][number]
type Scope = NonNullable<ShortageFilter["scope"]>

const scopeLabels = {
  en: { OPEN: "Open shortages", PENDING: "Awaiting review", ALL: "All records" },
  fr: { OPEN: "Écarts en cours", PENDING: "À contrôler", ALL: "Tous les dossiers" },
}
const actions = {
  en: { RECOVER: "Restock recovered goods", HOLD: "Quarantine recovered goods", SALE: "Report an omitted sale",
    WRITE_OFF: "Write off a company loss", CHARGE: "Record an accepted agent debt", REPAY: "Verify a repayment",
    DISPUTE: "Open a dispute", RESUME: "Resume after investigation" },
  fr: { RECOVER: "Remettre en stock les produits retrouvés", HOLD: "Isoler les produits retrouvés", SALE: "Déclarer une vente omise",
    WRITE_OFF: "Enregistrer une perte pour l’entreprise", CHARGE: "Enregistrer une dette reconnue par l’agent", REPAY: "Vérifier un remboursement",
    DISPUTE: "Ouvrir un litige", RESUME: "Reprendre après enquête" },
}
const guidance = {
  en: {
    RECOVER: "Check the identity and condition of every recovered unit before returning it to saleable stock at this sales point.",
    HOLD: "Recovered goods stay unavailable. After approval, use Quarantine and settlement corrections for the new slip.",
    SALE: "Approval creates a separate sale. Post and reconcile it in Agent Finance. The original cash count stays unchanged.",
    WRITE_OFF: "Approval removes the goods from custody and records the company’s loss at the carrying value calculated at approval.",
    CHARGE: "Use the amount and reference on the agent’s signed acceptance. Approval requires an exact match with the stock’s carrying value. Payroll stays unchanged.",
    REPAY: "In Accounting, post a cash or bank receipt with the charge reference and credit the same receivable account. Verify each receipt in full.",
    DISPUTE: "Document the disagreement. Approval pauses further shortage resolutions and preserves the balances.",
    RESUME: "Attach the investigation outcome. Approval allows another request and leaves quantities and balances unchanged.",
  },
  fr: {
    RECOVER: "Contrôlez l’identité et l’état de chaque produit retrouvé avant sa remise en vente dans ce point de vente.",
    HOLD: "Ces produits restent indisponibles. Après approbation, traitez le nouveau bordereau dans Quarantaine et corrections.",
    SALE: "L’approbation crée une vente distincte. Comptabilisez et rapprochez cette vente dans les finances des agents. Le comptage initial reste inchangé.",
    WRITE_OFF: "L’approbation sort les produits du stock confié et enregistre la perte de l’entreprise à la valeur comptable calculée à cette date.",
    CHARGE: "Indiquez le montant et la référence de l’accord signé de l’agent. L’approbation exige que le montant corresponde à la valeur comptable du stock. Aucune retenue sur salaire.",
    REPAY: "En comptabilité, enregistrez un reçu de caisse ou de banque avec la référence de la dette et créditez le même compte de créance. Vérifiez chaque reçu en totalité.",
    DISPUTE: "Documentez le désaccord. L’approbation suspend le traitement de l’écart et conserve les soldes.",
    RESUME: "Joignez les conclusions de l’enquête. L’approbation autorise une nouvelle demande sans modifier les quantités ni les soldes.",
  },
}
const summary = "min-h-11 cursor-pointer break-words rounded-lg py-3 text-sm font-semibold focus-visible:outline focus-visible:outline-2"
const hint = "text-sm text-[var(--dash-text-soft)]"
const grid = "grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3"
const block = "min-w-0 space-y-3 border-t border-[var(--dash-border-subtle)] pt-3"
const secondary = "dashboard-button-secondary h-auto min-h-11 whitespace-normal"
const read = (form: FormData, key: string) => String(form.get(key) ?? "").trim()
const lineLabel = (line: Line) => [line.sku, line.itemName, line.dispatchReference ?? line.dispatchLineId,
  line.batchNumber, line.serialNumber, line.expiryDate].filter(Boolean).join(" · ")
function money(value: string, row: ShortageRow, locale: Locale) {
  return moneyText(decimalUnits(value, 2), row.currency, locale)
}

export function AgentShortages(props: Props) {
  const [opened, setOpened] = useState(false)
  if (!props.workspace.settlementsVisible) return null
  return <details id="agent-shortages" className={`${dashboardPanelClass} space-y-3 p-4`}
    onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary className={summary} onClick={() => setOpened(true)}>
      {props.locale === "fr" ? "Produits manquants et écarts de caisse" : "Missing stock and cash shortages"}
    </summary>
    {opened && <Queue {...props} />}
  </details>
}

function Queue({ workspace, refresh, setBusy, refreshing, locale }: Props) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [filter, setFilter] = useState<ShortageFilter>({ page: 0, scope: "OPEN" })
  const [notice, setNotice] = useState("")
  const feedback = useRef<HTMLParagraphElement>(null)
  const [locked, setLocked] = useState(false)
  const [result, setResult] = useState<{ filter: ShortageFilter; workspace: CommercialAgentWorkspace; page?: ShortagePage; error?: string }>()
  // Keep the exact request for uncertain retries only while the same user and scope remain authorized.
  const source = locked && result && result.workspace.historyScope === workspace.historyScope && result.workspace.userId === workspace.userId
    ? result.workspace : workspace
  const current = result?.workspace === source && result.filter === filter ? result : undefined
  const page = current?.page
  const disabled = refreshing || locked || !current
  const lock = useCallback((busy: boolean) => {
    if (busy) setNotice("")
    setLocked(busy)
    setBusy(busy)
  }, [setBusy])

  useEffect(() => {
    let active = true
    const failed = fr ? "Lecture des écarts impossible. Réessayez." : "Could not load shortages. Try again."
    void listCommercialAgentShortages(filter).then(response => {
      if (!active) return
      const base = { workspace: source, filter }
      if (!response.success) setResult({ ...base, error: response.status === 403 ? copy.permissionDenied : response.status === 401 ? copy.staleSession : failed })
      else if (!source.historyScope || source.historyScope !== response.data.historyScope) setResult({ ...base, error: copy.staleSession })
      else setResult({ ...base, page: response.data })
    }).catch(() => { if (active) setResult({ workspace: source, filter, error: failed }) })
    return () => { active = false }
  }, [filter, source, fr, copy])

  function saved(message: string) {
    setNotice(message)
    setFilter({ ...filter })
    refresh()
    feedback.current?.focus()
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const term = read(data, "shortageSearch")
    setNotice("")
    setFilter({ page: 0, scope: read(data, "scope") as Scope, ...(term && { search: term }) })
  }

  return <>
    <form onSubmit={search}>
      <fieldset className={`${grid} items-end`} disabled={disabled}>
        <Field label={fr ? "Rechercher un agent ou une référence" : "Find an agent or reference"}>
          <Input className={controlClass} name="shortageSearch" maxLength={100} type="search" />
        </Field>
        <Field label={fr ? "Filtre des écarts" : "Shortage filter"}>
          <select name="scope" className={controlClass} defaultValue="OPEN">
            {Object.entries(scopeLabels[locale]).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
          </select>
        </Field>
        <Button className={secondary} type="submit" variant="outline">{fr ? "Afficher les écarts" : "Show shortages"}</Button>
      </fieldset>
    </form>
    <p ref={feedback} tabIndex={-1} role="status" className="text-sm empty:hidden">
      {notice || (!current ? (fr ? "Chargement des écarts…" : "Loading shortages…") : "")}
    </p>
    {current?.error && <p role="alert">{current.error}</p>}
    {page && <>
      <p className={hint} role="status">{scopeLabels[locale][filter.scope ?? "OPEN"]} · {page.count} · Page {filter.page + 1}
        {filter.search && ` · ${filter.search}`}</p>
      {!page.rows.length && <p className={hint}>{fr ? "Aucun dossier pour ces critères. Modifiez le filtre ou effacez la recherche."
        : "No matching records. Change the filter or clear the search."}</p>}
      {page.rows.map(row => <RecordDetails key={row.id} {...{ workspace, page, row, locale, saved }} refreshing={disabled} setBusy={lock} />)}
      {(filter.page > 0 || page.hasMore) && <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className={secondary} disabled={disabled || !filter.page}
          onClick={() => setFilter({ ...filter, page: filter.page - 1 })}>{fr ? "Écarts précédents" : "Previous shortages"}</Button>
        <Button type="button" variant="outline" className={secondary} disabled={disabled || !page.hasMore}
          onClick={() => setFilter({ ...filter, page: filter.page + 1 })}>{fr ? "Écarts suivants" : "Next shortages"}</Button>
      </div>}
    </>}
  </>
}

function RecordDetails(props: EntryProps) {
  const { row, workspace, locale, page } = props
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [opened, setOpened] = useState(false)
  const pending = row.decisions.some(item => item.status === "PENDING")
  const agent = workspace.agents.find(a => a.id === row.agentId)
  const site = workspace.locations.find(l => l.id === row.locationId)
  const amount = (value: string) => money(value, row, locale)
  const cashOpen = decimalUnits(row.cashShort, 2) > BigInt(0)
  return <details className="min-w-0 rounded-lg border border-[var(--dash-border-subtle)] px-3"
    onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary className={summary} onClick={() => setOpened(true)}>
      {fr ? "Examiner" : "Review"} {row.reference} · {agent?.name ?? row.agentId} · {row.businessDate}
      {row.disputed && (fr ? " · Litige" : " · Disputed")}
      {pending && ` · ${copy.submitted}`}
    </summary>
    {opened && <div className="space-y-3 break-words pb-3">
      <Facts values={[[copy.code, agent?.code ?? row.agentId], [copy.location, site?.name ?? row.locationId],
        [copy.receiptReference, row.cashReceiptReference ?? copy.noValue],
        [copy.recordedSales, amount(row.salesTotal)], [copy.declared, amount(row.declaredCash)], [copy.count, amount(row.countedCash)],
        [fr ? "Manquant au comptage" : "Short at handover", amount(row.cashShort)],
        [fr ? "Encaissements vérifiés" : "Verified collections", row.verified == null ? copy.noValue : amount(row.verified)],
        [fr ? "Solde des ventes à encaisser" : "Outstanding sales", row.outstanding == null ? copy.noValue : amount(row.outstanding)]]} />
      {cashOpen && row.outstanding != null && decimalUnits(row.outstanding, 2) === BigInt(0) && <p className={hint}>
        {fr ? "Les encaissements vérifiés couvrent la vente. Le manquant initial reste visible."
          : "Verified collections cover the sale. The original shortage remains visible."}
      </p>}
      {(row.outstanding != null ? decimalUnits(row.outstanding, 2) > BigInt(0) : cashOpen) && <p className={hint}>
        {row.posted
          ? fr ? "Rapprochez les reçus comptabilisés dans les finances des agents. Les encaissements ultérieurs ne changent pas le comptage initial."
            : "Reconcile posted receipts in Agent Finance. Later collections leave the original count unchanged."
          : fr ? "Comptabilisez la vente dans les finances des agents avant de rapprocher les versements."
            : "Post the sale in Agent Finance before matching deposits."}
      </p>}
      {row.openLines.map(open => {
        const line = row.lines.find(l => l.dispatchLineId === open.dispatchLineId)
        if (!line) return null
        return <div className={block} key={open.dispatchLineId}>
          <p className="text-sm font-medium">{lineLabel(line)}</p>
          <Facts values={[[fr ? "Manquant déclaré" : "Originally missing", `${line.missingQuantity} ${line.unitLabel || copy.baseUnit}`],
            [fr ? "Reste à justifier" : "Still missing", `${open.remaining} ${line.unitLabel || copy.baseUnit}`]]} />
          {!open.canRelease && <p className={hint}>{fr ? "Remise en vente bloquée. Isolez les produits retrouvés."
            : "Restocking is blocked. Quarantine recovered goods."}</p>}
        </div>
      })}
      {row.disputed && <p className="text-sm font-medium">{fr ? "Litige en cours. Documentez la conclusion avant la reprise."
        : "Dispute open. Document the outcome before resuming."}</p>}
      {row.decisions.map(item => <Decision {...props} item={item} key={item.id} />)}
      {!pending && row.allowed.length > 0 && <RequestForm {...props} key={row.version} />}
      {!pending && row.decisions.some(item => item.outstanding != null && decimalUnits(item.outstanding, 2) > BigInt(0)) &&
        !page.receipts.some(receipt => row.decisions.some(item => item.id === receipt.chargeId)) && <p className={hint}>{guidance[locale].REPAY}</p>}
    </div>}
  </details>
}

function useSubmission<T>(action: (request: T) => Promise<{ success: boolean; status?: number; code?: string | null }>,
  { saved, setBusy }: EntryProps, message: string) {
  const recording = useAgentSubmission(action, () => saved(message))
  useEffect(() => {
    if (!recording.locked) return
    setBusy(true)
    return () => setBusy(false)
  }, [recording.locked, setBusy])
  return recording
}

function Evidence({ locale, review = false }: { locale: Locale; review?: boolean }) {
  const fr = locale === "fr"
  const evidence = review ? (fr ? "Justificatif du contrôle" : "Review evidence reference") : (fr ? "Justificatif de la demande" : "Request evidence reference")
  const reason = review ? (fr ? "Motif du contrôle" : "Review reason") : (fr ? "Motif de la demande" : "Request reason")
  return <>
    {!review && <Field label={fr ? "Référence de la demande" : "Request reference"}>
      <Input className={controlClass} name="reference" required maxLength={100} />
    </Field>}
    <Field label={evidence}><Input className={controlClass} name="evidence" required maxLength={160} /></Field>
    <Field label={reason}><Textarea className={controlClass} name="reason" required minLength={3} maxLength={1000} /></Field>
  </>
}

function RequestForm(props: EntryProps) {
  const { row, page, workspace, locale, refreshing } = props
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [operation, setOperation] = useState<ShortageOperation | "">("")
  const [selection, setSelection] = useState("")
  const [quantity, setQuantity] = useState("")
  const [amount, setAmount] = useState("")
  const [receiptId, setReceiptId] = useState("")
  const message = fr ? "Demande transmise pour contrôle." : "Shortage request submitted for review."
  const recording = useSubmission<ShortageRequest>(requestCommercialAgentShortage, props, message)
  const inspection = operation === "RECOVER" || operation === "HOLD"
  const needsPos = inspection || operation === "SALE"
  const stock = needsPos || operation === "WRITE_OFF" || operation === "CHARGE"
  const eligible = row.openLines.filter(line => (operation !== "RECOVER" && operation !== "SALE") || line.canRelease)
  const remaining = eligible.find(line => line.dispatchLineId === selection)?.remaining
  const product = row.lines.find(line => line.dispatchLineId === selection)
  const sessions = workspace.sessions.filter(session => session.locationId === row.locationId)
  const receipts = page.receipts.filter(receipt => row.decisions.some(item => item.id === receipt.chargeId))
  const receipt = receipts.find(r => r.receiptLineId === receiptId)
  const over = remaining && decimalUnits(quantity, 3) > decimalUnits(remaining, 3)
  const invalid = !operation || !row.allowed.includes(operation) || (needsPos && !sessions.length) ||
    (stock && (!product || !remaining || over || decimalUnits(quantity, 3) <= BigInt(0))) ||
    ((operation === "SALE" || operation === "CHARGE") && decimalUnits(amount, 2) <= BigInt(0)) || (operation === "REPAY" && !receipt) ||
    (operation === "CHARGE" && !page.accounts.length)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (invalid || !operation || recording.locked || refreshing) return
    const data = new FormData(event.currentTarget)
    const base = { settlementId: row.id, version: row.version, reference: read(data, "reference"),
      reason: read(data, "reason"), evidenceReference: read(data, "evidence") }
    const line = { dispatchLineId: selection, quantity: decimalInput(quantity) }
    const posSessionId = read(data, "session")
    if (operation === "DISPUTE" || operation === "RESUME") void recording.submit({ ...base, operation })
    else if (operation === "REPAY" && receipt) void recording.submit({ ...base, operation, chargeId: receipt.chargeId,
      receiptLineId: receipt.receiptLineId, amount: receipt.amount })
    else if (operation === "SALE") void recording.submit({ ...base, ...line, operation, posSessionId, amount: decimalInput(amount) })
    else if (operation === "WRITE_OFF") void recording.submit({ ...base, ...line, operation })
    else if (operation === "CHARGE" && data.has("ack")) void recording.submit({ ...base, ...line, operation,
      amount: decimalInput(amount), receivableAccountId: read(data, "account"), acknowledged: true })
    else if ((operation === "RECOVER" || operation === "HOLD") && data.has("inspected")) {
      void recording.submit({ ...base, ...line, operation, posSessionId, inspected: true })
    }
  }

  return <form onSubmit={submit} className={block}>
    <fieldset className="min-w-0 space-y-3" disabled={refreshing || recording.locked}>
      <Field label={fr ? "Traitement de l’écart" : "Shortage action"}>
        <select className={controlClass} value={operation} required onChange={event => {
          setOperation(event.target.value as typeof operation)
          setSelection("")
          setQuantity("")
          setAmount("")
          setReceiptId("")
          recording.clearFeedback()
        }}>
          <option value="">{fr ? "Sélectionner une action" : "Select an action"}</option>
          {row.allowed.map(id => <option key={id} value={id}>{actions[locale][id]}</option>)}
        </select>
      </Field>
      {operation && <div key={operation} className="space-y-3">
        <p className={hint}>{guidance[locale][operation]}</p>
        {needsPos && <p className={hint}>{fr
          ? "La session de caisse du point de vente d’origine doit rester ouverte jusqu’à l’approbation."
          : "Keep the POS session at the original sales point open until approval."}</p>}
        {stock && <Field label={fr ? "Ligne de stock manquant" : "Missing stock line"}>
          <select className={controlClass} value={selection} required onChange={event => {
            const id = event.target.value
            setSelection(id)
            setQuantity(row.lines.find(l => l.dispatchLineId === id)?.serialNumber ? "1" : "")
            setAmount("")
          }}>
            <option value="">{copy.selectProduct}</option>
            {eligible.map(open => {
              const line = row.lines.find(l => l.dispatchLineId === open.dispatchLineId)
              return line && <option key={open.dispatchLineId} value={open.dispatchLineId}>
                {lineLabel(line)} · {open.remaining} {line.unitLabel || copy.baseUnit}
              </option>
            })}
          </select>
        </Field>}
        {operation === "REPAY" && (receipts.length ? <Field label={fr ? "Reçu comptabilisé" : "Posted repayment receipt"}>
          <select className={controlClass} required value={receiptId} onChange={event => setReceiptId(event.target.value)}>
            <option value="">{fr ? "Choisissez le reçu" : "Select a receipt"}</option>
            {receipts.map(r => <option key={r.receiptLineId} value={r.receiptLineId}>
              {row.decisions.find(d => d.id === r.chargeId)?.reference} · {r.label} · {money(r.amount, row, locale)}
            </option>)}
          </select>
        </Field> : <p className={hint}>{fr ? "Aucun reçu admissible." : "No eligible posted receipt."}</p>)}
        <div key={selection || receiptId} className="space-y-3">
          {stock && product && <>
            <p className="text-sm font-medium">{lineLabel(product)} · {remaining} {product.unitLabel || copy.baseUnit}</p>
            <div className={grid}>
              <DecimalField label={fr ? "Quantité à régulariser" : "Quantity to resolve"} value={quantity}
                change={setQuantity} readOnly={Boolean(product.serialNumber)} required />
              {needsPos && (sessions.length ? <Field label={copy.register}>
                <select name="session" className={controlClass} required defaultValue="">
                  <option value="">{copy.selectRegister}</option>
                  {sessions.map(s => <option key={s.id} value={s.id}>{s.sessionNumber}</option>)}
                </select>
              </Field> : <p role="alert">{copy.noRegisters}</p>)}
              {operation === "SALE" && <DecimalField label={`${fr ? "Vente brute omise" : "Unreported gross sale"} (${row.currency})`}
                value={amount} change={setAmount} money required />}
              {operation === "CHARGE" && <DecimalField label={`${fr ? "Montant reconnu par l’agent" : "Amount accepted by agent"} (${row.currency})`}
                value={amount} change={setAmount} money required />}
              {operation === "CHARGE" && (page.accounts.length ? <Field label={fr ? "Compte de créance" : "Agent receivable account"}>
                <select className={controlClass} name="account" required defaultValue="">
                  <option value="">{fr ? "Sélectionner un compte" : "Select an account"}</option>
                  {page.accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
                </select>
              </Field> : <p role="alert">{fr ? "Aucun compte de créance admissible." : "No eligible receivable account."}</p>)}
            </div>
            {over && <p role="alert">{fr ? "La quantité dépasse le solde manquant." : "Quantity exceeds the missing balance."}</p>}
            {inspection && <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="inspected" required />
              {fr ? "J’ai inspecté les produits retrouvés et vérifié leur identité." : "I inspected the recovered goods and checked their identity."}
            </label>}
            {operation === "CHARGE" && <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="ack" required />
              {fr ? "J’ai vérifié l’accord signé de l’agent." : "I checked the agent’s signed acceptance."}
            </label>}
          </>}
          {(!stock || product) && <div className={grid}><Evidence locale={locale} /></div>}
        </div>
      </div>}
    </fieldset>
    {operation && <>
      <AgentIdentity recording={recording} locale={locale} />
      <SaveControls copy={copy} {...recording} label={fr ? "Soumettre le traitement" : "Submit shortage request"} saved={message}
        disabled={refreshing || invalid || recording.needsAuth} />
    </>}
  </form>
}

function Decision({ item, ...props }: EntryProps & { item: ShortageDecision }) {
  const { page, row, locale, refreshing } = props
  const copy = commercialAgentsCopy[locale]
  const fr = locale === "fr"
  const message = fr ? "Décision enregistrée." : "Shortage decision recorded."
  const recording = useSubmission<ShortageReview>(reviewCommercialAgentShortage, props, message)
  const [decision, setDecision] = useState<ShortageReview["decision"] | "">("")
  const pending = item.status === "PENDING"
  const status = pending ? copy.submitted : item.status === "APPROVED" ? copy.approved : copy.rejected
  const line = row.lines.find(l => l.dispatchLineId === item.dispatchLineId)
  const open = row.openLines.find(l => l.dispatchLineId === item.dispatchLineId)
  const approval = decision === "APPROVED"
  const incomplete = (item.operation === "CHARGE" && (!item.receivableAccountId || item.amount == null)) ||
    (item.operation === "REPAY" && (!item.receiptLineId || !item.chargeId || item.amount == null))
  const stale = incomplete || (item.dispatchLineId != null && (!line || !open || ((item.operation === "RECOVER" || item.operation === "SALE") && !open.canRelease) ||
    decimalUnits(item.quantity ?? "0", 3) > decimalUnits(open.remaining, 3)))
  const values: [string, string][] = []
  if (item.quantity) values.push([copy.quantity, `${item.quantity} ${line?.unitLabel || copy.baseUnit}`])
  if (item.amount != null) values.push([item.operation === "CHARGE" ? (fr ? "Montant reconnu par l’agent" : "Amount accepted by agent")
    : (fr ? "Montant" : "Amount"), money(item.amount, row, locale)])
  if (item.chargeId) values.push([fr ? "Dette de l’agent" : "Agent debt", row.decisions.find(d => d.id === item.chargeId)?.reference ?? item.chargeId])
  if (item.receivableAccountId) values.push([fr ? "Compte de créance" : "Agent receivable account",
    page.accounts.find(account => account.id === item.receivableAccountId)?.label ?? item.receivableAccountId])
  if (item.receiptLineId) values.push([fr ? "Ligne du reçu" : "Receipt line", item.receiptLineId])
  if (item.posSessionId) values.push([copy.register, item.posSessionId])
  if (item.carryingValue != null) values.push([fr ? "Valeur comptable" : "Carrying value", money(item.carryingValue, row, locale)])
  if (item.outstanding != null) values.push([fr ? "Dette restant à rembourser" : "Agent debt remaining", money(item.outstanding, row, locale)])
  if (item.supplementaryReference) values.push([fr ? "Bordereau complémentaire" : "Supplementary slip", item.supplementaryReference])
  if (item.stockEventId) values.push([fr ? "Mouvement de stock" : "Stock event", item.stockEventId])
  if (item.adjustmentId) values.push([fr ? "Ajustement de stock" : "Stock adjustment", item.adjustmentId])
  if (item.journalEntryId) values.push([fr ? "Écriture comptable" : "Journal entry", item.journalEntryId])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    if (refreshing || recording.locked || !decision || (approval && (stale || !data.has("confirm")))) return
    void recording.submit({ shortageId: item.id, decision, reason: read(data, "reason"), evidenceReference: read(data, "evidence") })
  }

  return <article className={block}>
    <h3 className="text-sm font-semibold">{item.reference} · {actions[locale][item.operation]} · {status}</h3>
    {item.reversalReference && <p className="break-words text-sm font-medium">{fr ? "Contrepassée" : "Reversed"} · {item.reversalReference}</p>}
    {line && <p className="text-sm">{lineLabel(line)}</p>}
    {values.length > 0 && <Facts values={values} />}
    <Facts values={[[fr ? "Demandeur" : "Requested by", item.requestedById], [fr ? "Date de la demande" : "Requested at", item.createdAt],
      [fr ? "Justificatif de la demande" : "Request evidence reference", item.evidenceReference],
      [fr ? "Motif de la demande" : "Request reason", item.reason]]} />
    {!pending && <Facts values={[[fr ? "Contrôlé par" : "Reviewed by", item.reviewedById ?? copy.noValue],
      [fr ? "Date de contrôle" : "Reviewed at", item.reviewedAt ?? copy.noValue],
      [fr ? "Justificatif du contrôle" : "Review evidence reference", item.reviewEvidence ?? copy.noValue],
      [fr ? "Motif du contrôle" : "Review reason", item.reviewNote ?? copy.noValue]]} />}
    {pending && !item.canReview && <p className={hint}>{copy.selfReview}</p>}
    {pending && item.canReview && <form className="space-y-3" onSubmit={submit}>
      {stale ? <p role="alert">{incomplete
        ? fr ? "Données financières indisponibles. Vérifiez votre accès avant toute décision." : "Financial evidence unavailable. Check your access before deciding."
        : fr ? "Le stock a changé. Seul le rejet est possible." : "The stock has changed. Only rejection is available."}</p>
        : <p className={hint}>{guidance[locale][item.operation]}</p>}
      <fieldset disabled={refreshing || recording.locked} className={grid}>
        <Field label={fr ? "Décision sur l’écart" : "Shortage decision"}>
          <select className={controlClass} value={decision} onChange={event => setDecision(event.target.value as typeof decision)} required>
            <option value="">{copy.selectReviewDecision}</option>
            <option value="APPROVED" disabled={stale}>{fr ? "Approuver" : "Approve"}</option>
            <option value="REJECTED">{fr ? "Rejeter" : "Reject"}</option>
          </select>
        </Field>
        <Evidence locale={locale} review />
        {approval && <label className="col-span-full flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" name="confirm" required />
          {fr ? "Je confirme avoir contrôlé les justificatifs et j’autorise cette action."
            : "I confirm that I checked the evidence and authorize this action."}
        </label>}
      </fieldset>
      <AgentIdentity recording={recording} locale={locale} prompt={fr ? "Vérifiez votre identité avant de confirmer cette décision."
        : "Verify your identity before confirming this decision."} />
      <SaveControls {...recording} copy={copy} label={fr ? "Enregistrer la décision" : "Record shortage decision"} saved={message}
        disabled={refreshing || recording.needsAuth || !decision || (approval && stale)} />
    </form>}
  </article>
}
