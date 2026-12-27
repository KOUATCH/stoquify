"use client"

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import {
  listCommercialAgentReversals, requestCommercialAgentReversal, reviewCommercialAgentReversal,
} from "@/actions/commercial-agents/commercial-agent-reversal.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import type {
  ReversalFilter, ReversalPage, ReversalRequest, ReversalReview, ReversalRow,
} from "@/services/commercial-agents/commercial-agent-reversal.contracts"
import { AgentIdentity, useAgentSubmission } from "./AgentIdentity"
import { Facts, traceFacts } from "./CommercialAgentHistoryDetails"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { controlClass, decimalUnits, Field, moneyText, SaveControls } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentsCopy
type Props = { workspace: CommercialAgentWorkspace; locale: Locale; refresh: () => void; refreshing: boolean; setBusy: (busy: boolean) => void }
type EntryProps = Omit<Props, "refresh" | "workspace"> & { row: ReversalRow; saved: (message: string) => void }
type RecordItem = ReversalRow["history"][number]
type Scope = NonNullable<ReversalFilter["scope"]>

const scopeLabels = {
  en: { ACTIVE: "Active decisions", PENDING: "Awaiting review", ALL: "All records" },
  fr: { ACTIVE: "Décisions en vigueur", PENDING: "À contrôler", ALL: "Tous les dossiers" },
}
const sourceLabels = {
  en: {
    RELEASE: "Quarantine release", DISPOSE: "Disposal", WRITE_OFF: "Stock write-off", CHARGE: "Agent debt",
    REPAY: "Debt repayment", RECOVER: "Restocked recovery", HOLD: "Quarantined recovery",
  },
  fr: {
    RELEASE: "Sortie de quarantaine", DISPOSE: "Mise au rebut", WRITE_OFF: "Perte de stock", CHARGE: "Dette de l’agent",
    REPAY: "Remboursement de dette", RECOVER: "Remise en stock", HOLD: "Mise en quarantaine après récupération",
  },
}
const impact = {
  en: {
    RELEASE: "Approval moves the released goods out of saleable stock and back into quarantine. Verify the same units are still on hand.",
    DISPOSE: "Approval restores the goods to quarantine and reverses the disposal. Use only for a recording error. Never restore goods that were destroyed.",
    WRITE_OFF: "Approval reverses the loss and reopens the missing quantity for investigation. The goods remain unavailable for sale.",
    CHARGE: "Approval cancels this debt and reopens the missing quantity for investigation. Reverse each repayment first. The goods remain unavailable for sale.",
    REPAY: "Approval reverses the receipt and restores the debt. Stock stays unchanged. Only proceed with proof of a returned payment or a recording error.",
    RECOVER: "Approval removes the recovered goods from saleable stock and reopens the missing quantity for investigation.",
    HOLD: "Approval removes the recovered goods from quarantine and reopens the missing quantity for investigation. The goods remain unavailable for sale.",
  },
  fr: {
    RELEASE: "L’approbation retire les produits de la vente et les remet en quarantaine. Vérifiez que ces mêmes unités sont toujours présentes.",
    DISPOSE: "L’approbation annule la mise au rebut et rétablit la quarantaine. Corrigez uniquement une erreur de saisie. Ne réintégrez jamais de produits détruits.",
    WRITE_OFF: "L’approbation annule la perte et rouvre l’enquête sur les quantités manquantes. Les produits restent indisponibles à la vente.",
    CHARGE: "L’approbation annule la dette et rouvre l’enquête sur les quantités manquantes. Contrepassez d’abord chaque remboursement. Les produits restent indisponibles à la vente.",
    REPAY: "L’approbation annule le reçu et rétablit la dette sans modifier le stock. Exigez une preuve de restitution des fonds ou d’erreur de saisie.",
    RECOVER: "L’approbation retire les produits retrouvés de la vente et rouvre l’enquête sur les quantités manquantes.",
    HOLD: "L’approbation retire les produits retrouvés de la quarantaine et rouvre l’enquête sur les quantités manquantes. Ils restent indisponibles à la vente.",
  },
}
const blockers = {
  en: {
    REPAYMENTS: "Reverse all repayments against this debt first.",
    DISPUTED: "Resolve the shortage dispute first.",
    DEPENDENCY: "Resolve pending decisions and reverse any later release or disposal of these goods first.",
    PENDING: "A request is awaiting independent review.",
    REVERSED: "Reversed",
  },
  fr: {
    REPAYMENTS: "Contrepassez d’abord tous les remboursements de cette dette.",
    DISPUTED: "Résolvez d’abord le litige sur l’écart.",
    DEPENDENCY: "Traitez les demandes en attente et contrepassez toute sortie de quarantaine ou mise au rebut ultérieure de ces produits.",
    PENDING: "Une demande attend un contrôle indépendant.",
    REVERSED: "Contrepassée",
  },
}

const summary = "min-h-11 cursor-pointer break-words rounded-lg py-3 text-sm font-semibold focus-visible:outline focus-visible:outline-2"
const hint = "text-sm text-[var(--dash-text-soft)]"
const grid = "grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3"
const block = "min-w-0 space-y-3 border-t border-[var(--dash-border-subtle)] pt-3"
const secondary = "dashboard-button-secondary h-auto min-h-11 whitespace-normal"
const read = (form: FormData, key: string) => String(form.get(key) ?? "").trim()

export function AgentReversals(props: Props) {
  const [opened, setOpened] = useState(false)
  if (!props.workspace.settlementsVisible) return null
  return <details id="agent-reversals" className={`${dashboardPanelClass} space-y-3 p-4`}
    onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary className={summary} onClick={() => setOpened(true)}>
      {props.locale === "fr" ? "Contrepassations de stock et de dettes" : "Stock and debt reversals"}
    </summary>
    {opened && <Queue {...props} />}
  </details>
}

function Queue({ workspace, refresh, setBusy, refreshing, locale }: Props) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [filter, setFilter] = useState<ReversalFilter>({ page: 0, scope: "ACTIVE" })
  const [notice, setNotice] = useState("")
  const feedback = useRef<HTMLParagraphElement>(null)
  const [locked, setLocked] = useState(false)
  const [result, setResult] = useState<{ filter: ReversalFilter; workspace: CommercialAgentWorkspace; page?: ReversalPage; error?: string }>()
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
    const failed = fr ? "Lecture des contrepassations impossible. Réessayez." : "Could not load reversals. Try again."
    void listCommercialAgentReversals(filter).then(response => {
      if (!active) return
      const base = { workspace: source, filter }
      if (!response.success) setResult({ ...base, error: response.status === 403 ? copy.permissionDenied : response.status === 401 ? copy.staleSession : failed })
      else if (!source.historyScope || source.historyScope !== response.data.historyScope) setResult({ ...base, error: copy.staleSession })
      else setResult({ ...base, page: response.data })
    }).catch(() => { if (active) setResult({ workspace: source, filter, error: failed }) })
    return () => { active = false }
  }, [filter, source, fr, copy])

  useEffect(() => {
    if (notice) feedback.current?.focus()
  }, [notice])

  function saved(message: string) {
    setNotice(message)
    setFilter({ ...filter })
    refresh()
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const term = read(data, "reversalSearch")
    if (disabled) return
    setNotice("")
    setFilter({ page: 0, scope: read(data, "scope") as Scope, ...(term && { search: term }) })
  }

  return <>
    <p className={hint}>{fr ? "Traitez séparément chaque décision approuvée, même si elle ne porte que sur une partie du lot. La contrepassation porte sur la totalité de la décision."
      : "Choose one approved decision at a time. Each reversal covers the entire decision, even when it affected only part of a batch."}</p>
    <form onSubmit={search}>
      <fieldset className={`${grid} items-end`} disabled={disabled}>
        <Field label={fr ? "Rechercher par agent ou référence" : "Find agent or reference"}>
          <Input className={controlClass} name="reversalSearch" maxLength={100} type="search" />
        </Field>
        <Field label={fr ? "Filtre des contrepassations" : "Reversal filter"}>
          <select name="scope" className={controlClass} defaultValue="ACTIVE">
            {Object.entries(scopeLabels[locale]).map(([id, text]) => <option key={id} value={id}>{text}</option>)}
          </select>
        </Field>
        <Button className={secondary} type="submit" variant="outline">{fr ? "Afficher les contrepassations" : "Show reversals"}</Button>
      </fieldset>
    </form>
    <p ref={feedback} tabIndex={-1} role="status" className="text-sm empty:hidden">
      {notice || (!current ? (fr ? "Chargement des contrepassations…" : "Loading reversals…") : "")}
    </p>
    {current?.error && <p role="alert">{current.error}</p>}
    {page && <>
      <p className={`${hint} break-words`} role="status">{scopeLabels[locale][filter.scope ?? "ACTIVE"]} · {page.count} · Page {filter.page + 1}
        {filter.search && ` · ${filter.search}`}</p>
      {!page.rows.length && <p className={hint}>{fr ? "Aucun dossier pour ces critères. Modifiez le filtre ou effacez la recherche."
        : "No matching records. Change the filter or clear the search."}</p>}
      {page.rows.map(row => <RecordDetails key={`${row.operation}-${row.sourceId}-${row.version}`} {...{ row, locale, saved }} refreshing={disabled} setBusy={lock} />)}
      {(filter.page > 0 || page.hasMore) && <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className={secondary} disabled={disabled || !filter.page}
          onClick={() => { setNotice(""); setFilter({ ...filter, page: filter.page - 1 }) }}>{fr ? "Contrepassations précédentes" : "Previous reversals"}</Button>
        <Button type="button" variant="outline" className={secondary} disabled={disabled || !page.hasMore}
          onClick={() => { setNotice(""); setFilter({ ...filter, page: filter.page + 1 }) }}>{fr ? "Contrepassations suivantes" : "Next reversals"}</Button>
      </div>}
    </>}
  </>
}
function RecordDetails(props: EntryProps) {
  const { row, locale } = props
  const [opened, setOpened] = useState(false)
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const pending = row.history.find(item => item.status === "PENDING")
  const reversed = row.history.some(item => item.status === "APPROVED") || row.blocked === "REVERSED"
  const canRequest = row.canRequest && !row.blocked && !pending && !reversed
  const canApprove = !reversed && (!row.blocked || row.blocked === "PENDING")
  const facts: [string, string][] = [
    [copy.location, row.locationName], [fr ? "Bordereau de sortie" : "Dispatch slip", row.dispatchReference],
    [copy.settlements, row.settlementReference], [copy.product, `${row.sku} · ${row.itemName}`], ...traceFacts(row, locale),
  ]
  if (row.quantity != null) facts.push([copy.quantity, `${row.quantity} ${row.unit ?? copy.baseUnit}`])
  if (row.amount != null) facts.push([fr ? "Montant" : "Amount", moneyText(decimalUnits(row.amount, 2), row.currency, locale)])
  if (row.chargeReference) facts.push([fr ? "Référence de la dette" : "Debt reference", row.chargeReference])
  facts.push([fr ? "Justificatif initial" : "Original evidence", row.sourceEvidence])
  if (row.stockEventId) facts.push([fr ? "Mouvement initial" : "Original stock event", row.stockEventId])
  if (row.journalNumber) facts.push([fr ? "Écriture initiale" : "Original journal entry", row.journalNumber])

  return <details className="min-w-0 rounded-lg border border-[var(--dash-border-subtle)] px-3"
    onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary className={summary} onClick={() => setOpened(true)}>
      {row.reference} · {sourceLabels[locale][row.operation]} · {row.agentName} · {row.businessDate}
      {reversed ? ` · ${blockers[locale].REVERSED}` : pending ? ` · ${copy.submitted}` : ""}
    </summary>
    {opened && <div className="space-y-3 break-words pb-3">
      <Facts values={facts} />
      {row.blocked && !reversed && <p className="text-sm font-medium">{blockers[locale][row.blocked]}</p>}
      {row.history.map(item => <article key={item.id} className={block}>
        <Decision item={item} locale={locale} />
        {item === pending && item.canReview && !reversed &&
          <ReversalForm {...props} reviewId={item.id} canApprove={canApprove} />}
      </article>)}
      {canRequest && <ReversalForm {...props} />}
      {!row.canRequest && !row.blocked && !pending && !reversed && <p className={hint}>
        {fr ? "Consultation seule. Un utilisateur habilité peut demander une contrepassation."
          : "Read only. An authorized user can request a reversal."}
      </p>}
    </div>}
  </details>
}

function Decision({ item, locale }: { item: RecordItem; locale: Locale }) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const status = item.status === "PENDING" ? copy.submitted : item.status === "APPROVED" ? copy.approved : copy.rejected
  const facts: [string, string][] = [
    [fr ? "Demandeur" : "Requested by", item.requestedBy], [fr ? "Date de la demande" : "Requested at", item.createdAt],
    [fr ? "Justificatif de la demande" : "Request evidence", item.evidenceReference],
    [fr ? "Motif de la demande" : "Request reason", item.reason],
  ]
  if (item.status !== "PENDING") facts.push(
    [fr ? "Contrôlé par" : "Reviewed by", item.reviewedBy ?? copy.noValue],
    [fr ? "Date de contrôle" : "Reviewed at", item.reviewedAt ?? copy.noValue],
    [fr ? "Justificatif du contrôle" : "Review evidence", item.reviewEvidence ?? copy.noValue],
    [fr ? "Motif du contrôle" : "Review reason", item.reviewNote ?? copy.noValue],
  )
  if (item.stockEventId) facts.push([fr ? "Mouvement inverse" : "Reversal stock event", item.stockEventId])
  if (item.journalNumber) facts.push([fr ? "Écriture de contrepassation" : "Reversal journal entry", item.journalNumber])
  return <>
    <h3 className="text-sm font-semibold">{item.reference} · {status}</h3>
    <Facts values={facts} />
    {item.status === "PENDING" && !item.canReview && <p className={hint}>{fr
      ? "Un autre utilisateur habilité doit contrôler cette demande."
      : "A different authorized user must review this request."}</p>}
  </>
}

function confirmation(row: ReversalRow, fr: boolean) {
  if (row.operation === "REPAY") return fr
    ? "Je confirme avoir vérifié la restitution des fonds ou l’erreur de saisie."
    : "I confirm that I verified the return of funds or the recording error."
  if (row.operation === "RELEASE" || row.operation === "DISPOSE") return fr
    ? "Je confirme que les produits identifiés sont présents et peuvent être remis en quarantaine."
    : "I confirm that the identified goods are physically present and can return to quarantine."
  return fr ? "Je confirme avoir vérifié les justificatifs et les conséquences de cette contrepassation."
    : "I confirm that I checked the evidence and the effects of this reversal."
}

function ReversalForm({ row, locale, saved, refreshing, setBusy, reviewId, canApprove }: EntryProps & { reviewId?: string; canApprove?: boolean }) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [decision, setDecision] = useState<ReversalReview["decision"] | "">("")
  const message = reviewId ? (fr ? "Décision enregistrée." : "Reversal decision recorded.")
    : (fr ? "Demande de contrepassation soumise au contrôle." : "Reversal request submitted for review.")
  const recording = useAgentSubmission<ReversalRequest | ReversalReview>(
    input => "sourceId" in input ? requestCommercialAgentReversal(input) : reviewCommercialAgentReversal(input),
    () => saved(message),
  )
  useEffect(() => {
    if (!recording.locked) return
    setBusy(true)
    return () => setBusy(false)
  }, [recording.locked, setBusy])

  const needsConfirmation = !reviewId || decision === "APPROVED"
  const disabled = refreshing || recording.needsAuth || (!!reviewId && (!decision || (needsConfirmation && !canApprove)))
  const label = reviewId ? (fr ? "Enregistrer la décision de contrepassation" : "Record reversal decision")
    : (fr ? "Soumettre la demande de contrepassation" : "Submit reversal request")
  const reason = reviewId ? (fr ? "Motif du contrôle" : "Review reason") : (fr ? "Motif de la contrepassation" : "Reversal reason")
  const evidence = reviewId ? (fr ? "Justificatif du contrôle" : "Review evidence reference")
    : (fr ? "Justificatif de la contrepassation" : "Reversal evidence reference")

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    if (disabled || recording.locked || (needsConfirmation && !data.has("confirm"))) return
    const proof = { reason: read(data, "reason"), evidenceReference: read(data, "evidence") }
    if (reviewId) {
      if (decision) void recording.submit({ reversalId: reviewId, decision, ...proof, ...(needsConfirmation && { confirmed: true as const }) })
    } else {
      void recording.submit({ sourceId: row.sourceId, operation: row.operation, version: row.version,
        reference: read(data, "reference"), ...proof, confirmed: true })
    }
  }

  return <form onSubmit={submit} className={block}>
    <p className="text-sm font-medium">{impact[locale][row.operation]}</p>
    <fieldset disabled={refreshing || recording.locked} className={grid}>
      {reviewId ? <Field label={fr ? "Décision de contrepassation" : "Reversal decision"}>
        <select className={controlClass} value={decision} onChange={event => setDecision(event.target.value as typeof decision)} required>
          <option value="">{copy.selectReviewDecision}</option>
          <option value="APPROVED" disabled={!canApprove}>{fr ? "Approuver" : "Approve"}</option>
          <option value="REJECTED">{fr ? "Rejeter" : "Reject"}</option>
        </select>
      </Field> : <Field label={fr ? "Référence de contrepassation" : "Reversal reference"}>
        <Input className={controlClass} name="reference" required maxLength={100} />
      </Field>}
      <Field label={evidence}><Input className={controlClass} name="evidence" required minLength={3} maxLength={160} /></Field>
      <Field label={reason}><Textarea className={controlClass} name="reason" required minLength={8} maxLength={500} /></Field>
      {needsConfirmation && <label className="col-span-full flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" name="confirm" required />
        {confirmation(row, fr)}
      </label>}
    </fieldset>
    <AgentIdentity recording={recording} locale={locale} prompt={fr ? "Vérifiez votre identité avant de confirmer cette opération."
      : "Verify your identity before confirming this action."} />
    <SaveControls copy={copy} {...recording} label={label} saved={message} disabled={disabled} />
  </form>
}
