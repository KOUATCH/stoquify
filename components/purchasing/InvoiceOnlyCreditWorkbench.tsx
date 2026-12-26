"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState, type FormEvent } from "react"
import { approveInvoiceOnlyCreditAction, loadInvoiceOnlyCreditLinesAction, previewInvoiceOnlyCreditAction, previewInvoiceOnlyCreditApprovalAction, requestInvoiceOnlyCreditAction } from "@/actions/purchasing/invoice-only-credit.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { approveInvoiceOnlyCreditSchema, invoiceOnlyCreditDraftSchema, requestInvoiceOnlyCreditSchema } from "@/services/purchasing/invoice-only-credit-contracts"
import type { ApproveInvoiceOnlyCredit, InvoiceOnlyCreditPreview, InvoiceOnlyCreditStage, RequestInvoiceOnlyCredit } from "@/services/purchasing/invoice-only-credit-contracts"
import type { loadInvoiceOnlyCreditWorkbench } from "@/services/purchasing/invoice-only-credit.service"

type Source = Extract<Awaited<ReturnType<typeof loadInvoiceOnlyCreditLinesAction>>, { success: true }>["data"]
type Command = RequestInvoiceOnlyCredit | ApproveInvoiceOnlyCredit

const copy = {
  en: {
    title: "Invoice-only supplier credit", back: "AP workbench", prepare: "Prepare credit", approve: "Approve credits",
    scope: "Credit net price or verified input tax against one posted invoice.",
    invoice: "Posted supplier invoice", request: "Credit request", pick: "Select…", empty: "There are no eligible records.",
    number: "Supplier credit note number", date: "Credit document date", document: "Supplier credit document",
    documentHelp: "The file stays on this device. Stoquify retains its SHA-256 fingerprint.",
    reason: "Reason for credit", lines: "Source invoice lines", net: "Net credit", tax: "Input tax credit", limit: "Available",
    review: "Review credit", change: "Edit selection", requestAction: "Submit for approval", approveAction: "Approve and post credit",
    retry: "Retry the same confirmation", password: "Current password", confirmPassword: "Verify and confirm",
    reviewTitle: "Invoice credit review", total: "Total credit", outstanding: "Outstanding before credit",
    requested: "Credit sent for independent approval.", posted: "Invoice-only credit posted.",
    invalid: "Enter the credit document details and at least one valid line amount.",
    passwordError: "Password verification failed.", fresh: "Verify your password to confirm.",
    unknown: "The result could not be confirmed. Retry the same confirmation.",
    pending: "Working…",
  },
  fr: {
    title: "Avoir fournisseur sans retour", back: "Comptes fournisseurs", prepare: "Préparer un avoir", approve: "Approuver les avoirs",
    scope: "Créditez le prix net ou la TVA déductible vérifiée d’une facture comptabilisée.",
    invoice: "Facture fournisseur comptabilisée", request: "Demande d’avoir", pick: "Sélectionner…", empty: "Aucun élément admissible.",
    number: "Numéro de l’avoir fournisseur", date: "Date du justificatif", document: "Document de l’avoir fournisseur",
    documentHelp: "Le fichier reste sur cet appareil. Stoquify conserve son empreinte SHA-256.",
    reason: "Motif de l’avoir", lines: "Lignes de la facture d’origine", net: "Avoir net", tax: "TVA déductible créditée", limit: "Disponible",
    review: "Revoir l’avoir", change: "Modifier la sélection", requestAction: "Soumettre pour approbation", approveAction: "Approuver et comptabiliser",
    retry: "Réessayer la même confirmation", password: "Mot de passe actuel", confirmPassword: "Vérifier et confirmer",
    reviewTitle: "Revue de l’avoir sur facture", total: "Total de l’avoir", outstanding: "Solde avant avoir",
    requested: "Avoir transmis pour approbation indépendante.", posted: "Avoir sans retour comptabilisé.",
    invalid: "Renseignez le justificatif et au moins un montant valide.",
    passwordError: "La vérification du mot de passe a échoué.", fresh: "Vérifiez votre mot de passe pour confirmer.",
    unknown: "Le résultat n’a pas pu être confirmé. Réessayez la même confirmation.",
    pending: "Opération en cours…",
  },
} as const

export function InvoiceOnlyCreditWorkbench({ locale, stage, access, data, organizationId, actorId }: {
  locale: "en" | "fr"; stage: InvoiceOnlyCreditStage; access: { prepare: boolean; approve: boolean };
  data: Awaited<ReturnType<typeof loadInvoiceOnlyCreditWorkbench>>; organizationId: string; actorId: string;
}) {
  const t = copy[locale]
  const router = useRouter()
  const base = `/${locale}/dashboard/purchases/payables`
  const workbench = `${base}/credit/invoice`
  const key = `stoquify:invoice-only-credit:${JSON.stringify([organizationId, actorId, stage])}`
  const [selection, setSelection] = useState("")
  const [source, setSource] = useState<Source | null>(null)
  const [preview, setPreview] = useState<InvoiceOnlyCreditPreview | null>(null)
  const [pending, setPending] = useState<Command | null>(null)
  const [busy, setBusy] = useState(false)
  const [needsPassword, setNeedsPassword] = useState(false)
  const [error, setError] = useState("")
  const [success, setSuccess] = useState("")
  const inFlight = useRef(false)
  const previewHeading = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(key)
      if (!raw) return
      const schema = stage === "prepare" ? requestInvoiceOnlyCreditSchema : approveInvoiceOnlyCreditSchema
      const retained = schema.safeParse(JSON.parse(raw))
      if (retained.success) setPending(retained.data)
    } catch { setError(t.unknown) }
  }, [key, stage, t.unknown])
  useEffect(() => { if (preview) previewHeading.current?.focus() }, [preview])

  async function run(operation: () => Promise<void>) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError("")
    setSuccess("")
    try { await operation() }
    catch { setError(t.unknown) }
    finally { setBusy(false); inFlight.current = false }
  }

  async function choose(value: string) {
    setSelection(value)
    setSource(null)
    setPreview(null)
    if (!value || stage !== "prepare") return
    await run(async () => {
      const result = await loadInvoiceOnlyCreditLinesAction(value)
      if (result.success) setSource(result.data)
      else setError(result.error)
    })
  }

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    void run(async () => {
      if (stage === "approve") {
        const result = await previewInvoiceOnlyCreditApprovalAction({ requestEventId: selection })
        if (result.success) setPreview(result.data)
        else setError(result.error)
        return
      }
      const file = form.get("document")
      if (!source || !(file instanceof File) || !file.size || file.size > 10 * 1024 * 1024) { setError(t.invalid); return }
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()))
      const documentHash = "sha256:" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("")
      const lines = source.lines.map(line => ({
        invoiceLineId: line.id, net: String(form.get(`net-${line.id}`) ?? "").trim() || "0",
        tax: String(form.get(`tax-${line.id}`) ?? "").trim() || "0",
      })).filter(line => line.net.replace(/[.0]/g, "") || line.tax.replace(/[.0]/g, ""))
      const draft = invoiceOnlyCreditDraftSchema.safeParse({
        invoiceId: selection, creditNumber: form.get("number"), creditDate: form.get("date"), documentHash, reason: form.get("reason"), lines,
      })
      if (!draft.success) { setError(t.invalid); return }
      const result = await previewInvoiceOnlyCreditAction(draft.data)
      if (result.success) setPreview(result.data)
      else setError(result.error)
    })
  }

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const element = event.currentTarget
    const form = new FormData(element)
    void run(async () => {
      if (!pending && !preview) return
      const command = pending ?? {
        ...(stage === "prepare" ? { draft: preview!.draft } : { requestEventId: selection }),
        reviewedRevision: preview!.revision, requestReference: crypto.randomUUID(),
      }
      sessionStorage.setItem(key, JSON.stringify(command))
      setPending(command)
      if (needsPassword) {
        const authenticated = await stepUpWithPasswordAction({ password: String(form.get("password") ?? "") })
        element.reset()
        if (!authenticated.success) { setError(t.passwordError); return }
        setNeedsPassword(false)
      }
      const result = stage === "prepare" ? await requestInvoiceOnlyCreditAction(command) : await approveInvoiceOnlyCreditAction(command)
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") { setNeedsPassword(true); setError(t.fresh); return }
        if (["VALIDATION_ERROR", "CONFLICT", "FORBIDDEN", "NOT_FOUND", "INVOICE_EVIDENCE_REQUIRED", "BUSINESS_RULE_VIOLATION", "IDEMPOTENCY_CONFLICT"].includes(result.code ?? "")) {
          sessionStorage.removeItem(key)
          setPending(null)
          setPreview(null)
          router.refresh()
        }
        setError(result.error || t.unknown)
        return
      }
      sessionStorage.removeItem(key)
      setPending(null)
      setPreview(null)
      setNeedsPassword(false)
      setSource(null)
      setSelection("")
      setSuccess(stage === "prepare" ? t.requested : t.posted)
      router.refresh()
    })
  }

  const money = (amount: string, currency: string) => new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2 }).format(Number(amount))
  const selectClass = "dashboard-control min-h-11 w-full max-w-full rounded-md border border-[var(--dash-border-subtle)] bg-[var(--dash-surface-raised)] px-3"
  const reviewData = preview ?? null
  return <main className="space-y-5">
    <header className="space-y-3">
      <Button asChild variant="outline"><Link href={base}>{t.back}</Link></Button>
      <h1 className="text-2xl font-semibold text-[var(--dash-text)]">{t.title}</h1>
      <p className="max-w-prose text-[var(--dash-text-muted)]">{t.scope}</p>
      {access.prepare && access.approve && <nav className="flex flex-wrap gap-2">
        <Button asChild variant={stage === "prepare" ? "default" : "outline"}><Link href={workbench}>{t.prepare}</Link></Button>
        <Button asChild variant={stage === "approve" ? "default" : "outline"}><Link href={`${workbench}?mode=approve`}>{t.approve}</Link></Button>
      </nav>}
    </header>
    {error && <p role="alert" className="break-words text-sm text-[var(--dash-danger)]">{error}</p>}
    {success && <p role="status" className="text-sm font-semibold text-[var(--dash-spruce)]">{success}</p>}
    <div className="dashboard-glass-panel min-w-0 rounded-lg p-4 sm:p-6">
      {!reviewData && !pending ? <form onSubmit={review} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="credit-source">{stage === "prepare" ? t.invoice : t.request}</Label>
          <select id="credit-source" className={selectClass} value={selection} required disabled={busy}
            onChange={event => void choose(event.currentTarget.value)}>
            <option value="">{t.pick}</option>
            {stage === "prepare" ? data.invoices.map(row => <option key={row.id} value={row.id}>{row.invoiceNumber} · {row.supplierName}</option>)
              : data.requests.map(row => <option key={row.id} value={row.id}>{row.creditNumber} · {row.invoiceNumber}</option>)}
          </select>
          {!(stage === "prepare" ? data.invoices.length : data.requests.length) && <p className="text-sm">{t.empty}</p>}
        </div>
        {stage === "prepare" && source && <>
          <fieldset className="space-y-3" disabled={busy} key={selection}>
            <legend className="font-semibold">{t.lines}</legend>
            {source.lines.map((line, index) => <div key={line.id} className="grid min-w-0 gap-3 rounded-md border border-[var(--dash-border-subtle)] p-3 sm:grid-cols-2">
              <p className="break-words font-medium sm:col-span-2">{line.description}</p>
              <div className="min-w-0 space-y-1"><Label htmlFor={`credit-net-${index}`}>{t.net} · {line.description}</Label>
                <Input id={`credit-net-${index}`} name={`net-${line.id}`} inputMode="decimal" aria-describedby={`credit-net-limit-${index}`} />
                <p id={`credit-net-limit-${index}`} className="text-sm">{t.limit} {money(line.remainingNet, source.currency)}</p>
              </div>
              <div className="min-w-0 space-y-1"><Label htmlFor={`credit-tax-${index}`}>{t.tax} · {line.description}</Label>
                <Input id={`credit-tax-${index}`} name={`tax-${line.id}`} inputMode="decimal" aria-describedby={`credit-tax-limit-${index}`} />
                <p id={`credit-tax-limit-${index}`} className="text-sm">{t.limit} {money(line.remainingTax, source.currency)}</p>
              </div>
            </div>)}
          </fieldset>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1"><Label htmlFor="credit-number">{t.number}</Label><Input id="credit-number" name="number" required maxLength={100} /></div>
            <div className="space-y-1"><Label htmlFor="credit-date">{t.date}</Label><Input id="credit-date" name="date" type="date" required /></div>
          </div>
          <div className="space-y-1"><Label htmlFor="credit-document">{t.document}</Label>
            <Input id="credit-document" name="document" type="file" required aria-describedby="invoice-credit-document-help" />
            <p id="invoice-credit-document-help" className="text-sm">{t.documentHelp}</p>
          </div>
          <div className="space-y-1"><Label htmlFor="credit-reason">{t.reason}</Label><Textarea id="credit-reason" name="reason" required minLength={8} maxLength={500} /></div>
        </>}
        <Button type="submit" disabled={busy || !selection || (stage === "prepare" && !source)}>{busy ? t.pending : t.review}</Button>
      </form> : <form onSubmit={confirm} className="space-y-4">
        {reviewData && <>
          <h2 ref={previewHeading} tabIndex={-1} className="text-xl font-semibold">{t.reviewTitle}</h2>
          <p className="break-words">{reviewData.invoiceNumber} · {reviewData.draft.creditNumber}</p>
          <p className="break-words text-sm">{reviewData.draft.reason}</p>
          <ul className="space-y-2" aria-label={t.lines}>
            {reviewData.allocations.map(line => <li key={line.invoiceLineId} className="min-w-0 rounded-md border border-[var(--dash-border-subtle)] p-3">
              <p className="break-words font-medium">{line.description}</p>
              <dl className="grid grid-cols-2 gap-2 text-sm">
                <dt>{t.net}</dt><dd className="text-right tabular-nums">{money(line.net, reviewData.currency)}</dd>
                <dt>{t.tax}</dt><dd className="text-right tabular-nums">{money(line.tax, reviewData.currency)}</dd>
              </dl>
            </li>)}
          </ul>
          <dl className="grid grid-cols-2 gap-2 text-sm sm:max-w-md">
            <dt>{t.net}</dt><dd className="text-right tabular-nums">{money(reviewData.subtotal, reviewData.currency)}</dd>
            <dt>{t.tax}</dt><dd className="text-right tabular-nums">{money(reviewData.taxAmount, reviewData.currency)}</dd>
            <dt className="font-semibold">{t.total}</dt><dd className="text-right font-semibold tabular-nums">{money(reviewData.total, reviewData.currency)}</dd>
            <dt>{t.outstanding}</dt><dd className="text-right tabular-nums">{money(reviewData.outstanding, reviewData.currency)}</dd>
          </dl>
        </>}
        {needsPassword && <div className="space-y-1"><Label htmlFor="credit-password">{t.password}</Label>
          <Input id="credit-password" name="password" type="password" autoComplete="current-password" required />
        </div>}
        <div className="flex flex-wrap gap-2">
          {!pending && <Button type="button" variant="outline" disabled={busy} onClick={() => setPreview(null)}>{t.change}</Button>}
          <Button type="submit" disabled={busy}>{busy ? t.pending : needsPassword ? t.confirmPassword : pending ? t.retry : stage === "prepare" ? t.requestAction : t.approveAction}</Button>
        </div>
      </form>}
    </div>
  </main>
}
