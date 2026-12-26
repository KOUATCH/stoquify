"use client"

import { useState } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import { ArrowLeft, ArrowRight, CheckCircle2, RefreshCw, Truck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { localizePath, pickLocale } from "@/i18n/routing"
import { useTransferCommand, useTransferWorkflow } from "@/hooks/useTransferLifecycle"
import { requiresTransferCustody, type TransferDetail, type TransferOperation } from "@/types/transferLifecycle"
import { TrackingBalances, TrackingReceiptFields, TrackingSubmissionFields, receiptSelection, submissionLines, type TrackingDrafts } from "./TransferTrackingFields"
import { TransferDamagePanel } from "./TransferDamagePanel"
import { TransferShortagePanel } from "./TransferShortagePanel"
import { TransferCustodyPanel } from "./TransferCustodyPanel"

const stages = ["DRAFT", "SUBMITTED", "APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED", "COMPLETED"] as const

export function TransferWorkflowPage({ organizationId, transferId }: { organizationId: string; transferId: string }) {
  const query = useTransferWorkflow(organizationId, transferId)
  const locale = pickLocale(useLocale())
  const t = useTranslations("inventoryTransferLifecycle")
  return (
    <div className="dashboard-landing-theme min-h-screen text-[var(--dash-text)]">
      <div className="dashboard-landing-content mx-auto flex w-full min-w-0 max-w-[88rem] flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
        <nav><Button asChild variant="outline" className="dashboard-button-secondary"><Link href={localizePath("/dashboard/inventory/transfers", locale)}><ArrowLeft className="mr-2 h-4 w-4" />{t("back")}</Link></Button></nav>
        {query.isLoading ? <p role="status">{t("loading")}</p> : query.isError ? (
          <Card className="rounded-lg border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] text-[var(--dash-text)]"><CardContent className="space-y-3 pt-6"><p role="alert">{query.error.message}</p><Button onClick={() => query.refetch()}>{t("retry")}</Button></CardContent></Card>
        ) : query.data ? <TransferWorkflow key={transferId} data={query.data} organizationId={organizationId} refresh={() => query.refetch()} /> : <p>{t("unavailable")}</p>}
      </div>
    </div>
  )
}

function TransferWorkflow({ data, organizationId, refresh }: { data: TransferDetail; organizationId: string; refresh: () => Promise<unknown> }) {
  const { transfer, allowedOperations, history, blockingIssue } = data
  const t = useTranslations("inventoryTransferLifecycle")
  const locale = useLocale()
  const mutation = useTransferCommand()
  const [operation, setOperation] = useState<TransferOperation | null>(null)
  const [minimumRevision, setMinimumRevision] = useState(0)
  const awaitingCustody = new Date(transfer.updatedAt).getTime() < minimumRevision
  const [notes, setNotes] = useState("")
  const [operationRevision, setOperationRevision] = useState("")
  const [quantities, setQuantities] = useState<Record<string, string>>({})
  const [drafts, setDrafts] = useState<TrackingDrafts>({})
  const [receiptAllocations, setReceiptAllocations] = useState<Record<string, string>>({})
  const [locationConfirmed, setLocationConfirmed] = useState(false)
  const [success, setSuccess] = useState(false)
  const received = transfer.lines.reduce((sum, line) => sum + (line.receivedQuantity ?? 0), 0)
  const shipped = transfer.lines.reduce((sum, line) => sum + (line.shippedQuantity ?? 0), 0)
  const quantityFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 })
  const date = (value: string | Date) => new Date(value).toLocaleString(locale)
  const trackedLines = transfer.lines.filter(line => requiresTransferCustody(line.item) || data.retainedCustodyLineIds?.includes(line.id))
  const trackedIds = new Set(trackedLines.map(line => line.id))
  const tracking = data.tracking ?? []
  const disposedByLine = new Map<string, number>()
  for (const allocation of tracking) {
    if (allocation.disposedQuantity) disposedByLine.set(allocation.lineId, (disposedByLine.get(allocation.lineId) ?? 0) + allocation.disposedQuantity)
  }
  const quarantined = tracking.reduce((sum, row) => sum + (row.quarantinedQuantity ?? 0), 0)
  const damagedLoss = tracking.reduce((sum, row) => sum + (row.damageWrittenOffQuantity ?? 0), 0)
  const hasDamage = quarantined > 0 || damagedLoss > 0
  const disposed = Array.from(disposedByLine.values()).reduce((sum, quantity) => sum + quantity, 0)
  const selectionEnabled = data.trackedDispatchEnabled && trackedLines.length > 0 && trackedLines.every(line => requiresTransferCustody(line.item))
  const latestSubmission = [...history].reverse().find(entry => entry.operation === "SUBMIT")
  const hasSelection = selectionEnabled && trackedLines.every(line => latestSubmission?.lines.some(selected => selected.lineId === line.id && selected.allocations?.length))
  const preDispatchHold = trackedLines.length > 0 && ["DRAFT", "SUBMITTED", "APPROVED"].includes(transfer.status)
    && !(selectionEnabled && (transfer.status === "DRAFT" || hasSelection))
  const selections = operation === "SUBMIT" && selectionEnabled ? submissionLines(trackedLines, drafts) : []
  const trackedReceipt = receiptSelection(tracking, receiptAllocations)
  const reviewCustody = ["IN_TRANSIT", "PARTIALLY_RECEIVED", "COMPLETED"].includes(transfer.status)
  const receivableLines = transfer.lines.filter(line => !trackedIds.has(line.id) && !tracking.some(row => row.lineId === line.id)
    && (line.shippedQuantity ?? 0) > (line.receivedQuantity ?? 0))
  const receiptLines = receivableLines.flatMap(line => Number(quantities[line.id]) > 0 ? [{ lineId: line.id, quantity: Number(quantities[line.id]) }] : [])
  const combinedReceipt = [...receiptLines, ...(trackedReceipt ?? [])]
  const invalidReceipt = receivableLines.some(line => {
    const raw = quantities[line.id] ?? ""
    const value = Number(raw)
    return raw !== "" && (!Number.isFinite(value) || value < 0 || value > (line.shippedQuantity ?? 0) - (line.receivedQuantity ?? 0) || !/^\d+(\.\d{1,3})?$/.test(raw))
  })
  const returning = operation === "RETURN_TO_DRAFT"
  const needsReason = operation === "CANCEL" || operation === "REJECT" || returning
  const needsLocation = operation === "RECEIVE" || operation === "DISPATCH"
  const disabled = awaitingCustody || mutation.isPending || !operation || !allowedOperations.includes(operation)
    || ((needsLocation || returning) && !locationConfirmed)
    || (needsReason && !notes.trim())
    || (operation === "SUBMIT" && !selections)
    || (operation === "RECEIVE" && (!combinedReceipt.length || invalidReceipt || !trackedReceipt))

  async function refreshCustody(updatedAt?: string) {
    if (updatedAt) {
      setMinimumRevision(previous => Math.max(previous, Date.parse(updatedAt)))
      setOperation(null)
    }
    await refresh()
  }
  function choose(next: TransferOperation) {
    if (awaitingCustody) return
    setDrafts({}); setReceiptAllocations({});
    setOperation(next); setOperationRevision(new Date(transfer.updatedAt).toISOString()); setNotes(""); setQuantities({}); setLocationConfirmed(false); setSuccess(false); mutation.reset()
  }
  function refreshReview() {
    setOperation(null); setLocationConfirmed(false); mutation.reset(); refresh()
  }
  async function execute() {
    if (disabled || !operation) return
    try {
      await mutation.mutateAsync({
        organizationId, transferId: transfer.id, operation,
        expectedUpdatedAt: operationRevision,
        ...(returning ? { confirmNoMovement: locationConfirmed } : {}),
        ...(needsLocation ? { locationId: operation === "RECEIVE" ? transfer.toLocationId : transfer.fromLocationId } : {}),
        ...(operation === "SUBMIT" && selections?.length ? { lines: selections } : {}),
        ...(operation === "RECEIVE" ? { lines: combinedReceipt } : {}),
        notes: notes.trim() || undefined,
      })
      setOperation(null); setQuantities({}); setNotes(""); setSuccess(true)
    } catch { /* Keep the entered receipt and its retry key after a failed request. */ }
  }
  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div><p className="text-sm text-[var(--dash-text-muted)]">{t("title")}</p><h1 className="mt-1 text-3xl font-semibold">{transfer.transferNumber}</h1>
          <p className="mt-3 flex flex-wrap items-center gap-2 text-[var(--dash-text-muted)]">{transfer.fromLocation.name}<ArrowRight className="h-4 w-4" />{transfer.toLocation.name}</p></div>
        <div className="flex items-center gap-3"><Badge variant="outline" className={blockingIssue ? "border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]" : transfer.status === "COMPLETED" ? "border-[var(--dash-success)] bg-[var(--dash-success-soft)] text-[var(--dash-success)]" : transfer.status === "CANCELLED" ? "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]" : ["IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(transfer.status) ? "border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]" : "border-[var(--dash-info)] bg-[var(--dash-info-soft)] text-[var(--dash-info)]"}>{blockingIssue ? t("needsCorrection") : t(`status.${transfer.status}`)}</Badge>
          <Button variant="outline" disabled={mutation.isPending} onClick={refreshReview} aria-label={t("refresh")}><RefreshCw className="h-4 w-4" /></Button></div>
      </header>
      {success && <p role="status" className="rounded-xl bg-[var(--dash-success-soft)] p-4 text-[var(--dash-success)]">{t("saved")}</p>}
      <ol aria-label={t("progress")} className="grid grid-cols-2 gap-2 md:grid-cols-6">
        {stages.map((stage, index) => <li key={stage} aria-current={transfer.status === stage ? "step" : undefined}
          className={`rounded-xl border p-3 text-sm ${index <= stages.indexOf(transfer.status as typeof stages[number]) ? "border-[var(--dash-brand)] bg-[var(--dash-brand-soft)] text-[var(--dash-brand-strong)]" : "border-[var(--dash-border-subtle)] text-[var(--dash-text-muted)]"}`}>
          <span className="mb-1 block text-xs">{index + 1}</span>{blockingIssue && stage === transfer.status ? t("needsCorrection") : t(`status.${stage}`)}
        </li>)}
      </ol>
      <Card className="rounded-lg border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] text-[var(--dash-text)]"><CardHeader><CardTitle>{t("nextStep")}</CardTitle></CardHeader><CardContent className="space-y-4">
        <p className="text-[var(--dash-text-muted)]">{blockingIssue ? t("issue." + blockingIssue) : preDispatchHold ? t("custody.hold", { items: trackedLines.map(line => line.item.sku).join(", ") }) : reviewCustody && !tracking.length && trackedLines.length > 0 && transfer.status !== "COMPLETED" ? t("custody.trackedReceipt") : transfer.status === "COMPLETED" && hasDamage ? t("damage.complete") : transfer.status === "COMPLETED" && disposed > 0 ? t("shortage.closedWithLoss") : t("guidance." + transfer.status)}</p>
        {blockingIssue && <p role="alert" className="rounded-lg bg-[var(--dash-warning-soft)] p-3 text-sm text-[var(--dash-warning)]">{t(allowedOperations.includes("RETURN_TO_DRAFT") ? "correctionAvailable" : "reconciliationRequired")}</p>}
        {transfer.status === "SUBMITTED" && !allowedOperations.includes("APPROVE") && <p className="text-sm text-[var(--dash-warning)]">{t("independentApproval")}</p>}
        <div className="flex flex-wrap gap-2">{allowedOperations.map(action => <Button key={action} disabled={mutation.isPending || awaitingCustody} onClick={() => choose(action)}
          variant={action === "CANCEL" || action === "REJECT" ? "outline" : "default"} className={action === "CANCEL" || action === "REJECT" ? "dashboard-button-secondary" : "dashboard-button-primary"}>{t(`operation.${action}`)}</Button>)}</div>
        {operation && <section aria-label={t(`operation.${operation}`)} className="space-y-4 rounded-xl border border-[var(--dash-border-subtle)] p-4">
          <h2 className="font-semibold">{t(`operation.${operation}`)}</h2>
          <p className="text-sm text-[var(--dash-text-muted)]">{t(`confirm.${operation}`)}</p>
          {operation === "SUBMIT" && selectionEnabled && <TrackingSubmissionFields lines={trackedLines} drafts={drafts} change={setDrafts} />}
          {operation === "RECEIVE" && <div className="space-y-3">
            <TrackingReceiptFields lines={transfer.lines} rows={tracking} quantities={receiptAllocations} change={setReceiptAllocations} />
            {receivableLines.map(line => (
              <div key={line.id} className="grid items-center gap-2 border-b border-[var(--dash-border-subtle)] pb-3 sm:grid-cols-[1fr_10rem]">
                <Label htmlFor={`receive-${line.id}`}><span className="block">{line.item.name} · {line.item.sku}</span><span className="mt-1 block font-normal text-[var(--dash-text-muted)]">{t("outstanding")}: {quantityFormat.format((line.shippedQuantity ?? 0) - (line.receivedQuantity ?? 0))}</span></Label>
                <Input id={`receive-${line.id}`} aria-label={t("receiveQuantity", { item: line.item.name })} className="dashboard-control" type="number" inputMode="decimal" min="0" step="0.001"
                  max={(line.shippedQuantity ?? 0) - (line.receivedQuantity ?? 0)} value={quantities[line.id] ?? ""} disabled={mutation.isPending}
                  onChange={event => setQuantities(current => ({ ...current, [line.id]: event.target.value }))} />
              </div>
            ))}
            {(invalidReceipt || !trackedReceipt) && <p role="alert" className="text-[var(--dash-danger)]">{t("invalidQuantity")}</p>}
          </div>}
          {(needsLocation || returning) && <label className="flex items-start gap-3 text-sm"><input type="checkbox" checked={locationConfirmed} disabled={mutation.isPending} onChange={event => setLocationConfirmed(event.target.checked)} className="mt-1 h-4 w-4" />
            {t(returning ? "confirmNoMovement" : operation === "RECEIVE" ? "confirmDestination" : "confirmSource", { location: operation === "RECEIVE" ? transfer.toLocation.name : transfer.fromLocation.name })}</label>}
          {(operation === "APPROVE" || operation === "DISPATCH") && hasSelection && <div className="space-y-2"><h3 className="font-medium">{t("tracking.selected")}</h3>
            {latestSubmission?.lines.map(line => <div key={line.lineId}><p>{transfer.lines.find(item => item.id === line.lineId)?.item.name} · {quantityFormat.format(line.quantity)}</p>
              {line.allocations?.map((a, i) => <p key={i} className="text-sm">{[a.serialNumbers?.join(", "), a.batchNumber, a.expiryDate, quantityFormat.format(a.quantity)].filter(Boolean).join(" · ")}</p>)}</div>)}
          </div>}
          <div className="space-y-2"><Label htmlFor="transfer-operation-notes">{t(needsReason ? "reason" : "notes")}</Label><Textarea id="transfer-operation-notes" className="dashboard-control" value={notes} maxLength={2000} disabled={mutation.isPending} onChange={event => setNotes(event.target.value)} /></div>
          {mutation.isError && <div role="alert" className="space-y-2 text-[var(--dash-danger)]"><p>{mutation.error.message}</p><Button variant="outline" onClick={refreshReview}>{t("refresh")}</Button></div>}
          <div className="flex flex-wrap gap-2"><Button className="dashboard-button-primary" disabled={disabled} onClick={execute}>{mutation.isPending ? t("saving") : t(`operation.${operation}`)}</Button>
            <Button variant="outline" disabled={mutation.isPending} onClick={() => setOperation(null)}>{t("closeAction")}</Button></div>
        </section>}
      </CardContent></Card>
      <TrackingBalances lines={transfer.lines} rows={tracking} source={transfer.fromLocation.name} destination={transfer.toLocation.name} />
      {tracking.length > 0 && <TransferDamagePanel organizationId={organizationId} transferId={transfer.id} destination={transfer.toLocation.name} lines={transfer.lines} rows={tracking} refreshTransfer={refreshCustody} />}
      {tracking.length > 0 && <TransferShortagePanel organizationId={organizationId} transferId={transfer.id} rows={tracking} refreshTransfer={refreshCustody} />}
      {reviewCustody && !tracking.length && <TransferCustodyPanel organizationId={organizationId} transferId={transfer.id} locationId={transfer.toLocationId} destination={transfer.toLocation.name} completed={transfer.status === "COMPLETED"} />}
      <Card className="rounded-lg border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] text-[var(--dash-text)]"><CardHeader><CardTitle className="flex items-center gap-2"><Truck className="h-5 w-5" />{t("items")}</CardTitle>
        <p className="text-sm text-[var(--dash-text-muted)]">{hasDamage ? t("damage.summary", { shipped, received, quarantined, damagedLoss, transitLoss: disposed }) : disposed > 0 ? t("shortage.settledSummary", { received: quantityFormat.format(received), disposed: quantityFormat.format(disposed), shipped: quantityFormat.format(shipped) }) : t(blockingIssue ? "recordedSummary" : "receivedSummary", { received: quantityFormat.format(received), shipped: quantityFormat.format(shipped) })}</p></CardHeader>
        <CardContent><div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b border-[var(--dash-border-subtle)]">
          {[t("item"), t("requested"), t("shipped"), t(hasDamage ? "damage.physical" : "received"), ...(disposed > 0 ? [t("shortage.writtenOff")] : []), t("outstanding")].map(label => <th key={label} className="p-3 font-medium">{label}</th>)}
        </tr></thead><tbody>{transfer.lines.map(line => <tr key={line.id} className="border-b border-[var(--dash-border-subtle)]">
          <td className="p-3"><span className="block font-medium">{line.item.name}</span><span className="text-[var(--dash-text-muted)]">{line.item.sku}</span></td>
          {[line.requestedQuantity, line.shippedQuantity ?? 0, line.receivedQuantity ?? 0, ...(disposed > 0 ? [disposedByLine.get(line.id) ?? 0] : []), (line.shippedQuantity ?? 0) - (line.receivedQuantity ?? 0) - (disposedByLine.get(line.id) ?? 0)].map((value, index) => <td key={index} className="p-3 tabular-nums">{quantityFormat.format(value)}</td>)}
        </tr>)}</tbody></table></div>{transfer.notes && <p className="mt-4 whitespace-pre-wrap text-sm text-[var(--dash-text-muted)]">{transfer.notes}</p>}</CardContent>
      </Card>
      <Card className="rounded-lg border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] text-[var(--dash-text)]"><CardHeader><CardTitle>{t("history")}</CardTitle></CardHeader><CardContent>
        <ol className="space-y-4"><li className="border-l-2 border-[var(--dash-border-subtle)] pl-4"><p className="font-medium">{t("created")}</p><p className="text-sm text-[var(--dash-text-muted)]">{date(transfer.createdAt)} · {transfer.createdBy?.name}</p></li>
          {history.map(entry => <li key={entry.id} className="border-l-2 border-[var(--dash-brand)] pl-4">
            <p className="flex items-center gap-2 font-medium"><CheckCircle2 className="h-4 w-4" />{t.has(`event.${entry.operation}`) ? t(`event.${entry.operation}`) : entry.operation}</p>
            <p className="text-sm text-[var(--dash-text-muted)]">{date(entry.occurredAt)} · {entry.actor} · {entry.locationId === transfer.toLocationId ? transfer.toLocation.name : transfer.fromLocation.name}</p>
            {entry.lines.map(line => <p key={line.lineId} className="text-sm">{transfer.lines.find(item => item.id === line.lineId)?.item.name}: {quantityFormat.format(line.quantity)}</p>)}
            {entry.lines.flatMap(line => (line.allocations ?? []).map((a, i) => <p key={line.lineId + "-" + i} className="text-sm">{[a.serialNumbers?.join(", "), a.batchNumber, a.expiryDate, quantityFormat.format(a.quantity)].filter(Boolean).join(" · ")}</p>))}
            {entry.notes && <p className="mt-1 whitespace-pre-wrap text-sm">{entry.notes}</p>}
          </li>)}
        </ol>
      </CardContent></Card>
    </>
  )
}
