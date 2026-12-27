"use client"

import { useEffect, useRef, useState, type FormEvent } from "react"
import {
  loadAgentFinanceControl, requestAgentFinanceControl, reviewAgentFinanceControl,
} from "@/actions/commercial-agents/commercial-agent-control.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type {
  ControlDetails, ControlRequest, ControlReview, ControlTarget, FinanceOperation,
} from "@/services/commercial-agents/commercial-agent-control.contracts"
import { AgentIdentity, useAgentSubmission } from "./AgentIdentity"
import { commercialAgentsCopy } from "./commercial-agents-copy"
import { commercialAgentFinanceCopy } from "./commercial-agent-finance-copy"
import { controlClass, decimalInput, decimalUnits, Field, formGridClass, moneyText, SaveControls } from "./commercial-agents-form-controls"

type Locale = keyof typeof commercialAgentFinanceCopy
type Entry = ControlDetails["history"][number]
type Props = {
  target: ControlTarget
  locale: Locale
  scope: string
  refreshing: boolean
  refresh: () => void
}
type FormProps = Omit<Props, "scope" | "refresh"> & {
  details: ControlDetails
  onSaved: (message: string) => void
  onLock: (locked: boolean) => void
}

const hint = "text-sm text-[var(--dash-text-soft)]"
const section = "min-w-0 space-y-3 border-t border-[var(--dash-border-subtle)] pt-3"
const summary = "min-h-11 cursor-pointer break-words rounded py-3 text-sm font-semibold focus-visible:outline focus-visible:outline-2"
const action = {
  en: {
    CORRECT_SALE: "Correct a posted sale", REVERSE_SALE: "Reverse a posted sale", REVERSE_DEPOSIT: "Reverse a deposit and its receipt",
    REVISE: "Revise the statement", ACCRUE: "Approve commission payable", PAY: "Record a commission payment",
    REVERSE_PAYMENT: "Reverse a recorded payment", REVERSE_ACCRUAL: "Reverse commission payable",
  },
  fr: {
    CORRECT_SALE: "Corriger une vente comptabilisée", REVERSE_SALE: "Contrepasser une vente", REVERSE_DEPOSIT: "Contrepasser un versement et son reçu",
    REVISE: "Réviser le relevé", ACCRUE: "Approuver la commission à payer", PAY: "Enregistrer un règlement de commission",
    REVERSE_PAYMENT: "Contrepasser un règlement", REVERSE_ACCRUAL: "Contrepasser la commission à payer",
  },
}
const effects = {
  en: {
    CORRECT_SALE: "Use the corrected full amounts. The original sale, stock movements and cash count remain in history.",
    REVERSE_SALE: "This cancels the posted revenue and tax. The issue cost stays recorded and stock stays out of custody.",
    REVERSE_DEPOSIT: "This reverses the whole receipt and its allocation. Supply proof of a mistaken receipt or a completed refund. No funds are sent.",
    REVISE: "Recalculate from verified collections and the reviewed rate. Earlier versions remain available.",
    ACCRUE: "Approval records the expense and liability for this commission. Record payment separately.",
    PAY: "Record only a payment already made. Use a unique transfer or voucher reference. Stoquify records the journal without sending funds.",
    REVERSE_PAYMENT: "Supply proof of a recording error or returned funds. Reversal reopens the amount due without retrieving funds.",
    REVERSE_ACCRUAL: "This reverses the expense and liability. Resolve recorded payments first.",
  },
  fr: {
    CORRECT_SALE: "Saisissez les montants totaux corrigés. L’historique conserve la vente initiale, les mouvements de stock et le comptage.",
    REVERSE_SALE: "Cette opération annule le chiffre d’affaires et la taxe. Le coût des produits sortis reste comptabilisé et le stock reste inchangé.",
    REVERSE_DEPOSIT: "Le reçu et son affectation seront intégralement contrepassés. Joignez la référence du justificatif d’erreur ou de remboursement effectué. Aucun fonds ne sera envoyé.",
    REVISE: "Le calcul reprend les encaissements vérifiés et le taux contrôlé. Les versions antérieures restent consultables.",
    ACCRUE: "L’approbation comptabilise la charge et la dette. Enregistrez le règlement séparément.",
    PAY: "Enregistrez uniquement un paiement effectué, avec une référence de virement ou de pièce de caisse unique. Stoquify comptabilise l’écriture sans envoyer de fonds.",
    REVERSE_PAYMENT: "Justifiez l’erreur de saisie ou le retour des fonds. La contrepassation rétablit le montant dû sans récupérer les fonds.",
    REVERSE_ACCRUAL: "Cette opération annule la charge et la dette. Traitez d’abord les règlements enregistrés.",
  },
}

const labels = {
  en: {
    gross: "Corrected gross", tax: "Corrected output tax", taxEvidenceReference: "Tax review evidence reference", outputTaxAccountId: "Output tax liability",
    allocationId: "Verified deposit", ratePercent: "Commission rate (%)", expenseAccountId: "Expense account", payableAccountId: "Commission payable account",
    amount: "Payment amount", cashAccountId: "Cash or bank account", paymentReference: "Payment reference", paymentId: "Recorded payment",
    commissionAmount: "Commission", netSales: "Net sales", originalGross: "Original gross", net: "Net amount", verified: "Verified collections",
    originalReference: "Original reference", receipt: "Receipt journal", depositAmount: "Deposit amount",
    paid: "Payments recorded", outstanding: "Outstanding commission", pending: "Awaiting independent review",
  },
  fr: {
    gross: "Total TTC corrigé", tax: "Taxe collectée corrigée", taxEvidenceReference: "Référence du justificatif fiscal", outputTaxAccountId: "Compte de taxe collectée",
    allocationId: "Versement vérifié", ratePercent: "Taux de commission (%)", expenseAccountId: "Compte de charges", payableAccountId: "Compte de commissions à payer",
    amount: "Montant du règlement", cashAccountId: "Compte de caisse ou de banque", paymentReference: "Référence du règlement", paymentId: "Règlement enregistré",
    commissionAmount: "Commission", netSales: "Ventes nettes", originalGross: "Total TTC initial", net: "Montant net", verified: "Encaissements vérifiés",
    originalReference: "Référence initiale", receipt: "Écriture du reçu", depositAmount: "Montant du versement",
    paid: "Règlements enregistrés", outstanding: "Commission restant à payer", pending: "En attente de contrôle indépendant",
  },
}

function money(value: string, currency: string, locale: Locale) {
  return moneyText(decimalUnits(value, 2), currency, locale)
}

function Fields({ rows }: { rows: [string, string][] }) {
  return <dl className={`${formGridClass} text-sm`}>{rows.map(([label, value], i) => <div className="min-w-0" key={i}>
    <dt className={hint}>{label}</dt><dd className="break-words tabular-nums">{value}</dd>
  </div>)}</dl>
}

function Current({ details, locale }: { details: ControlDetails; locale: Locale }) {
  const { sale, statement, warning, currency } = details
  const row = labels[locale]
  const copy = commercialAgentFinanceCopy[locale]
  const fr = locale === "fr"
  const amount = (value: string) => money(value, currency, locale)
  return <>
    <p className="break-words text-sm font-medium">{details.reference} · {currency}</p>
    {sale && <Fields rows={[[row.originalGross, amount(sale.originalGross)], [copy.gross, amount(sale.gross)], [copy.tax, amount(sale.tax)],
      [copy.verified, amount(sale.verified)]]} />}
    {statement && <Fields rows={[[copy.net, amount(statement.netSales)], [copy.rate, statement.ratePercent + " %"],
      [copy.commissionAmount, amount(statement.commissionAmount)], [row.paid, amount(statement.paid)], [row.outstanding, statement.accrued ? amount(statement.outstanding) : "—"],
      [fr ? "Dette comptabilisée" : "Commission accrued", statement.accrued ? fr ? "Oui" : "Yes" : fr ? "Non" : "No"]]} />}
    {warning === "SOURCE_PENDING" && <p className={hint}>{fr
      ? "Terminez le contrôle des ventes et des versements de ce mois avant de poursuivre."
      : "Finish reviewing this month’s sale and deposit requests before continuing."}</p>}
    {warning === "REVERSE_ACCRUAL_FIRST" && <p className={hint}>{fr
      ? "Traitez les règlements et contrepassez la commission à payer du relevé concerné avant de modifier cette source."
      : "Resolve recorded payments and reverse the affected commission accrual before changing its source."}</p>}
    {(warning === "REVISE_REQUIRED" || statement?.stale) && <p className={hint}>{fr
      ? "Les sources ont changé. Révisez le relevé avant d’approuver la commission."
      : "Source records have changed. Revise the statement before approving commission."}</p>}
    {warning === "REVERSE_DEPOSITS_FIRST" && <p className={hint}>{fr
      ? "Les encaissements vérifiés limitent la correction. Justifiez et contrepassez tout reçu erroné au préalable."
      : "Verified collections limit the correction. Document and reverse any mistaken receipt first."}</p>}
  </>
}

function History({ details, locale, entry }: { details: ControlDetails; locale: Locale; entry: Entry }) {
  const fr = locale === "fr"
  const row = labels[locale]
  const status = entry.status === "PENDING" ? row.pending : entry.status === "APPROVED" ? fr ? "Approuvée" : "Approved" : fr ? "Rejetée" : "Rejected"
  const fields: [string, string][] = Object.entries(entry.fields)
    .filter(([key]) => !(key === "amount" && entry.fields.commissionAmount))
    .map(([key, value]) => {
    const label = key === "amount" && entry.operation === "REVERSE_DEPOSIT" ? row.depositAmount
      : key === "amount" && (entry.operation === "ACCRUE" || entry.operation === "REVERSE_ACCRUAL") ? row.commissionAmount
      : row[key as keyof typeof row] ?? key
    const account = key.endsWith("AccountId") && details.accounts.find(a => a.id === value)
    const source = key === "allocationId" ? details.sale?.allocations.find(a => a.id === value)
      : key === "paymentId" ? details.statement?.payments.find(p => p.id === value) : undefined
    if (account) return [label, account.label]
    if (source) return [label, source.label + " · " + money(source.amount, details.currency, locale)]
    if (["amount", "gross", "tax", "netSales", "commissionAmount", "originalGross", "net", "verified"].includes(key) && /^\d{1,12}(\.\d{1,2})?$/.test(value)) {
      return [label, money(value, details.currency, locale)]
    }
    return [label, value]
  })
  fields.push([fr ? "Demandeur" : "Requested by", entry.requestedBy], [fr ? "Date de demande" : "Requested at", entry.createdAt],
    [fr ? "Motif" : "Reason", entry.reason], [fr ? "Justificatif" : "Evidence", entry.evidenceReference])
  if (entry.reviewedBy) fields.push([fr ? "Contrôleur" : "Reviewed by", entry.reviewedBy],
    [fr ? "Date du contrôle" : "Reviewed at", entry.reviewedAt ?? "—"], [fr ? "Motif du contrôle" : "Review reason", entry.reviewNote ?? "—"],
    [fr ? "Justificatif du contrôle" : "Review evidence", entry.reviewEvidence ?? "—"])
  if (entry.journals.length) fields.push([fr ? "Écritures" : "Journals", entry.journals.join(" · ")])
  return <div className={section}>
    <h4 className="break-words text-sm font-semibold">{entry.reference} · {action[locale][entry.operation]} · {status}</h4>
    <Fields rows={fields} />
  </div>
}

function read(data: FormData, key: string) { return String(data.get(key) ?? "").trim() }

function Evidence({ review, locale }: { review: boolean; locale: Locale }) {
  const fr = locale === "fr"
  return <div className={formGridClass}>
    {!review && <Field label={fr ? "Référence de la demande" : "Request reference"}>
      <Input className={controlClass} name="reference" required maxLength={100} />
    </Field>}
    <Field label={review ? fr ? "Justificatif du contrôle" : "Review evidence reference" : fr ? "Justificatif de la demande" : "Request evidence reference"}>
      <Input className={controlClass} name="evidenceReference" required maxLength={160} />
    </Field>
    <Field label={review ? fr ? "Motif du contrôle" : "Review reason" : fr ? "Motif de la demande" : "Request reason"}>
      <Textarea className={controlClass} name="reason" minLength={3} maxLength={500} required />
    </Field>
  </div>
}

function RequestFields({ details, operation, locale }: Pick<FormProps, "details" | "locale"> & { operation: FinanceOperation }) {
  const row = labels[locale]
  const { currency } = details
  const fr = locale === "fr"
  const [tax, setTax] = useState("")
  const account = (key: keyof typeof row, type: ControlDetails["accounts"][number]["type"]) => {
    const options = details.accounts.filter(a => a.type === type)
    return <Field label={row[key]}>
      <select className={controlClass} name={key} required>
        <option value="">{commercialAgentFinanceCopy[locale].selectAccount}</option>
        {options.map(a => <option value={a.id} key={a.id}>{a.label}</option>)}
      </select>
      {!options.length && <span className={hint}>{fr ? "Aucun compte compatible. Vérifiez la configuration comptable." : "No eligible account. Check the accounting setup."}</span>}
    </Field>
  }
  const amount = (key: "gross" | "tax" | "amount") => <Field label={row[key] + " (" + currency + ")"}>
    <Input className={controlClass} name={key} required inputMode="decimal" pattern="[0-9]{1,12}([.,][0-9]{1,2})?"
      onChange={key === "tax" ? event => setTax(event.target.value) : undefined} />
  </Field>
  if (operation === "REVERSE_DEPOSIT" || operation === "REVERSE_PAYMENT") {
    const key = operation === "REVERSE_DEPOSIT" ? "allocationId" : "paymentId"
    const options = key === "allocationId" ? details.sale?.allocations : details.statement?.payments
    return <Field label={row[key]}>
      <select className={controlClass} name={key} required>
        <option value="">{fr ? "Choisissez une écriture" : "Select an entry"}</option>
        {options?.map(item => <option key={item.id} value={item.id}>{item.label} · {money(item.amount, currency, locale)}</option>)}
      </select>
    </Field>
  }
  if (operation === "REVISE") return <Field label={row.ratePercent}>
    <Input name="ratePercent" className={controlClass} required inputMode="decimal" pattern="[0-9]{1,3}([.,][0-9]{1,4})?"
      defaultValue={details.statement?.ratePercent} />
  </Field>
  return <div className={formGridClass}>
    {operation === "CORRECT_SALE" && <>
      {amount("gross")}{amount("tax")}
      <Field label={row.taxEvidenceReference}><Input className={controlClass} name="taxEvidenceReference" required maxLength={160} /></Field>
      {decimalUnits(tax, 2) > BigInt(0) && account("outputTaxAccountId", "tax")}
    </>}
    {operation === "ACCRUE" && <>{account("expenseAccountId", "expense")}{account("payableAccountId", "payable")}</>}
    {operation === "PAY" && <>
      {amount("amount")}{account("cashAccountId", "cash")}
      <Field label={row.paymentReference}><Input className={controlClass} name="paymentReference" required maxLength={100} /></Field>
    </>}
  </div>
}

function ControlForm({ target, locale, details, refreshing, onSaved, onLock, pending }: FormProps & { pending?: Entry }) {
  const fr = locale === "fr"
  const [operation, select] = useState<FinanceOperation | "">(pending?.operation ?? "")
  const [approve, setApprove] = useState(false)
  const [invalid, setInvalid] = useState("")
  const copy = { ...commercialAgentsCopy[locale], stale: fr ? "Actualisez les données et vérifiez les références et soldes avant de réessayer."
    : "Refresh and check the references and balances before trying again." }
  const saved = pending ? fr ? "Décision enregistrée." : "Review decision recorded."
    : fr ? "Demande transmise pour contrôle indépendant." : "Request submitted for independent review."
  const recording = useAgentSubmission<ControlRequest | ControlReview>(input =>
    "controlId" in input ? reviewAgentFinanceControl(input) : requestAgentFinanceControl(input), () => onSaved(saved))
  useEffect(() => {
    onLock(recording.locked)
    return () => onLock(false)
  }, [recording.locked, onLock])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (recording.locked || refreshing || recording.needsAuth || !operation) return
    const data = new FormData(event.currentTarget)
    const evidence = { evidenceReference: read(data, "evidenceReference"), reason: read(data, "reason") }
    if (pending) {
      const decision = read(data, "decision")
      if (!pending.canReview || (decision !== "APPROVED" && decision !== "REJECTED") || (decision === "APPROVED" && !data.has("confirmed"))) return
      return void recording.submit({ controlId: pending.id, decision, ...evidence })
    }
    if (!details.allowed.includes(operation)) return
    const base = { ...target, ...evidence, reference: read(data, "reference"), version: details.version }
    const decimal = (key: string) => decimalInput(read(data, key))
    switch (operation) {
      case "CORRECT_SALE": {
        const gross = decimal("gross"), tax = decimal("tax")
        const total = decimalUnits(gross, 2)
        if (!details.sale || total <= BigInt(0) || total < decimalUnits(tax, 2) || total < decimalUnits(details.sale.verified, 2)) {
          return setInvalid(fr ? "Le total TTC doit être positif et couvrir la taxe et les encaissements vérifiés."
            : "Enter a positive gross amount covering both the tax and the verified collections.")
        }
        const outputTaxAccountId = read(data, "outputTaxAccountId")
        return void recording.submit({ ...base, operation, gross, tax, taxEvidenceReference: read(data, "taxEvidenceReference"),
          ...(outputTaxAccountId ? { outputTaxAccountId } : {}) })
      }
      case "REVERSE_DEPOSIT": return void recording.submit({ ...base, operation, allocationId: read(data, "allocationId") })
      case "REVISE": return void recording.submit({ ...base, operation, ratePercent: decimal("ratePercent") })
      case "ACCRUE": return void recording.submit({ ...base, operation, expenseAccountId: read(data, "expenseAccountId"), payableAccountId: read(data, "payableAccountId") })
      case "PAY": {
        const amount = decimal("amount")
        if (!details.statement || decimalUnits(amount, 2) <= BigInt(0) || decimalUnits(amount, 2) > decimalUnits(details.statement.outstanding, 2)) {
          return setInvalid(fr ? "Saisissez un montant positif dans la limite du solde dû." : "Enter a positive payment within the outstanding commission.")
        }
        return void recording.submit({ ...base, operation, amount, paymentReference: read(data, "paymentReference"), cashAccountId: read(data, "cashAccountId") })
      }
      case "REVERSE_PAYMENT": return void recording.submit({ ...base, operation, paymentId: read(data, "paymentId") })
      default: return void recording.submit({ ...base, operation })
    }
  }

  return <form className={section} onSubmit={submit} onChange={() => { setInvalid(""); recording.clearFeedback() }}>
    <fieldset disabled={refreshing || recording.locked} className="min-w-0 space-y-3">
      {!pending && <Field label={fr ? "Opération financière" : "Financial action"}>
        <select className={controlClass} value={operation} required onChange={event => select(event.target.value as typeof operation)}>
          <option value="">{fr ? "Choisissez une opération" : "Select an action"}</option>
          {details.allowed.map(key => <option key={key} value={key}>{action[locale][key]}</option>)}
        </select>
      </Field>}
      {operation && <div key={operation} className="space-y-3">
        <p className={hint}>{effects[locale][operation]}</p>
        {pending ? <Field label={fr ? "Décision de contrôle" : "Review decision"}>
          <select className={controlClass} name="decision" required onChange={event => setApprove(event.target.value === "APPROVED")}>
            <option value="">{copy.selectReviewDecision}</option>
            <option value="APPROVED">{fr ? "Approuver" : "Approve"}</option>
            <option value="REJECTED">{fr ? "Rejeter" : "Reject"}</option>
          </select>
        </Field> : <RequestFields details={details} locale={locale} operation={operation} />}
        <Evidence locale={locale} review={!!pending} />
        {pending && approve && <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
          <input type="checkbox" name="confirmed" required className="h-5 w-5 shrink-0" />
          {fr ? "Je confirme les justificatifs, les montants et les effets comptables de cette décision."
            : "I confirm the evidence, amounts and accounting effect of this decision."}
        </label>}
      </div>}
    </fieldset>
    {invalid && <p className={hint} role="alert">{invalid}</p>}
    <AgentIdentity locale={locale} recording={recording} />
    {operation && <SaveControls copy={copy} saved={saved} {...recording} disabled={refreshing || recording.needsAuth}
      label={pending ? fr ? "Enregistrer la décision" : "Record review decision" : fr ? "Soumettre au contrôle indépendant" : "Submit for independent review"} />}
  </form>
}

export function AgentFinanceControls({ target, scope, locale, refreshing, refresh }: Props) {
  const fr = locale === "fr"
  const statement = "statementId" in target
  const [details, setDetails] = useState<ControlDetails>()
  const [generation, setGeneration] = useState(0)
  const [saved, setSaved] = useState("")
  const [locked, setLocked] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const started = useRef(false)

  async function load() {
    if (loading) return
    started.current = true
    setGeneration(current => current + 1)
    setLoading(true)
    setDetails(undefined)
    setFailed(false)
    try {
      const response = await loadAgentFinanceControl(target)
      if (response.success && response.data.scope === scope && (statement ? response.data.statement : response.data.sale)) setDetails(response.data)
      else {
        setFailed(true)
        if (response.success || response.status === 401 || response.status === 403) refresh()
      }
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }

  function onSaved(message: string) {
    setSaved(message)
    refresh()
    void load()
  }
  const pending = details?.history.find(entry => entry.status === "PENDING")
  const start = () => { if (!started.current) void load() }
  return <details className={section} data-finance-control={statement ? "statement" : "sale"} onChange={() => setSaved("")}
    onToggle={event => { if (event.currentTarget.open) start() }}>
    <summary className={summary} onClick={start}>
      {statement ? fr ? "Approbation et règlement des commissions" : "Commission approval and payments"
        : fr ? "Corrections et contrepassations" : "Corrections and reversals"}
    </summary>
    {saved && <p role="status" className="text-sm font-medium">{saved}</p>}
    {loading && <p role="status" className={hint}>{fr ? "Chargement du dossier…" : "Loading financial record…"}</p>}
    {failed && <p role="alert" className={hint}>{fr ? "Dossier indisponible. Actualisez les données avant de poursuivre."
      : "Financial record unavailable. Refresh before continuing."}</p>}
    {(failed || details) && <Button type="button" variant="outline" className="dashboard-button-secondary min-h-11 whitespace-normal"
      disabled={locked || refreshing} onClick={() => { setSaved(""); void load() }}>{fr ? "Actualiser le dossier" : "Refresh financial record"}</Button>}
    {details && <>
      <Current details={details} locale={locale} />
      {pending && <History details={details} locale={locale} entry={pending} />}
      {(pending ? pending.canReview : details.allowed.length > 0) ?
        <ControlForm key={generation} {...{ locale, details, target, refreshing, onSaved, pending }} onLock={setLocked} />
        : <p className={hint}>{pending ? fr ? "Un autre utilisateur autorisé doit contrôler cette demande." : "An independent authorized reviewer must decide this request."
          : fr ? "Aucune opération disponible pour ce dossier." : "No actions available for this record."}</p>}
      {details.history.some(entry => entry.status !== "PENDING") && <details>
        <summary className={summary}>{fr ? "Historique des décisions" : "Decision history"}</summary>
        {details.history.filter(entry => entry.status !== "PENDING").map(entry =>
          <History key={entry.id} details={details} locale={locale} entry={entry} />)}
      </details>}
    </>}
  </details>
}
