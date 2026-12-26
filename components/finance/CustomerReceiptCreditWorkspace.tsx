"use client"

import { useCallback, useEffect, useRef, useState, type ComponentProps, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { readCustomerReceiptCreditAction, saveCustomerReceiptCreditAction } from "@/actions/finance/customer-receipt-credit.actions"
import { creditCommand, type CreditCommand, type CreditDocument } from "@/actions/finance/customer-receipt-credit.contract"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { CustomerSettlementControls, type ReceiptCreditProposal } from "./CustomerSettlementControls"
import { CustomerReceiptCreditHistory, type CreditRow } from "./CustomerReceiptCreditHistory"

type PaymentProps = ComponentProps<typeof CustomerSettlementControls>
type View = NonNullable<Awaited<ReturnType<typeof readCustomerReceiptCreditAction>>["data"]>["view"]
type Review = { kind: "propose"; proposal: ReceiptCreditProposal } |
  { kind: "approve" | "decline" | "apply" | "reverse"; credit: CreditRow } |
  { kind: "undo"; credit: CreditRow; application: CreditRow["applications"][number] }

const labels = {
  en: { title: "Customer credit", reason: "Reason", date: "Effective date", amount: "Amount to apply", cancel: "Cancel review",
    propose: "Submit for Finance approval", approve: "Approve and post receipt", apply: "Confirm credit application",
    decline: "Confirm decline", declining: "This releases the bank confirmation for a corrected proposal or a regular payment. Invoice balances stay the same.",
    undo: "Confirm undo application", reverse: "Confirm original receipt reversal", refresh: "Refresh customer credit",
    retry: "Retry the same credit request", pending: "Saving…", verify: "Verify identity", password: "Current password",
    verified: "Identity verified. Retry the saved request.", saved: "Credit request recorded.", readError: "Customer credit could not be loaded.",
    invalid: "Check the invoice amount, date and reason before confirming.", storage: "The request could not be saved for retry. Check the current credit before continuing.",
    retryHelp: "The exact request is saved in this tab. Check the current credit and retry if needed.",
    split: "Invoice allocations", credit: "Customer credit", receipt: "Bank receipt", allocated: "Allocated to invoices",
    proposed: "A different Finance user must approve this proposal before cash or invoice balances change.",
    original: "Approval records the bank receipt once and posts the remainder to the customer credit liability.",
    applying: "This uses existing customer credit to pay the selected invoice.",
    undoing: "This restores the invoice balance and makes the applied credit available again.",
    reversing: "This reverses the original bank receipt and restores the originally allocated invoice balances.",
    reference: "Receipt reference", authError: "Identity verification failed. Check your password and try again." },
  fr: { title: "Crédit client", reason: "Motif", date: "Date d’effet", amount: "Montant à affecter", cancel: "Annuler l’examen",
    propose: "Soumettre à l’approbation de la Finance", approve: "Approuver et comptabiliser l’encaissement", apply: "Confirmer l’affectation du crédit",
    decline: "Confirmer le refus", declining: "La confirmation bancaire redeviendra disponible pour une proposition corrigée ou un paiement ordinaire. Les soldes des factures seront conservés.",
    undo: "Confirmer l’annulation de l’affectation", reverse: "Confirmer l’annulation de l’encaissement d’origine", refresh: "Actualiser le crédit client",
    retry: "Réessayer la même demande de crédit", pending: "Enregistrement…", verify: "Vérifier l’identité", password: "Mot de passe actuel",
    verified: "Identité vérifiée. Réessayez la demande conservée.", saved: "Demande de crédit enregistrée.", readError: "Impossible de charger le crédit client.",
    invalid: "Vérifiez le montant, la date et le motif avant de confirmer.", storage: "Impossible de conserver la demande pour un nouvel essai. Vérifiez le crédit actuel avant de continuer.",
    retryHelp: "La demande exacte est conservée dans cet onglet. Vérifiez le crédit actuel et réessayez si nécessaire.",
    split: "Affectations aux factures", credit: "Crédit client", receipt: "Encaissement bancaire", allocated: "Affecté aux factures",
    proposed: "Une autre personne de la Finance doit approuver avant toute modification de la trésorerie ou des soldes des factures.",
    original: "L’approbation comptabilise une seule fois l’encaissement bancaire et crédite le reliquat au passif des crédits clients.",
    applying: "Le crédit client disponible sera affecté à la facture sélectionnée.",
    undoing: "Le solde de la facture sera rétabli et le crédit utilisé redeviendra disponible.",
    reversing: "L’encaissement bancaire d’origine sera annulé et les créances initialement réglées seront rétablies.",
    reference: "Référence de l’encaissement", authError: "Échec de la vérification. Vérifiez le mot de passe et réessayez." },
}

function sameDocument(value: CreditDocument, scope: CreditDocument) {
  return value.organizationId === scope.organizationId && value.userId === scope.userId &&
    value.customerId === scope.customerId && value.documentId === scope.documentId
}

function retryAllowed(command: CreditCommand, permissions: readonly string[]) {
  if (command.kind === "propose") return hasRbacPermission(permissions, "finance.receivables.collect")
  return hasRbacPermission(permissions, "accounting.journal.post") &&
    (command.kind !== "reverse" || hasRbacPermission(permissions, "finance.receivables.reverse"))
}

function today() {
  const date = new Date()
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-")
}

export function CustomerReceiptCreditWorkspace(props: PaymentProps) {
  if (!props.scope) return <CustomerSettlementControls {...props}/>
  const { userId, organizationId, permissions } = props.scope
  const identity = [organizationId, userId, props.customerId, props.referenceId]
  return <CreditWorkspace key={JSON.stringify([...identity, [...permissions].sort()])} {...props}
    access={{ organizationId, userId, customerId: props.customerId, documentId: props.referenceId }} permissions={permissions}/>
}

function CreditWorkspace({ access, permissions, ...props }: PaymentProps & { access: CreditDocument; permissions: readonly string[] }) {
  const fr = props.locale === "fr", t = labels[fr ? "fr" : "en"]
  const storageKey = "stoquify:ar-receipt-credit:" + JSON.stringify([access.organizationId, access.userId, access.customerId, access.documentId])
  const [view, setView] = useState<View | null>(null)
  const [review, setReview] = useState<Review | null>(null), [pending, setPending] = useState<CreditCommand | null>(null)
  const [reason, setReason] = useState(""), [date, setDate] = useState(today), [amount, setAmount] = useState("")
  const [busy, setBusy] = useState(false), [fresh, setFresh] = useState(false), [password, setPassword] = useState("")
  const [error, setError] = useState(""), [message, setMessage] = useState(""), [paymentVersion, setPaymentVersion] = useState(0)
  const mounted = useRef(false), saving = useRef(false), epoch = useRef(0)
  const historyCursor = useRef<string | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const passwordInput = useRef<HTMLInputElement>(null), retryButton = useRef<HTMLButtonElement>(null)
  const { organizationId, userId, customerId, documentId } = access
  const load = useCallback(async (after: string | null = historyCursor.current) => {
    const seq = ++epoch.current
    setHistoryLoading(true)
    try {
      const scope = { organizationId, userId, customerId, documentId }
      const res = await readCustomerReceiptCreditAction({ ...scope, ...(after ? { after } : {}) })
      if (!mounted.current || seq !== epoch.current) return
      if (!res.success || !sameDocument(res.data, scope)) throw new Error()
      historyCursor.current = after
      setView(res.data.view)
    } catch {
      if (mounted.current && seq === epoch.current) { setView(null); setReview(null); setError(t.readError) }
    } finally { if (mounted.current && seq === epoch.current) setHistoryLoading(false) }
  }, [organizationId, userId, customerId, documentId, t.readError])
  useEffect(() => {
    mounted.current = true
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (raw) {
        const cmd = creditCommand.parse(JSON.parse(raw))
        if (retryAllowed(cmd, permissions)) setPending(cmd)
        else sessionStorage.removeItem(storageKey)
      }
    } catch { setError(t.retryHelp) }
    void load()
    const invalidate = () => { mounted.current = false; epoch.current++ }
    return invalidate
  }, [storageKey, load, permissions, t.retryHelp])
  useEffect(() => { if (review) reviewHeading.current?.focus() }, [review])
  useEffect(() => { if (fresh) passwordInput.current?.focus() }, [fresh])

  function start(next: Review) {
    if (saving.current || pending || historyLoading) return
    setReview(next); setReason(""); setDate(next.kind === "propose" ? next.proposal.effectiveDate : today())
    setAmount(""); setMessage(""); setError("")
  }
  async function save(e: FormEvent) {
    e.preventDefault()
    if (!view || saving.current || fresh || (!pending && !review)) return
    saving.current = true; setBusy(true); setError(""); setMessage("")
    try {
      let cmd = pending
      if (!cmd && review) {
        const commandId = crypto.randomUUID()
        if (review.kind === "propose") cmd = { kind: "propose", customerId, paymentTransactionId: review.proposal.paymentTransactionId,
          allocations: review.proposal.allocations.map(({documentId, amount}) => ({documentId, amount})), reason: reason.trim(), effectiveDate: review.proposal.effectiveDate, commandId }
        else if (review.kind === "approve") cmd = { kind: "approve", creditId: review.credit.id, commandId }
        else if (review.kind === "decline") cmd = { kind: "decline", creditId: review.credit.id, reason: reason.trim(), commandId }
        else if (review.kind === "apply") cmd = { kind: "apply", creditId: review.credit.id, documentId, amount: amount.trim(), reason: reason.trim(), effectiveDate: date, commandId }
        else if (review.kind === "undo") cmd = { kind: "undo", creditId: review.credit.id, applicationId: review.application.id, reason: reason.trim(), effectiveDate: date, commandId }
        else cmd = { kind: "reverse", creditId: review.credit.id, reason: reason.trim(), effectiveDate: date, commandId }
      }
      if (!cmd) return
      const parsed = creditCommand.safeParse(cmd)
      if (!parsed.success) { setError(t.invalid); return }
      cmd = parsed.data
      try { sessionStorage.setItem(storageKey, JSON.stringify(cmd)) } catch { setError(t.storage); return }
      setPending(cmd)
      const result = await saveCustomerReceiptCreditAction({ ...access, command: cmd })
      if (!mounted.current) return
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") { setPassword(""); setFresh(true) }
        else {
          setError(result.error)
          if (result.status < 500 && result.status !== 429 && (!result.retryable || result.code === "IDEMPOTENCY_CONFLICT")) {
            sessionStorage.removeItem(storageKey); setPending(null); setReview(null); await load()
          }
        }
        return
      }
      if (!sameDocument(result.data, access)) throw new Error()
      sessionStorage.removeItem(storageKey); setPending(null); setReview(null); setFresh(false); setMessage(t.saved)
      setPaymentVersion(version => version + 1)
      await load(cmd.kind === "propose" ? null : historyCursor.current)
      if (mounted.current) props.onChanged()
    } catch { if (mounted.current) setError(t.retryHelp) }
    finally { saving.current = false; if (mounted.current) setBusy(false) }
  }
  async function verify(e: FormEvent) {
    e.preventDefault()
    if (saving.current || !password) return
    saving.current = true; setBusy(true); setError("")
    const entered = password; setPassword("")
    try {
      const result = await stepUpWithPasswordAction({ password: entered })
      if (mounted.current) {
        if (result.success) { setFresh(false); setMessage(t.verified); requestAnimationFrame(() => retryButton.current?.focus()) }
        else setError(t.authError)
      }
    } catch { if (mounted.current) setError(t.authError) }
    finally { saving.current = false; if (mounted.current) setBusy(false) }
  }
  const credit = review && review.kind !== "propose" ? review.credit : null
  const proposal = review?.kind === "propose" ? review.proposal : null
  const kind = pending?.kind ?? review?.kind
  return <>
    <CustomerSettlementControls key={paymentVersion} {...props} receiptCredit={{ canPropose: Boolean(view?.canPropose && !pending && !review),
      settlementIds: view?.credits.flatMap(row => row.settlementId ? [row.settlementId] : []) ?? [],
      review: proposal => start({kind:"propose", proposal}) }}/>
    {(error || message || pending || review || historyCursor.current || Boolean(view?.credits.length)) && <section aria-label={t.title} className="space-y-3 rounded-lg border border-[var(--dash-border)] p-4">
      <h3 className="font-semibold">{t.title}</h3>
      {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
      {!view && <Button type="button" variant="outline" onClick={() => { setError(""); void load() }}>{t.refresh}</Button>}
      {view && <>
        <CustomerReceiptCreditHistory rows={view.credits} locale={props.locale} locked={Boolean(pending || review || busy || historyLoading)} start={start}/>
        {(historyCursor.current || view.nextCursor) && <div className="flex flex-wrap gap-2">
          {historyCursor.current && <Button type="button" variant="outline" disabled={Boolean(pending || review || busy || historyLoading)} onClick={() => void load(null)}>{fr ? "Crédits les plus récents" : "Most recent credits"}</Button>}
          {view.nextCursor && <Button type="button" variant="outline" disabled={Boolean(pending || review || busy || historyLoading)} onClick={() => void load(view.nextCursor)}>{fr ? "Crédits plus anciens" : "Older customer credits"}</Button>}
        </div>}
        {kind && <form onSubmit={save} className="space-y-3 rounded-md border border-[var(--dash-border)] p-3" aria-label={t[kind]}>
          <h4 tabIndex={-1} ref={reviewHeading} className="font-medium">{t[kind]}</h4>
          <p>{kind === "propose" ? t.proposed : kind === "approve" ? t.original : kind === "decline" ? t.declining : kind === "apply" ? t.applying : kind === "undo" ? t.undoing : t.reversing}</p>
          {(proposal || credit) && <p>{t.reference} · {proposal?.receiptReference ?? credit?.receiptReference}</p>}
          {proposal && <div className="space-y-1 text-sm tabular-nums">
            <p>{t.receipt} · {proposal.amount} {proposal.currency}</p><p>{t.allocated} · {proposal.allocatedAmount} {proposal.currency}</p>
            <p>{t.credit} · {proposal.remaining} {proposal.currency}</p>
            {proposal.allocations.map(row => <p key={row.documentId}>{row.documentNumber} · {row.amount} {proposal.currency}</p>)}
          </div>}
          {kind === "undo" && review?.kind === "undo" && <p>{review.application.documentNumber} · {review.application.amount} {review.credit.currency}</p>}
          {pending ? <div className="space-y-1 text-sm">
            <p>{t.retryHelp}</p>
            {pending.kind === "propose" && pending.allocations.map(line => <p key={line.documentId} className="break-words">
              {(proposal?.allocations ?? view.credits.flatMap(row => row.allocations)).find(row => row.documentId === line.documentId)?.documentNumber ?? line.documentId} · {line.amount}
            </p>)}
            {pending.kind === "apply" && <p>{t.amount} · {pending.amount} {view.credits.find(row => row.id === pending.creditId)?.currency}</p>}
            {"effectiveDate" in pending && <p>{t.date} · {pending.effectiveDate}</p>}
            {"reason" in pending && <p className="break-words">{t.reason} · {pending.reason}</p>}
          </div> : <fieldset disabled={busy} className="space-y-3">
            {kind === "apply" && <label className="grid gap-1">{t.amount} ({credit?.currency})<Input required inputMode="decimal" pattern="[0-9]{1,12}(\.[0-9]{1,2})?" maxLength={15} value={amount} onChange={e => setAmount(e.target.value)}/></label>}
            {(kind === "apply" || kind === "undo" || kind === "reverse") && <label className="grid gap-1">{t.date}<Input type="date" required value={date} onChange={e => setDate(e.target.value)}/></label>}
            {kind !== "approve" && <label className="grid gap-1">{t.reason}<Input required minLength={3} maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></label>}
          </fieldset>}
          <div className="flex flex-wrap gap-2">
            <Button ref={retryButton} type="submit" variant={kind === "undo" || kind === "reverse" || kind === "decline" ? "destructive" : "default"} disabled={busy || fresh}>{busy ? t.pending : pending ? t.retry : t[kind]}</Button>
            {!pending && <Button type="button" variant="outline" disabled={busy} onClick={() => setReview(null)}>{t.cancel}</Button>}
          </div>
        </form>}
        {fresh && <form onSubmit={verify} className="space-y-2"><label className="grid gap-1">{t.password}
          <Input ref={passwordInput} type="password" required autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/></label>
          <Button type="submit" disabled={busy || !password}>{t.verify}</Button></form>}
      </>}
    </section>}
  </>
}
