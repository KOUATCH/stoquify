"use client"

import { useCallback, useEffect, useState, type FormEvent } from "react"
import {
  listCommercialAgentChanges, requestCommercialAgentChange, reviewCommercialAgentChange,
} from "@/actions/commercial-agents/commercial-agent-changes.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import type {
  AgentChange, AgentChangeFilter, AgentChangePage, AgentChangeRequest, AgentChangeReview, AgentChangeRow,
} from "@/services/commercial-agents/commercial-agent-changes.contracts"
import { AgentIdentity, useAgentSubmission } from "./AgentIdentity"
import { Facts, SalesFacts, traceFacts } from "./CommercialAgentHistoryDetails"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { actionFeedback, controlClass, DecimalField, decimalInput, decimalUnits, Field, moneyText, SaveControls, useRecordSubmission } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentsCopy
type Props = { workspace: CommercialAgentWorkspace; locale: Locale; refreshing: boolean; setBusy: (value: boolean) => void; refresh: () => void }
type EntryProps = Omit<Props, "workspace" | "refresh"> & { row: AgentChangeRow; saved: (message: string) => void }
type Line = AgentChangeRow["lines"][number]
type Hold = AgentChangeRow["holds"][number]
type Operation = AgentChangeRequest["operation"]

const summary = "cursor-pointer break-words rounded-lg py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2"
const hint = "text-sm text-[var(--dash-text-soft)]"
const border = "border-t border-[var(--dash-border-subtle)] pt-3"
const grid = "grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3"
const secondary = "dashboard-button-secondary h-auto min-h-11 whitespace-normal"
const actions = {
  en: { RELEASE: "Release to saleable stock", DISPOSE: "Dispose of held goods", CORRECT: "Correct reported amounts" },
  fr: { RELEASE: "Remettre en stock vendable", DISPOSE: "Mettre au rebut", CORRECT: "Corriger les montants déclarés" },
}
function conditionText(condition: Hold["condition"], locale: Locale) {
  const copy = commercialAgentsCopy[locale]
  return { DAMAGED: copy.damaged, QUALITY: copy.quality, EXPIRED: copy.expired }[condition]
}

function lineLabel(line: Line) {
  return [line.sku, line.itemName, line.dispatchReference ?? line.dispatchLineId, line.batchNumber, line.serialNumber, line.expiryDate].filter(Boolean).join(" · ")
}

function operationHint(operation: Operation, fr: boolean) {
  if (operation === "DISPOSE") return fr
    ? "La mise au rebut est définitive. Son approbation exige le droit de comptabiliser et une période ouverte. Elle enregistre ensemble la sortie de stock et la perte."
    : "Disposal is permanent. Approval requires journal posting permission and an open period. It records the inventory adjustment and the loss together."
  if (operation === "RELEASE") return fr
    ? "Joignez la référence du contrôle qualité. Un contrôleur habilité à approuver les transferts peut rendre ces produits vendables au point de réception."
    : "Include the quality inspection reference. A reviewer with transfer approval rights can release these goods for sale at the receiving site."
  return fr
    ? "La correction porte sur le montant de cette ligne et la déclaration totale. Le reçu, les espèces comptées et les quantités restent inchangés."
    : "Correct the selected line amount and the total declaration. The receipt, counted cash and quantities stay unchanged."
}

export function AgentChanges(props: Props) {
  const [opened, setOpened] = useState(false)
  if (!props.workspace.settlementsVisible) return null
  return (
    <details id="agent-changes" className={`${dashboardPanelClass} space-y-3 p-4`}
      onToggle={e => { if (e.currentTarget.open) setOpened(true) }}>
      <summary className={summary} onClick={() => setOpened(true)}>
        {props.locale === "fr" ? "Quarantaine et corrections" : "Quarantine and settlement corrections"}
      </summary>
      {opened && <ChangeQueue {...props} />}
    </details>
  )
}

function ChangeQueue({ workspace, locale, refreshing, setBusy, refresh }: Props) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [filter, setFilter] = useState<AgentChangeFilter>({ page: 0 })
  const [notice, setNotice] = useState("")
  const [locked, setLocked] = useState(false)
  const lockControls = useCallback((active: boolean) => {
    if (active) setNotice("")
    setLocked(active)
    setBusy(active)
  }, [setBusy])
  const [result, setResult] = useState<{ filter: AgentChangeFilter; workspace: CommercialAgentWorkspace; page?: AgentChangePage; error?: string }>()
  // Preserve a retry across a same-scope page refresh. A changed scope must clear the old evidence.
  const source = locked && result && result.workspace.historyScope === workspace.historyScope ? result.workspace : workspace
  const current = result?.workspace === source && result.filter === filter ? result : undefined
  const page = current?.page
  const disabled = refreshing || locked || !current
  useEffect(() => {
    let active = true
    const failed = fr ? "Lecture des rapprochements impossible. Réessayez." : "Could not load settlements. Try again."
    void listCommercialAgentChanges(filter).then(response => {
      if (!active) return
      if (!response.success) {
        setResult({ filter, workspace: source, error: response.status === 403 ? copy.permissionDenied : response.status === 401 ? copy.staleSession : failed })
      } else if (!source.historyScope || source.historyScope !== response.data.historyScope) {
        setResult({ filter, workspace: source, error: copy.staleSession })
      } else setResult({ filter, workspace: source, page: response.data })
    }).catch(() => { if (active) setResult({ filter, workspace: source, error: failed }) })
    return () => { active = false }
  }, [source, filter, copy, fr])

  function saved(message: string) {
    setNotice(message)
    setFilter({ ...filter })
    refresh()
  }

  return (
    <>
      <p className={hint}>{fr ? "Les demandes concernent les rapprochements approuvés. Seule une approbation indépendante applique la modification."
        : "Requests apply to approved settlements. Each change takes effect only after independent approval."}</p>
      <form onSubmit={event => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        const search = String(data.get("changeSearch") ?? "").trim()
        setNotice("")
        setFilter({ page: 0, ...(search ? { search } : {}), ...(data.has("pending") ? { pendingOnly: true } : {}) })
      }}>
        <fieldset className={`${grid} items-end`} disabled={disabled}>
          <Field label={fr ? "Rechercher un rapprochement approuvé" : "Find an approved settlement"}>
            <Input name="changeSearch" type="search" className={controlClass} maxLength={100} />
          </Field>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" name="pending" />
            {fr ? "Demandes en attente uniquement" : "Pending requests only"}
          </label>
          <Button className={secondary} variant="outline" type="submit">{fr ? "Afficher les rapprochements" : "Show settlements"}</Button>
        </fieldset>
      </form>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {!current && <p role="status" className={hint}>{fr ? "Chargement des rapprochements…" : "Loading approved settlements…"}</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {page && <>
        <p role="status" className={hint}>
          {fr ? "Rapprochements approuvés" : "Approved settlements"} · {page.count} · Page {filter.page + 1}
          {filter.search && ` · ${filter.search}`}{filter.pendingOnly && (fr ? " · En attente" : " · Pending")}
        </p>
        {!page.rows.length && <p className={hint}>{copy.noHistory}</p>}
        {page.rows.map(row => {
          const pending = row.changes.some(change => change.status === "PENDING")
          const agent = workspace.agents.find(a => a.id === row.agentId)
          const location = workspace.locations.find(l => l.id === row.locationId)
          const props = { row, locale, saved, refreshing: disabled, setBusy: lockControls }
          return (
            <details key={row.id} className="min-w-0 rounded-lg border border-[var(--dash-border-subtle)] px-3">
              <summary className={summary}>
                {fr ? "Gérer" : "Manage"} {row.reference} · {agent?.name ?? row.agentId} · {row.businessDate}
                {pending && ` · ${copy.submitted}`}
              </summary>
              <div className="space-y-3 pb-3">
                <Facts values={[[copy.code, agent?.code ?? row.agentId], [copy.location, location?.name ?? row.locationId],
                  [copy.receiptReference, row.cashReceiptReference ?? copy.noValue]]} />
                <SalesFacts totals={row} locale={locale} />
                {row.hasFinancialLock && <p className={hint}>{fr
                  ? "Montants verrouillés par la finance. Signalez le litige dans le rapprochement enregistré pour demander un contrôle financier."
                  : "Financial evidence locks the amounts. Report a dispute on the recorded settlement for financial review."}</p>}
                {row.holds.map(hold => {
                  const line = row.lines.find(l => l.dispatchLineId === hold.dispatchLineId)
                  return <p className="break-words text-sm" key={`${hold.dispatchLineId}-${hold.condition}`}>
                    {line ? lineLabel(line) : hold.dispatchLineId} · {conditionText(hold.condition, locale)} · {hold.remaining} {line?.unitLabel || copy.baseUnit}
                    {" · "}{hold.canRelease ? (fr ? "En quarantaine" : "In quarantine") : (fr ? "Remise en stock interdite" : "Release blocked")}
                  </p>
                })}
                {row.changes.map(change => <ChangeDetails key={change.id} {...props} change={change} />)}
                {row.canRequest && !pending && (row.holds.length > 0 || (row.canCorrect && !row.hasFinancialLock)) && <RequestForm {...props} />}
              </div>
            </details>
          )
        })}
        {(filter.page > 0 || page.hasMore) && <div className="flex flex-wrap gap-2">
          <Button variant="outline" className={secondary} type="button" disabled={!filter.page || disabled}
            onClick={() => setFilter({ ...filter, page: filter.page - 1 })}>{fr ? "Rapprochements précédents" : "Previous settlements"}</Button>
          <Button variant="outline" className={secondary} type="button" disabled={!page.hasMore || disabled}
            onClick={() => setFilter({ ...filter, page: filter.page + 1 })}>{fr ? "Rapprochements suivants" : "Next settlements"}</Button>
        </div>}
      </>}
    </>
  )
}

// Keep the exact request available for retry before changing pages or submitting another decision.
function useRequestLock(locked: boolean, setBusy: Props["setBusy"]) {
  useEffect(() => {
    if (!locked) return
    setBusy(true)
    return () => setBusy(false)
  }, [locked, setBusy])
}

function value(form: FormData, name: string) { return String(form.get(name) ?? "").trim() }

function CorrectionPreview({ row, line, amount, locale }: {
  row: AgentChangeRow; line: Line; amount: string; locale: Locale
}) {
  if (!/^\d{1,12}([.,]\d{1,2})?$/.test(amount)) return null
  const total = decimalUnits(row.salesTotal, 2) - decimalUnits(line.lineAmount, 2) + decimalUnits(amount, 2)
  const difference = decimalUnits(row.countedCash, 2) - total
  return <Facts values={[
    [locale === "fr" ? "Ventes totales proposées" : "Proposed sales total", moneyText(total, row.currency, locale)],
    [locale === "fr" ? "Compté moins ventes proposées" : "Counted less proposed sales", moneyText(difference, row.currency, locale)],
  ]} />
}

function RequestForm({ row, locale, saved, refreshing, setBusy }: EntryProps) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [operation, setOperation] = useState<Operation | "">("")
  const [selection, setSelection] = useState("")
  const [quantity, setQuantity] = useState("")
  const [lineAmount, setAmount] = useState("")
  const [declaredCash, setDeclared] = useState(row.declaredCash)
  const correction = operation === "CORRECT"
  const holds = row.holds.filter(h => operation === "DISPOSE" || h.canRelease)
  const hold = holds.find(h => `${h.dispatchLineId}-${h.condition}` === selection)
  const line = row.lines.find(l => l.dispatchLineId === (correction ? selection : hold?.dispatchLineId))
  const recorded = fr ? "Demande transmise pour contrôle." : "Request submitted for review."
  const recording = useRecordSubmission(async (request: AgentChangeRequest) => actionFeedback(await requestCommercialAgentChange(request)),
    () => saved(recorded))
  useRequestLock(recording.locked, setBusy)
  const unchanged = line && decimalUnits(line.lineAmount, 2) === decimalUnits(lineAmount, 2) && decimalUnits(row.declaredCash, 2) === decimalUnits(declaredCash, 2)
  const over = hold && decimalUnits(quantity, 3) > decimalUnits(hold.remaining, 3)
  const invalid = !operation || !line || (correction ? unchanged : !hold || over || decimalUnits(quantity, 3) === BigInt(0))

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!operation || invalid || !line) return
    const form = new FormData(event.currentTarget)
    const source = { settlementId: row.id, dispatchLineId: line.dispatchLineId, version: row.version, reference: value(form, "reference"),
      reason: value(form, "reason"), evidenceReference: value(form, "evidence") }
    if (operation === "CORRECT") {
      void recording.submit({ ...source, operation, lineAmount: decimalInput(lineAmount), declaredCash: decimalInput(declaredCash) })
    } else if (hold) void recording.submit({ ...source, operation, condition: hold.condition, quantity: decimalInput(quantity) })
  }

  return (
    <form onSubmit={submit} className={`${border} space-y-3`}>
      <fieldset className="min-w-0 space-y-3" disabled={refreshing || recording.locked}>
        <Field label={fr ? "Action demandée" : "Requested action"}>
          <select value={operation} className={controlClass} required onChange={e => {
            setOperation(e.target.value as typeof operation)
            setSelection("")
            setDeclared(row.declaredCash)
            recording.clearFeedback()
          }}>
            <option value="">{fr ? "Sélectionner une action" : "Select an action"}</option>
            {row.holds.some(h => h.canRelease) && <option value="RELEASE">{actions[locale].RELEASE}</option>}
            {row.holds.length > 0 && <option value="DISPOSE">{actions[locale].DISPOSE}</option>}
            {row.canCorrect && !row.hasFinancialLock && <option value="CORRECT">{actions[locale].CORRECT}</option>}
          </select>
        </Field>
        {operation && <>
          <p className={hint}>{operationHint(operation, fr)}</p>
          <Field label={correction ? (fr ? "Ligne de vente" : "Sale line") : (fr ? "Produits en quarantaine" : "Quarantined goods")}>
            <select value={selection} className={controlClass} required onChange={e => {
              const selected = e.target.value
              const id = correction ? selected : holds.find(h => `${h.dispatchLineId}-${h.condition}` === selected)?.dispatchLineId
              const product = row.lines.find(l => l.dispatchLineId === id)
              setSelection(selected)
              setAmount(product?.lineAmount ?? "")
              setQuantity(product?.serialNumber ? "1" : "")
              recording.clearFeedback()
            }}>
              <option value="">{copy.selectProduct}</option>
              {correction ? row.lines.map(l => <option key={l.id} value={l.dispatchLineId}>{lineLabel(l)}</option>) :
                holds.map(h => {
                  const l = row.lines.find(entry => entry.dispatchLineId === h.dispatchLineId)
                  const key = `${h.dispatchLineId}-${h.condition}`
                  return l && <option key={key} value={key}>{lineLabel(l)} · {conditionText(h.condition, locale)} · {h.remaining} {l.unitLabel || copy.baseUnit}</option>
                })}
            </select>
          </Field>
        </>}
        {line && <div key={`${operation}-${selection}`} className="space-y-3">
          <p className="break-words text-sm font-medium">{lineLabel(line)}</p>
          {correction ? <>
            <Facts values={[[copy.sold, `${line.soldQuantity} ${line.unitLabel || copy.baseUnit}`],
              [copy.salesAmount, moneyText(decimalUnits(line.lineAmount, 2), row.currency, locale)]]} />
            <div className={grid}>
              <DecimalField label={`${fr ? "Montant corrigé de la ligne" : "Corrected line amount"} (${row.currency})`}
                money value={lineAmount} change={setAmount} readOnly={decimalUnits(line.soldQuantity, 3) === BigInt(0)} required />
              <DecimalField label={`${fr ? "Espèces déclarées corrigées" : "Corrected declared cash"} (${row.currency})`}
                money value={declaredCash} change={setDeclared} required />
            </div>
            <CorrectionPreview row={row} line={line} amount={lineAmount} locale={locale} />
            {unchanged && <p className={hint}>{fr ? "Modifiez au moins un montant." : "Change at least one amount."}</p>}
          </> : hold && <>
            <p className={hint}>{conditionText(hold.condition, locale)} · {fr ? "Solde en quarantaine" : "Remaining on hold"} · {hold.remaining} {line.unitLabel || copy.baseUnit}</p>
            <DecimalField label={fr ? "Quantité à traiter" : "Quantity to process"} value={quantity} change={setQuantity}
              readOnly={Boolean(line.serialNumber)} required />
            {over && <p role="alert">{fr ? "La quantité dépasse le solde en quarantaine." : "Quantity exceeds the remaining hold."}</p>}
          </>}
          <div className={grid}>
            <Field label={fr ? "Référence de la demande" : "Request reference"}><Input name="reference" className={controlClass} maxLength={100} required /></Field>
            <Field label={fr ? "Justificatif de la demande" : "Request evidence reference"}><Input name="evidence" className={controlClass} maxLength={160} required /></Field>
            <Field label={fr ? "Motif de la demande" : "Request reason"}><Textarea name="reason" className={controlClass} minLength={3} maxLength={1000} required /></Field>
          </div>
        </div>}
      </fieldset>
      {line && <SaveControls {...recording} copy={copy} label={fr ? "Soumettre la demande" : "Submit request"}
        saved={recorded} disabled={refreshing || invalid} />}
    </form>
  )
}

function ChangeDetails({ row, change, locale, saved, refreshing, setBusy }: EntryProps & { change: AgentChange }) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const amount = (n: string | null) => n === null ? copy.noValue : moneyText(decimalUnits(n, 2), row.currency, locale)
  const line = row.lines.find(l => l.dispatchLineId === change.dispatchLineId)
  const pending = change.status === "PENDING"
  const hold = row.holds.find(h => h.dispatchLineId === change.dispatchLineId && h.condition === change.condition)
  const blocked = change.operation === "CORRECT" ? row.hasFinancialLock :
    !hold || (change.operation === "RELEASE" && !hold.canRelease) ||
    decimalUnits(change.quantity ?? "0", 3) > decimalUnits(hold.remaining, 3)
  const status = pending ? copy.submitted : change.status === "APPROVED" ? copy.approved : copy.rejected
  const [decision, setDecision] = useState<AgentChangeReview["decision"] | "">("")
  const recorded = fr ? "Décision enregistrée." : "Decision recorded."
  const recording = useAgentSubmission<AgentChangeReview>(reviewCommercialAgentChange, () => saved(recorded))
  useRequestLock(recording.locked, setBusy)
  const approval = decision === "APPROVED"

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    if (!decision || (approval && (blocked || !form.has("confirm")))) return
    void recording.submit({ changeId: change.id, decision, reason: value(form, "reason"), evidenceReference: value(form, "evidence") })
  }

  return (
    <article className={`${border} space-y-3`}>
      <h3 className="break-words text-sm font-semibold">{change.reference} · {actions[locale][change.operation]} · {status}</h3>
      {change.reversalReference && <p className="break-words text-sm font-medium">{fr ? "Contrepassée" : "Reversed"} · {change.reversalReference}</p>}
      <p className="break-words text-sm">{line ? lineLabel(line) : change.dispatchLineId}</p>
      {change.operation === "CORRECT" ? (
        <Facts values={[
          [fr ? "Ancien montant de la ligne" : "Previous line amount", amount(change.previousAmount)],
          [fr ? "Montant proposé" : "Proposed line amount", amount(change.lineAmount)],
          [fr ? "Ancienne déclaration" : "Previous declaration", amount(change.previousDeclared)],
          [fr ? "Déclaration proposée" : "Proposed declaration", amount(change.declaredCash)],
          [copy.count, amount(row.countedCash)],
        ]} />
      ) : (
        <Facts values={[[copy.outcome, change.condition ? conditionText(change.condition, locale) : copy.noValue],
          [copy.quantity, `${change.quantity ?? copy.noValue} ${line?.unitLabel || copy.baseUnit}`], ...traceFacts(line ?? {}, locale)]} />
      )}
      {pending && change.operation === "CORRECT" && line && change.lineAmount !== null &&
        <CorrectionPreview row={row} line={line} amount={change.lineAmount} locale={locale} />}
      <Facts values={[[fr ? "Demandeur" : "Requested by", change.requestedById], [fr ? "Date de la demande" : "Requested at", change.createdAt],
        [fr ? "Justificatif de la demande" : "Request evidence reference", change.evidenceReference],
        [fr ? "Motif de la demande" : "Request reason", change.reason]]} />
      {!pending && <Facts values={[
        [fr ? "Contrôlé par" : "Reviewed by", change.reviewedById ?? copy.noValue], [fr ? "Date de contrôle" : "Reviewed at", change.reviewedAt ?? copy.noValue],
        [fr ? "Justificatif du contrôle" : "Review evidence reference", change.reviewEvidence ?? copy.noValue],
        [fr ? "Motif du contrôle" : "Review reason", change.reviewNote ?? copy.noValue],
      ]} />}
      {change.stockEventId && <Facts values={[[fr ? "Mouvement de stock" : "Stock event", change.stockEventId]]} />}
      {change.adjustmentId && <Facts values={[[fr ? "Ajustement de stock" : "Stock adjustment", change.adjustmentId]]} />}
      {change.carryingValue != null && <Facts values={[[fr ? "Valeur comptable" : "Carrying value", amount(change.carryingValue)]]} />}
      {change.journalEntryId && <Facts values={[[fr ? "Écriture comptable" : "Journal entry", change.journalEntryId]]} />}
      {pending && <p className={hint}>{blocked
        ? fr ? "La situation a changé. Seul le rejet est possible. Vérifiez le dossier avant toute nouvelle demande."
          : "This request is no longer eligible for approval. Reject it and check the record before requesting another change."
        : operationHint(change.operation, fr)}</p>}
      {pending && !change.canReview && <p className={hint}>{fr
        ? "La décision exige un autre contrôleur habilité." : "A different authorized reviewer must make this decision."}</p>}
      {pending && change.canReview && <form className="space-y-3" onSubmit={submit}>
        <fieldset disabled={refreshing || recording.locked} className={grid}>
          <Field label={fr ? "Décision sur la demande" : "Request decision"}>
            <select className={controlClass} value={decision} onChange={e => setDecision(e.target.value as typeof decision)} required>
              <option value="">{copy.selectReviewDecision}</option>
              <option value="APPROVED" disabled={blocked}>{fr ? "Approuver" : "Approve"}</option>
              <option value="REJECTED">{fr ? "Rejeter" : "Reject"}</option>
            </select>
          </Field>
          <Field label={fr ? "Justificatif du contrôle" : "Review evidence reference"}><Input name="evidence" className={controlClass} maxLength={160} required /></Field>
          <Field label={fr ? "Motif du contrôle" : "Review reason"}><Textarea name="reason" className={controlClass} minLength={3} maxLength={1000} required /></Field>
          {approval && <label className="col-span-full flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" name="confirm" required />
            {fr ? "Je confirme avoir contrôlé les justificatifs et j’autorise cette action." : "I confirm that I checked the evidence and authorize this action."}
          </label>}
        </fieldset>
        <AgentIdentity recording={recording} locale={locale} prompt={fr ? "Vérifiez votre identité avant de valider cette décision." : "Verify your identity before confirming this decision."} />
        <SaveControls copy={copy} {...recording} disabled={refreshing || !decision || (approval && blocked) || recording.needsAuth}
          label={fr ? "Enregistrer la décision" : "Record decision"} saved={recorded} />
      </form>}
    </article>
  )
}
