"use client"

import { useRef, useState, type FormEvent } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import {
  approveSupplierBankChangeAction,
  loadSupplierBankWorkbenchAction,
  rejectSupplierBankChangeAction,
  requestSupplierBankChangeAction,
} from "@/actions/purchasing/ap-control.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import type { SupplierBankChangeListItem, SupplierBankWorkbench as BankSnapshot } from "@/services/purchasing/supplier-bank-workbench.contracts"

const panel = "min-w-0 space-y-3 rounded-lg border border-[var(--dash-border)] bg-[var(--dash-surface)] p-4 sm:p-6"
const action = "h-auto min-h-11 whitespace-normal"
const selectClass = "dashboard-control mt-1 min-h-11 w-full rounded-md border p-2"
const denied = (code?: string | null) => ["AUTH_REQUIRED", "FORBIDDEN", "NOT_FOUND", "TENANT_SCOPE_VIOLATION"].includes(code ?? "")

type MaskedDestination = Pick<SupplierBankChangeListItem, "bankName" | "accountNumberMasked" | "mobileMoneyProvider" | "mobileMoneyPhoneMasked">

function destinationLabel(value: MaskedDestination) {
  return [value.bankName, value.accountNumberMasked, value.mobileMoneyProvider, value.mobileMoneyPhoneMasked].filter(Boolean).join(" · ")
}

function field(form: FormData, name: string) {
  const value = form.get(name)
  return typeof value === "string" ? value.trim() || undefined : undefined
}

export function SupplierBankWorkbench({ initial, backHref, backLabel }: {
  initial: BankSnapshot
  backHref: string
  backLabel: string
}) {
  const t = useTranslations("supplierBank")
  const locale = useLocale()
  const [data, setData] = useState<BankSnapshot | null>(initial)
  const [channel, setChannel] = useState<"bank" | "mobile">("bank")
  const [review, setReview] = useState<SupplierBankChangeListItem | null>(null)
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [reviewError, setReviewError] = useState("")
  const [checkRequired, setCheckRequired] = useState(false)
  const inFlight = useRef(false)
  const historyHeading = useRef<HTMLHeadingElement>(null)
  const reviewTrigger = useRef<HTMLButtonElement | null>(null)

  const pending = data?.requests.some(row => row.status === "PENDING") ?? false
  const currentDestination = review?.bankAccountId ? data?.accounts.find(account => account.id === review.bankAccountId) : undefined
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })
  const date = (value: string | Date) => dates.format(new Date(value))
  const status = (value: string) => t(value === "PENDING" ? "pending" : value === "APPROVED" ? "approved" : value === "REJECTED" ? "rejected" : "closed")

  function start() {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    setError("")
    setReviewError("")
    setMessage("")
    return true
  }

  function finish() {
    inFlight.current = false
    setBusy(false)
  }

  function hidePrivate() {
    setData(null)
    setReview(null)
    setPassword("")
    setError(t("unavailable"))
  }

  async function refresh() {
    const result = await loadSupplierBankWorkbenchAction(initial.supplier.id)
    if (!result.success) {
      if (denied(result.code)) hidePrivate()
      else setError(t("loadFailed"))
      return
    }
    if (result.data.supplier.id !== initial.supplier.id || result.data.actorId !== initial.actorId) {
      hidePrivate()
      return
    }
    setData(result.data)
    setCheckRequired(false)
  }

  async function reload() {
    if (!start()) return
    try { await refresh() }
    catch { setError(t("loadFailed")) }
    finally { finish() }
  }

  function retainDecision(row: SupplierBankChangeListItem) {
    setData(previous => previous ? { ...previous, requests: [row, ...previous.requests.filter(item => item.id !== row.id)] } : null)
  }

  function uncertain() {
    setCheckRequired(true)
    setError(t("checkOutcome"))
  }

  async function submitRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!data?.canRequest || pending || checkRequired || !start()) return
    const element = event.currentTarget, form = new FormData(element)
    const file = form.get("supportingFile")
    const destination = channel === "bank"
      ? { bankName: field(form, "bankName"), accountNumber: field(form, "accountNumber") }
      : { mobileMoneyProvider: field(form, "mobileMoneyProvider"), mobileMoneyPhone: field(form, "mobileMoneyPhone") }
    const number = channel === "bank" ? field(form, "accountNumber") : field(form, "mobileMoneyPhone")
    if (!number) {
      const input = element.elements.namedItem(channel === "bank" ? "accountNumber" : "mobileMoneyPhone")
      if (input instanceof HTMLInputElement) {
        input.setCustomValidity(t("destinationRequired"))
        input.reportValidity()
      }
      finish()
      return
    }

    let documentHash: string | undefined
    if (file instanceof File && file.size) {
      if (file.size > 20 * 1024 * 1024) { setError(t("fileLarge")); finish(); return }
      try {
        const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer())
        documentHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
      } catch { setError(t("hashFailed")); finish(); return }
    }

    const input = {
      supplierId: data.supplier.id,
      bankAccountId: field(form, "bankAccountId"),
      accountName: field(form, "accountName"),
      documentHash,
      ...destination,
    }
    element.reset()
    setChannel("bank")
    let recorded = false
    try {
      const result = await requestSupplierBankChangeAction(input)
      if (!result.success) {
        if (denied(result.code)) hidePrivate()
        else if (result.code === "VALIDATION_ERROR") setError(t("invalid"))
        else uncertain()
        return
      }
      recorded = true
      retainDecision(result.data)
      setMessage(t("submitted"))
      await refresh()
    } catch {
      if (recorded) setError(t("loadFailed"))
      else uncertain()
    }
    finally { finish() }
  }

  async function decide(decision: "approve" | "reject") {
    if (!data?.canApprove || !review || review.status !== "PENDING" || review.requestedByCurrentActor || !password || !start()) return
    const verificationPassword = password
    setPassword("")
    let changed = false
    try {
      const assurance = await stepUpWithPasswordAction({ password: verificationPassword })
      if (!assurance.success) {
        if (denied(assurance.code)) hidePrivate()
        else setReviewError(t(assurance.code === "RATE_LIMITED" ? "passwordRateLimited" : "passwordFailed"))
        return
      }
      const input = { changeRequestId: review.id }
      const result = decision === "approve" ? await approveSupplierBankChangeAction(input) : await rejectSupplierBankChangeAction(input)
      if (!result.success) {
        if (denied(result.code)) hidePrivate()
        else if (result.code === "FRESH_AUTH_REQUIRED") setReviewError(t("passwordFailed"))
        else { setReview(null); uncertain() }
        return
      }
      if (result.data.id !== review.id) { setReview(null); uncertain(); return }
      changed = true
      retainDecision(result.data)
      setReview(null)
      setMessage(t(decision === "approve" ? "approvalSaved" : "rejectionSaved"))
      await refresh()
    } catch {
      setReview(null)
      if (changed) setError(t("loadFailed"))
      else uncertain()
    } finally { finish() }
  }

  return (
    <main className="space-y-5 text-[var(--dash-text)] [overflow-wrap:anywhere]" aria-busy={busy}>
      <header className="space-y-2">
        <Link prefetch={false} href={backHref} className="inline-flex min-h-11 items-center text-sm text-[var(--dash-brand)] underline">{backLabel}</Link>
        <h1 className="text-2xl font-semibold sm:text-3xl">{t("title")}</h1>
        {data && <p className="font-medium">{data.supplier.name}</p>}
      </header>
      {message && <p role="status" className={panel}>{message}</p>}
      {error && <p role="alert" className={panel}>{error}</p>}
      {data && <>
        <section className={panel} aria-labelledby="supplier-bank-active">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="supplier-bank-active" className="text-lg font-semibold">{t("approvedDestinations")}</h2>
            <Button variant="outline" className={`dashboard-button-secondary ${action}`} disabled={busy} onClick={() => void reload()}>{t("refresh")}</Button>
          </div>
          {pending && <p className="text-[var(--dash-warning)]">{t("paymentBlockedPending")}</p>}
          {data.accounts.length === 0 && <p>{t("noDestination")}</p>}
          {data.accounts.length > 0 && <ul className="space-y-2">
            {data.accounts.map(account => <li key={account.id} className="rounded-lg border border-[var(--dash-border)] p-3">
              <span>{destinationLabel(account) || t("maskedDestination")}</span>
              {account.isPrimary && <span className="ml-2 text-sm text-[var(--dash-text-soft)]">{t("primary")}</span>}
            </li>)}
          </ul>}
        </section>

        {data.canRequest && !pending && <section className={panel} aria-labelledby="supplier-bank-request">
          <h2 id="supplier-bank-request" className="text-lg font-semibold">{t("requestTitle")}</h2>
          <p className="text-sm text-[var(--dash-text-soft)]">{t("requestHelp")}</p>
          <form autoComplete="off" onSubmit={event => void submitRequest(event)}>
            <fieldset className="space-y-4" disabled={busy || checkRequired}>
              {data.accounts.length > 0 && <div><Label htmlFor="supplier-bank-replace">{t("changeTarget")}</Label>
                <select id="supplier-bank-replace" name="bankAccountId" className={selectClass}>
                  <option value="">{t("newDestination")}</option>
                  {data.accounts.map(account => <option key={account.id} value={account.id}>{destinationLabel(account) || t("maskedDestination")}</option>)}
                </select>
              </div>}
              <div><Label htmlFor="supplier-bank-channel">{t("channel")}</Label>
                <select id="supplier-bank-channel" className={selectClass} value={channel} onChange={event => setChannel(event.target.value === "mobile" ? "mobile" : "bank")}>
                  <option value="bank">{t("bankAccount")}</option><option value="mobile">{t("mobileMoney")}</option>
                </select>
              </div>
              <div className="grid gap-4 sm:grid-cols-2" key={channel}>
                {channel === "bank" ? <>
                  <div><Label htmlFor="supplier-bank-name">{t("bankName")}</Label><Input id="supplier-bank-name" name="bankName" maxLength={120} /></div>
                  <div><Label htmlFor="supplier-bank-number">{t("accountNumber")}</Label><Input id="supplier-bank-number" name="accountNumber" autoComplete="off" maxLength={80} required onInput={event => event.currentTarget.setCustomValidity("")} /></div>
                </> : <>
                  <div><Label htmlFor="supplier-bank-provider">{t("provider")}</Label><Input id="supplier-bank-provider" name="mobileMoneyProvider" maxLength={80} /></div>
                  <div><Label htmlFor="supplier-bank-phone">{t("phone")}</Label><Input id="supplier-bank-phone" name="mobileMoneyPhone" type="tel" autoComplete="off" maxLength={40} required onInput={event => event.currentTarget.setCustomValidity("")} /></div>
                </>}
              </div>
              <div><Label htmlFor="supplier-bank-account-holder">{t("accountName")}</Label><Input id="supplier-bank-account-holder" name="accountName" maxLength={160} /></div>
              <div><Label htmlFor="supplier-bank-evidence">{t("supportingFile")}</Label><Input id="supplier-bank-evidence" name="supportingFile" type="file" aria-describedby="supplier-bank-file-help" />
                <p id="supplier-bank-file-help" className="mt-1 text-sm text-[var(--dash-text-soft)]">{t("supportingFileHelp")}</p>
              </div>
              <Button type="submit" className={`dashboard-button-primary ${action}`}>{busy ? t("working") : t("submit")}</Button>
            </fieldset>
          </form>
        </section>}

        <section className={panel} aria-labelledby="supplier-bank-history">
          <h2 id="supplier-bank-history" className="text-lg font-semibold focus-visible:outline" ref={historyHeading} tabIndex={-1}>{t("history")}</h2>
          {data.requests.length === 0 ? <p>{t("noRequests")}</p> : <ul className="space-y-3">
            {data.requests.map(request => <li key={request.id} className="space-y-2 rounded-lg border border-[var(--dash-border)] p-3">
              <div className="flex flex-wrap justify-between gap-2"><p className="font-medium">{destinationLabel(request) || t("maskedDestination")}</p><span>{status(request.status)}</span></div>
              <p className="text-sm">{t("requestedAt", { at: date(request.requestedAt) })}</p>
              {request.decidedAt && <p className="text-sm">{t("decidedAt", { at: date(request.decidedAt) })}</p>}
              {request.status === "PENDING" && request.requestedByCurrentActor && <p className="text-sm text-[var(--dash-warning)]">{t("independent")}</p>}
              {request.status === "PENDING" && !request.requestedByCurrentActor && data.canApprove && <Button type="button" variant="outline" className={action} disabled={busy || checkRequired} onClick={event => {
                reviewTrigger.current = event.currentTarget
                setReviewError("")
                setReview(request)
              }}>{t("review")}</Button>}
            </li>)}
          </ul>}
        </section>
      </>}

      <Dialog open={!!review} onOpenChange={open => { if (!open && !busy) { setReview(null); setPassword(""); setReviewError("") } }}>
        <DialogContent closeLabel={t("close")} closeDisabled={busy} className="dashboard-landing-theme dark max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto p-4 text-[var(--dash-text)] [overflow-wrap:anywhere] sm:p-6 motion-reduce:animate-none" onEscapeKeyDown={event => { if (busy) event.preventDefault() }} onPointerDownOutside={event => { if (busy) event.preventDefault() }} onCloseAutoFocus={event => {
          event.preventDefault()
          const trigger = reviewTrigger.current
          if (trigger?.isConnected && !trigger.disabled) trigger.focus()
          else historyHeading.current?.focus()
        }}>
          <DialogHeader className="pr-8 text-left"><DialogTitle>{t("reviewTitle")}</DialogTitle><DialogDescription>{t("reviewHelp")}</DialogDescription></DialogHeader>
          {review && <>
            <p className="font-medium">{data?.supplier.name}</p>
            <dl className="space-y-1">
              {currentDestination && <div><dt className="text-sm text-[var(--dash-text-soft)]">{t("currentDestination")}</dt><dd>{destinationLabel(currentDestination) || t("maskedDestination")}</dd></div>}
              <div><dt className="text-sm text-[var(--dash-text-soft)]">{t("proposedDestination")}</dt><dd>{destinationLabel(review) || t("maskedDestination")}</dd></div>
            </dl>
            {review.bankAccountId && <p>{t("replacementHelp")}</p>}
            {review.supportingDocumentHash && <p className="text-sm"><span className="block">{t("fingerprint")}</span><code className="break-all">{review.supportingDocumentHash}</code></p>}
            <div><Label htmlFor="supplier-bank-password">{t("password")}</Label><Input id="supplier-bank-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} disabled={busy} /></div>
            {reviewError && <p role="alert">{reviewError}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="button" className={`dashboard-button-primary ${action}`} disabled={busy || !password} onClick={() => void decide("approve")}>{t("approve")}</Button>
              <Button type="button" variant="outline" className={action} disabled={busy || !password} onClick={() => void decide("reject")}>{t("reject")}</Button>
            </div>
          </>}
        </DialogContent>
      </Dialog>
    </main>
  )
}
