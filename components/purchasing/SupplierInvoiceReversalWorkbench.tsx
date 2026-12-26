"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState, type FormEvent } from "react"
import {
  reviewRequestedSupplierInvoiceReversalSource,
  reviewSupplierInvoiceReversalSource,
  submitSupplierInvoiceReversalApproval,
  submitSupplierInvoiceReversalRequest,
} from "@/actions/purchasing/supplier-invoice-reversal.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  invoiceReversalApprovalSchema, invoiceReversalDraftSchema, invoiceReversalRequestSchema,
  type InvoiceReversalApproval, type InvoiceReversalRequest,
} from "@/services/purchasing/supplier-invoice-reversal-contracts"
import type { loadSupplierInvoiceReversal } from "@/services/purchasing/supplier-invoice-reversal.service"

type Preview = NonNullable<Awaited<ReturnType<typeof reviewSupplierInvoiceReversalSource>>["data"]>
type RequestedPreview = NonNullable<Awaited<ReturnType<typeof reviewRequestedSupplierInvoiceReversalSource>>["data"]>
type Retained = { kind: "request"; command: InvoiceReversalRequest } | { kind: "approve"; command: InvoiceReversalApproval }

const messages = {
  en: {
    title: "Reverse a posted supplier invoice", description: "Request a reversal of the posted liability and let another AP operator review the inverse journal.",
    limit: "Open accounting periods and an unpaid invoice with no dependent settlements or receipt allocations are required.",
    back: "AP workbench", search: "Invoice number", find: "Find invoice", invoice: "Posted supplier invoice",
    choose: "Select an invoice", empty: "No posted invoices match this search.", truncated: "Search by invoice number to find an older invoice.",
    pending: "Reversal requested", newRequest: "Prepare a new request", date: "Reversal posting date", reason: "Reason for reversal",
    review: "Review invoice reversal", reviewRequest: "Review reversal request", journal: "Inverse journal", originalJournal: "Original journal",
    amount: "Supplier liability to remove", account: "Account", debit: "Debit", credit: "Credit",
    request: "Request invoice reversal", approve: "Approve invoice reversal", retry: "Recover reversal result",
    own: "Another authorized AP operator must approve this request.", stale: "The evidence changed. Prepare a new request.",
    password: "Current password", fresh: "Verify your password to continue.", freshError: "Password verification failed. Try again.",
    invalid: "Select the invoice, posting date and a reason of at least 8 characters.",
    reload: "The operation cannot proceed with the displayed evidence. Review the invoice again.",
    unknown: "The result could not be confirmed. Recover the same request.", storage: "This browser could not retain the request for recovery.",
    noReview: "Review the original evidence before confirming.", busy: "Working…",
    requestRecorded: "Reversal request recorded.", reversed: "Supplier invoice reversed.",
    prepare: "Prepare a corrected invoice",
  },
  fr: {
    title: "Contrepasser une facture fournisseur comptabilisée", description: "Demandez la contrepassation de la dette comptabilisée, puis faites vérifier l’écriture inverse par un autre opérateur.",
    limit: "La facture doit être impayée, sans règlement ni affectation dépendante de la réception. Les périodes comptables doivent être ouvertes.",
    back: "Comptes fournisseurs", search: "Numéro de facture", find: "Rechercher une facture", invoice: "Facture fournisseur comptabilisée",
    choose: "Sélectionner une facture", empty: "Aucune facture comptabilisée ne correspond à cette recherche.", truncated: "Recherchez une facture plus ancienne par son numéro.",
    pending: "Contrepassation demandée", newRequest: "Préparer une nouvelle demande", date: "Date comptable de contrepassation", reason: "Motif de la contrepassation",
    review: "Examiner la contrepassation", reviewRequest: "Examiner la demande de contrepassation", journal: "Écriture inverse", originalJournal: "Écriture d’origine",
    amount: "Dette fournisseur à annuler", account: "Compte", debit: "Débit", credit: "Crédit",
    request: "Demander la contrepassation", approve: "Approuver la contrepassation", retry: "Récupérer le résultat",
    own: "Un autre opérateur habilité doit approuver cette demande.", stale: "Les justificatifs ont changé. Préparez une nouvelle demande.",
    password: "Mot de passe actuel", fresh: "Vérifiez votre mot de passe pour continuer.", freshError: "La vérification du mot de passe a échoué. Réessayez.",
    invalid: "Sélectionnez la facture, la date comptable et saisissez un motif d’au moins 8 caractères.",
    reload: "L’opération ne peut pas aboutir avec ces justificatifs. Vérifiez à nouveau la facture.",
    unknown: "Le résultat n’a pas pu être confirmé. Récupérez la même demande.", storage: "Ce navigateur n’a pas pu conserver la demande pour sa récupération.",
    noReview: "Examinez les justificatifs d’origine avant de confirmer.", busy: "Traitement en cours…",
    requestRecorded: "Demande de contrepassation enregistrée.", reversed: "Facture fournisseur contrepassée.",
    prepare: "Préparer une facture rectifiée",
  },
} as const

function readRetained(key: string): Retained | null {
  const value = JSON.parse(sessionStorage.getItem(key) ?? "null")
  if (value?.kind === "request") {
    const command = invoiceReversalRequestSchema.safeParse(value.command)
    return command.success ? { kind: "request", command: command.data } : null
  }
  if (value?.kind === "approve") {
    const command = invoiceReversalApprovalSchema.safeParse(value.command)
    return command.success ? { kind: "approve", command: command.data } : null
  }
  return null
}

export function SupplierInvoiceReversalWorkbench({ data, locale, search, organizationId, actorId }: {
  data: Awaited<ReturnType<typeof loadSupplierInvoiceReversal>>
  locale: "en" | "fr"
  search: string
  organizationId: string
  actorId: string
}) {
  const t = messages[locale]
  const router = useRouter()
  const storageKey = ["stoquify", "posted-invoice-reversal", organizationId, actorId].join(":")
  const [selectedId, setSelectedId] = useState("")
  const [postingDate, setPostingDate] = useState("")
  const [reason, setReason] = useState("")
  const [newRequest, setNewRequest] = useState(false)
  const [preview, setPreview] = useState<Preview | RequestedPreview | null>(null)
  const [retained, setRetained] = useState<Retained | null>(null)
  const [password, setPassword] = useState("")
  const [requiresPassword, setRequiresPassword] = useState(false)
  const [result, setResult] = useState<"requested" | "reversed" | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  const selected = data.rows.find(row => row.id === selectedId)
  const reviewingRequest = !newRequest && selected?.request
  const isRequestPreview = preview && "correctionId" in preview
  const canConfirm = !!preview && (!isRequestPreview || !preview.stale && !preview.ownRequest)
  const formatMoney = (amount: string, currency: string) =>
    new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2 }).format(Number(amount))

  useEffect(() => {
    setPostingDate(new Date().toISOString().slice(0, 10))
    try { setRetained(readRetained(storageKey)) } catch { setError(t.storage) }
  }, [storageKey, t.storage])

  function resetReview() {
    setPreview(null)
    setRequiresPassword(false)
    setPassword("")
    setError("")
    setResult(null)
  }

  async function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    resetReview()
    try {
      if (reviewingRequest) {
        const response = await reviewRequestedSupplierInvoiceReversalSource({ invoiceId: selectedId, correctionId: reviewingRequest.correctionId })
        if (!response.success) { setError(response.error || t.reload); return }
        setPreview(response.data)
        setRequiresPassword(response.data.requiresFreshAuth)
      } else {
        const draft = invoiceReversalDraftSchema.safeParse({ invoiceId: selectedId, postingDate, reason })
        if (!draft.success) { setError(t.invalid); return }
        const response = await reviewSupplierInvoiceReversalSource(draft.data)
        if (!response.success) { setError(response.error || t.reload); return }
        setPreview(response.data)
        setRequiresPassword(response.data.requiresFreshAuth)
      }
    } catch {
      setError(t.reload)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError("")
    try {
      let operation = retained
      if (!operation) {
        if (!canConfirm || !preview) { setError(t.noReview); return }
        const command = { invoiceId: preview.invoiceId, expectedRevision: preview.revision, idempotencyKey: crypto.randomUUID() }
        operation = "correctionId" in preview
          ? { kind: "approve", command: { ...command, correctionId: preview.correctionId } }
          : { kind: "request", command: { ...command, postingDate: preview.postingDate, reason: preview.reason } }
        try { sessionStorage.setItem(storageKey, JSON.stringify(operation)) } catch { setError(t.storage); return }
        setRetained(operation)
      }
      if (requiresPassword) {
        const assurance = await stepUpWithPasswordAction({ password })
        setPassword("")
        if (!assurance.success) { setError(t.freshError); return }
        setRequiresPassword(false)
      }
      const response = operation.kind === "request"
        ? await submitSupplierInvoiceReversalRequest(operation.command)
        : await submitSupplierInvoiceReversalApproval(operation.command)
      if (!response.success) {
        if (response.code === "FRESH_AUTH_REQUIRED") {
          setRequiresPassword(true)
          setError(t.fresh)
          return
        }
        if (response.code === "INTERNAL_ERROR") { setError(t.unknown); return }
        resetReview()
        setError(response.error || t.reload)
      } else {
        resetReview()
        setResult(operation.kind === "request" ? "requested" : "reversed")
        setSelectedId("")
        setNewRequest(false)
      }
      setRetained(null)
      try { sessionStorage.removeItem(storageKey) } catch { /* Exact replay remains available server-side. */ }
      router.refresh()
    } catch {
      setError(t.unknown)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return <main className="space-y-5">
    <header className="space-y-2">
      <Button asChild variant="outline"><Link href={"/" + locale + "/dashboard/purchases/payables"}>{t.back}</Link></Button>
      <h1 className="text-2xl font-semibold text-[var(--dash-text)]">{t.title}</h1>
      <p className="text-sm text-[var(--dash-text-soft)]">{t.description}</p>
      <p className="text-sm text-[var(--dash-text-soft)]">{t.limit}</p>
    </header>
    <form className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 space-y-1">
        <Label htmlFor="invoice-reversal-search">{t.search}</Label>
        <Input id="invoice-reversal-search" name="q" maxLength={80} defaultValue={search} />
      </div>
      <Button variant="outline" type="submit" disabled={busy || !!retained}>{t.find}</Button>
    </form>
    {data.truncated && <p className="text-sm text-[var(--dash-text-soft)]">{t.truncated}</p>}
    {error && <p role="alert" className="text-sm text-[var(--dash-danger)]">{error}</p>}
    {result && <div role="status" className="space-y-2 rounded-lg border border-[var(--dash-border)] p-4">
      <p>{result === "requested" ? t.requestRecorded : t.reversed}</p>
      {result === "reversed" && <Link className="underline" href={"/" + locale + "/dashboard/purchases/payables/prepare"}>{t.prepare}</Link>}
    </div>}
    {!data.rows.length && !retained && <p className="text-sm text-[var(--dash-text-soft)]">{t.empty}</p>}
    {!!data.rows.length && !retained && <form onSubmit={review} className="space-y-4 rounded-lg border border-[var(--dash-border)] p-4">
      <div className="space-y-1">
        <Label htmlFor="invoice-reversal-source">{t.invoice}</Label>
        <select id="invoice-reversal-source" className="dashboard-control w-full rounded-md border border-[var(--dash-border)] bg-[var(--dash-surface-raised)] px-3 py-2"
          value={selectedId} disabled={busy} onChange={event => { setSelectedId(event.target.value); setNewRequest(false); resetReview() }}>
          <option value="">{t.choose}</option>
          {data.rows.map(row => <option value={row.id} key={row.id}>{row.invoiceNumber} · {row.supplierName} · {formatMoney(row.total, row.currency)}{row.request ? " · " + t.pending : ""}</option>)}
        </select>
      </div>
      {reviewingRequest
        ? <Button type="button" variant="outline" disabled={busy} onClick={() => { setNewRequest(true); resetReview() }}>{t.newRequest}</Button>
        : selected && <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="invoice-reversal-date">{t.date}</Label>
            <Input id="invoice-reversal-date" type="date" disabled={busy} value={postingDate} onChange={event => { setPostingDate(event.target.value); resetReview() }} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="invoice-reversal-reason">{t.reason}</Label>
            <Textarea id="invoice-reversal-reason" maxLength={500} disabled={busy} value={reason} onChange={event => { setReason(event.target.value); resetReview() }} />
          </div>
        </div>}
      <Button type="submit" variant="outline" disabled={busy || !selected}>{reviewingRequest ? t.reviewRequest : t.review}</Button>
    </form>}
    {preview && <section className="space-y-3 rounded-lg border border-[var(--dash-border)] p-4" aria-label={t.journal}>
      <h2 className="text-lg font-semibold">{t.journal}</h2>
      <p>{preview.invoiceNumber} · {preview.supplierName}</p>
      <p>{t.originalJournal} · {preview.journalNumber} · {preview.postingDate}</p>
      <p>{t.amount} · {formatMoney(preview.amount, preview.currency)}</p>
      <p className="whitespace-pre-wrap break-words">{preview.reason}</p>
      <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={t.journal}>
        <table className="w-full text-left text-sm">
          <thead><tr><th scope="col" className="p-2">{t.account}</th><th scope="col" className="p-2">{t.debit}</th><th scope="col" className="p-2">{t.credit}</th></tr></thead>
          <tbody>{preview.lines.map(line => <tr key={line.id} className="border-t border-[var(--dash-border)]">
            <th scope="row" className="p-2">{line.account}</th>
            <td className="p-2 tabular-nums">{formatMoney(line.debit, preview.currency)}</td>
            <td className="p-2 tabular-nums">{formatMoney(line.credit, preview.currency)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {isRequestPreview && preview.ownRequest && <p role="status">{t.own}</p>}
      {isRequestPreview && preview.stale && <p role="status">{t.stale}</p>}
    </section>}
    {(canConfirm || retained) && <form onSubmit={confirm} className="space-y-3">
      {requiresPassword && <div className="max-w-sm space-y-1">
        <Label htmlFor="invoice-reversal-password">{t.password}</Label>
        <Input id="invoice-reversal-password" type="password" autoComplete="current-password" disabled={busy} value={password}
          onChange={event => setPassword(event.target.value)} />
      </div>}
      <Button type="submit" disabled={busy || requiresPassword && !password}>
        {busy ? t.busy : retained ? t.retry : isRequestPreview ? t.approve : t.request}
      </Button>
    </form>}
  </main>
}
