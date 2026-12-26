"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useLocale, useTranslations } from "next-intl"
import { z } from "zod"
import { AlertTriangle, CheckCircle2, Clock } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { loadInvoicePreparation, reviewInvoicePreparation, submitInvoicePreparation } from "@/actions/purchasing/invoice-preparation.actions"
import { invoicePreparationDraftSchema, invoicePreparationCommandSchema, type InvoicePreparationCommand, type InvoicePreparationOutcome, type InvoicePreparationPreview, type InvoicePreparationSources, type InvoicePreparationQuery } from "@/services/purchasing/invoice-preparation-contracts"
import { invoiceChargeFields, suggestedInvoiceCharge } from "./invoice-commercial-inputs"
import { InvoicePdfCapture, invoicePdfCaptureCopy, type InvoicePdfSuggestion } from "./InvoicePdfCapture"

const text = z.string().max(1200)
const formSchema = z.object({ supplierId: text, invoiceNumber: text, invoiceDate: text, dueDate: text, currency: text, documentReference: text, documentSha256: text, notes: text, lines: z.array(z.object({ goodsReceiptLineId: text, description: text, quantity: text, unitCost: text, taxRate: text, discount: text.optional(), freight: text.optional(), taxAmount: text.optional() }).strict()).max(100) }).strict()
type Form = z.infer<typeof formSchema>
const varianceFields = ["discountVariance", "freightVariance", "taxVariance"] as const

const empty = (): Form => ({ supplierId: "", invoiceNumber: "", invoiceDate: "", dueDate: "", currency: "", documentReference: "", documentSha256: "", notes: "", lines: [] })
const denied = (code?: string) => ["FORBIDDEN", "AUTH_REQUIRED", "NOT_FOUND", "TENANT_SCOPE_VIOLATION"].includes(code ?? "")
export const invoicePreparationStorageKey = (org: string, actor: string) => `stoquify:invoice-preparation:${JSON.stringify([org, actor])}`

export function InvoicePreparationWorkbench({ organizationId, actorId, initialSource, captureEnabled = false }: {
  organizationId: string
  actorId: string
  initialSource?: { supplierId: string; receiptId: string }
  captureEnabled?: boolean
}) {
  const t = useTranslations("invoicePreparation"), locale = useLocale(), key = invoicePreparationStorageKey(organizationId, actorId)
  const linkedText = useTranslations("purchaseExceptions")
  const captureCopy = invoicePdfCaptureCopy(locale)
  const linkedSupplierId = initialSource?.supplierId
  const linkedReceiptId = initialSource?.receiptId
  const [form, setForm] = useState<Form>(empty), [data, setData] = useState<InvoicePreparationSources | null>(null), [search, setSearch] = useState("")
  const [capture, setCapture] = useState<InvoicePdfSuggestion | null>(null)
  const manualForm = useRef<Form | null>(null)
  const captureHeading = useRef<HTMLHeadingElement>(null)
  const [receiptFilter, setReceiptFilter] = useState<string>()
  const [keptDraft, setKeptDraft] = useState(false)
  const receiptQuery = receiptFilter ? { receiptId: receiptFilter } : {}
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState("")
  const [preview, setPreview] = useState<InvoicePreparationPreview | null>(null), [pending, setPending] = useState<InvoicePreparationCommand | null>(null), [decision, setDecision] = useState<InvoicePreparationOutcome | null>(null), [open, setOpen] = useState(false), [hydrated, setHydrated] = useState("")
  const generation = useRef(0), inFlight = useRef(false), sourceRequest = useRef(0), reviewButton = useRef<HTMLButtonElement>(null), newButton = useRef<HTMLButtonElement>(null)
  const invalidate = useCallback(() => { generation.current++ }, [])
  const explain = (code?: string) => t(denied(code) ? "denied" : code === "INVOICE_EVIDENCE_REQUIRED" ? "evidence" : code === "CONFLICT" ? "stale" : code === "IDEMPOTENCY_CONFLICT" ? "conflict" : code === "VALIDATION_ERROR" ? "invalid" : code === "BUSINESS_RULE_VIOLATION" ? "unavailable" : "unknown")
  function clearPrivate() {
    invalidate(); inFlight.current = false; setBusy(false); setLoading(false); setOpen(false)
    try { sessionStorage.removeItem(key); sessionStorage.removeItem(key + ":draft") } catch { /* Always clear in-memory private state. */ }
    setData(null); setForm(empty()); setPending(null); setPreview(null); setDecision(null); setHydrated("")
    setReceiptFilter(undefined); setKeptDraft(false); setCapture(null); manualForm.current = null
  }
  async function load(query: InvoicePreparationQuery = {}) {
    const current = generation.current, request = ++sourceRequest.current; setLoading(true)
    try {
      const result = await loadInvoicePreparation(query)
      if (current !== generation.current || request !== sourceRequest.current) return
      if (!result.success) { setData(null); setError(explain(result.code)); if (denied(result.code)) clearPrivate(); return }
      if (result.data.organizationId !== organizationId || result.data.actorId !== actorId) { clearPrivate(); setError(t("denied")); return }
      setData(previous => ({ ...result.data, suppliers: query.supplierAfter ? [...(previous?.suppliers ?? []), ...result.data.suppliers] : result.data.suppliers, receipts: query.receiptAfter ? [...(previous?.receipts ?? []), ...result.data.receipts] : result.data.receipts }))
      setForm(previous => ({ ...previous, currency: previous.currency || result.data.currency }))
    } catch { if (current === generation.current && request === sourceRequest.current) { setData(null); setError(t("loadFailed")) } }
    finally { if (current === generation.current && request === sourceRequest.current) setLoading(false) }
  }
  const loadRef = useRef(load); loadRef.current = load
  useEffect(() => {
    invalidate(); inFlight.current = false; setForm(empty()); setData(null); setPending(null); setPreview(null); setDecision(null); setError(""); setBusy(false); setOpen(false)
    setCapture(null); manualForm.current = null
    let supplierId = linkedSupplierId, receiptId = linkedReceiptId, recovering = false, keptExisting = false
    if (linkedSupplierId) setForm({ ...empty(), supplierId: linkedSupplierId })
    try {
      const saved = sessionStorage.getItem(key + ":draft"), parsed = saved && saved.length <= 200000 ? formSchema.safeParse(JSON.parse(saved)) : null
      if (parsed?.success) {
        const existing = parsed.data
        const hasEnteredInvoice = Boolean(existing.invoiceNumber || existing.invoiceDate || existing.dueDate ||
          existing.documentReference || existing.documentSha256 || existing.notes || existing.lines.length)
        if (!linkedReceiptId || hasEnteredInvoice) {
          setForm(existing)
          supplierId = existing.supplierId || undefined
          receiptId = undefined
          keptExisting = Boolean(linkedReceiptId)
        }
      }
      const raw = sessionStorage.getItem(key), request = raw && raw.length <= 200000 ? invoicePreparationCommandSchema.safeParse(JSON.parse(raw)) : null
      if (request?.success) { setPending(request.data); setOpen(true); recovering = true; supplierId = request.data.draft.supplierId }
    } catch { setError(t("storage")) }
    setReceiptFilter(recovering ? undefined : receiptId)
    setKeptDraft(!recovering && keptExisting)
    setHydrated(key)
    if (recovering) setLoading(false)
    else void loadRef.current({ supplierId, ...(receiptId ? { receiptId } : {}) })
    return invalidate
  // Identity changes invalidate old responses and isolate retained drafts.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, invalidate, linkedSupplierId, linkedReceiptId])
  useEffect(() => {
    if (hydrated !== key || pending || decision || capture) return
    try { sessionStorage.setItem(key + ":draft", JSON.stringify(form)) } catch { setError(t("storage")) }
  }, [form, key, hydrated, pending, decision, capture, t])
  useEffect(() => { if (capture) captureHeading.current?.focus() }, [capture])
  function change<K extends keyof Form>(field: K, value: Form[K]) { setForm(previous => ({ ...previous, [field]: value })); setPreview(null) }
  function changeSupplier(supplierId: string) {
    const previous = manualForm.current ?? form
    setForm({ ...previous, supplierId, lines: [] })
    manualForm.current = null
    setCapture(null)
    setPreview(null)
    setReceiptFilter(undefined)
    setKeptDraft(false)
    void load({ supplierId: supplierId || undefined })
  }
  function applyCapture(suggestion: InvoicePdfSuggestion) {
    if (!captureEnabled || !form.supplierId || data?.selectedSupplier?.id !== form.supplierId || busy || open || pending) return
    const candidates = new Map(data.receipts.filter(row => Number(row.available) > 0).map(row => [row.id, row]))
    const matched = suggestion.lines.map(line => {
      const row = candidates.get(line.goodsReceiptLineId ?? "")
      return row && (!line.quantity || Number(line.quantity) <= Number(row.available)) ? row.id : ""
    })
    manualForm.current = form
    setForm({
      ...form,
      invoiceNumber: suggestion.header.invoiceNumber ?? "",
      invoiceDate: suggestion.header.invoiceDate ?? "",
      dueDate: suggestion.header.dueDate ?? "",
      documentReference: suggestion.documentReference,
      documentSha256: suggestion.documentSha256,
      notes: "",
      lines: suggestion.lines.map((line, index) => ({
        goodsReceiptLineId: matched[index] && matched.indexOf(matched[index]) === matched.lastIndexOf(matched[index]) ? matched[index] : "",
        description: line.description,
        quantity: line.quantity ?? "",
        unitCost: line.unitCost ?? "",
        taxRate: line.taxRate ?? "",
        taxAmount: line.taxAmount,
        discount: line.discount,
        freight: line.freight,
      })),
    })
    setCapture(suggestion)
    setPreview(null)
    setError("")
  }
  function returnToManualEntry() {
    setForm(manualForm.current ?? { ...empty(), supplierId: form.supplierId, currency: form.currency })
    manualForm.current = null
    setCapture(null)
    setPreview(null)
    setError("")
  }
  function sourcePage(page?: number) {
    return page ? <p className="mt-1 text-xs text-[var(--dash-text-soft)]">{captureCopy.sourcePage(page)}</p> : null
  }
  async function chooseFile(file?: File) {
    if (!file) return
    const current = generation.current
    if (file.size > 20 * 1024 * 1024) { setError(t("invalid")); return }
    setBusy(true)
    try { const value = await crypto.subtle.digest("SHA-256", await file.arrayBuffer()); if (current === generation.current) change("documentSha256", Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, "0")).join("")) }
    catch { if (current === generation.current) setError(t("chooseFile")) }
    finally { if (current === generation.current) setBusy(false) }
  }
  async function review() {
    if (inFlight.current || busy || pending) return
    const lines = form.lines.map(line => {
      const row = data?.receipts.find(receipt => receipt.id === line.goodsReceiptLineId)
      return {
        ...line,
        discount: (line.discount ?? (capture ? undefined : suggestedInvoiceCharge(row, line.quantity, "discount"))) || undefined,
        freight: (line.freight ?? (capture ? undefined : suggestedInvoiceCharge(row, line.quantity, "freight"))) || undefined,
        taxAmount: line.taxAmount || undefined,
      }
    })
    const value = invoicePreparationDraftSchema.safeParse({
      ...form, dueDate: form.dueDate || undefined, notes: form.notes || undefined, lines,
      ...(capture ? { capture: { id: capture.id, revision: capture.revision } } : {}),
    })
    if (!value.success) { setError(t("invalid")); return }
    const current = generation.current; inFlight.current = true; setBusy(true); setError("")
    try {
      const result = await reviewInvoicePreparation(value.data)
      if (current !== generation.current) return
      if (!result.success) { setError(explain(result.code)); if (denied(result.code)) clearPrivate(); return }
      if (result.data.organizationId !== organizationId || result.data.actorId !== actorId) { clearPrivate(); setError(t("denied")); return }
      if (capture && (result.data.draft.capture?.id !== capture.id || result.data.draft.capture.revision !== capture.revision ||
        result.data.draft.documentReference !== capture.documentReference || result.data.draft.documentSha256 !== capture.documentSha256)) {
        setError(t("evidence")); return
      }
      setPreview(result.data); setOpen(true)
    } catch { if (current === generation.current) setError(t("loadFailed")) }
    finally { if (current === generation.current) { inFlight.current = false; setBusy(false) } }
  }
  async function submit() {
    if (inFlight.current || busy || (!preview && !pending)) return
    const current = generation.current
    const command = pending ?? { draft: preview!.draft, expectedRevision: preview!.revision, idempotencyKey: crypto.randomUUID() }
    try { sessionStorage.setItem(key, JSON.stringify(command)); setPending(command) } catch { setError(t("storage")); return }
    inFlight.current = true; setBusy(true); setError("")
    try {
      const result = await submitInvoicePreparation(command)
      if (current !== generation.current) return
      if (!result.success) {
        setError(explain(result.code))
        if (denied(result.code)) clearPrivate()
        else if (["CONFLICT", "VALIDATION_ERROR", "BUSINESS_RULE_VIOLATION"].includes(result.code)) { sessionStorage.removeItem(key); setPending(null); setPreview(null); setOpen(false) }
        return
      }
      if (result.data.organizationId !== organizationId || result.data.actorId !== actorId) { clearPrivate(); setError(t("denied")); return }
      if (result.data.requestReference !== command.idempotencyKey || result.data.reviewedRevision !== command.expectedRevision || !result.data.sourceEventId || !["CURRENT", "SUPERSEDED", "UNVERIFIED"].includes(result.data.currentPreparationState)) { setError(t("unknown")); return }
      setDecision(result.data); setPending(null); setPreview(null); setOpen(true)
      try { sessionStorage.removeItem(key); sessionStorage.removeItem(key + ":draft") } catch { /* Exact server replay remains safe if local removal fails. */ }
    } catch { if (current === generation.current) setError(t("unknown")) }
    finally { if (current === generation.current) { inFlight.current = false; setBusy(false) } }
  }
  const locked = busy || open || !!pending || !!decision, inputClass = "w-full min-w-0", card = "rounded-xl border border-[var(--dash-border)] bg-[var(--dash-surface)] p-4 sm:p-6"
  const unresolved = !!capture && form.lines.some(line => !data?.receipts.some(receipt => receipt.id === line.goodsReceiptLineId && Number(receipt.available) > 0))
  const formatTime = (value: string) => new Intl.DateTimeFormat(locale, { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) + " UTC"
  const observation = decision && <section aria-label={t("currentObservation")} className="space-y-2 rounded-lg border border-[var(--dash-border)] p-3"><h3 className="font-semibold">{t("currentObservation")}</h3><p className={decision.currentPreparationState === "UNVERIFIED" ? "text-[var(--dash-warning)]" : ""}>{t(`preparationStates.${decision.currentPreparationState}`)}</p><p>{t("observedStatus")}: {t(`invoiceStates.${decision.observedInvoiceStatus}`)}</p><p>{t("observedTotal")}: {decision.observedTotal} {decision.currency}</p>{decision.archived && <p>{t("archivedObservation")}</p>}<p className="text-xs">{t("sourceTime")}: {formatTime(decision.observedAt)}</p></section>
  return <main className="min-w-0 space-y-5 text-[var(--dash-text)]">
    <Link href={`/${locale}/dashboard/purchases/payables`} className="text-sm underline">{t("back")}</Link>
    <header><h1 className="text-2xl font-semibold">{t("title")}</h1><p className="mt-2 max-w-3xl text-[var(--dash-text-soft)]">{t("intro")}</p></header>
    {error && <div role="alert" className={card}><AlertTriangle className="mr-2 inline h-4 w-4" aria-hidden="true" />{error}</div>}
    {pending && <section className={card} aria-live="polite"><p>{t("unknown")}</p><p className="break-all text-sm">{t("request")}: {pending.idempotencyKey}</p><Button onClick={() => { setOpen(true); void submit() }} disabled={busy} className="mt-3">{t("retry")}</Button></section>}
    {decision && <section className={card} aria-live="polite"><h2 className="font-semibold"><CheckCircle2 className="mr-2 inline h-4 w-4" aria-hidden="true" />{t("prepared")}</h2><p>{decision.invoiceNumber} — {decision.total} {decision.currency}</p><p>{t("recordedState")}: {t(decision.preparationStatus === "MATCHED" ? "recordedMatched" : "recordedDisputed")}</p>{observation}<p>{t("noPosting")}</p><Link className="underline" href={`/${locale}/dashboard/purchases/payables/history`}>{t("history")}</Link><Button ref={newButton} className="mt-3 block" onClick={() => { setCapture(null); manualForm.current = null; setForm(empty()); setReceiptFilter(undefined); setKeptDraft(false); setDecision(null); setOpen(false); void load({}) }}>{t("new")}</Button></section>}
    {!decision && <>
      <section className={card}><h2 className="mb-3 text-lg font-semibold">{t("document")}</h2><fieldset disabled={locked} className="space-y-4">
        {keptDraft && <p role="status" className="text-sm text-[var(--dash-text-soft)]">{linkedText("keptInvoiceDraft")}</p>}
        <div className="flex flex-wrap items-end gap-2"><div className="min-w-0 flex-1"><Label htmlFor="invoice-supplier-search">{t("search")}</Label><Input id="invoice-supplier-search" value={search} onChange={e => setSearch(e.target.value)} maxLength={120} /></div><Button variant="secondary" onClick={() => void load({ supplierSearch: search, supplierId: form.supplierId || undefined, ...receiptQuery })} disabled={loading}>{t("find")}</Button></div>
        <div><Label htmlFor="invoice-supplier">{t("supplier")}</Label><select id="invoice-supplier" className="flex h-10 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm" value={form.supplierId} onChange={e => changeSupplier(e.target.value)}><option value="">{t("choose")}</option>{form.supplierId && !data?.suppliers.some(s => s.id === form.supplierId) && <option value={form.supplierId}>{data?.selectedSupplier?.id === form.supplierId ? data.selectedSupplier.name : t("loading")}</option>}{data?.suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select>{data?.supplierNext && <Button variant="ghost" disabled={loading} onClick={() => void load({ supplierSearch: search, supplierAfter: data.supplierNext!, supplierId: form.supplierId || undefined, ...receiptQuery })}>{t("moreSuppliers")}</Button>}</div>
        {captureEnabled && data && !capture && <InvoicePdfCapture key={JSON.stringify([key, form.supplierId])} supplierId={data.selectedSupplier?.id === form.supplierId ? form.supplierId : ""} currency={data.currency} locale={locale} disabled={locked || loading} onApply={applyCapture} />}
        {capture && <section aria-labelledby="invoice-pdf-suggestions" className="space-y-2 rounded-lg border border-[var(--dash-border)] p-3 text-sm">
          <h3 id="invoice-pdf-suggestions" ref={captureHeading} tabIndex={-1} className="font-medium">{captureCopy.suggestions}</h3>
          <p role="status">{capture.warnings.length ? captureCopy.warning : captureCopy.ready}</p>
          {(capture.header.poReference || capture.header.total) && <dl className="grid gap-2 sm:grid-cols-2">
            {capture.header.poReference && <div><dt>{captureCopy.originalPO}</dt><dd className="break-words font-medium">{capture.header.poReference}</dd>{sourcePage(capture.header.sources?.poReference?.page)}</div>}
            {capture.header.total && <div><dt>{captureCopy.originalTotal}</dt><dd className="font-medium tabular-nums">{capture.header.total} {capture.header.currency}</dd>{sourcePage(capture.header.sources?.total?.page)}</div>}
          </dl>}
          <div className="flex flex-wrap items-center gap-3">
            <a href={capture.documentReference} className="underline">{captureCopy.open}</a>
            <Button type="button" variant="ghost" aria-describedby="invoice-capture-manual-help" onClick={returnToManualEntry}>{captureCopy.manual}</Button>
          </div>
          <p id="invoice-capture-manual-help" className="text-xs text-[var(--dash-text-soft)]">{captureCopy.manualHelp}</p>
        </section>}
        <div className="grid gap-4 sm:grid-cols-2">
          {([['invoiceNumber','number','text'],['invoiceDate','date','date'],['dueDate','due','date'],['currency','currency','text'],['documentReference','reference','url']] as const).map(([field,label,type]) => <div key={field} className={field === 'documentReference' ? 'sm:col-span-2' : ''}><Label htmlFor={`invoice-${field}`}>{t(label)}</Label><Input id={`invoice-${field}`} type={type} className={inputClass} value={form[field]} maxLength={field === 'documentReference' ? 1000 : 80} readOnly={field === 'currency' || (field === 'documentReference' && !!capture)} onChange={e => change(field,e.target.value)} />{sourcePage(capture?.header.sources?.[field]?.page)}</div>)}
        </div>
        <div>{!capture && <><Label htmlFor="invoice-file">{t("file")}</Label><Input id="invoice-file" type="file" onChange={e => void chooseFile(e.target.files?.[0])} aria-describedby="invoice-file-help" /><p id="invoice-file-help" className="mt-2 text-sm text-[var(--dash-text-soft)]">{t("fileHelp")}</p></>}<p className="mt-2 break-all text-xs">{t("hash")}: {form.documentSha256 || t("chooseFile")}</p></div>
      </fieldset></section>
      <section className={card}><h2 className="text-lg font-semibold">{t("receipts")}</h2><p className="my-2 text-sm text-[var(--dash-text-soft)]">{t("receiptHelp")}</p>
        {receiptFilter && <div className="my-2 flex flex-wrap items-center gap-2">
          <span className="text-sm text-[var(--dash-text-soft)]">{linkedText("linkedReceipt")}</span>
          <Button variant="ghost" disabled={locked || loading} onClick={() => {
            setReceiptFilter(undefined)
            void load({ supplierId: form.supplierId || undefined })
          }}>{linkedText("showOtherReceipts")}</Button>
        </div>}
        {loading ? <p role="status">{t("loading")}</p> : <><Button variant="outline" disabled={locked} onClick={() => void load({ supplierId: form.supplierId || undefined, ...receiptQuery })}>{t("refresh")}</Button>{data && <p className="mt-2 text-xs">{t("sourceTime")}: {formatTime(data.checkedAt)}</p>}</>}
        {!loading && data && !data.receipts.length && <p className="mt-3">{t("empty")}</p>}
        <fieldset disabled={locked || loading} className="mt-3 space-y-2">{!capture && data?.receipts.map(row => <label key={row.id} className="flex items-start gap-3 rounded-lg border border-[var(--dash-border)] p-3"><input className="mt-1 h-4 w-4 shrink-0 accent-[var(--dash-brand)]" type="checkbox" checked={form.lines.some(line => line.goodsReceiptLineId === row.id)} disabled={Number(row.available) <= 0} onChange={e => change("lines", e.target.checked ? [...form.lines, { goodsReceiptLineId: row.id, description: locale === "fr" ? row.descriptionFr : row.description, quantity: "", unitCost: row.unitCost, taxRate: row.commercialBasis?.taxRate ?? row.taxRate ?? "" }] : form.lines.filter(line => line.goodsReceiptLineId !== row.id))} /><span className="min-w-0 break-words">{row.receiptNumber} · {row.orderNumber}<br />{locale === "fr" ? row.descriptionFr : row.description}<br /><span className="text-sm text-[var(--dash-text-soft)]">{t("available")}: {row.available}</span></span></label>)}{data?.receiptNext && <Button variant="ghost" onClick={() => void load({ supplierId: form.supplierId, receiptAfter: data.receiptNext!, ...receiptQuery })}>{t("moreReceipts")}</Button>}</fieldset>
        {unresolved && <p role="status" className="mt-3 text-sm text-[var(--dash-text-soft)]">{captureCopy.resolve}</p>}
        <fieldset disabled={locked} className="mt-4 space-y-4">
          {form.lines.map((line, index) => {
            const row = data?.receipts.find(receipt => receipt.id === line.goodsReceiptLineId)
            return <div key={capture ? `${capture.id}-${index}` : line.goodsReceiptLineId} className="rounded-lg border border-[var(--dash-border)] p-3">
              <h3 className="mb-2 font-medium">{t("line")} {index + 1}</h3>
              {capture && <div className="mb-3">
                <Label htmlFor={`invoice-line-${index}-receipt`}>{captureCopy.receipt} · {t("line")} {index + 1}</Label>
                <select id={`invoice-line-${index}-receipt`} value={line.goodsReceiptLineId} disabled={loading} className="dashboard-select w-full min-w-0"
                  onChange={e => change("lines", form.lines.map((old, i) => i === index ? { ...old, goodsReceiptLineId: e.target.value } : old))}>
                  <option value="">{captureCopy.unmatched}</option>
                  {data?.receipts.filter(receipt => Number(receipt.available) > 0 && !form.lines.some((other, i) => i !== index && other.goodsReceiptLineId === receipt.id)).map(receipt =>
                    <option key={receipt.id} value={receipt.id}>{receipt.receiptNumber} · {receipt.orderNumber} · {locale === "fr" ? receipt.descriptionFr : receipt.description} · {t("available")} {receipt.available}</option>)}
                </select>
              </div>}
              <div className="grid gap-3 sm:grid-cols-2">
                {(["description", "quantity", "unitCost", "taxRate", "taxAmount", ...invoiceChargeFields] as const).map(field => {
                  const isCharge = field === "discount" || field === "freight"
                  const suggestion = !capture && isCharge ? suggestedInvoiceCharge(row, line.quantity, field) : undefined
                  return <div key={field}>
                    <Label htmlFor={`invoice-line-${index}-${field}`}>{t(field === "unitCost" ? "cost" : field)}{(isCharge || field === "taxAmount") && form.currency ? ` (${form.currency})` : ""}</Label>
                    <Input id={`invoice-line-${index}-${field}`} value={line[field] ?? suggestion ?? ""} inputMode={field === "description" ? "text" : "decimal"} maxLength={field === "description" ? 240 : 20} onChange={e => change("lines", form.lines.map((old, i) => i === index ? { ...old, [field]: field === "description" ? e.target.value : e.target.value.replace(",", ".") } : old))} />
                    {sourcePage(capture?.lines[index]?.sources?.[field]?.page)}
                  </div>
                })}
              </div>
              {!capture && <Button variant="ghost" className="mt-2" onClick={() => change("lines", form.lines.filter((_, i) => i !== index))}>{t("remove")}</Button>}
            </div>
          })}
          <div><Label htmlFor="invoice-notes">{t("notes")}</Label><Textarea id="invoice-notes" value={form.notes} maxLength={1000} onChange={e => change("notes", e.target.value)} /></div>
        </fieldset>
      </section><div className="pb-6"><Button ref={reviewButton} onClick={() => void review()} disabled={locked || loading || !data || !form.lines.length || unresolved}>{t("review")}</Button></div>
    </>}
    <Dialog open={open} onOpenChange={value => { if (!busy) { setOpen(value); if (!value && !pending) setPreview(null) } }}><DialogContent closeLabel={locale === "fr" ? "Fermer" : "Close"} closeDisabled={busy} onCloseAutoFocus={event => { const target = decision ? newButton.current : reviewButton.current; if (target && !target.disabled) { event.preventDefault(); target.focus() } }} className="dashboard-landing-theme dark max-h-[90dvh] min-w-0 max-w-2xl overflow-y-auto text-[var(--dash-text)] [overflow-wrap:anywhere] [&>*]:min-w-0"><DialogHeader><DialogTitle>{t(decision ? "prepared" : "reviewTitle")}</DialogTitle><DialogDescription>{t(decision ? "observationHelp" : pending ? "recoveryHelp" : "reviewHelp")}</DialogDescription></DialogHeader>
      {error && <p role="alert" className="break-words">{error}</p>}
      {preview && <div className="space-y-3">
        <p>{preview.supplierName} · {preview.draft.invoiceNumber}</p>
        <dl className="grid grid-cols-2 gap-2">{(["subtotal", "tax", "total"] as const).map(field => <div key={field}><dt>{t(field)}</dt><dd className="font-semibold">{preview[field]} {preview.draft.currency}</dd></div>)}</dl>
        {Number(preview.variance) > 0 && <p><AlertTriangle className="mr-2 inline h-4 w-4" aria-hidden="true" />{t("variance")}: {preview.variance} {preview.draft.currency}</p>}
        {preview.lines.some(line => varianceFields.some(field => Math.abs(Number(line[field])) > 0)) && <ul className="space-y-1 text-sm">
          {preview.lines.flatMap((line, index) => varianceFields.filter(field => Math.abs(Number(line[field])) > 0).map(field => <li key={line.id + field}>{t("line")} {index + 1} · {t(field)}: {line[field]} {preview.draft.currency}</li>))}
        </ul>}
        <p className="break-all text-sm">{t("reference")}: {preview.draft.documentReference}</p>
        <p className="break-all text-xs">{t("hash")}: {preview.draft.documentSha256}</p>
      </div>}
      {pending && <p className="break-all text-sm">{t("request")}: {pending.idempotencyKey}</p>}
      {preview && <ul className="space-y-2 text-sm">{preview.lines.map((line, index) => {
        const draft = preview.draft.lines[index]
        return <li key={`${line.id}-${index}`} className="rounded-lg border border-[var(--dash-border)] p-3">
          <p className="font-medium">{draft.description}</p>
          <p>{t("quantity")}: {line.quantity} · {t("available")}: {line.available}</p>
          <p>{t("cost")}: {draft.unitCost} · {t("taxRate")}: {draft.taxRate}</p>
          {(["taxAmount", ...invoiceChargeFields] as const).map(field => draft[field] !== undefined && <p key={field}>{t(field)}: {draft[field]} {preview.draft.currency}</p>)}
          <p>{t("total")}: {line.total} {preview.draft.currency}</p>
        </li>
      })}</ul>}
      {decision && <div className="space-y-3"><p><Clock className="mr-2 inline h-4 w-4" aria-hidden="true" />{t("recordedState")}: {t(decision.preparationStatus === 'MATCHED' ? 'recordedMatched' : 'recordedDisputed')}</p><p>{decision.invoiceNumber}: {decision.total} {decision.currency}</p><p>{t("noPosting")}</p><p className="break-all text-sm">{t("request")}: {decision.requestReference}</p><p>{t("recorded")}: {formatTime(decision.recordedAt)}</p>{observation}</div>}
      {!decision && <div className="flex flex-wrap gap-2"><Button onClick={() => void submit()} disabled={busy}>{t(pending ? "retry" : "confirm")}</Button>{!pending && <Button variant="outline" disabled={busy} onClick={() => { setOpen(false); setPreview(null) }}>{t("edit")}</Button>}</div>}
    </DialogContent></Dialog>
  </main>
}
