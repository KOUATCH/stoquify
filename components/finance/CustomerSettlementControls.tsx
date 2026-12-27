"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import {
  collectCustomerSettlementAction,
  getCustomerSettlementWorkbenchAction,
  reverseCustomerSettlementAction,
} from "@/actions/finance/customer-settlement.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { CustomerReceiptLookup, CustomerSettlementWorkbench } from "@/services/accounting/customer-settlement-workbench.service"
import { CustomerReceiptAllocations, previewReceiptAllocations, type ReceivableChoice, type ReceiptAmounts } from "./CustomerReceiptAllocations"
import { readSettlementRetry, type PendingSettlement as Pending } from "./customer-settlement-retry"
import type { CollectCustomerSettlementInput } from "@/services/accounting/customer-settlement.schemas"

const copy = {
  en: {
    title: "Customer payments", loading: "Checking current payment controls…", unavailable: "Current payments could not be loaded. Refresh before continuing.",
    retryRead: "Refresh payments", noAccess: "Payment controls are unavailable in this workspace.", collect: "Record customer payment", amount: "Amount", method: "Payment method",
    date: "Payment date", reference: "Payment / evidence reference", notes: "Notes (optional)", evidence: "Supporting evidence file", evidenceHelp: "Only the file fingerprint is saved. Keep the original file outside Stoquify with the payment reference. Maximum 10 MB.",
    cash: "Cash", card: "Card", mobile: "Mobile money", bank: "Bank transfer", cheque: "Cheque", submit: "Confirm payment", retry: "Retry the same payment", pending: "Saving…",
    cancel: "Cancel", noPayments: "No later customer payments have been recorded for this invoice.", reverse: "Review reversal", reverseTitle: "Reverse customer payment", reason: "Reason for reversal", reverseDate: "Reversal date",
    independent: "Reversal requires another authorized person and reverses the entire payment, including allocations to other invoices. The original payment remains in history.", confirm: "I confirm this payment should be reversed and its allocated debt restored.", reverseSubmit: "Confirm reversal", reverseRetry: "Retry the same reversal",
    posted: "Posted", reversed: "Reversed", allocated: "Allocated to this invoice", current: "Current amount due", limited: "This invoice is read-only for your current permissions or state.",
    actionFailed: "The payment could not be confirmed. Review current payments, then retry the same request. Its reference prevents duplicate collection.", denied: "This action is not available with your current permissions, workspace or payment state. Refresh payments before continuing.",
    collected: "Customer payment recorded. The invoice and accounting entries have been updated.", reversedDone: "Customer payment reversed. The allocated debt has been restored.",
    identity: "Confirm your identity", identityHelp: "Enter your current password, then retry the payment action. Identity verification does not execute it.", password: "Current password", verify: "Verify identity", verified: "Identity verified. Retry the payment action to continue.", identityFailed: "Identity could not be verified. Check your password and try again.",
    fileFailed: "Choose a readable, non-empty supporting file of at most 10 MB.", validation: "The request was declined. Check the amount, date, reference and accounting setup before trying again.", amountInvalid: "Enter a positive amount with at most two decimal places.", fixed: "These details are held for an exact retry. Refresh payments to review the current result before retrying.",
    retryStorage: "The payment reference could not be retained. Check payments before trying again.",
    split: "Allocate across invoices", allocationInvalid: "Check each invoice amount and allocate the full receipt before confirming.",
    findReceipt: "Find receipts", receiptReference: "Bank or provider reference", olderReceipts: "Older receipts", firstReceipts: "Back to first results",
    providerReceipt: "Confirmed provider receipt (optional)", selectedReceipt: "Selected confirmation", manualReceipt: "Record manually with supporting evidence", manualHelp: "Manual recording does not link a provider confirmation.", receiptHelp: "Choose a matching confirmation to link it to this payment. It is checked again when you save and is not reserved by this selection.", noReceipts: "No matching unclaimed confirmation is available in this preview.", previousReceipt: "Previously selected confirmation",
  },
  fr: {
    title: "Paiements clients", loading: "Vérification des contrôles de paiement actuels…", unavailable: "Impossible de charger les paiements actuels. Actualisez avant de continuer.",
    retryRead: "Actualiser les paiements", noAccess: "Les contrôles de paiement sont indisponibles dans cet espace.", collect: "Enregistrer un paiement client", amount: "Montant", method: "Mode de paiement",
    date: "Date du paiement", reference: "Référence du paiement / justificatif", notes: "Notes (facultatif)", evidence: "Fichier justificatif", evidenceHelp: "Seule l’empreinte du fichier est conservée. Gardez l’original hors de Stoquify avec la référence du paiement. Maximum 10 Mo.",
    cash: "Espèces", card: "Carte", mobile: "Mobile money", bank: "Virement bancaire", cheque: "Chèque", submit: "Confirmer le paiement", retry: "Réessayer le même paiement", pending: "Enregistrement…",
    cancel: "Annuler", noPayments: "Aucun paiement client ultérieur n’a été enregistré pour cette facture.", reverse: "Examiner l’annulation", reverseTitle: "Annuler un paiement client", reason: "Motif de l’annulation", reverseDate: "Date de l’annulation",
    independent: "L’annulation exige une autre personne autorisée et porte sur tout le paiement, y compris ses affectations à d’autres factures. Le paiement d’origine reste dans l’historique.", confirm: "Je confirme l’annulation de ce paiement et le rétablissement de la créance affectée.", reverseSubmit: "Confirmer l’annulation", reverseRetry: "Réessayer la même annulation",
    posted: "Comptabilisé", reversed: "Annulé", allocated: "Affecté à cette facture", current: "Montant dû actuel", limited: "Cette facture est en lecture seule selon vos droits ou son état actuel.",
    actionFailed: "Le paiement n’a pas pu être confirmé. Consultez les paiements actuels, puis réessayez la même demande. Sa référence empêche un double encaissement.", denied: "Cette action est indisponible selon vos droits, l’espace actuel ou l’état du paiement. Actualisez les paiements avant de continuer.",
    collected: "Paiement client enregistré. La facture et les écritures comptables sont actualisées.", reversedDone: "Paiement client annulé. La créance affectée est rétablie.",
    identity: "Confirmez votre identité", identityHelp: "Saisissez votre mot de passe actuel, puis réessayez l’action de paiement. La vérification d’identité ne l’exécute pas.", password: "Mot de passe actuel", verify: "Vérifier l’identité", verified: "Identité vérifiée. Réessayez l’action de paiement pour continuer.", identityFailed: "Impossible de vérifier votre identité. Vérifiez votre mot de passe et réessayez.",
    fileFailed: "Choisissez un justificatif lisible, non vide, de 10 Mo maximum.", validation: "La demande a été refusée. Vérifiez le montant, la date, la référence et la configuration comptable avant de réessayer.", amountInvalid: "Saisissez un montant positif avec deux décimales au maximum.", fixed: "Ces données sont conservées pour réessayer à l’identique. Actualisez les paiements pour consulter le résultat actuel avant de réessayer.",
    retryStorage: "La référence du paiement n’a pas pu être conservée. Vérifiez les paiements avant de réessayer.",
    split: "Répartir entre les factures", allocationInvalid: "Vérifiez les montants par facture et affectez tout l’encaissement avant de confirmer.",
    findReceipt: "Rechercher des encaissements", receiptReference: "Référence bancaire ou du prestataire", olderReceipts: "Encaissements plus anciens", firstReceipts: "Revenir aux premiers résultats",
    providerReceipt: "Confirmation du prestataire (facultatif)", selectedReceipt: "Confirmation sélectionnée", manualReceipt: "Enregistrer manuellement avec un justificatif", manualHelp: "La saisie manuelle ne lie aucune confirmation du prestataire.", receiptHelp: "Choisissez une confirmation correspondante pour la lier à ce paiement. Elle sera revérifiée à l’enregistrement ; cette sélection ne la réserve pas.", noReceipts: "Aucune confirmation correspondante non utilisée n’est disponible dans cet aperçu.", previousReceipt: "Confirmation sélectionnée précédemment",
  },
}

type Props = {
  otherInvoices?: ReceivableChoice[]
  receiptCredit?: {
    canPropose: boolean
    settlementIds: string[]
    review: (preview: ReceiptCreditProposal) => void
  }
  customerId: string
  referenceId: string
  locale: string
  onChanged: () => unknown
  scope: { userId: string; organizationId: string; permissions: readonly string[] } | null
}
export type ReceiptCreditProposal = {
  paymentTransactionId: string; receiptReference: string; effectiveDate: string; amount: string; currency: string
  allocatedAmount: string; remaining: string; allocations: Array<{ documentId: string; documentNumber: string; amount: string }>
}
type ProviderReceipt = CustomerSettlementWorkbench["providerReceipts"][number]
const secondaryButtonClass = "h-auto min-h-11 whitespace-normal border-[var(--dash-border)] bg-[var(--dash-surface)] text-[var(--dash-text)] hover:bg-[var(--dash-surface-raised)]"
const reversalButtonClass = "border border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-text)] hover:bg-[var(--dash-surface-raised)]"

export function CustomerSettlementControls(props: Props) {
  const t = copy[props.locale === "fr" ? "fr" : "en"]
  const authority = props.scope
  if (!authority) return <p role="status">{t.noAccess}</p>
  const scope = JSON.stringify([authority.userId, authority.organizationId, props.customerId, props.referenceId, [...authority.permissions].sort()])
  // Remounting clears passwords, selected files, commands and results when scope changes.
  // The parent owns permission freshness. A second observer here would refetch
  // permissions on mount, hide the parent's rows, and remount this drawer forever.
  return <SettlementWorkspace key={scope} {...props} userId={authority.userId} organizationId={authority.organizationId} />
}

function SettlementWorkspace({ customerId, referenceId, locale, onChanged, userId, organizationId, scope, otherInvoices = [], receiptCredit }: Props & { userId: string; organizationId: string }) {
  const t = copy[locale === "fr" ? "fr" : "en"]
  const id = useId()
  const retryKey = "stoquify:ar-payment:" + JSON.stringify([organizationId, userId, customerId, referenceId])
  const [data, setData] = useState<CustomerSettlementWorkbench | null>(null)
  const [loading, setLoading] = useState(true)
  const [readFailed, setReadFailed] = useState(false)
  const [form, setForm] = useState<"collect" | string | null>(null)
  const [amount, setAmount] = useState("")
  const [method, setMethod] = useState<CollectCustomerSettlementInput["method"]>("BANK_TRANSFER")
  const [date, setDate] = useState(today())
  const [reference, setReference] = useState("")
  const [allocations, setAllocations] = useState<ReceiptAmounts | null>(null)
  const invoices = data ? [data.document, ...otherInvoices.filter(invoice => invoice.referenceId !== data.document.referenceId)] : []
  const allocationPreview = allocations ? previewReceiptAllocations(amount, allocations, invoices) : null
  const [receiptSearch, setReceiptSearch] = useState("")
  const receiptLookup = useRef<CustomerReceiptLookup | undefined>(undefined)
  const [providerReceipt, setProviderReceipt] = useState<ProviderReceipt | null>(null)
  const [notes, setNotes] = useState("")
  const [reason, setReason] = useState("")
  const [file, setFile] = useState<File | null>(null)
  const [fileKey, setFileKey] = useState(0)
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState<Pending | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [needsAuth, setNeedsAuth] = useState(false)
  const [password, setPassword] = useState("")
  const [authBusy, setAuthBusy] = useState(false)
  const active = useRef(true)
  const request = useRef(0)
  const busyRef = useRef(false)
  const uncertain = useRef(false)
  const passwordRef = useRef<HTMLInputElement>(null)
  const actionRef = useRef<HTMLButtonElement>(null)
  const returnActionFocus = useRef(false)
  const errorRef = useRef<HTMLParagraphElement>(null)

  // The workspace key remounts on scope changes. Form edits must not restart the initial read.
  const initialLoad = useRef(load)
  useEffect(() => {
    active.current = true
    void initialLoad.current()
    const invalidate = () => { active.current = false; request.current++ }
    return invalidate
  }, [])
  useEffect(() => { if (needsAuth) passwordRef.current?.focus() }, [needsAuth])
  useEffect(() => { if (!needsAuth && !authBusy && returnActionFocus.current) { returnActionFocus.current = false; actionRef.current?.focus() } }, [needsAuth, authBusy])
  useEffect(() => { if (error) errorRef.current?.focus() }, [error])

  async function load(query = receiptLookup.current, browsing = false) {
    const lookup = allocations && query ? { ...query, wholeReceipt: true } : query
    receiptLookup.current = lookup
    const current = ++request.current
    setLoading(true)
    setReadFailed(false)
    if (!browsing) setData(null)
    if (!browsing && !pending) setProviderReceipt(null)
    try {
      const result = await getCustomerSettlementWorkbenchAction({ customerId, referenceId, ...(lookup ? { receiptLookup: lookup } : {}) })
      if (!active.current || current !== request.current) return
      if (!result.success || result.data.scope.organizationId !== organizationId || result.data.scope.actorUserId !== userId || result.data.document.customerId !== customerId || result.data.document.referenceId !== referenceId) {
        setData(null); setReadFailed(true)
        return
      }
      const permissions = scope?.permissions ?? []
      const replay = result.data.retryPermissions
      let saved: Pending | null = null
      if (!browsing && !pending && (replay?.collect || replay?.reverse)) {
        try { saved = readSettlementRetry(retryKey) } catch { setError(t.retryStorage) }
      }
      if (pending && replay && !replay[pending.kind]) clearPrivateForm()
      if (saved?.kind === "collect" && saved.input.customerId === customerId && replay?.collect && hasRbacPermission(permissions, "finance.receivables.collect")) {
        setPending(saved); setForm("collect"); uncertain.current = true
        setAmount(String(saved.input.amount)); setMethod(saved.input.method)
        setDate(new Date(saved.input.settlementDate).toISOString().slice(0, 10))
        setReference(saved.input.externalReference ?? ""); setNotes(saved.input.notes ?? "")
        if (saved.input.allocations.length > 1) setAllocations(Object.fromEntries(saved.input.allocations
          .filter(line => line.customerReceivableDocumentId).map(line => [line.customerReceivableDocumentId!, String(line.amount)])))
      } else if (saved?.kind === "reverse" && replay?.reverse && hasRbacPermission(permissions, "finance.receivables.reverse") &&
        result.data.settlements.some(row => row.id === saved.input.customerSettlementId)) {
        setPending(saved); setForm(saved.input.customerSettlementId); uncertain.current = true
        setReason(saved.input.reason); setDate(new Date(saved.input.reversalDate).toISOString().slice(0, 10))
      } else if (!result.data.canCollect && form === "collect" && !pending) clearPrivateForm()
      setData(result.data)
    } catch { if (active.current && current === request.current) { setData(null); setReadFailed(true) } }
    finally { if (active.current && current === request.current) setLoading(false) }
  }

  function openForm(value: string) {
    setAllocations(null); setReceiptSearch(""); receiptLookup.current = undefined
    setForm(value); setAmount(data?.document.openAmount ?? ""); setDate(today()); setFile(null); setFileKey(key => key + 1)
    setReason(""); setNotes(""); setReference(""); setProviderReceipt(null); setConfirmed(false); setError(null); setMessage(null)
    uncertain.current = false
  }

  function clearPrivateForm() {
    setAllocations(null); setReceiptSearch(""); receiptLookup.current = undefined
    setForm(null); setPending(null); setProviderReceipt(null); setAmount(""); setReference(""); setNotes(""); setReason("")
    setFile(null); setFileKey(key => key + 1); setNeedsAuth(false); setPassword(""); setMessage(null); setError(null)
  }

  function selectProviderReceipt(value: string) {
    const selected = data?.providerReceipts?.find(receipt => receipt.id === value && receipt.method === method) ?? null
    setProviderReceipt(selected)
    if (selected) { setAmount(selected.amount); setReference(selected.providerReference); setDate(selected.occurredAt.slice(0, 10)) }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busyRef.current || !data || !form) return
    busyRef.current = true
    setBusy(true); setError(null); setMessage(null)
    try {
      let command = pending
      if (!command) {
        if (form === "collect" && (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/.test(amount.trim()) || !/[1-9]/.test(amount))) { setError(t.amountInvalid); return }
        if (form === "collect" && allocationPreview && !allocationPreview.complete) { setError(t.allocationInvalid); return }
        if (!file || file.size === 0 || file.size > 10 * 1024 * 1024) { setError(t.fileFailed); return }
        const documentHash = await digest(await file.arrayBuffer())
        if (!active.current) return
        const identity = { idempotencyKey: `ar-${crypto.randomUUID()}`, correlationId: `ar-${crypto.randomUUID()}` }
        if (form === "collect") {
          const applied = allocations ? Object.entries(allocations).map(([customerReceivableDocumentId, value]) => ({
            customerReceivableDocumentId, amount: value.trim(),
          })) : [{ customerReceivableDocumentId: data.document.referenceId, amount: amount.trim() }]
          const intent = { customerId, method, amount: amount.trim(), settlementDate: `${date}T00:00:00.000Z`, externalReference: reference.trim(), ...(providerReceipt ? { paymentTransactionId: providerReceipt.id } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}), allocations: applied, documentHash }
          command = { kind: "collect", input: { ...intent, ...identity, evidenceHash: await digest(new TextEncoder().encode(JSON.stringify(intent))) } }
        } else {
          const payment = data.settlements.find(row => row.id === form)
          if (!payment) { setError(t.denied); return }
          const reversalDate = payment.settlementDate.slice(0, 10) === date
            ? payment.settlementDate
            : `${date}T00:00:00.000Z`
          const intent = { customerSettlementId: form, reversalDate, reason: reason.trim(), documentHash }
          command = { kind: "reverse", input: { ...intent, ...identity, evidenceHash: await digest(new TextEncoder().encode(JSON.stringify(intent))) } }
        }
        if (!active.current) return
        try { sessionStorage.setItem(retryKey, JSON.stringify(command)) } catch { setError(t.retryStorage); return }
        setPending(command)
      }
      const result = command.kind === "collect" ? await collectCustomerSettlementAction(command.input) : await reverseCustomerSettlementAction(command.input)
      if (!active.current) return
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") { setPassword(""); setNeedsAuth(true) }
        else if (result.code === "FORBIDDEN" || result.code === "AUTH_REQUIRED" || result.code === "TENANT_SCOPE_VIOLATION") { clearPrivateForm(); setData(null); setReadFailed(true); setError(t.denied) }
        else if (!uncertain.current && (result.code === "VALIDATION_ERROR" || result.code === "BUSINESS_RULE_VIOLATION")) { sessionStorage.removeItem(retryKey); setPending(null); setError(t.validation) }
        else setError(result.code === "SOD_VIOLATION" ? t.denied : t.actionFailed)
        if (result.code === "INTERNAL_ERROR") uncertain.current = true
        return
      }
      sessionStorage.removeItem(retryKey)
      setMessage(command.kind === "collect" ? t.collected : t.reversedDone)
      setPending(null); setForm(null); setProviderReceipt(null); setFile(null); setFileKey(key => key + 1); setNeedsAuth(false); setPassword("")
      await load()
      if (active.current) onChanged()
    } catch { uncertain.current = true; if (active.current) setError(t.actionFailed) }
    finally { busyRef.current = false; if (active.current) setBusy(false) }
  }

  async function confirmIdentity(event: FormEvent) {
    event.preventDefault()
    if (authBusy || !password) return
    const enteredPassword = password
    setPassword(""); setAuthBusy(true); setError(null)
    try {
      const result = await stepUpWithPasswordAction({ password: enteredPassword })
      if (!active.current) return
      if (result.success) { returnActionFocus.current = true; setNeedsAuth(false); setMessage(t.verified) }
      else setError(t.identityFailed)
    } catch { if (active.current) setError(t.identityFailed) }
    finally { if (active.current) setAuthBusy(false) }
  }

  const collecting = form === "collect"
  const electronic = method === "CARD" || method === "MOBILE_MONEY" || method === "BANK_TRANSFER"
  const providerReceipts = data?.providerReceipts?.filter(receipt => receipt.method === method &&
    (allocations !== null || Number(receipt.amount) <= Number(data.document.openAmount))) ?? []
  const retainedSelection = providerReceipt && !providerReceipts.some(receipt => receipt.id === providerReceipt.id) ? providerReceipt : null
  const proposalAvailable = Boolean(receiptCredit?.canPropose && providerReceipt?.method === "BANK_TRANSFER" && allocations && allocationPreview?.positiveRemainder &&
    allocations[data?.document.referenceId ?? ""])
  function reviewCredit() {
    if (!proposalAvailable || !receiptCredit || !providerReceipt || !allocations || !allocationPreview?.remainder) return
    receiptCredit.review({ paymentTransactionId: providerReceipt.id, receiptReference: providerReceipt.providerReference,
      currency: providerReceipt.currency, effectiveDate: date, amount: providerReceipt.amount, remaining: allocationPreview.remainder,
      allocatedAmount: allocationPreview.allocated, allocations: Object.entries(allocations).map(([documentId, value]) => ({
        documentId, documentNumber: invoices.find(invoice => invoice.referenceId === documentId)?.documentNumber ?? documentId, amount: value,
      })) })
    setForm(null)
  }
  return <section aria-labelledby={`${id}-title`} className="space-y-4 rounded-lg border border-[var(--dash-border)] p-4">
    <h3 id={`${id}-title`} className="font-semibold">{t.title}</h3>
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" tabIndex={-1} ref={errorRef} className="text-sm text-[var(--dash-danger)]">{error}</p>}
    {loading && <p role="status" className="text-sm">{t.loading}</p>}
    {readFailed && <p role="alert" className="text-sm">{t.unavailable}</p>}
    <Button variant="outline" type="button" disabled={loading || busy || authBusy} onClick={() => void load()} className={secondaryButtonClass}>{t.retryRead}</Button>
    {data && <>
      <p className="text-sm tabular-nums">{t.current}: {formatMoney(data.document.openAmount, locale, data.document.currency)}</p>
      {!data.canCollect && <p className="text-sm text-[var(--dash-text-soft)]">{t.limited}</p>}
      {data.canCollect && !form && <Button type="button" onClick={() => openForm("collect")} className="h-auto min-h-11 whitespace-normal">{t.collect}</Button>}
      <p className="text-sm text-[var(--dash-text-soft)]">{t.independent}</p>
      {data.settlements.length === 0 ? <p className="text-sm">{t.noPayments}</p> : <ul className="space-y-3">
        {data.settlements.map(payment => <li key={payment.id} className="space-y-1 rounded-lg border border-[var(--dash-border)] p-3 text-sm">
          <p className="break-words font-medium">{payment.settlementNumber} · {payment.status === "REVERSED" ? t.reversed : t.posted}</p>
          <p className="tabular-nums">{formatMoney(payment.amount, locale, payment.currency)} · {new Intl.DateTimeFormat(locale).format(new Date(payment.settlementDate))}</p>
          <p>{t.allocated}: {formatMoney(payment.allocatedAmount, locale, payment.currency)}</p>
          {payment.externalReference && <p className="break-words">{payment.externalReference}</p>}
          {payment.canReverse && !receiptCredit?.settlementIds.includes(payment.id) && !form && <Button type="button" variant="outline" className={secondaryButtonClass} onClick={() => openForm(payment.id)}>{t.reverse}</Button>}
        </li>)}
      </ul>}
      {form && (pending || (collecting ? data.canCollect : data.settlements.some(payment => payment.id === form && payment.canReverse))) && <form onSubmit={submit} className="space-y-3" aria-label={collecting ? t.collect : t.reverseTitle}>
        <h4 className="font-medium">{collecting ? t.collect : t.reverseTitle}</h4>
        {pending && <p className="text-sm">{t.fixed}</p>}
        <fieldset disabled={busy || loading || Boolean(pending) || needsAuth || authBusy} className="min-w-0 space-y-3">
          {collecting && <>
            <label className="block space-y-1 text-sm" htmlFor={`${id}-amount`}><span>{t.amount} ({data.document.currency})</span><Input id={`${id}-amount`} required inputMode="decimal" pattern="(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?" maxLength={32} value={amount} onChange={event => { setAmount(event.target.value); setProviderReceipt(null) }} className="min-h-11" /></label>
            <div className="space-y-1 text-sm"><label className="block" htmlFor={`${id}-method`}>{t.method}</label><select id={`${id}-method`} className="dashboard-control min-h-11 w-full rounded-md border px-3" value={method} onChange={event => { setMethod(event.target.value as CollectCustomerSettlementInput["method"]); setProviderReceipt(null) }}>
              {([['CASH', t.cash], ['CARD', t.card], ['MOBILE_MONEY', t.mobile], ['BANK_TRANSFER', t.bank], ['CHEQUE', t.cheque]] as const).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></div>
            {allocations ? <CustomerReceiptAllocations invoices={invoices} amounts={allocations} onChange={setAllocations}
              total={amount} currency={data.document.currency} locale={locale} /> : (receiptCredit?.canPropose || otherInvoices.some(invoice => Number(invoice.openAmount) > 0)) && <Button type="button" variant="outline" onClick={() => {
                setAllocations({ [data.document.referenceId]: amount })
                void load({ search: receiptSearch.trim(), wholeReceipt: true }, true)
              }}>{t.split}</Button>}
            {electronic && !(pending?.kind === "collect" && pending.input.paymentTransactionId && !providerReceipt) && <div className="space-y-1 text-sm">
              <div className="flex flex-wrap items-end gap-2">
                <label className="grid gap-1" htmlFor={`${id}-receipt-search`}>{t.receiptReference}
                  <Input id={`${id}-receipt-search`} value={receiptSearch} maxLength={160} onChange={event => setReceiptSearch(event.target.value)}
                    onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void load({ search: receiptSearch.trim() }, true) } }} />
                </label>
                <Button type="button" variant="outline" onClick={() => void load({ search: receiptSearch.trim() }, true)}>{t.findReceipt}</Button>
                {receiptLookup.current?.after && <Button type="button" variant="outline" onClick={() => void load({ search: receiptLookup.current?.search }, true)}>{t.firstReceipts}</Button>}
                {data.nextReceiptPage && <Button type="button" variant="outline" onClick={() => void load({ search: receiptLookup.current?.search, after: data.nextReceiptPage }, true)}>{t.olderReceipts}</Button>}
              </div>
              <label className="block" htmlFor={`${id}-provider-receipt`}>{t.providerReceipt}</label>
              <select id={`${id}-provider-receipt`} value={providerReceipt?.id ?? ""} onChange={event => selectProviderReceipt(event.target.value)} aria-describedby={`${id}-provider-help`} className="dashboard-control min-h-11 w-full min-w-0 max-w-full rounded-md border px-3">
                <option value="">{t.manualReceipt}</option>
                {retainedSelection && <option value={retainedSelection.id}>{t.previousReceipt}: {retainedSelection.providerReference} · {retainedSelection.accountLabel} · {formatMoney(retainedSelection.amount, locale, retainedSelection.currency)}</option>}
                {providerReceipts.map(receipt => <option key={receipt.id} value={receipt.id}>{receipt.providerReference} · {receipt.accountLabel} · {formatMoney(receipt.amount, locale, receipt.currency)}</option>)}
              </select>
              <div aria-live="polite" aria-atomic="true">
                {providerReceipt && <p className="break-words text-[var(--dash-text)]"><span className="font-medium">{t.selectedReceipt}:</span> {providerReceipt.accountLabel} · {providerReceipt.providerReference} · {formatMoney(providerReceipt.amount, locale, providerReceipt.currency)}</p>}
              </div>
              <p id={`${id}-provider-help`} className="text-[var(--dash-text-soft)]">{providerReceipt ? t.receiptHelp : t.manualHelp}</p>
              {providerReceipts.length === 0 && !providerReceipt && <p className="text-[var(--dash-text-soft)]">{t.noReceipts}</p>}
            </div>}
            <label className="block space-y-1 text-sm" htmlFor={`${id}-reference`}><span>{t.reference}</span><Input id={`${id}-reference`} required maxLength={160} value={reference} onChange={event => { setReference(event.target.value); setProviderReceipt(null) }} className="min-h-11" /></label>
          </>}
          <label className="block space-y-1 text-sm" htmlFor={`${id}-date`}><span>{collecting ? t.date : t.reverseDate}</span><Input id={`${id}-date`} type="date" required value={date} onChange={event => { setDate(event.target.value); setProviderReceipt(null) }} className="min-h-11" /></label>
          {collecting ? <label className="block space-y-1 text-sm" htmlFor={`${id}-notes`}><span>{t.notes}</span><Input id={`${id}-notes`} maxLength={1000} value={notes} onChange={event => setNotes(event.target.value)} className="min-h-11" /></label> : <label className="block space-y-1 text-sm" htmlFor={`${id}-reason`}><span>{t.reason}</span><Input id={`${id}-reason`} required minLength={3} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} className="min-h-11" /></label>}
          <label className="block space-y-1 text-sm" htmlFor={`${id}-file`}><span>{t.evidence}</span><Input key={fileKey} id={`${id}-file`} type="file" required aria-describedby={`${id}-file-help`} onChange={event => setFile(event.target.files?.[0] ?? null)} className="h-auto min-h-11 py-2 file:mr-3 file:rounded file:bg-[var(--dash-surface-raised)] file:px-2 file:py-1 file:text-[var(--dash-text)]" /></label>
          <p id={`${id}-file-help`} className="text-sm text-[var(--dash-text-soft)]">{t.evidenceHelp}</p>
          {!collecting && <label className="flex items-start gap-3 text-sm"><input type="checkbox" required checked={confirmed} onChange={event => setConfirmed(event.target.checked)} className="mt-1 h-5 w-5 shrink-0" /><span>{t.confirm}</span></label>}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          {proposalAvailable && !pending && <Button type="button" disabled={busy || loading} onClick={reviewCredit} className="h-auto min-h-11 whitespace-normal">{locale === "fr" ? "Examiner le crédit client" : "Review customer credit"}</Button>}
          {(!proposalAvailable || pending) && <Button ref={actionRef} type="submit" variant={collecting ? "default" : "destructive"} disabled={busy || needsAuth || authBusy} className={`h-auto min-h-11 whitespace-normal ${collecting ? "" : reversalButtonClass}`}>{busy ? t.pending : collecting ? pending ? t.retry : t.submit : pending ? t.reverseRetry : t.reverseSubmit}</Button>}
          {!pending && <Button type="button" variant="outline" disabled={busy || authBusy} onClick={() => setForm(null)} className={secondaryButtonClass}>{t.cancel}</Button>}
        </div>
      </form>}
    </>}
    {needsAuth && <form onSubmit={confirmIdentity} className="space-y-3 rounded-lg border border-[var(--dash-border)] p-3" aria-label={t.identity}>
      <h4 className="font-medium">{t.identity}</h4><p className="text-sm">{t.identityHelp}</p>
      <label className="block space-y-1 text-sm" htmlFor={`${id}-password`}><span>{t.password}</span><Input ref={passwordRef} id={`${id}-password`} type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)} disabled={authBusy} className="min-h-11" /></label>
      <Button type="submit" disabled={authBusy || !password} className="h-auto min-h-11 whitespace-normal">{authBusy ? t.pending : t.verify}</Button>
    </form>}
  </section>
}

async function digest(value: ArrayBuffer | Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", value as BufferSource)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

function today() {
  const date = new Date()
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

function formatMoney(value: string, locale: string, currency: string) {
  return new Intl.NumberFormat(locale, { style: "currency", currency }).format(Number(value))
}
