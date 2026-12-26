"use client"

import { useRef, useState } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { localizePath, pickLocale } from "@/i18n/routing"
import { TransferKeys } from "@/hooks/useTransferQueries"
import {
  completeVerifiedTransferReceipt, getTransferCustodyReview,
  listTransferCustodyReviews, recordTransferCustodyFinding, requestTransferCustodyReview,
} from "@/actions/inventory/transferCustodyActions"
import type { TransferCustodyReview } from "@/types/transferCustody"

type ReviewProps = { organizationId: string; transferId: string; locationId: string; destination: string; completed: boolean }
const cardStyle = "rounded-lg border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] text-[var(--dash-text)]"

export function TransferCustodyPanel(props: ReviewProps) {
  const t = useTranslations("inventoryTransferLifecycle.custody")
  const { organizationId, transferId } = props
  const query = useQuery({
    queryKey: [...TransferKeys.detail(transferId, organizationId), "custody"],
    queryFn: async () => {
      const result = await getTransferCustodyReview({ organizationId, transferId })
      if (!result.success) throw new Error(result.error?.userMessage || t("unavailable"))
      return result.data ?? null
    },
    retry: false,
  })
  if (query.isLoading) return <p role="status">{t("loading")}</p>
  if (query.isError) return <div role="alert" className="space-y-2"><p>{query.error.message}</p><Button variant="outline" onClick={() => query.refetch()}>{t("retry")}</Button></div>
  if (!query.data) return null
  return <ReviewForm {...props} review={query.data} refresh={() => query.refetch()} />
}

function ReviewForm({ organizationId, transferId, locationId, destination, completed, review, refresh }: ReviewProps & {
  review: TransferCustodyReview; refresh: () => void
}) {
  const t = useTranslations("inventoryTransferLifecycle.custody")
  const locale = useLocale()
  const cache = useQueryClient()
  const [notes, setNotes] = useState("")
  const [confirmed, setConfirmed] = useState(false)
  const [reviewedRevision, setReviewedRevision] = useState<string | null>(null)
  const request = useRef<{ signature: string; id: string } | null>(null)
  const stale = reviewedRevision !== null && reviewedRevision !== review.revision
  const mutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const action = review.canComplete ? "complete" : review.canRecordFinding ? "finding" : "request"
      const command = { organizationId, transferId, notes: notes.trim(), expectedRevision: reviewedRevision ?? review.revision }
      const signature = JSON.stringify([action, command, locationId])
      if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() }
      const requestId = request.current.id
      const result = action === "complete"
        ? await completeVerifiedTransferReceipt({ ...command, requestId, locationId })
        : action === "finding" ? await recordTransferCustodyFinding({ ...command, requestId, locationId })
        : await requestTransferCustodyReview({ ...command, requestId })
      if (!result.success || !result.data) throw new Error(result.error?.userMessage || t("unavailable"))
      return result.data
    },
    onSuccess: async result => {
      request.current = null
      setNotes("")
      setConfirmed(false)
      setReviewedRevision(null)
      cache.setQueryData([...TransferKeys.detail(transferId, organizationId), "custody"], result)
      await Promise.all([
        cache.invalidateQueries({ queryKey: TransferKeys.all }),
        cache.invalidateQueries({ queryKey: ["inventory"] }),
      ])
    },
  })
  const requiresConfirmation = review.canComplete || review.canRecordFinding
  const editable = review.canRequest || requiresConfirmation
  const guidance = review.state === "RESOLVED" ? "resolvedHelp"
    : completed ? "completedHelp" : review.verifiable ? "verifiedHelp" : "ambiguousHelp"
  function refreshEvidence() {
    setReviewedRevision(null)
    setConfirmed(false)
    setNotes("")
    mutation.reset()
    refresh()
  }
  return <section aria-label={t("title")}>
    <Card className={cardStyle}>
      <CardHeader><CardTitle>{t("title")}</CardTitle><p role="status">{t(`state.${review.state}`)}</p></CardHeader>
      <CardContent className="space-y-4">
        <p>{t(guidance)}</p>
        <dl className="grid gap-2 sm:grid-cols-2">
          <div><dt className="text-sm text-[var(--dash-text-muted)]">{t("owner")}</dt><dd>{review.owner || t("ownerFallback")}</dd></div>
          {review.requester && <div><dt className="text-sm text-[var(--dash-text-muted)]">{t("requester")}</dt><dd>{review.requester}</dd></div>}
        </dl>
        <ul className="space-y-2">{review.lines.map(line => <li key={line.lineId} className="rounded-md border border-[var(--dash-border-subtle)] p-3">
          <strong>{line.sku}</strong> · {t("remaining", { quantity: new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(Number(line.outstanding)) })}
          {line.batchNumber && <p>{t("lot", { lot: line.batchNumber })}</p>}
          {line.expiryDate && <p>{t("expiry", { date: line.expiryDate.slice(0, 10) })}</p>}
          {line.serialNumbers.length > 0 && <p className="break-words">{t("serials", { serials: line.serialNumbers.join(", ") })}</p>}
        </li>)}</ul>
        {review.movementIds.length > 0 && <details><summary className="cursor-pointer">{t("movements")}</summary>
          <ul>{review.movementIds.map(id => <li key={id} className="break-all font-mono text-xs">{id}</li>)}</ul></details>}
        {review.notes && <div><p className="text-sm text-[var(--dash-text-muted)]">{t("recordedNotes")}</p><p className="whitespace-pre-wrap break-words">{review.notes}</p></div>}
        {review.finding && <div><p className="text-sm text-[var(--dash-text-muted)]">{t("finding")}{review.reviewer ? " · " + review.reviewer : ""}</p><p className="whitespace-pre-wrap break-words">{review.finding}</p></div>}
        {editable && <div className="space-y-3">
          <Label htmlFor="transfer-custody-notes">{t("notes")}</Label>
          <Textarea id="transfer-custody-notes" value={notes} maxLength={2000} disabled={mutation.isPending}
            onChange={event => { setReviewedRevision(current => current ?? review.revision); setNotes(event.target.value) }} />
          {requiresConfirmation && <label className="flex items-start gap-2" htmlFor="transfer-custody-confirm">
            <input id="transfer-custody-confirm" type="checkbox" className="mt-1 h-4 w-4" checked={confirmed} disabled={mutation.isPending}
              onChange={event => { setReviewedRevision(current => current ?? review.revision); setConfirmed(event.target.checked) }} />
            {t("confirm", { destination })}
          </label>}
          {stale && <p role="alert">{t("stale")}</p>}
          <Button className="dashboard-button-primary" disabled={!notes.trim() || stale || mutation.isPending || (requiresConfirmation && !confirmed)} onClick={() => mutation.mutate()}>
            {mutation.isPending ? t("saving") : t(review.canComplete ? "complete" : review.canRecordFinding ? "recordFinding" : "request")}
          </Button>
        </div>}
        {mutation.isError && <p role="alert">{mutation.error.message}</p>}
        {(stale || mutation.isError) && <Button variant="outline" onClick={refreshEvidence}>{t("retry")}</Button>}
      </CardContent>
    </Card>
  </section>
}

export function TransferCustodyQueue({ organizationId }: { organizationId: string }) {
  const t = useTranslations("inventoryTransferLifecycle.custody")
  const lifecycle = useTranslations("inventoryTransferLifecycle")
  const locale = pickLocale(useLocale())
  const [pages, setPages] = useState<string[]>([])
  const cursor = pages.at(-1)
  const query = useQuery({
    queryKey: [...TransferKeys.lists(), organizationId, "custody", cursor ?? null],
    queryFn: async () => {
      const result = await listTransferCustodyReviews({ organizationId, ...(cursor ? { after: cursor } : {}) })
      if (!result.success || !result.data) throw new Error(result.error?.userMessage || t("unavailable"))
      return result.data
    },
    retry: false,
  })
  if (query.isLoading) return <p role="status">{t("loading")}</p>
  if (query.isError) return <div role="alert" className="space-y-2"><p>{query.error.message}</p><Button variant="outline" onClick={() => query.refetch()}>{t("retry")}</Button></div>
  const page = query.data
  if (!page) return null
  return <section aria-label={t("queue")}>
    <Card className={cardStyle}><CardHeader><CardTitle>{t("queue")}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {page.rows.length === 0 && <p>{t(cursor || page.nextCursor ? "emptyPage" : "empty")}</p>}
        <ul className="divide-y divide-[var(--dash-border-subtle)]">{page.rows.map(row => <li key={row.transferId} className="py-3">
          <Link className="font-semibold underline" href={localizePath(`/dashboard/inventory/transfers/${row.transferId}`, locale)}>{row.transferNumber}</Link>
          <p>{lifecycle(`status.${row.status}`)} · {t(`state.${row.state}`)}</p>
          <p className="text-sm">{t("owner")} · {row.owner || t("ownerFallback")}</p>
        </li>)}</ul>
        {(cursor || page.nextCursor) && <nav className="flex gap-2" aria-label={t("queue")}>
          <Button variant="outline" disabled={!cursor} onClick={() => setPages(current => current.slice(0, -1))}>{lifecycle("previous")}</Button>
          <Button variant="outline" disabled={!page.nextCursor} onClick={() => { if (page.nextCursor) setPages([...pages, page.nextCursor]) }}>{lifecycle("next")}</Button>
        </nav>}
      </CardContent></Card>
  </section>
}
