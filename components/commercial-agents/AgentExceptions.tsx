"use client"

import { useEffect, useState, type FormEvent } from "react"
import { loadCommercialAgentExceptions, openCommercialAgentCase, reviewCommercialAgentCase } from "@/actions/commercial-agents/commercial-agent-exceptions.actions"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import { agentIssueTypes, reportableCases, reviewableIssues, type AgentException, type AgentExceptionPage, type AgentIssueType } from "@/services/commercial-agents/commercial-agent-exceptions.contracts"
import type { AgentCaseInput, AgentCaseReview, AgentExceptionFilter } from "@/services/commercial-agents/commercial-agent-exceptions.schemas"
import { Facts, traceFacts } from "./CommercialAgentHistoryDetails"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { actionFeedback, controlClass, decimalUnits, Field, moneyText, SaveControls, useRecordSubmission } from "./commercial-agents-form-controls"

type Props = { workspace: CommercialAgentWorkspace; locale: "en" | "fr"; refresh: () => void; refreshing: boolean }
type Settlement = CommercialAgentWorkspace["settlements"][number]
const labels: Record<AgentIssueType, [string, string]> = {
  MISSING: ["Missing inventory", "Stock manquant"],
  EXCESS: ["Excess returns", "Retours excédentaires"],
  UNKNOWN_BATCH: ["Unidentified batch", "Lot non identifié"],
  LOSS: ["Reported loss", "Perte signalée"],
  DAMAGED: ["Damage", "Avarie"],
  EXPIRED: ["Expiry", "Péremption"],
  QUALITY: ["Quality rejection", "Rejet qualité"],
  AWAITING_INSPECTION: ["Inspection pending", "Inspection en attente"],
  PRICE: ["Price or zero-value sale review", "Prix ou vente à montant nul"],
  CASH_SHORT: ["Overall cash shortage", "Manquant global de caisse"],
  CASH_OVER: ["Overall cash surplus", "Excédent global de caisse"],
  CASH_SPLIT: ["Declaration differences", "Écarts de déclaration"],
  MISSING_RECEIPT: ["Missing receipt", "Reçu manquant"],
  RECEIPT_ISSUE: ["Receipt issue", "Problème de reçu"],
  UNSUPPORTED_PAYMENT: ["Unsupported payment or distribution", "Paiement ou distribution non pris en charge"],
  DUPLICATE: ["Duplicate reference", "Référence en double"],
  LATE: ["Late settlement", "Rapprochement tardif"],
  UNRETURNED: ["Unreturned dispatch", "Sortie sans retour"],
  UNAPPROVED_CARRY: ["Unapproved overnight custody", "Report non autorisé"],
  REJECTED: ["Correction pending", "Correction en attente"],
  QUARANTINE: ["Goods under quarantine", "Produits en quarantaine"],
  CORRECTION_REQUEST: ["Approved record correction request", "Demande de correction après approbation"],
  FINANCE_REVIEW: ["Financial review required", "Contrôle financier requis"],
}
const hint = "text-sm text-[var(--dash-text-soft)]"
const summary = "cursor-pointer break-words rounded-lg py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2"
const grid = "grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3"
const secondary = "dashboard-button-secondary min-h-11 h-auto whitespace-normal"

export function AgentExceptions(props: Props) {
  const { workspace, locale } = props
  const [requested, setRequested] = useState(false)
  if (!workspace.settlementsVisible) return null
  const fr = locale === "fr"
  return (
    <details className={`${dashboardPanelClass} space-y-3 p-4`} id="agent-exceptions"
      onToggle={event => { if (event.currentTarget.open) setRequested(true) }}>
      <summary className={summary} onClick={() => setRequested(true)}>
        {fr ? "Registre des écarts et incidents" : "Exceptions and incidents"}
      </summary>
      {requested && (
        <>
          <p className={hint}>
            {fr ? "Chaque écart fait l’objet d’un contrôle distinct. Les écarts de déclaration détaillent le solde de caisse. La clôture d’un suivi ne libère aucun stock et ne modifie aucun montant." :
              "Review each category independently. Declaration differences explain the overall cash balance. Closing a follow-up leaves goods on hold and cash unchanged."}
          </p>
          {!workspace.capabilities.register && <p className={hint}>{fr ? "Seuls vos signalements sont affichés." : "Only your own reports are shown."}</p>}
          {workspace.capabilities.intake && <AgentIncidentForm {...props} />}
          <ExceptionQueue {...props} />
        </>
      )}
    </details>
  )
}

type IncidentProps = Props & { settlement?: Settlement }

export function AgentIncidentForm(props: IncidentProps) {
  const [formKey, setFormKey] = useState(0)
  return <ReportForm {...props} key={formKey} reset={() => setFormKey(key => key + 1)} />
}

function ReportForm({ workspace, locale, refresh, refreshing, settlement, reset }: IncidentProps & { reset: () => void }) {
  const copy = commercialAgentsCopy[locale]
  const fr = locale === "fr"
  const [agent, setAgent] = useState(settlement?.agentId ?? "")
  const [dispatch, setDispatch] = useState("")
  const [category, setCategory] = useState<AgentCaseInput["category"]>(settlement ? "CORRECTION_REQUEST" : "UNKNOWN_BATCH")
  const issues = workspace.dispatches.filter(row => row.agentId === agent)
  const source = issues.find(row => row.id === dispatch)
  const items = [...new Map(source?.lines.map(line => [line.itemId, line])).values()]
  const sessions = workspace.sessions.filter(row => !settlement || row.locationId === settlement.locationId)
  const physical = ["UNKNOWN_BATCH", "EXCESS", "LOSS"].includes(category)
  const payment = category === "RECEIPT_ISSUE" || category === "UNSUPPORTED_PAYMENT"
  const recording = useRecordSubmission(async (input: AgentCaseInput) => actionFeedback(await openCommercialAgentCase(input)), refresh)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const text = (key: string) => String(form.get(key) ?? "").trim()
    void recording.submit({
      agentId: agent, category, posSessionId: text("session"), businessDate: text("date"), reference: text("reference"),
      description: text("description"), evidenceReference: text("evidence"),
      ...(settlement ? { settlementId: settlement.id } : { dispatchId: dispatch }),
      ...(physical ? { quantity: text("quantity").replace(",", "."), itemId: text("item") } : {}),
      ...(text("batch") ? { batchNumber: text("batch") } : {}),
      ...(payment ? { amount: text("amount").replace(",", ".") } : {}),
    })
  }

  const saved = recording.feedback === "saved"
  return (
    <details className="rounded-lg border border-[var(--dash-border-subtle)] px-3">
      <summary className={summary}>
        {settlement ? fr ? "Signaler un litige ou demander un contrôle financier" : "Report a dispute or request financial review"
          : fr ? "Signaler un incident" : "Report an incident"}
      </summary>
      {!sessions.length ? <p className={hint}>{copy.noRegisters}</p> : (
        <form className="space-y-3 pb-3" onSubmit={submit}>
          <p className={hint}>
            {settlement
              ? fr ? "Ce signalement documente un litige sans modifier les montants. Les pièces comptabilisées exigent un contrôle financier. Utilisez « Quarantaine et corrections » pour corriger les déclarations admissibles." :
                "This report documents a dispute and leaves amounts unchanged. Posted records require financial review. Use Quarantine and settlement corrections to update eligible declarations."
              : fr ? "Isolez les marchandises non identifiées ou en excédent. Indiquez le lieu de garde. Ce signalement ne modifie ni le stock ni la caisse." :
                "Separate excess or unidentified goods and document where they are held. This report leaves stock and cash unchanged."}
          </p>
          <fieldset className={grid} disabled={recording.locked || refreshing || saved}>
            {!settlement && (
              <>
                <Field label={fr ? "Nature de l’incident" : "Incident type"}>
                  <select className={controlClass} value={category} onChange={e => setCategory(e.target.value as typeof category)}>
                    {reportableCases.filter(type => type !== "CORRECTION_REQUEST").map(type => (
                      <option key={type} value={type}>{labels[type][fr ? 1 : 0]}</option>
                    ))}
                  </select>
                </Field>
                <Field label={copy.agent}>
                  <select className={controlClass} required value={agent} onChange={e => { setAgent(e.target.value); setDispatch("") }}>
                    <option value="">{copy.selectAgent}</option>
                    {workspace.agents.map(row => <option key={row.id} value={row.id}>{row.name} · {row.code}</option>)}
                  </select>
                </Field>
                <Field label={fr ? "Bordereau concerné" : "Affected dispatch"}>
                  <select className={controlClass} required value={dispatch} onChange={e => setDispatch(e.target.value)}>
                    <option value="">{copy.noValue}</option>
                    {issues.map(row => <option key={row.id} value={row.id}>{row.reference} · {row.businessDate}</option>)}
                  </select>
                </Field>
              </>
            )}
            <Field label={copy.register}>
              <select name="session" className={controlClass} required>
                <option value="">{copy.selectRegister}</option>
                {sessions.map(row => <option key={row.id} value={row.id}>
                  {workspace.locations.find(l => l.id === row.locationId)?.name} · {row.sessionNumber}
                </option>)}
              </select>
            </Field>
            <Field label={fr ? "Date du signalement" : "Report date"}>
              <Input name="date" type="date" defaultValue={workspace.businessDate} min={settlement?.businessDate ?? source?.businessDate} max={workspace.businessDate} required className={controlClass} />
            </Field>
            <Field label={fr ? "Référence du signalement" : "Report reference"}>
              <Input name="reference" className={controlClass} maxLength={100} required />
            </Field>
            {physical && <>
              <Field label={copy.product}>
                <select className={controlClass} name="item" required key={dispatch}>
                  <option value="">{copy.selectProduct}</option>
                  {items.map(row => <option key={row.itemId} value={row.itemId}>{row.itemName} · {row.sku} · {row.unitLabel}</option>)}
                </select>
              </Field>
              <Field label={copy.quantity}><Input name="quantity" className={controlClass} inputMode="decimal" required pattern="[0-9]{1,9}([.,][0-9]{1,3})?" /></Field>
              {category !== "UNKNOWN_BATCH" && <Field label={copy.batchNumber}><Input name="batch" className={controlClass} maxLength={200} /></Field>}
            </>}
            {payment && <Field label={fr ? `Montant signalé (${workspace.currency})` : `Reported amount (${workspace.currency})`}>
              <Input name="amount" className={controlClass} inputMode="decimal" required pattern="[0-9]{1,12}([.,][0-9]{1,2})?" />
            </Field>}
            <Field label={copy.evidenceReference}><Input name="evidence" maxLength={160} required className={controlClass} /></Field>
            <Field label={fr ? "Description et motif" : "Description and reason"}>
              <Textarea name="description" className={controlClass} maxLength={1000} required />
            </Field>
          </fieldset>
          <SaveControls copy={copy} {...recording} label={fr ? "Enregistrer le signalement" : "Save report"}
            saved={fr ? "Signalement enregistré." : "Report recorded."} disabled={refreshing || saved} />
          {!settlement && saved && <Button variant="outline" className={secondary} type="button" onClick={reset}>
            {fr ? "Autre signalement" : "New report"}
          </Button>}
        </form>
      )}
    </details>
  )
}

function ExceptionQueue({ workspace, locale, refresh, refreshing }: Props) {
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const [filter, setFilter] = useState<AgentExceptionFilter>({ page: 0 })
  const [busy, setBusy] = useState(false)
  const [response, setResponse] = useState<{ filter: AgentExceptionFilter; workspace: CommercialAgentWorkspace; page?: AgentExceptionPage; error?: string }>()
  const current = response?.filter === filter && response.workspace === workspace ? response : undefined
  const page = current?.page
  const disabled = busy || refreshing || !current
  useEffect(() => {
    let active = true
    const failed = fr ? "Lecture des incidents impossible." : "Could not load incidents."
    void loadCommercialAgentExceptions(filter).then(result => {
      if (!active) return
      if (!result.success) {
        setResponse({ workspace, filter, error: result.status === 403 ? copy.permissionDenied : result.status === 401 ? copy.staleSession : failed })
      } else if (!workspace.historyScope || result.data.historyScope !== workspace.historyScope) {
        setResponse({ workspace, filter, error: copy.staleSession })
      } else {
        setResponse({ workspace, filter, page: result.data })
      }
    }).catch(() => { if (active) setResponse({ workspace, filter, error: failed }) })
    return () => { active = false }
  }, [workspace, filter, fr, copy])

  return (
    <>
      <fieldset className={grid} disabled={disabled}>
        <Field label={fr ? "Catégorie d’écart" : "Exception category"}>
          <select className={controlClass} value={filter.category ?? ""}
            onChange={e => setFilter({ ...filter, page: 0, category: (e.target.value || undefined) as AgentIssueType | undefined })}>
            <option value="">{fr ? "Toutes les catégories" : "All categories"}</option>
            {agentIssueTypes.map(type => <option key={type} value={type}>{labels[type][fr ? 1 : 0]}</option>)}
          </select>
        </Field>
        <Field label={fr ? "État du suivi" : "Follow-up status"}>
          <select className={controlClass} value={filter.status ?? "OPEN"}
            onChange={e => setFilter({ ...filter, page: 0, status: e.target.value as AgentExceptionFilter["status"] })}>
            <option value="OPEN">{fr ? "En cours" : "Open"}</option>
            <option value="RESOLVED">{fr ? "Clôturé" : "Resolved"}</option>
            <option value="ALL">{fr ? "Tous" : "All"}</option>
          </select>
        </Field>
        <Field label={fr ? "Agent concerné" : "Affected agent"}>
          <select className={controlClass} value={filter.agentId ?? ""}
            onChange={e => setFilter({ ...filter, page: 0, agentId: e.target.value || undefined })}>
            <option value="">{fr ? "Tous les agents" : "All agents"}</option>
            {workspace.agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.code}</option>)}
          </select>
        </Field>
        <Field label={fr ? "Site concerné" : "Affected location"}>
          <select className={controlClass} value={filter.locationId ?? ""}
            onChange={e => setFilter({ ...filter, page: 0, locationId: e.target.value || undefined })}>
            <option value="">{fr ? "Tous les sites" : "All locations"}</option>
            {workspace.locations.map(l => <option key={l.id} value={l.id}>{l.name} · {l.code}</option>)}
          </select>
        </Field>
        <Field label={fr ? "Date de l’écart" : "Exception date"}>
          <Input className={controlClass} type="date" value={filter.businessDate ?? ""} max={workspace.businessDate}
            onChange={e => setFilter({ ...filter, page: 0, businessDate: e.target.value || undefined })} />
        </Field>
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" className={secondary} variant="outline" disabled={disabled} onClick={() => setFilter({ page: 0 })}>
          {fr ? "Réinitialiser les écarts" : "Reset exception filters"}
        </Button>
        <Button type="button" className={secondary} variant="outline" disabled={disabled} onClick={() => setFilter({ ...filter })}>
          {fr ? "Actualiser les écarts" : "Refresh exceptions"}
        </Button>
      </div>
      {!current && <p role="status">{fr ? "Lecture des écarts…" : "Loading exceptions…"}</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {page && <>
        <p role="status" className="text-sm">
          {fr ? "Écarts" : "Exceptions"} · {page.count} · Page {filter.page + 1}
        </p>
        {page.rows.length ? page.rows.map(row => (
          <ExceptionDetails key={row.reference} row={row} workspace={workspace} locale={locale} refreshing={disabled} refresh={refresh} setBusy={setBusy} />
        )) : <p className={hint}>{fr ? "Aucun écart pour ces filtres." : "No exceptions match these filters."}</p>}
        {(filter.page > 0 || page.hasMore) && <div className="flex flex-wrap gap-2">
          <Button variant="outline" className={secondary} type="button" disabled={!filter.page || disabled}
            onClick={() => setFilter({ ...filter, page: filter.page - 1 })}>{fr ? "Écarts précédents" : "Previous exceptions"}</Button>
          <Button variant="outline" className={secondary} type="button" disabled={!page.hasMore || disabled}
            onClick={() => setFilter({ ...filter, page: filter.page + 1 })}>{fr ? "Écarts suivants" : "Next exceptions"}</Button>
        </div>}
      </>}
    </>
  )
}

type DecisionProps = Props & { row: AgentException; setBusy: (busy: boolean) => void }

function ExceptionDetails(props: DecisionProps) {
  const { workspace, locale, row } = props
  const fr = locale === "fr"
  const copy = commercialAgentsCopy[locale]
  const money = (cents: bigint) => moneyText(cents, row.currency ?? workspace.currency, locale)
  return (
    <details className="rounded-lg border border-[var(--dash-border-subtle)] px-3">
      <summary className={summary}>
        {labels[row.category][fr ? 1 : 0]} · {workspace.agents.find(a => a.id === row.agentId)?.name ?? row.agentId}
        {" · "}{row.sourceReference} · {row.businessDate} · {row.resolution ? (fr ? "Clôturé" : "Resolved") : (fr ? "En cours" : "Open")}
      </summary>
      <div className="space-y-3 pb-3">
        <Facts values={[
          [fr ? "Référence de l’écart" : "Exception reference", row.reference],
          [copy.location, workspace.locations.find(l => l.id === row.locationId)?.name ?? row.locationId],
          [fr ? "Âge en jours" : "Age in days", String(row.age)],
          [fr ? "Responsable" : "Owner", row.owner],
          [fr ? "Saisi par" : "Recorded by", row.openedById],
          [fr ? "Date de saisie" : "Recorded at", row.createdAt],
          [copy.reason, row.explanation ?? copy.noValue],
          [copy.evidenceReference, row.evidenceReference ?? copy.noValue],
          [copy.reviewNote, row.reviewNote ?? copy.noValue],
        ]} />
        {row.amount && <p className="font-medium tabular-nums">{money(decimalUnits(row.amount, 2))}</p>}
        {row.cash && <Facts values={[
          [copy.declaredAgainstSales, money(decimalUnits(row.cash.declared, 2) - decimalUnits(row.cash.sales, 2))],
          [copy.countedAgainstDeclared, money(decimalUnits(row.cash.counted, 2) - decimalUnits(row.cash.declared, 2))],
          [copy.countedAgainstSales, money(decimalUnits(row.cash.counted, 2) - decimalUnits(row.cash.sales, 2))],
        ]} />}
        {row.lines.length > 0 && <ul className="space-y-2">
          {row.lines.map((line, i) => (
            <li key={i} className="space-y-1 border-t border-[var(--dash-border-subtle)] pt-2">
              <p className="break-words text-sm">{line.reference} · {line.sku} · {line.quantity} {line.unitLabel}</p>
              <Facts values={traceFacts(line, locale)} />
              {line.variance && <p className={hint}>{copy.priceVariance} · {line.variance} {row.currency}</p>}
            </li>
          ))}
        </ul>}
        {row.resolution ? <Facts values={[
          [fr ? "Contrôlé par" : "Reviewed by", row.resolution.reviewer], [fr ? "Décision" : "Decision", row.resolution.note],
          [fr ? "Date du contrôle" : "Decision time", row.resolution.at], [copy.evidenceReference, row.resolution.evidenceReference],
        ]} /> : row.canResolve ? <DecisionForm {...props} /> : (
          <p className={hint}>
            {row.category === "MISSING"
              ? fr ? "Traitez le solde dans « Produits manquants et écarts de caisse »." :
                "Use Missing stock and cash shortages to resolve the remaining quantity."
              : row.category === "QUARANTINE"
              ? fr ? "Maintenez les produits isolés. Utilisez « Quarantaine et corrections » pour demander une remise en stock ou une mise au rebut." :
                "Keep these goods blocked. Use Quarantine and settlement corrections to request release or disposal."
              : row.category === "REJECTED" || row.category === "UNRETURNED" || row.category === "UNAPPROVED_CARRY"
                ? fr ? "Régler le dossier par le rapprochement ou sa correction." : "Use the settlement or correction procedure to account for this stock."
                : row.category === "AWAITING_INSPECTION" ? copy.awaitingHelp : copy.selfReview}
          </p>
        )}
      </div>
    </details>
  )
}

function DecisionForm({ row, locale, refresh, refreshing, setBusy }: DecisionProps) {
  const copy = commercialAgentsCopy[locale]
  const fr = locale === "fr"
  const recording = useRecordSubmission(async (input: AgentCaseReview) =>
    actionFeedback(await reviewCommercialAgentCase(input)), refresh)
  useEffect(() => {
    if (!recording.locked) return
    setBusy(true)
    return () => setBusy(false)
  }, [recording.locked, setBusy])
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const decision = { reason: String(fields.get("reason")).trim(), evidenceReference: String(fields.get("evidence")).trim() }
    if (row.caseId) {
      void recording.submit({ ...decision, caseId: row.caseId, ...(fields.has("finance") ? { financeReview: true } : {}) })
    } else {
      const category = reviewableIssues.find(value => value === row.category)
      if (row.settlementId && category) void recording.submit({ ...decision, settlementId: row.settlementId, category,
        ...(row.revision ? { revision: row.revision } : {}) })
    }
  }
  return (
    <form onSubmit={submit} className="space-y-3">
      <fieldset className={grid} disabled={refreshing || recording.locked}>
        <Field label={fr ? "Décision et motif" : "Decision and reason"}>
          <Textarea name="reason" className={controlClass} maxLength={1000} required />
        </Field>
        <Field label={fr ? "Justificatif de la décision" : "Decision evidence reference"}>
          <Input name="evidence" className={controlClass} maxLength={160} required />
        </Field>
        {row.financeReview && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="finance" required />
          {fr ? "Le justificatif confirme le contrôle financier." : "The evidence confirms a coordinated financial review."}
        </label>}
      </fieldset>
      <p className={hint}>{fr ? "Le dossier d’origine et les soldes restent inchangés." : "Original records and balances remain unchanged."}</p>
      <SaveControls copy={copy} {...recording} label={fr ? "Enregistrer la décision" : "Record decision"}
        saved={fr ? "Décision enregistrée." : "Decision recorded."} disabled={refreshing} />
    </form>
  )
}
