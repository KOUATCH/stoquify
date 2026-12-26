"use client"
import { ReceiptLedgerRecoveryDialog } from "./ReceiptLedgerRecoveryDialog"
import { PurchaseReturnDialog } from "./PurchaseReturnDialog"
import { PostedReceiptCorrectionDialog } from "./PostedReceiptCorrectionDialog"
import { MixedReceiptLineFields, emptyMixedReceiptEntry, getMixedReceiptAllocations, mixedReceiptEntriesSchema, restoreMixedReceiptEntries, type MixedReceiptDisposition, type MixedReceiptEntries, type MixedReceiptEntry } from "./MixedReceiptLineFields"

import { useCallback, useEffect, useRef, useState } from "react"
import { z } from "zod"
import { useLocale, useTranslations } from "next-intl"
import Link from "next/link"
import { PurchaseOrderJourney, type PurchaseOrderJourneyAccess } from "./PurchaseOrderJourney"
import { AlertTriangle, CheckCircle2, Clock, RefreshCw } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { loadPurchaseReceiving, reviewPurchaseReceiving, submitPurchaseReceiving } from "@/actions/purchaseOrderWorkflow/purchase-receiving.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { prepareReceiptInvoiceHref } from "@/lib/purchasing/purchase-handoffs"
import { purchaseReceivingCommandSchema, purchaseReceivingDecisionSchema, purchaseReceivingDraftSchema, type PurchaseReceiptHistoryRow, type PurchaseReceivingCommand, type PurchaseReceivingDecision, type PurchaseReceivingDraft, type PurchaseReceivingPreview, type PurchaseReceivingWorkbench as Workbench } from "@/services/purchase-order/purchase-receiving-contracts"
import { SUPPLIER_DELIVERY_REFERENCE_MAX_LENGTH } from "@/services/purchase-order/supplier-delivery-reference"

export const purchaseReceivingStorageKey = (organizationId: string, actorId: string, orderId: string) => `stoquify:purchase-receiving:${JSON.stringify([organizationId, actorId, orderId])}`
type Entry = { quantity: string; batch: string; expiry: string; serials: string }
const retainedLimit = 2_000_000
const localFormSchema = z.object({ entries: z.record(z.object({ quantity: z.string().max(40), batch: z.string().max(191), expiry: z.string().max(10), serials: z.string().max(960000) }).strict()).refine(value => Object.keys(value).length <= 200), outcome: z.enum(["", "PASSED", "FAILED", "INCOMPLETE"]), reason: z.string().max(2000), notes: z.string().max(2000), destinationId: z.string().max(191).optional(), supplierDeliveryReference: z.string().max(SUPPLIER_DELIVERY_REFERENCE_MAX_LENGTH).optional(), mixedMode: z.boolean().optional(), mixedEntries: mixedReceiptEntriesSchema.optional(), resolution: z.object({ id: z.string().min(1).max(191), decision: z.enum(["ACCEPT", "REJECT"]) }).strict().nullable() }).strict()
const emptyEntry = (): Entry => ({ quantity: "", batch: "", expiry: "", serials: "" })
const privateDenial = (code?: string) => ["FORBIDDEN", "AUTH_REQUIRED", "NOT_FOUND", "TENANT_SCOPE_VIOLATION"].includes(code ?? "")
const knownFailure = (code?: string) => ["CONFLICT", "VALIDATION_ERROR", "BUSINESS_RULE_VIOLATION", "SOD_VIOLATION", "INVALID_TRANSITION", "IDEMPOTENCY_CONFLICT", "DUPLICATE_DELIVERY_REFERENCE", "RECEIVING_DESTINATION_UNAVAILABLE"].includes(code ?? "")

function retainDraft(key: string, value: unknown) {
  const serialized = JSON.stringify(value)
  if (!serialized || serialized.length > retainedLimit) throw new Error("Receiving request exceeds the local recovery limit")
  sessionStorage.setItem(key, serialized)
}

export function PurchaseReceivingWorkbench({ orderId, organizationId, actorId, open, onOpenChange, onChanged, invoiceSupplierId, focusedReceiptId, journey }: { orderId: string; organizationId: string; actorId: string; open: boolean; onOpenChange: (open: boolean) => void; onChanged: () => void; invoiceSupplierId?: string; focusedReceiptId?: string; journey?: PurchaseOrderJourneyAccess }) {
  const t = useTranslations("purchaseReceiving"), locale = useLocale(), key = purchaseReceivingStorageKey(organizationId, actorId, orderId)
  const [data, setData] = useState<Workbench | null>(null), [loading, setLoading] = useState(true), [loadError, setLoadError] = useState("")
  const [entries, setEntries] = useState<Record<string, Entry>>({}), [outcome, setOutcome] = useState<"PASSED" | "FAILED" | "INCOMPLETE" | "">("")
  const [mixedMode, setMixedMode] = useState(false), [mixedEntries, setMixedEntries] = useState<MixedReceiptEntries>({})
  const [reason, setReason] = useState(""), [notes, setNotes] = useState(""), [resolution, setResolution] = useState<{ id: string; decision: "ACCEPT" | "REJECT" } | null>(null)
  const [supplierDeliveryReference, setSupplierDeliveryReference] = useState(""), [deliveryError, setDeliveryError] = useState("")
  const [destinationId, setDestinationId] = useState(""), [destinationError, setDestinationError] = useState("")
  const [preview, setPreview] = useState<PurchaseReceivingPreview | null>(null), [pending, setPending] = useState<PurchaseReceivingCommand | null>(null), [receipt, setReceipt] = useState<PurchaseReceivingDecision | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [password, setPassword] = useState(""), [needsPassword, setNeedsPassword] = useState(false)
  const [hydratedScope, setHydratedScope] = useState("")
  const generation = useRef(0), inFlight = useRef(false), returnFocus = useRef<HTMLElement | null>(null), initialized = useRef("")
  const focusedHeading = useRef<HTMLHeadingElement>(null)
  const lastFocusedReceipt = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!focusedReceiptId || open || lastFocusedReceipt.current === focusedReceiptId || !focusedHeading.current) return
    lastFocusedReceipt.current = focusedReceiptId
    focusedHeading.current.focus()
  }, [focusedReceiptId, open, data])
  const deliveryReferenceInput = useRef<HTMLInputElement>(null), destinationInput = useRef<HTMLSelectElement>(null)
  useEffect(() => { if (deliveryError && !busy) deliveryReferenceInput.current?.focus() }, [busy, deliveryError])
  useEffect(() => { if (destinationError && !busy) destinationInput.current?.focus() }, [busy, destinationError])
  const defaultDestination = data?.destinations?.find(site => site.id === data.locationId)
  const selectedDestination = destinationId ? data?.destinations?.find(site => site.id === destinationId) : defaultDestination
  const invalidate = useCallback(() => { generation.current += 1 }, [])
  const explain = useCallback((code?: string) => t(privateDenial(code) ? "denied" : code === "RECEIPT_EVIDENCE_REQUIRED" ? "evidenceUnverified" : code === "CONFLICT" ? "stale" : code === "FRESH_AUTH_REQUIRED" ? "fresh" : code === "SOD_VIOLATION" ? "separation" : code === "VALIDATION_ERROR" ? "invalid" : code === "IDEMPOTENCY_CONFLICT" ? "referenceConflict" : code === "BUSINESS_RULE_VIOLATION" || code === "INVALID_TRANSITION" ? "unavailable" : "unknown"), [t])
  function explainFailure(result: { code?: string; duplicateReceiptNumber?: string }) {
    if (result.code === "DUPLICATE_DELIVERY_REFERENCE") {
      setDeliveryError(result.duplicateReceiptNumber ? t("deliveryDuplicateReceipt", { receiptNumber: result.duplicateReceiptNumber }) : t("deliveryDuplicate"))
    } else if (result.code === "RECEIVING_DESTINATION_UNAVAILABLE") {
      setDestinationError(t("destinationUnavailable"))
    } else setError(explain(result.code))
  }
  const clearPrivate = useCallback(() => {
    try { sessionStorage.removeItem(key); sessionStorage.removeItem(key + ":draft"); sessionStorage.removeItem(key + ":form") } catch { /* Clear private in-memory state even when storage is unavailable. */ }
    setHydratedScope("")
    setPending(null); setPreview(null); setReceipt(null); setData(null); setEntries({}); setMixedMode(false); setMixedEntries({}); setReason(""); setNotes(""); setSupplierDeliveryReference(""); setDeliveryError(""); setDestinationId(""); setDestinationError(""); setPassword(""); setOutcome(""); setResolution(null)
  }, [key])
  const load = useCallback(async () => {
    const current = generation.current; setLoading(true); setLoadError("")
    try {
      const result = focusedReceiptId ? await loadPurchaseReceiving(orderId, focusedReceiptId) : await loadPurchaseReceiving(orderId)
      if (current !== generation.current) return
      if (!result.success) { setData(null); setLoadError(explain(result.code)); if (privateDenial(result.code)) clearPrivate(); return }
      if (result.data.organizationId !== organizationId || result.data.actorId !== actorId || result.data.orderId !== orderId) { clearPrivate(); setLoadError(t("denied")); return }
      setData(result.data)
    } catch { if (current === generation.current) { setData(null); setLoadError(t("loadFailed")) } }
    finally { if (current === generation.current) setLoading(false) }
  }, [actorId, clearPrivate, explain, focusedReceiptId, orderId, organizationId, t])
  const loadRef = useRef(load), openRef = useRef(onOpenChange); loadRef.current = load; openRef.current = onOpenChange
  useEffect(() => {
    invalidate(); initialized.current = key; setEntries({}); setMixedMode(false); setMixedEntries({}); setOutcome(""); setReason(""); setNotes(""); setSupplierDeliveryReference(""); setDeliveryError(""); setDestinationId(""); setDestinationError(""); setResolution(null); setPreview(null); setReceipt(null); setPending(null); setPassword(""); setNeedsPassword(false); setError(""); setData(null); setBusy(false)
    try {
      const raw = sessionStorage.getItem(key)
      if (raw && raw.length <= retainedLimit) {
        const parsed = purchaseReceivingCommandSchema.safeParse(JSON.parse(raw))
        if (parsed.success && parsed.data.draft.orderId === orderId) { setPending(parsed.data); openRef.current(true) }
        else { sessionStorage.removeItem(key) }
      }
      const form = sessionStorage.getItem(key + ":form"), parsedForm = form && form.length <= retainedLimit ? localFormSchema.safeParse(JSON.parse(form)) : null
      if (parsedForm?.success) { setEntries(parsedForm.data.entries); setMixedMode(parsedForm.data.mixedMode ?? false); setMixedEntries(parsedForm.data.mixedEntries ?? {}); setOutcome(parsedForm.data.outcome); setReason(parsedForm.data.reason); setNotes(parsedForm.data.notes); setSupplierDeliveryReference(parsedForm.data.supplierDeliveryReference ?? ""); setDestinationId(parsedForm.data.destinationId ?? ""); setResolution(parsedForm.data.resolution) }
      const saved = parsedForm?.success ? null : sessionStorage.getItem(key + ":draft")
      if (saved && saved.length <= retainedLimit) {
        const parsed = purchaseReceivingDraftSchema.safeParse(JSON.parse(saved))
        if (parsed.success && parsed.data.orderId === orderId) {
          const draft = parsed.data
          if (draft.kind === "receive") { setEntries(Object.fromEntries(draft.items.map(i => [i.lineId, { quantity: String(i.receivedQuantity), batch: i.batchNumber ?? "", expiry: i.expiryDate ?? "", serials: i.serialNumbers?.join("\n") ?? "" }]))); setOutcome(draft.inspectionOutcome); setReason(draft.inspectionReason ?? ""); setNotes(draft.inspectionEvidenceNotes ?? ""); setSupplierDeliveryReference(draft.supplierDeliveryReference ?? ""); setDestinationId(draft.locationId ?? "") }
          else if (draft.kind === "receiveMixed") { setMixedMode(true); setMixedEntries(restoreMixedReceiptEntries(draft.allocations)); setSupplierDeliveryReference(draft.supplierDeliveryReference ?? ""); setDestinationId(draft.locationId ?? "") }
          else { setResolution({ id: draft.goodsReceiptId, decision: draft.decision }); setReason(draft.reason) }
        }
      }
    } catch { setError(t("storage")) }
    setHydratedScope(key)
    void loadRef.current()
    return invalidate
  // Scope changes invalidate every in-flight response, including an old tenant's response.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, orderId, invalidate])
  useEffect(() => { if (open && initialized.current === key) void loadRef.current() }, [open, key])

  useEffect(() => {
    if (hydratedScope !== key || pending || receipt || busy) return
    try { retainDraft(key + ":form", { entries, mixedMode, mixedEntries, outcome, reason, notes, supplierDeliveryReference, destinationId, resolution }) }
    catch { setError(t("draftStorage")) }
  }, [key, hydratedScope, entries, mixedMode, mixedEntries, outcome, reason, notes, supplierDeliveryReference, destinationId, resolution, pending, receipt, busy, t])

  function draft(): PurchaseReceivingDraft {
    if (resolution) return purchaseReceivingDraftSchema.parse({ kind: "resolve", orderId, goodsReceiptId: resolution.id, decision: resolution.decision, reason })
    if (mixedMode) return purchaseReceivingDraftSchema.parse({ kind: "receiveMixed", orderId, locationId: selectedDestination?.id, supplierDeliveryReference: supplierDeliveryReference.trim() || undefined, allocations: getMixedReceiptAllocations(mixedEntries) })
    return purchaseReceivingDraftSchema.parse({ kind: "receive", orderId, locationId: selectedDestination?.id, supplierDeliveryReference: supplierDeliveryReference.trim() || undefined, inspectionOutcome: outcome, inspectionReason: reason.trim() || undefined, inspectionEvidenceNotes: notes.trim() || undefined, items: Object.entries(entries).filter(([, e]) => e.quantity.trim() !== "" && Number(e.quantity.replace(",", ".")) !== 0).map(([lineId, e]) => ({ lineId, receivedQuantity: Number(e.quantity.replace(",", ".")), batchNumber: e.batch.trim() || undefined, expiryDate: e.expiry || undefined, serialNumbers: e.serials.trim() ? e.serials.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : undefined })) })
  }
  async function review() {
    if (inFlight.current || pending) return
    setDestinationError("")
    if (!resolution && !selectedDestination) { setDeliveryError(""); setDestinationError(t("destinationUnavailable")); return }
    let value: PurchaseReceivingDraft
    try { value = draft() } catch (error) {
      if (error instanceof z.ZodError && error.issues.some(issue => issue.path[0] === "supplierDeliveryReference")) setDeliveryError(t("deliveryReferenceInvalid"))
      else setError(t(mixedMode && !resolution ? "mixedInvalid" : "invalid"))
      return
    }
    const current = generation.current; inFlight.current = true; setBusy(true); setError(""); setDeliveryError(""); setReceipt(null)
    try {
      retainDraft(key + ":draft", value)
      const result = await reviewPurchaseReceiving(value)
      if (current !== generation.current) return
      if (!result.success) { explainFailure(result); if (privateDenial(result.code)) clearPrivate(); else if (result.code === "RECEIVING_DESTINATION_UNAVAILABLE") void loadRef.current(); return }
      if (result.data.organizationId !== organizationId || result.data.actorId !== actorId || result.data.orderId !== orderId) { clearPrivate(); setError(t("denied")); return }
      setPreview(result.data); setNeedsPassword(result.data.requiresFreshAuth)
    } catch { if (current === generation.current) setError(t("reviewFailed")) }
    finally { inFlight.current = false; if (current === generation.current) setBusy(false) }
  }
  async function confirm() {
    if (inFlight.current || !pending && !preview) return
    const current = generation.current; inFlight.current = true; setBusy(true); setError(""); setDeliveryError(""); setDestinationError("")
    try {
      if (needsPassword) { const result = await stepUpWithPasswordAction({ password }); setPassword(""); if (current !== generation.current) return; if (!result.success) { setError(t("passwordFailed")); return } }
      const command = pending ?? { draft: preview!.draft, expectedRevision: preview!.revision, idempotencyKey: crypto.randomUUID() }
      try { retainDraft(key, command) } catch { setError(t("storage")); return }
      setPending(command)
      const result = await submitPurchaseReceiving(command)
      if (current !== generation.current) return
      if (!result.success) {
        explainFailure(result)
        if (result.code === "FRESH_AUTH_REQUIRED") setNeedsPassword(true)
        if (privateDenial(result.code)) clearPrivate()
        else if (knownFailure(result.code)) { sessionStorage.removeItem(key); setPending(null); setPreview(null); void loadRef.current() }
        return
      }
      const { replayed, ...record } = result.data, parsed = purchaseReceivingDecisionSchema.safeParse(record)
      if (!parsed.success || typeof replayed !== "boolean" || record.kind !== command.draft.kind || record.orderId !== orderId || record.actorId !== actorId || record.requestReference !== command.idempotencyKey || record.reviewedRevision !== command.expectedRevision) { setError(t("unknown")); return }
      sessionStorage.removeItem(key); sessionStorage.removeItem(key + ":draft"); sessionStorage.removeItem(key + ":form"); setPending(null); setPreview(null); setReceipt(parsed.data); setNeedsPassword(false); setEntries({}); setMixedMode(false); setMixedEntries({}); setOutcome(""); setReason(""); setNotes(""); setSupplierDeliveryReference(""); setDestinationId(""); setResolution(null)
      void loadRef.current(); onChanged()
    } catch { if (current === generation.current) setError(t("unknown")) }
    finally { inFlight.current = false; if (current === generation.current) setBusy(false) }
  }
  function startResolution(id: string, decision: "ACCEPT" | "REJECT") {
    if (pending) { onOpenChange(true); return }
    setResolution({ id, decision }); setReason(""); setPreview(null); setReceipt(null); setError(""); setDeliveryError(""); setDestinationError(""); setNeedsPassword(false); onOpenChange(true)
  }
  function close() { if (!busy) { setPassword(""); if (!pending) { setPreview(null); setReceipt(null); if (resolution) { setResolution(null); setReason("") } } onOpenChange(false) } }
  function update(id: string, field: keyof Entry, value: string) { setEntries(old => ({ ...old, [id]: { ...emptyEntry(), ...old[id], [field]: value } })) }
  function updateMixed(id: string, disposition: MixedReceiptDisposition, field: keyof MixedReceiptEntry, value: string) {
    setMixedEntries(old => ({ ...old, [id]: { ...old[id], [disposition]: { ...emptyMixedReceiptEntry(), ...old[id]?.[disposition], [field]: value } } }))
  }
  const money = (value: string, currency: string | null | undefined = data?.currency ?? preview?.currency ?? receipt?.currency) => currency ? new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value)) : value
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value))
  const status = (value: string) => t(["HELD", "RECEIVED", "COMPLETED", "REJECTED", "CANCELLED"].includes(value) ? `status.${value}` : "status.unknown")
  const deliveryReferenceView = (value?: string | null) => value && <p>{t("deliveryReference")}: {value}</p>
  const outcomeView = (value: Pick<PurchaseReceivingDecision, "stockStatus" | "accountingStatus">) => <div className="space-y-1 text-sm"><p>{t(`stock.${value.stockStatus}`)}</p><p className={value.accountingStatus === "review_required" ? "text-[var(--dash-warning)]" : ""}>{t(`accounting.${value.accountingStatus}`)}</p>{value.accountingStatus === "review_required" && <p>{t("accountingNext")}</p>}</div>
  const actionClass = "h-auto min-h-11 whitespace-normal"
  const historyGroups = new Map<string, PurchaseReceiptHistoryRow[]>()
  for (const row of data?.receipts ?? []) {
    const group = row.delivery ? `delivery:${row.delivery.id}` : `receipt:${row.id}`
    const previous = historyGroups.get(group)
    if (previous) previous.push(row)
    else historyGroups.set(group, [row])
  }

  const visibleGroups = [...historyGroups.entries()]
  const focusedGroup = focusedReceiptId ? visibleGroups.findIndex(([, rows]) => rows.some(row => row.id === focusedReceiptId)) : -1
  if (focusedGroup > 0) visibleGroups.unshift(...visibleGroups.splice(focusedGroup, 1))

  function invoiceLink(receiptId: string, number: string, receiptStatus: string, proof: Pick<PurchaseReceivingDecision, "stockStatus" | "accountingStatus">) {
    if (!invoiceSupplierId || !["RECEIVED", "COMPLETED"].includes(receiptStatus) || proof.stockStatus === "unverified" || !["posted", "not_required"].includes(proof.accountingStatus)) return null
    const label = locale === "fr" ? "Préparer une facture à partir de cette réception" : "Prepare an invoice for this receipt"
    return <Button asChild variant="outline" className={`dashboard-button-secondary ${actionClass} whitespace-normal text-left`}>
      <Link prefetch={false} aria-label={`${label} (${number})`} href={`/${locale}${prepareReceiptInvoiceHref(invoiceSupplierId, receiptId)}`}>{label}</Link>
    </Button>
  }

  function historyEntry(row: PurchaseReceiptHistoryRow, Title: "h3" | "h4") {
    return <>
      <div className="flex flex-wrap justify-between gap-2"><Title ref={focusedReceiptId === row.id ? focusedHeading : undefined} tabIndex={focusedReceiptId === row.id ? -1 : undefined} className="font-semibold">{row.number}{focusedReceiptId === row.id && <span className="ml-2 text-sm font-normal text-[var(--dash-text-soft)]">{locale === "fr" ? "Réception sélectionnée" : "Selected receipt"}</span>}</Title><p className={`inline-flex items-center gap-2 ${row.status === "HELD" ? "text-[var(--dash-warning)]" : row.stockStatus === "recorded" ? "text-[var(--dash-success)]" : ""}`}>{row.status === "HELD" ? <Clock aria-hidden className="h-4 w-4"/> : row.stockStatus === "recorded" || row.correction ? <CheckCircle2 aria-hidden className="h-4 w-4"/> : <AlertTriangle aria-hidden className="h-4 w-4"/>}{row.correction ? locale === "fr" ? "Corrigée" : "Corrected" : status(row.status)}</p></div>
      <p>{date(row.recordedAt)} · {row.receiver} · {row.location}</p><p>{t("quantity")}: {row.quantity} · {t("value")}: {money(row.value, row.currency)}</p>
      {!row.delivery && deliveryReferenceView(row.supplierDeliveryReference)}
      {row.inspection && <div><p>{t("inspection")}: {t(`inspectionOutcome.${row.inspection.outcome}`)} · {row.inspection.inspector}</p>{row.inspection.reason && !row.inspectionLines?.length && <p>{row.inspection.reason}</p>}{row.inspection.evidenceNotes && <p className="whitespace-pre-wrap">{row.inspection.evidenceNotes}</p>}</div>}
      {!!row.inspectionLines?.length && <ul className="space-y-1 text-sm">{row.inspectionLines.map(line => <li key={line.id}>
        <span className="font-medium">{locale === "fr" ? line.nameFr : line.nameEn}</span> · {t("quantity")}: {line.quantity}
        {line.reason && <p className="whitespace-pre-wrap">{line.reason}</p>}
      </li>)}</ul>}
      {row.resolution && <p>{t(row.resolution.decision === "ACCEPT" ? "acceptedBy" : "rejectedBy", { person: row.resolution.resolver, at: date(row.resolution.at) })}: {row.resolution.reason}</p>}
      {!row.correction && outcomeView(row)}{row.decision ? <p className="break-all text-xs">{t("reference")}: {row.decision.requestReference}</p> : !row.delivery && <p className="text-sm">{t("legacy")}</p>}
      {!row.correction && invoiceLink(row.id, row.number, row.status, row)}
      {data?.canReviewAccounting && row.stockStatus === "recorded" && <ReceiptLedgerRecoveryDialog organizationId={organizationId} actorId={actorId} orderId={orderId} receiptId={row.id} disabled={busy} onChanged={() => { void loadRef.current(); onChanged() }}/>}
      {data?.canReturn && row.stockStatus === "recorded" && <PurchaseReturnDialog organizationId={organizationId} actorId={actorId} orderId={orderId} receiptId={row.id} onChanged={() => { void loadRef.current(); onChanged() }} />}
      {(row.correction || data?.canReturn && ["RECEIVED", "COMPLETED"].includes(row.status)) && <PostedReceiptCorrectionDialog organizationId={organizationId} actorId={actorId} orderId={orderId} receiptId={row.id} applied={row.correction} onChanged={() => { void loadRef.current(); onChanged() }} />}
      {row.canReject && <div className="space-y-2"><div className="flex flex-wrap gap-3"><Button className={`dashboard-button-primary ${actionClass}`} disabled={!row.canAccept || busy} onClick={() => startResolution(row.id, "ACCEPT")}>{t("accept")}</Button><Button variant="outline" className={`dashboard-button-secondary ${actionClass}`} disabled={busy} onClick={() => startResolution(row.id, "REJECT")}>{t("reject")}</Button></div>{!row.canAccept && <p className="text-sm">{t("separation")}</p>}</div>}
    </>
  }

  function decisionView(value: PurchaseReceivingDecision) {
    if (value.kind === "receiveMixed" && value.components) return <div role="status" className="space-y-3">
      <h3 className="font-semibold">{t("mixedRecorded")}</h3>
      {deliveryReferenceView(value.supplierDeliveryReference)}
      <p>{t("mixedDelivered", { quantity: value.quantity })}</p>
      <ul aria-label={t("mixedReceiptProof")} className="space-y-2">
        {value.components.map(component => <li key={component.goodsReceiptId} className="space-y-2 rounded-lg border border-[var(--dash-border)] p-3">
          <h4 className="font-semibold">{status(component.disposition)} · {component.receiptNumber}</h4>
          <p>{t("quantity")}: {component.quantity} · {t("value")}: {money(component.value, value.currency)}</p>
          {outcomeView(component)}
          {invoiceLink(component.goodsReceiptId, component.receiptNumber, component.disposition, component)}
        </li>)}
      </ul>
      <p className="break-all">{t("reference")}: {value.requestReference}</p>
    </div>

    return <div role="status" className="space-y-3"><h3 className="font-semibold">{status(value.disposition)} · {value.receiptNumber}</h3><p>{t("quantity")}: {value.quantity} · {t("value")}: {money(value.value, value.currency)}</p>{deliveryReferenceView(value.supplierDeliveryReference)}{outcomeView(value)}<p className="break-all">{t("reference")}: {value.requestReference}</p>{invoiceLink(value.goodsReceiptId, value.receiptNumber, value.disposition, value)}</div>
  }

  function reviewView(value: PurchaseReceivingPreview) {
    const draft = value.draft
    const mixed = draft.kind === "receiveMixed"
    const allocations = mixed ? new Map(draft.allocations.map(portion => [`${portion.lineId}:${portion.disposition}`, portion])) : null
    return <div className="space-y-3">
      <h3 className="font-semibold">{t("reviewTitle")} · {value.orderNumber}</h3>
      <p>{t("reviewDestination", { location: value.location })}{!mixed && ` · ${t("proposed", { status: status(value.disposition) })}`}</p>
      {value.draft.kind !== "resolve" && deliveryReferenceView(value.draft.supplierDeliveryReference)}
      <ul className="space-y-2">{value.lines.map(line => {
        const key = `${line.id}:${line.disposition ?? ""}`
        const portion = allocations?.get(key)
        return <li key={key} className="space-y-1 rounded-lg border border-[var(--dash-border)] p-3">
          <p className="font-medium">{locale === "fr" ? line.nameFr : line.nameEn}{line.disposition && ` · ${t(`mixedDisposition.${line.disposition}`)}`}</p>
          <p>{t("quantity")}: {line.quantity} · {t("value")}: {money(line.value, value.currency)}</p>
          {portion?.batchNumber && <p>{t("mixedBatchValue", { batch: portion.batchNumber })}</p>}
          {portion?.expiryDate && <p>{t("mixedExpiryValue", { date: portion.expiryDate })}</p>}
          {portion?.reason && <p className="whitespace-pre-wrap">{portion.reason}</p>}
          {!!portion?.serialNumbers?.length && <details><summary className="min-h-8 cursor-pointer">{t("mixedSerialCount", { count: portion.serialNumbers.length })}</summary><p className="whitespace-pre-wrap break-all">{portion.serialNumbers.join("\n")}</p></details>}
        </li>
      })}</ul>
      {mixed ? <><p className="font-semibold">{t("mixedDelivered", { quantity: value.quantity })}</p><p>{t("mixedAcceptedValue", { value: money(value.value, value.currency) })}</p><p>{t("mixedReviewHelp")}</p></> : <>
        <p className="font-semibold">{t("value")}: {money(value.value, value.currency)}</p>
        <p>{t(value.disposition === "HELD" ? "holdEffect" : value.disposition === "REJECTED" ? "rejectEffect" : "receiveEffect")}</p>
      </>}
      {value.draft.kind === "resolve" && <p>{t("reason")}: {value.draft.reason}</p>}
    </div>
  }

  const journeyAccess = journey && !data && typeof journey.ap !== "string"
    ? { ...journey, ap: "unavailable" as const }
    : journey

  return <>
    {journeyAccess && <PurchaseOrderJourney locale={locale === "fr" ? "fr" : "en"} receiving={data} loading={loading} access={journeyAccess} canPrepareInvoice={Boolean(invoiceSupplierId)} />}
    <section aria-label={t("history")} className="dashboard-glass-panel space-y-4 rounded-lg p-4 text-[var(--dash-text)] sm:p-6 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">{t("history")}</h2><Button variant="outline" className={`dashboard-button-secondary ${actionClass}`} disabled={loading || busy} onClick={() => void load()}><RefreshCw aria-hidden className="mr-2 h-4 w-4"/>{t("refresh")}</Button></div>
      {loading && <p role="status">{t("loading")}</p>}{loadError && <p role="alert">{loadError}</p>}
      {data && <><p className="text-sm text-[var(--dash-text-soft)]">{t("checked", { at: date(data.checkedAt) })}</p>{data.receipts.length === 0 && <p>{t("empty")}</p>}
        {focusedReceiptId && focusedGroup < 0 && <p role="status">{locale === "fr" ? "La réception sélectionnée est indisponible pour cette commande." : "The selected receipt is unavailable for this order."}</p>}
        <ul className="space-y-4">{visibleGroups.map(([key, rows]) => {
          const delivery = rows[0].delivery
          return <li key={key} className="space-y-3 rounded-lg border border-[var(--dash-border)] p-4">{delivery ? <>
            <h3 className="font-semibold">{t("mixedHistory", { number: delivery.number })}</h3>
            {deliveryReferenceView(delivery.supplierDeliveryReference)}
            <ul className="space-y-3">{rows.map(row => <li key={row.id} className="space-y-3 rounded-lg border border-[var(--dash-border)] p-3">{historyEntry(row,"h4")}</li>)}</ul>
          </> : historyEntry(rows[0],"h3")}</li>
        })}</ul>{data.olderReceipts && <p>{t("older")}</p>}</>}
    </section>
    <Dialog open={open} onOpenChange={value => { if (!value) close() }}><DialogContent closeLabel={t("close")} closeDisabled={busy} className="dashboard-landing-theme dark dashboard-glass-panel max-h-[90dvh] w-[calc(100%-2rem)] max-w-3xl grid-cols-[minmax(0,1fr)] overflow-y-auto p-4 text-[var(--dash-text)] [overflow-wrap:anywhere] [&>*]:min-w-0 sm:p-6 motion-reduce:animate-none" onOpenAutoFocus={() => { returnFocus.current = document.activeElement as HTMLElement }} onCloseAutoFocus={event => { event.preventDefault(); returnFocus.current?.focus() }} onEscapeKeyDown={event => { if (busy) event.preventDefault() }} onPointerDownOutside={event => { if (busy) event.preventDefault() }}>
      <DialogHeader className="pr-8 text-left"><DialogTitle>{t(resolution || pending?.draft.kind === "resolve" || receipt?.kind === "resolve" ? "resolveTitle" : "title")}</DialogTitle><DialogDescription>{t("description")}</DialogDescription></DialogHeader>
      {(busy || loading) && <p role="status">{t("loading")}</p>}{(error || loadError) && <p role="alert" className="rounded-lg border border-[var(--dash-warning)] p-3">{error || loadError}</p>}
      {receipt ? decisionView(receipt) : pending && !preview ? <div className="space-y-3"><p>{t("pending")}</p>{pending.draft.kind !== "resolve" && deliveryReferenceView(pending.draft.supplierDeliveryReference)}<p className="break-all">{t("reference")}: {pending.idempotencyKey}</p></div> : preview ? reviewView(preview) : data ? <div className="space-y-4">
        <p className="font-medium">{data.orderNumber} · {data.supplier} · {t("plannedDestination", { location: data.location })}</p>
        {resolution ? <><p>{t(resolution.decision === "ACCEPT" ? "accept" : "reject")}: {data.receipts.find(r => r.id === resolution.id)?.number ?? resolution.id}</p><Label htmlFor="receiving-reason">{t("reason")}</Label><Textarea id="receiving-reason" value={reason} maxLength={2000} onChange={e => setReason(e.target.value)} disabled={busy}/></> : <>
          {!data.canReceive && <p role="status">{t("unavailable")}</p>}
          <fieldset disabled={busy || !data.canReceive} className="space-y-4"><legend className="sr-only">{t("items")}</legend>
            <div className="space-y-2">
              <Label htmlFor="receiving-destination">{t("receivingDestination")}</Label>
              <select ref={destinationInput} id="receiving-destination" className="dashboard-control min-h-11 w-full rounded-lg p-2" value={selectedDestination?.id ?? ""}
                onChange={event => { setDestinationId(event.target.value); setDestinationError("") }}
                aria-invalid={!!destinationError} aria-describedby={destinationError ? "receiving-destination-error" : "receiving-destination-help"}>
                <option value="" disabled>{t("chooseDestination")}</option>
                {data.destinations?.map(site => <option key={site.id} value={site.id}>{site.name} · {site.code}</option>)}
              </select>
              {destinationError ? <p id="receiving-destination-error" role="alert" className="text-sm text-[var(--dash-warning)]">{destinationError}</p>
                : <p id="receiving-destination-help" className="text-sm text-[var(--dash-text-soft)]">{t(defaultDestination ? "destinationHelp" : "plannedDestinationUnavailable")}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="receiving-delivery-reference">{t("deliveryReference")}</Label>
              <Input ref={deliveryReferenceInput} id="receiving-delivery-reference" value={supplierDeliveryReference}
                maxLength={SUPPLIER_DELIVERY_REFERENCE_MAX_LENGTH} onChange={event => { setSupplierDeliveryReference(event.target.value); setDeliveryError("") }}
                aria-invalid={!!deliveryError} aria-describedby={deliveryError ? "receiving-delivery-reference-help receiving-delivery-reference-error" : "receiving-delivery-reference-help"} />
              <p id="receiving-delivery-reference-help" className="text-sm text-[var(--dash-text-soft)]">{t("deliveryReferenceHelp")}</p>
              {deliveryError && <p id="receiving-delivery-reference-error" role="alert" className="text-sm text-[var(--dash-warning)]">{deliveryError}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="receiving-inspection-mode">{t("inspectionMode")}</Label>
              <select id="receiving-inspection-mode" className="dashboard-control min-h-11 w-full rounded-lg p-2" value={mixedMode ? "mixed" : "uniform"}
                onChange={event => { setMixedMode(event.target.value === "mixed"); setError("") }}>
                <option value="uniform">{t("uniformInspection")}</option>
                <option value="mixed">{t("mixedInspection")}</option>
              </select>
            </div>
            {mixedMode ? <>
              <p className="text-sm text-[var(--dash-text-soft)]">{t("mixedInstructions")}</p>
              {data.lines.map(line => <MixedReceiptLineFields key={line.id} line={line} entries={mixedEntries[line.id]} onChange={(disposition, field, value) => updateMixed(line.id, disposition, field, value)} />)}
            </> : <>
            {data.lines.map(line => <div key={line.id} className="space-y-3 rounded-lg border border-[var(--dash-border)] p-3"><h3 className="font-semibold">{locale === "fr" ? line.nameFr : line.nameEn}</h3><p className="text-sm">{t("lineScope", { ordered: line.ordered, received: line.received, held: line.held, available: line.available })}</p>
              <Label htmlFor={`quantity-${line.id}`}>{t("quantity")}</Label><Input id={`quantity-${line.id}`} inputMode="decimal" value={entries[line.id]?.quantity ?? ""} disabled={!line.active || Number(line.available) <= 0} onChange={e => update(line.id, "quantity", e.target.value)} aria-describedby={`quantity-help-${line.id}`}/><p id={`quantity-help-${line.id}`} className="text-xs">{t(line.trackSerialNumbers ? "wholeUnits" : "precision")}</p>
              {Number((entries[line.id]?.quantity ?? "0").replace(",", ".")) > 0 && <><div className="grid gap-3 sm:grid-cols-2">{line.trackBatches && <div><Label htmlFor={`batch-${line.id}`}>{t("batch")}</Label><Input id={`batch-${line.id}`} value={entries[line.id]?.batch ?? ""} maxLength={191} onChange={e => update(line.id, "batch", e.target.value)}/><p className="text-xs">{t("batchHelp")}</p></div>}{line.trackExpiry && <div><Label htmlFor={`expiry-${line.id}`}>{t("expiry")}</Label><Input id={`expiry-${line.id}`} type="date" value={entries[line.id]?.expiry ?? ""} onChange={e => update(line.id, "expiry", e.target.value)}/></div>}</div>{line.trackSerialNumbers && <div><Label htmlFor={`serials-${line.id}`}>{t("serials")}</Label><Textarea id={`serials-${line.id}`} value={entries[line.id]?.serials ?? ""} maxLength={960000} onChange={e => update(line.id, "serials", e.target.value)}/><p className="text-xs">{t("serialHelp")}</p></div>}</>}
            </div>)}
            <div><Label htmlFor="receiving-inspection">{t("inspection")}</Label><select id="receiving-inspection" className="dashboard-control mt-2 min-h-11 w-full rounded-lg p-2" value={outcome} onChange={e => setOutcome(e.target.value as typeof outcome)}><option value="">{t("chooseInspection")}</option>{(["PASSED", "FAILED", "INCOMPLETE"] as const).map(value => <option key={value} value={value}>{t(`inspectionOutcome.${value}`)}</option>)}</select></div>
            {outcome && outcome !== "PASSED" && <div><Label htmlFor="receiving-reason">{t("reason")}</Label><Textarea id="receiving-reason" value={reason} maxLength={2000} onChange={e => setReason(e.target.value)}/><p className="text-sm">{t("holdEffect")}</p></div>}
            <div><Label htmlFor="receiving-evidence">{t("evidence")}</Label><Textarea id="receiving-evidence" value={notes} maxLength={2000} onChange={e => setNotes(e.target.value)}/></div>
            </>}
          </fieldset>
        </>}
      </div> : null}
      {!receipt && needsPassword && <div><Label htmlFor="receiving-password">{t("password")}</Label><Input id="receiving-password" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} disabled={busy}/></div>}
      <div className="flex flex-wrap justify-end gap-3 border-t border-[var(--dash-border)] pt-3"><Button variant="outline" className={`dashboard-button-secondary ${actionClass}`} disabled={busy} onClick={close}>{t("close")}</Button>{!receipt && !pending && preview && <Button variant="outline" className={`dashboard-button-secondary ${actionClass}`} disabled={busy} onClick={() => { setPreview(null); setPassword("") }}>{t("edit")}</Button>}{!receipt && !pending && !preview && <Button className={`dashboard-button-primary ${actionClass}`} disabled={busy || loading || !data || !resolution && !data.canReceive} onClick={() => void review()}>{t("review")}</Button>}{!receipt && (preview || pending) && <Button className={`dashboard-button-primary ${actionClass}`} disabled={busy || needsPassword && !password} onClick={() => void confirm()}>{t(pending ? "recover" : "confirm")}</Button>}{!data && !pending && <Button variant="outline" className={`dashboard-button-secondary ${actionClass}`} disabled={busy || loading} onClick={() => void load()}>{t("refresh")}</Button>}</div>
    </DialogContent></Dialog>
  </>
}
