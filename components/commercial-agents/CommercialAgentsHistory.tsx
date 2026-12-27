"use client"

import { useEffect, useState, type FormEvent } from "react"

import { resolveCommercialAgentException, reviewCommercialAgentSettlement } from "@/actions/commercial-agents/commercial-agent.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Textarea } from "@/components/ui/textarea"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"

import { AgentDailyRegister } from "./AgentDailyRegister"
import { AgentChanges } from "./AgentChanges"
import { AgentShortages } from "./AgentShortages"
import { AgentReversals } from "./AgentReversals"
import { AgentExceptions, AgentIncidentForm } from "./AgentExceptions"
import { CommercialAgentArchiveFilters } from "./CommercialAgentArchiveFilters"
import { Facts, PrintableAgentRecord, SalesFacts, traceFacts } from "./CommercialAgentHistoryDetails"
import { decimalText } from "./commercial-agent-settlement-draft"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { actionFeedback, controlClass, decimalUnits, Field, moneyText, SaveControls, useRecordSubmission } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentsCopy
type Copy = typeof commercialAgentsCopy.en
type Settlement = CommercialAgentWorkspace["settlements"][number]
type ReviewInput = { settlementId: string; decision: "APPROVED" | "REJECTED"; note?: string; cancel?: boolean }

const panel = `${dashboardPanelClass} space-y-3 p-4 md:p-5`
const description = "text-sm text-[var(--dash-text-soft)]"
const record = "rounded-lg border border-[var(--dash-border-subtle)]"
const summary = "cursor-pointer break-words rounded-lg p-3 text-sm font-medium focus-visible:outline focus-visible:outline-2"

type HistoryProps = {
  workspace: CommercialAgentWorkspace
  locale: Locale
  refresh: () => void
  refreshing: boolean
}

type ActionProps = Pick<HistoryProps, "refresh" | "refreshing"> & {
  settlement: Settlement
  copy: Copy
  setBusy: (busy: boolean) => void
}

export function CommercialAgentsHistory({ workspace, locale, refresh, refreshing }: HistoryProps) {
  const copy = commercialAgentsCopy[locale]
  const [busy, setBusy] = useState(false)
  const disabled = refreshing || busy

  return (
    <div className="space-y-4">
      <AgentDailyRegister workspace={workspace} locale={locale} refresh={refresh} refreshing={refreshing} />
      <AgentShortages key={`shortages-${workspace.historyScope ?? workspace.userId}`} workspace={workspace} locale={locale} refresh={refresh} refreshing={disabled} setBusy={setBusy} />
      <AgentChanges key={`changes-${workspace.historyScope ?? workspace.userId}`} workspace={workspace} locale={locale} refresh={refresh} refreshing={disabled} setBusy={setBusy} />
      <AgentReversals key={`reversals-${workspace.historyScope ?? workspace.userId}`} workspace={workspace} locale={locale} refresh={refresh} refreshing={disabled} setBusy={setBusy} />
      <AgentExceptions key={`exceptions-${workspace.historyScope ?? workspace.userId}`} workspace={workspace} locale={locale} refresh={refresh} refreshing={disabled} />
      <CommercialAgentArchiveFilters key={workspace.historyScope ?? workspace.userId} workspace={workspace} locale={locale} disabled={disabled}>
        {(records, archived) => (
          <>
            <section className={panel}>
              <h2 className="font-semibold">{copy.recordedSettlements}</h2>
              {!workspace.settlementsVisible ? <p className={description}>{copy.settlementHistoryRestricted}</p> : (
                <>
                  {!archived ? <p className={description}>{copy.settlementHistoryScope}</p> : null}
                  {records.settlements.length ? (
                    workspace.capabilities.review && !archived
                      ? [...records.settlements].sort((a, b) => Number(b.status === "SUBMITTED") - Number(a.status === "SUBMITTED"))
                      : records.settlements
                  ).map(settlement => (
                    <SettlementDetails key={settlement.id} workspace={workspace} locale={locale} settlement={settlement}
                      refresh={refresh} refreshing={disabled} copy={copy} setBusy={setBusy} />
                  )) : <p className={description}>{copy.noHistory}</p>}
                </>
              )}
            </section>
            <section className={panel}>
              <h2 className="font-semibold">{copy.recordedDispatches}</h2>
              {!archived ? <p className={description}>{copy.dispatchHistoryScope}</p> : null}
              {records.dispatches.length ? records.dispatches.map(dispatch => (
                <DispatchDetails key={dispatch.id} workspace={workspace} locale={locale} dispatch={dispatch} />
              )) : <p className={description}>{copy.noHistory}</p>}
            </section>
          </>
        )}
      </CommercialAgentArchiveFilters>
    </div>
  )
}

function timestamp(value: string | undefined | null, locale: Locale) {
  if (!value) return commercialAgentsCopy[locale].noValue
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })
  return format.format(new Date(value)) + " UTC"
}

function SettlementDetails({ workspace, locale, ...action }: ActionProps & Pick<HistoryProps, "workspace" | "locale">) {
  const { settlement, copy } = action
  const fr = locale === "fr"
  const status = settlement.isCancelled ? (fr ? "Annulé" : "Cancelled") :
    { SUBMITTED: copy.submitted, APPROVED: copy.approved, REJECTED: copy.rejected }[settlement.status]
  const agent = workspace.agents.find(row => row.id === settlement.agentId)
  const heading = [settlement.reference, agent?.name ?? copy.agent, settlement.businessDate].join(" · ")
  const revision = settlement.approvedCorrections ? `${fr ? "Corrections approuvées" : "Approved corrections"} · ${settlement.approvedCorrections}` : null
  const reversal = settlement.reversalReference && (fr ? "Contrepassé · " : "Reversed · ") + settlement.reversalReference
  const followUp = !reversal && settlement.status === "APPROVED" && settlement.exceptionNote && !settlement.resolvedAt
  const canReview = workspace.capabilities.review && settlement.submittedById !== workspace.userId
  const hasReturns = settlement.lines.some(line => decimalUnits(line.saleableQuantity, 3) + decimalUnits(line.damagedQuantity, 3) > BigInt(0))
  const amount = (value: string) => moneyText(decimalUnits(value, 2), settlement.currency, locale)

  return (
    <details className={record}>
      <summary className={summary}>
        {heading}
        <span className={`ml-2 inline-block ${description}`}>{status}</span>
        {reversal && <span className="ml-2 font-medium">{reversal}</span>}
        {revision && <span className="ml-2">{revision}</span>}
        {followUp ? <span className="ml-2">{fr ? "Suivi requis" : "Follow-up needed"}</span> : null}
      </summary>
      <div className="space-y-4 border-t border-[var(--dash-border-subtle)] p-3">
        <PrintableAgentRecord title={`${copy.settlements} · ${heading} · ${status}`} locale={locale}>
          {reversal && <p className="text-sm font-medium">{reversal}</p>}
          {revision && <p className="text-sm font-medium">{revision}</p>}
          <Facts values={[
            [copy.code, agent?.code ?? settlement.agentId],
            [copy.location, workspace.locations.find(row => row.id === settlement.locationId)?.name ?? settlement.locationId],
            [copy.receiptReference, settlement.cashReceiptReference ?? copy.noValue],
            [fr ? "Saisi par" : "Submitted by", settlement.submittedById],
            [fr ? "Date de saisie" : "Submitted at", timestamp(settlement.createdAt, locale)],
            [fr ? "Inspection des retours" : "Return inspection", !hasReturns ? copy.noValue :
              settlement.returnsInspected ? (fr ? "Confirmée" : "Confirmed") : (fr ? "Sans confirmation" : "Unconfirmed")],
          ]} />
          {settlement.awaitingCorrection && <p className={description}>
            {fr ? "Correction requise. Les quantités et les pièces de caisse restent réservées à ce dossier." :
              "Correction required. Stock quantities and cash evidence stay reserved for this record."}
          </p>}
          {settlement.evidenceReference && <Facts values={[[copy.evidenceReference, settlement.evidenceReference]]} />}
          {settlement.replacesReference ? <Facts values={[[fr ? "Remplace" : "Replaces", settlement.replacesReference]]} /> : null}
          {settlement.replacementReference ? <Facts values={[[fr ? "Remplacé par" : "Replaced by", settlement.replacementReference]]} /> : null}
          <SalesFacts totals={settlement} locale={locale} />
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">{copy.lines}</h3>
            <ul className="space-y-2">
              {settlement.lines.map(line => {
                const expired = decimalUnits(line.expiredQuantity ?? "0", 3)
                const damaged = decimalUnits(line.damagedQuantity, 3) - expired
                  - decimalUnits(line.qualityQuantity ?? "0", 3) - decimalUnits(line.awaitingQuantity ?? "0", 3)
                const units = (value: string) => `${value} ${line.unitLabel || copy.baseUnit}`
                return (
                  <li key={line.id} className={`${record} space-y-2 p-3`}>
                    <p className="break-words text-sm font-medium">{line.itemName} · {line.sku}</p>
                    <Facts values={[
                      [fr ? "Bordereau de sortie" : "Dispatch slip", line.dispatchReference ?? line.dispatchLineId],
                      ...traceFacts(line, locale),
                      [copy.referenceUnitPrice, line.unitPrice ? amount(line.unitPrice) : copy.noValue],
                      [copy.sold, units(line.soldQuantity)], [copy.salesAmount, amount(line.lineAmount)],
                      [copy.saleable, units(line.saleableQuantity)], [copy.damaged, units(decimalText(damaged, 3))],
                      [copy.expired, units(decimalText(expired, 3))], [copy.missing, units(line.missingQuantity)],
                      [copy.quality, units(line.qualityQuantity ?? "0")], [copy.awaiting, units(line.awaitingQuantity ?? "0")],
                    ]} />
                  </li>
                )
              })}
            </ul>
          </div>
          {settlement.exceptionNote ? <Facts values={[[copy.reason, settlement.exceptionNote]]} /> : null}
          {settlement.status !== "SUBMITTED" ? <Facts values={[
            [fr ? "Contrôlé par" : "Reviewed by", settlement.reviewedById ?? copy.noValue],
            [fr ? "Date du contrôle" : "Reviewed at", timestamp(settlement.reviewedAt, locale)],
            [copy.reviewNote, settlement.reviewNote ?? copy.noValue],
          ]} /> : null}
          {settlement.stockEventId ? <Facts values={[[fr ? "Mouvement de stock" : "Stock event", settlement.stockEventId]]} /> : null}
          {followUp ? <Facts values={[[fr ? "Responsable du suivi" : "Follow-up owner", settlement.reviewedById ?? copy.noValue]]} /> : null}
          {settlement.resolvedAt ? <Facts values={[
            [fr ? "Suivi clôturé par" : "Follow-up closed by", settlement.resolvedById ?? copy.noValue],
            [fr ? "Clôture du suivi" : "Closed at", timestamp(settlement.resolvedAt, locale)],
            [fr ? "Justificatif du suivi" : "Follow-up evidence", settlement.resolutionNote ?? copy.noValue],
          ]} /> : null}
        </PrintableAgentRecord>
        {workspace.capabilities.review && settlement.status === "SUBMITTED" ? (
          canReview ? <ReviewForm {...action} locale={locale} /> : <p className={description}>{copy.selfReview}</p>
        ) : null}
        {!reversal && workspace.capabilities.intake && settlement.status === "APPROVED" && settlement.submittedById === workspace.userId &&
          <AgentIncidentForm workspace={workspace} locale={locale} settlement={settlement} refresh={action.refresh} refreshing={action.refreshing} />}
        {followUp && canReview ? <ResolutionForm {...action} locale={locale} /> : null}
      </div>
    </details>
  )
}

function DispatchDetails({ workspace, locale, dispatch }: Pick<HistoryProps, "workspace" | "locale"> & {
  dispatch: CommercialAgentWorkspace["dispatches"][number]
}) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const agent = workspace.agents.find(row => row.id === dispatch.agentId)
  const heading = [dispatch.reference, agent?.name ?? copy.agent, dispatch.businessDate].join(" · ")
  const status = dispatch.lines.some(line => Number(line.remainingQuantity) > 0) ? copy.inCustody : copy.outOfCustody
  return (
    <details className={record}>
      <summary className={summary}>{heading}<span className={`ml-2 inline-block ${description}`}>{status}</span></summary>
      <div className="space-y-3 border-t border-[var(--dash-border-subtle)] p-3">
        <PrintableAgentRecord title={`${copy.dispatches} · ${heading} · ${status}`} locale={locale}>
          <Facts values={[
            [copy.code, agent?.code ?? dispatch.agentId],
            [copy.sourceLocation, workspace.locations.find(row => row.id === dispatch.sourceLocationId)?.name ?? dispatch.sourceLocationId],
            [fr ? "Sortie enregistrée par" : "Dispatched by", dispatch.actorId ?? copy.noValue],
            [fr ? "Date de saisie" : "Recorded at", timestamp(dispatch.createdAt, locale)],
            [fr ? "Mouvement de stock" : "Stock event", dispatch.stockEventId ?? copy.noValue],
            [fr ? "Confirmation de remise" : "Issue acknowledgement", dispatch.acknowledgement ?? copy.noValue],
            [fr ? "Observations" : "Dispatch notes", dispatch.notes ?? copy.noValue],
          ]} />
          <ul className="space-y-2">
            {dispatch.lines.map(line => (
              <li key={line.id} className={`${record} space-y-2 p-3`}>
                <p className="break-words text-sm font-medium">{line.itemName} · {line.sku}</p>
                {line.recalled && <p className={description}>{fr ? "Lot rappelé. Maintenir le blocage." : "Recalled batch. Keep on hold."}</p>}
                <Facts values={[
                  ...traceFacts(line, locale),
                  [copy.quantity, `${line.quantity} ${line.unitLabel || copy.baseUnit}`],
                  [copy.openQuantity, `${line.remainingQuantity} ${line.unitLabel || copy.baseUnit}`],
                  [copy.availableQuantity, `${line.availableQuantity} ${line.unitLabel || copy.baseUnit}`],
                  [copy.referenceUnitPrice, moneyText(decimalUnits(line.unitPrice, 2), dispatch.currency ?? workspace.currency, locale)],
                ]} />
              </li>
            ))}
          </ul>
        </PrintableAgentRecord>
      </div>
    </details>
  )
}

// An uncertain response retains the exact submission. Do not discard its retry by paging away.
function useArchiveLock(locked: boolean, setBusy: (busy: boolean) => void) {
  useEffect(() => {
    if (!locked) return
    setBusy(true)
    return () => setBusy(false)
  }, [locked, setBusy])
}

function ResolutionForm({ settlement, copy, refresh, refreshing, setBusy, locale }: ActionProps & { locale: Locale }) {
  const fr = locale === "fr"
  const recording = useRecordSubmission(async (input: { settlementId: string; reason: string }) =>
    actionFeedback(await resolveCommercialAgentException(input)), refresh)
  useArchiveLock(recording.locked, setBusy)
  const [reason, setReason] = useState("")

  return (
    <form className="space-y-3 border-t border-[var(--dash-border-subtle)] pt-3" onSubmit={event => {
      event.preventDefault()
      if (reason.trim()) void recording.submit({ settlementId: settlement.id, reason: reason.trim() })
    }}>
      <h4 className="text-sm font-semibold">{fr ? "Suivi de l’écart" : "Exception follow-up"}</h4>
      <p className={description}>
        {fr ? "Ce suivi concerne le dossier. Chaque écart reste à contrôler dans le registre. Le stock et les espèces restent inchangés." :
          "This follow-up documents the settlement. Review each issue separately in the exception register. Stock and cash stay unchanged."}
      </p>
      <Field label={fr ? "Justificatif du suivi" : "Follow-up evidence"}>
        <Textarea className={controlClass} disabled={refreshing || recording.locked} value={reason}
          onChange={event => setReason(event.target.value)} maxLength={1000} required />
      </Field>
      <SaveControls copy={copy} label={fr ? "Clôturer le suivi" : "Close follow-up"} saved={fr ? "Suivi clôturé." : "Follow-up closed."}
        {...recording} disabled={refreshing || !reason.trim()} />
    </form>
  )
}

function ReviewForm({ settlement, copy, refresh, refreshing, setBusy, locale }: ActionProps & { locale: Locale }) {
  const awaiting = settlement.lines.some(line => decimalUnits(line.awaitingQuantity ?? "0", 3) > BigInt(0))
  const canCancel = decimalUnits(settlement.countedCash, 2) === BigInt(0) &&
    settlement.lines.every(line => decimalUnits(line.saleableQuantity, 3) + decimalUnits(line.damagedQuantity, 3) === BigInt(0))
  const [decision, setDecision] = useState<ReviewInput["decision"] | "">("")
  const recording = useRecordSubmission(async (input: ReviewInput) =>
    actionFeedback(await reviewCommercialAgentSettlement(input)), refresh)
  useArchiveLock(recording.locked, setBusy)

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!decision) return
    const fields = new FormData(event.currentTarget)
    const note = String(fields.get("note") ?? "").trim()
    void recording.submit({ settlementId: settlement.id, decision, ...(note ? { note } : {}), ...(fields.has("cancel") ? { cancel: true } : {}) })
  }

  return (
    <form onSubmit={submit} className="space-y-3 border-t border-[var(--dash-border-subtle)] pt-3">
      <h4 className="text-sm font-semibold">{copy.review}</h4>
      {awaiting && <p className={description}>{copy.awaitingHelp}</p>}
      <fieldset disabled={recording.locked || refreshing} className="grid gap-3 sm:grid-cols-2">
        <Field label={copy.reviewDecision}>
          <select className={controlClass} value={decision} onChange={(event) => setDecision(event.target.value as typeof decision)} required>
            <option value="">{copy.selectReviewDecision}</option>
            <option value="APPROVED" disabled={awaiting}>{copy.approve}</option>
            <option value="REJECTED">{copy.reject}</option>
          </select>
        </Field>
        <Field label={decision === "REJECTED" ? copy.rejectionReason : copy.reviewNote}>
          <Textarea name="note" className={controlClass} maxLength={1000} required={decision === "REJECTED" || Boolean(settlement.exceptionNote)} />
        </Field>
        {decision === "REJECTED" && canCancel && (
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" name="cancel" />
            {locale === "fr" ? "Annuler définitivement cette saisie sans remise physique ni espèces." :
              "Cancel this submission with no physical returns or counted cash."}
          </label>
        )}
      </fieldset>
      <SaveControls copy={copy} label={copy.submitReview} saved={copy.reviewSaved} {...recording} disabled={refreshing || !decision} />
    </form>
  )
}
