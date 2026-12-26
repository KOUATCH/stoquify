"use client"

import { useState, type FormEvent } from "react"
import {
  listCashDrawerCloseCandidatesAction, postCashDrawerCloseAction, reviewCashDrawerCloseAction,
} from "@/actions/accounting/cash-drawer-close.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import type { CashDrawerCloseReview, CashDrawerReviewCandidate } from "@/services/accounting/postings/cash-drawer-close-posting-contracts"

const copy = {
  en: {
    title: "Post a cash drawer variance", load: "Find closed shifts", noShifts: "No recent closed shifts with a variance.",
    select: "Closed shift", choose: "Select a shift", review: "Review variance", post: "Confirm and post",
    expected: "Expected cash", counted: "Counted cash", difference: "Difference", explanation: "Count explanation",
    debit: "Debit", credit: "Credit", shortage: "Cash shortage", overage: "Cash overage", amount: "Amount to post",
    posted: "Variance journal posted", balanced: "The count matches expected cash. No posting is required.",
    failure: "The variance could not be processed. Review the shift, posting configuration, and accounting period.",
    password: "Current password", verify: "Verify identity and post", verifyFailure: "Identity verification failed.",
  },
  fr: {
    title: "Comptabiliser un écart de caisse", load: "Rechercher les sessions clôturées", noShifts: "Aucune session clôturée récente avec un écart.",
    select: "Session clôturée", choose: "Choisir une session", review: "Examiner l’écart", post: "Confirmer et comptabiliser",
    expected: "Espèces attendues", counted: "Espèces comptées", difference: "Écart", explanation: "Justification du comptage",
    debit: "Débit", credit: "Crédit", shortage: "Manquant de caisse", overage: "Excédent de caisse", amount: "Montant à comptabiliser",
    posted: "Écriture d’écart comptabilisée", balanced: "Le comptage correspond aux espèces attendues. Aucune écriture n’est nécessaire.",
    failure: "Impossible de traiter l’écart. Vérifiez la session, la règle comptable et la période.",
    password: "Mot de passe actuel", verify: "Vérifier et comptabiliser", verifyFailure: "Échec de la vérification de l’identité.",
  },
} as const

export function CashDrawerClosePostingReview({ locale }: { locale: "en" | "fr" }) {
  const t = copy[locale]
  const [candidates, setCandidates] = useState<CashDrawerReviewCandidate[] | null>(null)
  const [sessionId, setSessionId] = useState("")
  const [review, setReview] = useState<CashDrawerCloseReview | null>(null)
  const [error, setError] = useState("")
  const [fresh, setFresh] = useState(false)
  const [pending, setPending] = useState(false)

  async function run(operation: () => Promise<void>) {
    setPending(true)
    setError("")
    try { await operation() }
    catch { setError(t.failure) }
    finally { setPending(false) }
  }

  async function confirmPosting() {
    if (review?.status !== "REVIEW") return
    const response = await postCashDrawerCloseAction({ sessionId, reviewDigest: review.reviewDigest })
    if (response.success) {
      setReview(response.data)
      setFresh(false)
    } else if (response.code === "FRESH_AUTH_REQUIRED") {
      setFresh(true)
    } else {
      setReview(null)
      setFresh(false)
      setError(locale === "en" ? response.error : t.failure)
    }
  }

  function verifyAndPost(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const password = String(new FormData(event.currentTarget).get("password") ?? "")
    event.currentTarget.reset()
    void run(async () => {
      if (!(await stepUpWithPasswordAction({ password })).success) { setError(t.verifyFailure); return }
      await confirmPosting()
    })
  }

  return (
    <details className="dashboard-glass-panel mx-4 my-4 rounded-lg p-4 sm:mx-6">
      <summary className="cursor-pointer font-semibold">{t.title}</summary>
      <div className="mt-4 space-y-4" aria-busy={pending}>
        {candidates === null ? <Button type="button" variant="outline" disabled={pending} onClick={() => void run(async () => {
          const result = await listCashDrawerCloseCandidatesAction()
          if (result.success) setCandidates(result.data)
          else setError(locale === "en" ? result.error : t.failure)
        })}>{t.load}</Button> : candidates.length ? (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex min-w-0 flex-col gap-1">
              <span>{t.select}</span>
              <select value={sessionId} disabled={pending} className="dashboard-control min-h-10 max-w-full rounded-md px-3"
                onChange={event => { setSessionId(event.target.value); setReview(null); setFresh(false); setError("") }}>
                <option value="">{t.choose}</option>
                {candidates.map(shift => <option key={shift.sessionId} value={shift.sessionId}>
                  {shift.sessionNumber} · {new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(shift.closedAt))}
                </option>)}
              </select>
            </label>
            <Button type="button" variant="outline" disabled={pending || !sessionId} onClick={() => void run(async () => {
              setReview(null)
              setFresh(false)
              const result = await reviewCashDrawerCloseAction({ sessionId })
              if (result.success) setReview(result.data)
              else setError(locale === "en" ? result.error : t.failure)
            })}>{t.review}</Button>
          </div>
        ) : <p role="status">{t.noShifts}</p>}
        {error && <p role="alert" className="text-[var(--dash-danger)]">{error}</p>}
        {review && (
          <div className="max-w-xl space-y-3 border-t border-[var(--dash-border-subtle)] pt-3">
            <dl className="grid gap-2 text-sm sm:grid-cols-3">
              <div><dt>{t.expected}</dt><dd>{review.expected} {review.currency}</dd></div>
              <div><dt>{t.counted}</dt><dd>{review.counted} {review.currency}</dd></div>
              <div><dt>{t.difference}</dt><dd>{review.variance} {review.currency}</dd></div>
            </dl>
            {review.status === "POSTED" && <p role="status">{t.posted} · {review.entryNumber}</p>}
            {review.status === "NOT_REQUIRED" && <p role="status">{t.balanced}</p>}
            {review.status === "REVIEW" && (
              <>
                <p className="font-semibold">{review.direction === "SHORTAGE" ? t.shortage : t.overage}</p>
                <dl className="grid gap-2 text-sm">
                  <div><dt>{t.amount}</dt><dd>{review.amount} {review.currency}</dd></div>
                  <div><dt>{t.debit}</dt><dd>{review.debitAccount}</dd></div>
                  <div><dt>{t.credit}</dt><dd>{review.creditAccount}</dd></div>
                  <div><dt>{t.explanation}</dt><dd className="break-words">{review.explanation}</dd></div>
                </dl>
                {fresh ? <form onSubmit={verifyAndPost} className="flex flex-wrap items-end gap-3">
                  <label className="flex flex-col gap-1">
                    <span>{t.password}</span>
                    <input className="dashboard-control min-h-10 rounded-md px-3" name="password" type="password"
                      autoComplete="current-password" required disabled={pending} />
                  </label>
                  <Button type="submit" disabled={pending}>{t.verify}</Button>
                </form> : <Button type="button" disabled={pending} onClick={() => void run(confirmPosting)}>{t.post}</Button>}
              </>
            )}
          </div>
        )}
      </div>
    </details>
  )
}
