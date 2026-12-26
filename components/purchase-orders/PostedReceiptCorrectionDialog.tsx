"use client"

import { useId, useRef, useState } from "react"
import { useLocale } from "next-intl"
import { approvePostedReceiptCorrectionAction, requestPostedReceiptCorrectionAction, reviewPostedReceiptCorrectionAction } from "@/actions/purchaseOrderWorkflow/posted-receipt-correction.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { receiptCorrectionApprovalSchema, receiptCorrectionRequestSchema, type AppliedReceiptCorrection, type ReceiptCorrectionApproval, type ReceiptCorrectionRequest, type ReceiptCorrectionReview } from "@/services/purchase-order/posted-receipt-correction.contracts"

const copy = {
  en: {
    open: "Correct posted receipt", view: "View receipt correction", title: "Clerical receipt correction",
    explanation: "Reverse this receipt's recorded stock and accrual. The original receipt stays in history, and an active purchase order can receive the corrected quantities again.",
    request: "Request correction", approve: "Approve receipt correction", recover: "Recover correction",
    reason: "Reason for correction", password: "Current password", passwordFailed: "Password verification failed. Try again or sign in again.",
    wait: "Awaiting independent approval", requested: "Correction requested", posted: "Receipt correction posted",
    stale: "The source changed after this request. Submit a new request using the current review.",
    unavailable: "The receipt correction could not be reviewed. Check the linked stock, invoice and accounting records.",
    uncertain: "The outcome is unconfirmed. Recover the same correction when you reconnect.",
    loading: "Checking receipt evidence…", close: "Close", quantity: "Quantity reversed", value: "Inventory value reversed",
    journal: "Journal reversal", noJournal: "No journal was required.",
  },
  fr: {
    open: "Corriger la réception comptabilisée", view: "Consulter la correction de réception", title: "Correction administrative de réception",
    explanation: "Extournez le stock et l’écriture de cette réception. La réception d’origine reste dans l’historique et une commande active peut recevoir de nouveau les quantités corrigées.",
    request: "Demander la correction", approve: "Approuver la correction de réception", recover: "Récupérer la correction",
    reason: "Motif de la correction", password: "Mot de passe actuel", passwordFailed: "La vérification du mot de passe a échoué. Réessayez ou reconnectez-vous.",
    wait: "En attente d’une approbation indépendante", requested: "Correction demandée", posted: "Correction de réception comptabilisée",
    stale: "La source a changé depuis cette demande. Soumettez une nouvelle demande avec les données actuelles.",
    unavailable: "La correction de réception n’a pas pu être examinée. Vérifiez le stock, la facture et les écritures liées.",
    uncertain: "Le résultat est inconnu. Récupérez la même correction à la reconnexion.",
    loading: "Vérification des preuves de réception…", close: "Fermer", quantity: "Quantité extournée", value: "Valeur de stock extournée",
    journal: "Contrepassation comptable", noJournal: "Aucune écriture comptable requise.",
  },
} as const

type PendingCommand = { kind: "request"; data: ReceiptCorrectionRequest } | { kind: "approve"; data: ReceiptCorrectionApproval }

export function PostedReceiptCorrectionDialog({ organizationId, actorId, orderId, receiptId, applied, onChanged }: {
  organizationId: string; actorId: string; orderId: string; receiptId: string; applied?: AppliedReceiptCorrection; onChanged: () => void
}) {
  const locale = useLocale(), t = copy[locale === "fr" ? "fr" : "en"], id = useId()
  const key = "stoquify:receipt-correction:" + JSON.stringify([organizationId, actorId, orderId, receiptId])
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [review, setReview] = useState<ReceiptCorrectionReview>()
  const [reason, setReason] = useState(""), [password, setPassword] = useState(""), [needsPassword, setNeedsPassword] = useState(false)
  const [pending, setPending] = useState<PendingCommand>(), [result, setResult] = useState<AppliedReceiptCorrection>()
  const [error, setError] = useState(""), [notice, setNotice] = useState("")
  const inFlight = useRef(false), trigger = useRef<HTMLButtonElement>(null)
  const completed = applied ?? result
  function money(value: string, currency: string) {
    return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2 }).format(Number(value))
  }
  function clearPending() {
    setPending(undefined)
    try { sessionStorage.removeItem(key) } catch { /* Server recovery stays available. */ }
  }
  function restore(): PendingCommand | undefined {
    try {
      const raw = sessionStorage.getItem(key)
      if (!raw || raw.length > 2000) return
      const saved: unknown = JSON.parse(raw)
      if (!saved || typeof saved !== "object" || !("kind" in saved) || !("data" in saved)) return
      if (saved.kind === "request") {
        const parsed = receiptCorrectionRequestSchema.safeParse(saved.data)
        if (parsed.success && parsed.data.orderId === orderId && parsed.data.receiptId === receiptId) return { kind: "request", data: parsed.data }
      }
      if (saved.kind === "approve") {
        const parsed = receiptCorrectionApprovalSchema.safeParse(saved.data)
        if (parsed.success && parsed.data.orderId === orderId && parsed.data.receiptId === receiptId) return { kind: "approve", data: parsed.data }
      }
    } catch { /* A lost browser draft can be checked against the retained source. */ }
  }
  async function load() {
    const response = await reviewPostedReceiptCorrectionAction({ orderId, receiptId })
    if (!response.success) { setReview(undefined); setError(response.error || t.unavailable); return }
    if (response.data.orderId !== orderId || response.data.receiptId !== receiptId) { setError(t.unavailable); return }
    setReview(response.data); setNeedsPassword(response.data.requiresFreshAuth)
  }
  async function show() {
    if (inFlight.current) return
    setOpen(true); setError(""); setNotice(""); setPassword("")
    if (completed) { clearPending(); return }
    const retained = pending ?? restore()
    if (retained) setPending(retained)
    inFlight.current = true; setBusy(true)
    try { await load() }
    catch { setError(retained ? t.uncertain : t.unavailable) }
    finally { inFlight.current = false; setBusy(false) }
  }
  async function submit() {
    if (inFlight.current || completed) return
    const command = pending ?? (review ? review.canApprove && review.request
      ? { kind: "approve" as const, data: { orderId, receiptId, expectedRevision: review.revision, requestId: review.request.id } }
      : { kind: "request" as const, data: { orderId, receiptId, expectedRevision: review.revision, requestReference: crypto.randomUUID(), reason: reason.trim() } }
      : undefined)
    if (!command) return
    setPending(command)
    try { sessionStorage.setItem(key, JSON.stringify(command)) } catch { /* The current request can still be recovered. */ }
    inFlight.current = true; setBusy(true); setError(""); setNotice("")
    try {
      if (needsPassword) {
        const assurance = await stepUpWithPasswordAction({ password })
        setPassword("")
        if (!assurance.success) { setError(t.passwordFailed); return }
        setNeedsPassword(false)
      }
      if (command.kind === "request") {
        const response = await requestPostedReceiptCorrectionAction(command.data)
        if (!response.success) {
          if (response.code === "FRESH_AUTH_REQUIRED") setNeedsPassword(true)
          else if (response.code === "INTERNAL_ERROR") setError(t.uncertain)
          else { clearPending(); setError(response.error) }
          return
        }
        clearPending(); setReason(""); setNotice(t.requested)
        await load()
      } else {
        const response = await approvePostedReceiptCorrectionAction(command.data)
        if (!response.success) {
          if (response.code === "FRESH_AUTH_REQUIRED") setNeedsPassword(true)
          else if (response.code === "INTERNAL_ERROR") setError(t.uncertain)
          else { clearPending(); setError(response.error) }
          return
        }
        if (response.data.receiptId !== receiptId || response.data.orderId !== orderId || response.data.requestId !== command.data.requestId || response.data.approvedById !== actorId) {
          setError(t.uncertain); return
        }
        clearPending(); setResult(response.data); onChanged()
      }
    } catch { setError(t.uncertain) }
    finally { inFlight.current = false; setBusy(false) }
  }
  const canRequest = !!review && (!review.request || !review.request.isCurrent)
  const canSubmit = !completed && !!(pending || canRequest || review?.canApprove)
  return <>
    <Button ref={trigger} size="sm" variant="outline" className="dashboard-button-secondary min-h-11" onClick={() => void show()}>{completed ? t.view : t.open}</Button>
    <Dialog open={open} onOpenChange={value => { if (!busy) { setOpen(value); if (!value) setPassword("") } }}>
      <DialogContent closeLabel={t.close} closeDisabled={busy} className="dashboard-landing-theme dark dashboard-glass-panel max-h-[90dvh] max-w-lg overflow-y-auto text-[var(--dash-text)]" onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus() }} onEscapeKeyDown={event => { if (busy) event.preventDefault() }} onPointerDownOutside={event => { if (busy) event.preventDefault() }}>
        <DialogHeader><DialogTitle>{t.title}</DialogTitle><DialogDescription>{t.explanation}</DialogDescription></DialogHeader>
        {busy && <p role="status">{t.loading}</p>}
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {completed ? <>
          <p role="status" className="font-medium">{t.posted} · {completed.receiptNumber}</p>
          <p>{t.quantity} · {completed.quantity} · {t.value} · {money(completed.value, completed.currency)}</p>
          <p className="break-words">{t.reason} · {completed.reason}</p>
          <p className="break-all">{completed.journalEntryId ? `${t.journal} · ${completed.journalEntryId}` : t.noJournal}</p>
        </> : review && <>
          <p className="font-medium">{review.receiptNumber} · {review.orderNumber} · {review.location}</p>
          <ul className="space-y-1">{review.lines.map(line => <li key={line.id}>{locale === "fr" ? line.nameFr : line.nameEn} · {line.quantity} · {money(line.value, review.currency)}</li>)}</ul>
          <p>{t.quantity} · {review.quantity} · {t.value} · {money(review.value, review.currency)}</p>
          {review.request?.isCurrent && <p className="break-words">{t.reason} · {review.request.reason}</p>}
          {review.request?.isCurrent && !review.canApprove && <p>{t.wait}</p>}
          {review.request && !review.request.isCurrent && <p role="status">{t.stale}</p>}
          {canRequest && !pending && <div className="space-y-2">
            <Label htmlFor={id + "-reason"}>{t.reason}</Label>
            <Textarea id={id + "-reason"} maxLength={500} disabled={busy} value={reason} onChange={event => setReason(event.target.value)} />
          </div>}
        </>}
        {canSubmit && needsPassword && <div className="space-y-2">
          <Label htmlFor={id + "-password"}>{t.password}</Label>
          <Input id={id + "-password"} value={password} type="password" autoComplete="current-password" disabled={busy} onChange={event => setPassword(event.target.value)} />
        </div>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" className="dashboard-button-secondary min-h-11" disabled={busy} onClick={() => { setOpen(false); setPassword("") }}>{t.close}</Button>
          {canSubmit && <Button className="dashboard-button-primary min-h-11" disabled={busy || needsPassword && !password || canRequest && !pending && reason.trim().length < 8} onClick={() => void submit()}>{pending ? t.recover : review?.canApprove ? t.approve : t.request}</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </>
}
