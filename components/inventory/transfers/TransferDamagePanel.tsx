"use client"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { z } from "zod"
import { useFormatter, useTranslations } from "next-intl"
import { executeTransferDamage } from "@/actions/inventory/transferDamageActions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useTransferDamage } from "@/hooks/useTransferDamage"
import type { TransferDamageCommand, TransferDamageOperation } from "@/types/transferDamage"
import type { TransferLineDTO } from "@/types/inventoryMovementTypes"
import type { TransferTrackingRow } from "@/types/transferLifecycle"

type Review = { operation: TransferDamageOperation; allocationId: string; caseId?: string; revision: string }
const retainedCommand = z.object({
  organizationId: z.string(), transferId: z.string(), allocationId: z.string(), requestId: z.string().uuid(),
  expectedUpdatedAt: z.string().datetime(), reason: z.string().max(2000),
}).and(z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("INTAKE"), quantity: z.string() }),
  z.object({ operation: z.literal("RELEASE"), caseId: z.string() }),
  z.object({ operation: z.literal("REQUEST_DISCARD"), caseId: z.string() }),
  z.object({ operation: z.literal("WRITE_OFF"), caseId: z.string() }),
]))
type Props = {
  organizationId: string
  transferId: string
  destination: string
  lines: TransferLineDTO[]
  rows: TransferTrackingRow[]
  refreshTransfer: (updatedAt?: string) => Promise<unknown>
}

export function TransferDamagePanel({ organizationId, transferId, destination, lines, rows, refreshTransfer }: Props) {
  const t = useTranslations("inventoryTransferLifecycle.damage")
  const common = useTranslations("inventoryTransferLifecycle.shortage")
  const format = useFormatter()
  const { query, refreshRelated } = useTransferDamage(organizationId, transferId, t("readError"))
  const [review, setReview] = useState<Review | null>(null)
  const [quantity, setQuantity] = useState("")
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  const [password, setPassword] = useState("")
  const [needsPassword, setNeedsPassword] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState(false)
  const previous = useRef<TransferDamageCommand | null>(null)
  const data = query.data
  const storageKey = data?.viewerId && "stoquify.transfer.damage." + JSON.stringify([organizationId, data.viewerId, transferId])
  useEffect(() => {
    if (!storageKey) return
    previous.current = null
    setReview(null); setReason(""); setQuantity(""); setUncertain(false)
    setPassword(""); setNeedsPassword(false); setError(""); setSaved(false)
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (!raw) return
      const parsed = retainedCommand.safeParse(JSON.parse(raw))
      if (!parsed.success || parsed.data.organizationId !== organizationId || parsed.data.transferId !== transferId) return
      const cmd = parsed.data
      previous.current = cmd
      setReview({ operation: cmd.operation, allocationId: cmd.allocationId, caseId: cmd.operation === "INTAKE" ? undefined : cmd.caseId, revision: cmd.expectedUpdatedAt })
      setReason(cmd.reason)
      setQuantity(cmd.operation === "INTAKE" ? cmd.quantity : "")
      setUncertain(true)
    } catch { /* The open form can still retry from memory if session storage is unavailable. */ }
  }, [storageKey, organizationId, transferId])
  if (!data) return query.isError ? <div role="alert"><p>{t("readError")}</p><Button variant="outline" onClick={() => query.refetch()}>{t("reload")}</Button></div> : null
  const available = data.enabled && data.canIntake ? rows.filter(row => row.inTransitQuantity > 0) : []
  if (!review && !saved && !available.length && !data.cases.length) return null
  const reviewed = rows.find(row => row.allocationId === review?.allocationId)
  const reviewedCase = data.cases.find(entry => entry.id === review?.caseId)
  const stale = !!review && review.revision !== data.updatedAt && !uncertain
  const parsed = quantity.replace(",", ".")
  const invalid = review?.operation === "INTAKE" && (!/^\d{1,9}(\.\d{1,3})?$/.test(parsed)
    || Number(parsed) <= 0 || !reviewed || Number(parsed) > reviewed.inTransitQuantity || (!!reviewed.serialNumber && Number(parsed) !== 1))
  const canSubmit = !busy && !needsPassword && !stale && (uncertain || (!invalid && !!reason.trim()))

  function identity(row: TransferTrackingRow | undefined, fallback: string) {
    if (!row) return fallback
    const item = lines.find(line => line.id === row.lineId)?.item
    return [item && t("item", { item: item.name, sku: item.sku }), row.serialNumber, row.batchNumber,
      row.expiryDate && t("expiry", { date: row.expiryDate })].filter(Boolean).join(" · ") || fallback
  }
  function choose(operation: TransferDamageOperation, allocationId: string, revision: string, caseId?: string) {
    setReview({ operation, allocationId, revision, caseId })
    setQuantity(rows.find(row => row.allocationId === allocationId)?.serialNumber ? "1" : "")
    setReason(""); setPassword(""); setNeedsPassword(false); setError(""); setUncertain(false); setSaved(false)
    previous.current = null
  }
  async function verify() {
    if (!password || busy) return
    setBusy(true); setError("")
    try {
      const result = await stepUpWithPasswordAction({ password })
      if (result.success) setNeedsPassword(false)
      else setError(result.error || common("verifyFailed"))
    } catch { setError(common("verifyFailed")) }
    finally { setPassword(""); setBusy(false) }
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!review || !canSubmit) return
    const base = { organizationId, transferId, allocationId: review.allocationId, expectedUpdatedAt: review.revision, reason: reason.trim() }
    if (review.operation !== "INTAKE" && !review.caseId) return
    const prior = previous.current
    const sameEvidence = prior?.reason === base.reason && (prior.operation !== "INTAKE" || prior.quantity === parsed)
    const command: TransferDamageCommand = prior && (uncertain || sameEvidence)
      ? prior : review.operation === "INTAKE"
        ? { ...base, requestId: crypto.randomUUID(), operation: "INTAKE", quantity: parsed }
        : { ...base, requestId: crypto.randomUUID(), operation: review.operation, caseId: review.caseId! }
    previous.current = command
    if (storageKey) {
      try { sessionStorage.setItem(storageKey, JSON.stringify(command)) } catch { /* Keep this command in the open form. */ }
    }
    setBusy(true); setError("")
    try {
      const result = await executeTransferDamage(command)
      if (!result.success || !result.data) {
        const code = result.error?.code
        if (code === "FRESH_AUTH_REQUIRED") setNeedsPassword(true)
        else if (code === "CONCURRENCY_CONFLICT" || result.error?.retryable || (result.error?.status ?? 0) >= 500) {
          setUncertain(true)
          setError(t(code === "CONCURRENCY_CONFLICT" ? "concurrent" : "lost"))
        }
        else { setUncertain(false); setError(code === "FORBIDDEN" ? t("denied") : result.error?.userMessage || t("writeError")) }
        return
      }
      setReview(null); setUncertain(false); previous.current = null
      if (storageKey) {
        try { sessionStorage.removeItem(storageKey) } catch { /* A retained committed command is safe to replay. */ }
      }
      await Promise.allSettled([refreshTransfer(result.data.updatedAt), refreshRelated()])
      setSaved(true)
    } catch { setUncertain(true); setError(t("lost")) }
    finally { setBusy(false) }
  }
  const fieldClass = "dashboard-control"
  return (
    <section aria-label={t("title")} className="space-y-4 rounded-lg border border-[var(--dash-border-subtle)] p-4">
      <header><h2 className="font-semibold">{t("title")}</h2><p className="text-sm text-[var(--dash-text-muted)]">{t("intakeLocation", { site: destination })}</p></header>
      {saved && <p role="status">{t("saved")}</p>}
      {available.map(row => <div key={row.allocationId} className="flex flex-wrap items-center justify-between gap-2" aria-label={identity(row, row.allocationId)} role="group">
        <p className="min-w-0 break-words">{identity(row, row.allocationId)} · {t("remaining", { quantity: row.inTransitQuantity })}</p>
        <Button variant="outline" disabled={busy || !!review} onClick={() => choose("INTAKE", row.allocationId, data.updatedAt)}>{t("action.INTAKE")}</Button>
      </div>)}
      {data.cases.map(entry => {
        const fallback = [entry.serialNumber, entry.batchNumber, entry.expiry].filter(Boolean).join(" · ") || entry.allocationId
        return <article key={entry.id} aria-label={identity(rows.find(row => row.allocationId === entry.allocationId), fallback)}
          className="space-y-2 border-l-2 border-[var(--dash-border-subtle)] pl-3">
          <h3 className="break-words font-medium">{identity(rows.find(row => row.allocationId === entry.allocationId), fallback)}</h3>
          <p>{t("status." + entry.status)} · {t("counts", { quantity: entry.quantity })}</p>
          {entry.value != null && <p>{t("original")} · {entry.value} {entry.currency}</p>}
          {entry.adjustmentId && <p className="break-all">{common("adjustment")} · {entry.adjustmentId}</p>}
          {entry.journalEntryId && <p className="break-all">{common("journal")} · {entry.journalEntryId}</p>}
          {entry.periodId && <p className="break-all">{common("period")} · {entry.periodId}</p>}
          <ol aria-label={t("history")} className="space-y-1 text-sm">{entry.events.map((event, index) => <li key={index}>
            {t("event." + event.operation, { actor: event.actorName || event.actorId })} · <time dateTime={event.occurredAt}>{format.dateTime(new Date(event.occurredAt), { dateStyle: "medium", timeStyle: "short" })}</time>
            <p className="break-words whitespace-pre-wrap">{event.reason}</p>
          </li>)}</ol>
          <div className="flex flex-wrap gap-2">{entry.allowedOperations.map(op => <Button key={op} variant="outline" disabled={busy || !!review}
            onClick={() => choose(op, entry.allocationId, data.updatedAt, entry.id)}>{t("action." + op)}</Button>)}</div>
        </article>
      })}
      {review && <form aria-label={t("action." + review.operation)} onSubmit={submit} className="space-y-3 rounded-lg border border-[var(--dash-border-subtle)] p-4">
        <h3 className="font-medium">{t("action." + review.operation)}</h3>
        <p className="break-words">{identity(reviewed, review.allocationId)}</p>
        <p>{t("guidance." + review.operation)}</p>
        {reviewedCase && <p>{t("counts", { quantity: reviewedCase.quantity })}{reviewedCase.value != null && " · " + reviewedCase.value + " " + reviewedCase.currency}</p>}
        {review.operation === "INTAKE" && <div><Label htmlFor="damage-quantity">{t("affected")}</Label>
          <Input id="damage-quantity" inputMode="decimal" className={fieldClass} value={quantity} onChange={e => setQuantity(e.target.value)}
            readOnly={!!reviewed?.serialNumber || uncertain} disabled={busy} aria-invalid={!!quantity && invalid} aria-describedby={quantity && invalid ? "damage-invalid" : undefined} />
          {!!quantity && invalid && !uncertain && <p id="damage-invalid">{t("invalid")}</p>}</div>}
        <div><Label htmlFor="damage-reason">{t("reason")}</Label><Textarea id="damage-reason" className={fieldClass} value={reason} readOnly={uncertain} disabled={busy} maxLength={2000} onChange={e => setReason(e.target.value)} /></div>
        {needsPassword && <div className="space-y-2"><Label htmlFor="damage-password">{common("password")}</Label>
          <Input id="damage-password" type="password" autoComplete="current-password" value={password} disabled={busy} onChange={e => setPassword(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void verify() } }} />
          <Button type="button" variant="outline" disabled={busy || !password} onClick={verify}>{common("verify")}</Button></div>}
        {(stale || error) && <p role="alert">{stale ? t("stale") : error}</p>}
        <div className="flex flex-wrap gap-2"><Button type="submit" disabled={!canSubmit}>{uncertain ? t("retry") : t("action." + review.operation)}</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => {
            if (uncertain) { void Promise.allSettled([refreshTransfer(), refreshRelated()]); return }
            if (storageKey) { try { sessionStorage.removeItem(storageKey) } catch { /* This review has ended. */ } }
            setReview(null); setPassword(""); void Promise.allSettled([refreshTransfer(), refreshRelated()])
          }}>{stale || uncertain || error ? t("reload") : t("close")}</Button></div>
      </form>}
    </section>
  )
}
