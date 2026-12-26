"use client"
import { useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { paymentEligibilityDenial } from "./payment-reconciliation-copy"
import { useLocale, useTranslations } from "next-intl"
import { z } from "zod"
import { AlertTriangle, FileClock, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { loadSupplierPaymentSources, loadSupplierPaymentRequests, loadSupplierPaymentRequestHistory, reviewSupplierPaymentRequest, submitSupplierPaymentRequest, reviewSupplierPaymentApproval, confirmSupplierPaymentApproval } from "@/actions/purchasing/payment-request.actions"
import { paymentRequestDraftSchema, paymentRequestCommandSchema, paymentRequestApprovalSchema, type PaymentRequestDraft, type PaymentRequestCommand, type PaymentRequestApproval, type PaymentRequestPreview, type PaymentSourcesQuery } from "@/services/purchasing/payment-request-contracts"

type Sources = Extract<Awaited<ReturnType<typeof loadSupplierPaymentSources>>, {success:true}>["data"]
type Queue = Extract<Awaited<ReturnType<typeof loadSupplierPaymentRequests>>, {success:true}>["data"]
type History = Extract<Awaited<ReturnType<typeof loadSupplierPaymentRequestHistory>>, {success:true}>["data"]
type Outcome = Extract<Awaited<ReturnType<typeof confirmSupplierPaymentApproval>>, {success:true}>["data"]
const text = z.string().max(1200)
const formSchema = z.object({ supplierId:text, bankAccountId:text, method:z.enum(["CASH","CARD","MOBILE_MONEY","BANK_TRANSFER","CREDIT","STORE_CREDIT","CHEQUE","MIXED"]), paymentDate:text, documentReference:text, documentSha256:text, notes:text, allocations:z.array(z.object({supplierInvoiceId:text,amount:text}).strict()).max(100) }).strict()
type Form = z.infer<typeof formSchema>
const empty = ():Form => ({supplierId:"",bankAccountId:"",method:"BANK_TRANSFER",paymentDate:"",documentReference:"",documentSha256:"",notes:"",allocations:[]})
const denied = (code?:string) => ["FORBIDDEN","AUTH_REQUIRED","TENANT_SCOPE_VIOLATION"].includes(code ?? "")
export const paymentWorkspaceStorageKey = (org:string,actor:string,mode:string) => `stoquify:payment-request:${JSON.stringify([org,actor,mode])}`
const panel = "rounded-xl border border-[var(--dash-border)] bg-[var(--dash-surface)] p-4 sm:p-6"
const action = "h-auto min-h-10 whitespace-normal"

type PaymentRequestWorkbenchProps = { organizationId: string; actorId: string; mode: "request" | "approve"; canViewWorkbench?: boolean }

export function PaymentRequestWorkbench(props: PaymentRequestWorkbenchProps) {
  return <PaymentWorkspace key={paymentWorkspaceStorageKey(props.organizationId, props.actorId, props.mode)} {...props}/>
}
function PaymentWorkspace({ organizationId, actorId, mode, canViewWorkbench = true }: PaymentRequestWorkbenchProps) {
  const t=useTranslations("paymentRequest"),locale=useLocale(),key=paymentWorkspaceStorageKey(organizationId,actorId,mode)
  const bankText=useTranslations("supplierBank")
  const [form,setForm]=useState<Form>(empty),[sources,setSources]=useState<Sources|null>(null),[queue,setQueue]=useState<Queue|null>(null),[history,setHistory]=useState<History|null>(null)
  const [search,setSearch]=useState(""),[queueSearch,setQueueSearch]=useState(""),[all,setAll]=useState(mode==="request"),[loading,setLoading]=useState(false),[queueLoading,setQueueLoading]=useState(false),[historyLoading,setHistoryLoading]=useState(false)
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[queueError,setQueueError]=useState(""),[historyError,setHistoryError]=useState(""),[hydrated,setHydrated]=useState(false)
  const [preview,setPreview]=useState<(PaymentRequestPreview & {paymentRequestId?:string; operation?:"APPROVE"|"BIND_BANK_ROUTE"; routeLabel?:string|null})|null>(null),[pending,setPending]=useState<PaymentRequestCommand|PaymentRequestApproval|null>(null),[outcome,setOutcome]=useState<Outcome|null>(null)
  const [open,setOpen]=useState(false),[password,setPassword]=useState(""),[needsPassword,setNeedsPassword]=useState(false)
  const generation=useRef(0),sourceSequence=useRef(0),queueSequence=useRef(0),historySequence=useRef(0),inFlight=useRef(false),returnFocus=useRef<HTMLButtonElement|null>(null)
  const invalidate=useCallback(()=>{generation.current++},[])
  const scopeMatches=(data:{organizationId:string;actorId:string})=>data.organizationId===organizationId&&data.actorId===actorId
  const explain=(code?:string)=>paymentEligibilityDenial(locale,code) ?? t(denied(code)?"denied":code==="FRESH_AUTH_REQUIRED"?"freshRequired":code==="SOD_VIOLATION"?"independent":code==="REVIEW_REQUIRED"?"evidence":code==="CONCURRENCY_CONFLICT"?"retryConflict":code==="CONFLICT"?"stale":(code==="IDEMPOTENCY_CONFLICT"||code==="DUPLICATE_KEY_CONFLICT")?"conflict":code==="VALIDATION_ERROR"?"invalid":code==="NOT_FOUND"||code==="BUSINESS_RULE_VIOLATION"?"conditions":"unknown")
  function clearPrivate(){generation.current++;inFlight.current=false;setBusy(false);setLoading(false);setQueueLoading(false);setHistoryLoading(false);setSources(null);setQueue(null);setHistory(null);setForm(empty());setPreview(null);setPending(null);setOutcome(null);setPassword("");setOpen(false);setHydrated(false);try{sessionStorage.removeItem(key);sessionStorage.removeItem(key+":draft")}catch{/* Clear memory even when storage is unavailable. */}}
  async function loadSources(query:PaymentSourcesQuery={}){
    const current=generation.current,sequence=++sourceSequence.current;setLoading(true);setError("")
    const currentCurrency = query.supplierId === form.supplierId ? sources?.invoices.find(row => form.allocations.some(a => a.supplierInvoiceId === row.id))?.currency : undefined
    const criteria = { ...(currentCurrency ? {currency:currentCurrency} : {}), ...(form.paymentDate ? {paymentDate:form.paymentDate} : {}), ...query }
    try{const result=await loadSupplierPaymentSources(criteria);if(current!==generation.current||sequence!==sourceSequence.current)return
      if(!result.success){setSources(null);setError(explain(result.code));if(denied(result.code))clearPrivate();return}
      if(!scopeMatches(result.data)){clearPrivate();setError(t("denied"));return}
      setSources(previous=>({...result.data,suppliers:query.supplierAfter?[...(previous?.suppliers??[]),...result.data.suppliers]:result.data.suppliers,invoices:query.invoiceAfter?[...(previous?.invoices??[]),...result.data.invoices]:result.data.invoices,banks:query.bankAfter?[...(previous?.banks??[]),...result.data.banks]:result.data.banks}))
    }catch{if(current===generation.current&&sequence===sourceSequence.current){setSources(null);setError(t("loadFailed"))}}finally{if(current===generation.current&&sequence===sourceSequence.current)setLoading(false)}
  }
  async function loadQueue(after?:string){
    const current=generation.current,sequence=++queueSequence.current;setQueueLoading(true);setQueueError("")
    try{const result=await loadSupplierPaymentRequests({search:queueSearch,status:all?"ALL":"DRAFT",after},mode);if(current!==generation.current||sequence!==queueSequence.current)return
      if(!result.success){setQueue(null);setQueueError(explain(result.code));if(denied(result.code))clearPrivate();return}
      if(!scopeMatches(result.data)){clearPrivate();setQueueError(t("denied"));return}
      setQueue(previous=>({...result.data,rows:after?[...(previous?.rows??[]),...result.data.rows]:result.data.rows}))
    }catch{if(current===generation.current&&sequence===queueSequence.current){setQueue(null);setQueueError(t("loadFailed"))}}finally{if(current===generation.current&&sequence===queueSequence.current)setQueueLoading(false)}
  }
  async function loadHistory(id:string){
    const current=generation.current,sequence=++historySequence.current;setHistoryLoading(true);setHistoryError("");setHistory(null)
    try{const result=await loadSupplierPaymentRequestHistory(id,mode);if(current!==generation.current||sequence!==historySequence.current)return
      if(!result.success){setHistoryError(explain(result.code));if(denied(result.code))clearPrivate();return}
      if(!scopeMatches(result.data)||result.data.paymentRequestId!==id){clearPrivate();setHistoryError(t("denied"));return}setHistory(result.data)
    }catch{if(current===generation.current&&sequence===historySequence.current)setHistoryError(t("loadFailed"))}finally{if(current===generation.current&&sequence===historySequence.current)setHistoryLoading(false)}
  }
  const loadSourcesRef=useRef(loadSources),loadQueueRef=useRef(loadQueue);loadSourcesRef.current=loadSources;loadQueueRef.current=loadQueue
  useEffect(()=>{
    let supplierId="", restoredDate=""
    try{const raw=sessionStorage.getItem(key),draft=sessionStorage.getItem(key+":draft");if(draft&&draft.length<200000&&mode==="request"){const parsed=formSchema.safeParse(JSON.parse(draft));if(parsed.success){setForm(parsed.data);supplierId=parsed.data.supplierId;restoredDate=parsed.data.paymentDate}}
      if(raw&&raw.length<200000){const parsed=(mode==="request"?paymentRequestCommandSchema:paymentRequestApprovalSchema).safeParse(JSON.parse(raw));if(parsed.success){setPending(parsed.data);setOpen(true);setNeedsPassword(true);if("draft"in parsed.data){setForm({...empty(),...parsed.data.draft,notes:parsed.data.draft.notes??""});supplierId=parsed.data.draft.supplierId;restoredDate=parsed.data.draft.paymentDate}}}
    }catch{setError(t("storage"))}setHydrated(true);if(mode==="request")void loadSourcesRef.current({supplierId:supplierId||undefined,...(restoredDate?{paymentDate:restoredDate}:{})});void loadQueueRef.current()
    return invalidate
  // A keyed workspace isolates identity and mode; generation invalidates unmounted responses.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[key,mode,invalidate])
  useEffect(()=>{if(!hydrated||mode!=="request"||pending||outcome)return;try{sessionStorage.setItem(key+":draft",JSON.stringify(form))}catch{setError(t("storage"))}},[form,hydrated,key,mode,pending,outcome,t])
  function change<K extends keyof Form>(field:K,value:Form[K]){setForm(previous=>({...previous,[field]:value}));setPreview(null);setError("")}
  function chooseSupplier(id:string){setForm(previous=>({...previous,supplierId:id,bankAccountId:"",allocations:[]}));setPreview(null);void loadSources({search,supplierId:id||undefined})}
  function toggleInvoice(id: string, checked: boolean) {
    const allocations = checked ? [...form.allocations, {supplierInvoiceId:id,amount:""}] : form.allocations.filter(a=>a.supplierInvoiceId!==id)
    change("allocations", allocations)
    const currency = sources?.invoices.find(row=>allocations.some(a=>a.supplierInvoiceId===row.id))?.currency
    if (currency !== sources?.eligibilityCurrency) void loadSources({search,supplierId:form.supplierId,currency})
  }
  async function hashFile(file?:File){if(!file)return;const current=generation.current;if(file.size>20*1024*1024){setError(t("fileLarge"));return}setBusy(true);inFlight.current=true;try{const bytes=await crypto.subtle.digest("SHA-256",await file.arrayBuffer());if(current===generation.current)change("documentSha256",Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,"0")).join(""))}catch{if(current===generation.current)setError(t("hashFailed"))}finally{if(current===generation.current){setBusy(false);inFlight.current=false}}}
  async function review(id?:string){
    if(inFlight.current||pending)return;const current=generation.current;setError("");setOutcome(null)
    const draft=mode==="request"?paymentRequestDraftSchema.safeParse(form):null;if(mode==="request"&&!draft?.success){setError(t("invalid"));return}
    inFlight.current=true;setBusy(true)
    try{const result=mode==="request"?await reviewSupplierPaymentRequest(draft!.data as PaymentRequestDraft):await reviewSupplierPaymentApproval(id!);if(current!==generation.current)return
      if(!result.success){setError(explain(result.code));if(denied(result.code))clearPrivate();return}
      if(!scopeMatches(result.data)){clearPrivate();setError(t("denied"));return}setPreview(result.data);setNeedsPassword(!result.data.fresh);setOpen(true)
    }catch{if(current===generation.current)setError(t("loadFailed"))}finally{if(current===generation.current){inFlight.current=false;setBusy(false)}}
  }
  async function confirm(){
    if(inFlight.current||(!pending&&!preview))return;const current=generation.current
    const command=pending??(mode==="request"?{draft:preview!.draft,expectedRevision:preview!.revision,idempotencyKey:crypto.randomUUID()}:{paymentRequestId:preview!.paymentRequestId!,expectedRevision:preview!.revision,idempotencyKey:crypto.randomUUID()})
    try{sessionStorage.setItem(key,JSON.stringify(command));setPending(command)}catch{setError(t("storage"));return}inFlight.current=true;setBusy(true);setError("")
    try{if(needsPassword){const assurance=await stepUpWithPasswordAction({password});setPassword("");if(current!==generation.current)return;if(!assurance.success){setError(t("passwordFailed"));return}setNeedsPassword(false)}
      const result="draft"in command?await submitSupplierPaymentRequest(command):await confirmSupplierPaymentApproval(command);if(current!==generation.current)return
      if(!result.success){setError(explain(result.code));if(denied(result.code))clearPrivate();else if(result.code==="FRESH_AUTH_REQUIRED")setNeedsPassword(true);else if(paymentEligibilityDenial(locale,result.code)||["CONFLICT","DUPLICATE_KEY_CONFLICT","VALIDATION_ERROR","BUSINESS_RULE_VIOLATION","NOT_FOUND","SOD_VIOLATION","REVIEW_REQUIRED"].includes(result.code)){try{sessionStorage.removeItem(key)}catch{/* Same exact retry remains safe. */}setPending(null);setPreview(null);setOpen(false)}return}
      if(!scopeMatches(result.data)||result.data.requestReference!==command.idempotencyKey||result.data.reviewedRevision!==command.expectedRevision||(!("draft"in command)&&result.data.paymentRequestId!==command.paymentRequestId)){setError(t("unknown"));return}
      setOutcome(result.data);setPreview(null);setPending(null);setOpen(true);try{sessionStorage.removeItem(key);sessionStorage.removeItem(key+":draft")}catch{/* Retained command can only replay the same outcome. */}void loadQueue();void loadHistory(result.data.paymentRequestId)
    }catch{if(current===generation.current)setError(t("unknown"))}finally{if(current===generation.current){inFlight.current=false;setBusy(false)}}
  }
  const locked=busy||!!pending,methods=["BANK_TRANSFER","MOBILE_MONEY","CASH","CARD","CHEQUE","CREDIT","STORE_CREDIT","MIXED"] as const
  const eligibility = sources?.methodEligibility ?? []
  const selectedMethod = eligibility.find(row=>row.method===form.method)
  const unavailable = eligibility.filter(row=>!row.eligible && row.method!==form.method)
  const selectedCurrency = sources?.invoices.find(row=>row.id===form.allocations[0]?.supplierInvoiceId)?.currency
  useEffect(()=>{
    if (mode==="request" && hydrated && !loading && !pending && !outcome && selectedCurrency && selectedCurrency!==sources?.eligibilityCurrency) {
      void loadSourcesRef.current({search,supplierId:form.supplierId||undefined,currency:selectedCurrency})
    }
  },[mode,hydrated,loading,pending,outcome,selectedCurrency,sources?.eligibilityCurrency,search,form.supplierId])
  const time=(value:string)=>new Date(value).toLocaleString(locale),status=(value:string)=>t(`statuses.${value}`)
  const reset=()=>{setOutcome(null);setForm(empty());setPreview(null);setError("");setOpen(false);void loadSources()}
  return <main className="space-y-5 text-[var(--dash-text)]" aria-busy={busy}>
    <header className="space-y-2">{canViewWorkbench && <Link className="text-sm text-[var(--dash-brand)] underline" href={`/${locale}/dashboard/purchases/payables`}>{t("back")}</Link>}<h1 className="text-2xl font-semibold sm:text-3xl">{t(mode==="request"?"title":"approveTitle")}</h1><p className="max-w-3xl text-[var(--dash-text-soft)]">{t(mode==="request"?"intro":"approveIntro")}</p></header>
    {!open&&error&&<p role="alert" className={`${panel} border-[var(--dash-warning)]`}><AlertTriangle className="mr-2 inline h-5 w-5" aria-hidden="true"/>{error}</p>}
    {pending&&<section className={panel}><p role="status">{t("pending")}</p><Button className={`mt-3 ${action}`} onClick={()=>setOpen(true)}>{t("retry")}</Button></section>}
    {outcome&&!open&&<section className={panel}><p role="status">{t("recorded")}: {status(outcome.status)}</p><p>{t("notSettlement")}</p>{mode==="request"&&<Button className={`mt-3 ${action}`} onClick={reset}>{t("newRequest")}</Button>}</section>}
    {mode==="request"&&!outcome&&<section className={panel} aria-labelledby="payment-terms"><h2 id="payment-terms" className="text-lg font-semibold">{t("terms")}</h2>
      <form className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={event=>{event.preventDefault();void loadSources({search,supplierId:form.supplierId||undefined})}}><div className="min-w-0 flex-1"><Label htmlFor="payment-search">{t("supplierSearch")}</Label><Input id="payment-search" value={search} onChange={e=>setSearch(e.target.value)} maxLength={120} disabled={locked||loading}/></div><Button variant="outline" className={action} disabled={locked||loading}>{t("refresh")}</Button></form>
      {loading&&<p role="status" className="mt-3">{t("loading")}</p>}
      <fieldset disabled={locked||loading} className="mt-4 space-y-4"><legend className="sr-only">{t("terms")}</legend>
        <div><Label htmlFor="payment-supplier">{t("supplier")}</Label><select id="payment-supplier" className="dashboard-control mt-1 min-h-10 w-full rounded-md border p-2" value={form.supplierId} onChange={e=>chooseSupplier(e.target.value)}><option value="">{t("choose")}</option>{sources?.supplier&&!sources.suppliers.some(row=>row.id===sources.supplier!.id)&&<option value={sources.supplier.id}>{sources.supplier.name}</option>}{sources?.suppliers.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select>{sources?.supplierNext&&<Button variant="outline" className={`mt-2 ${action}`} onClick={()=>void loadSources({search,supplierId:form.supplierId||undefined,supplierAfter:sources.supplierNext!})}>{t("moreSuppliers")}</Button>}{sources&&!sources.suppliers.length&&!sources.supplier&&<p className="mt-2 text-sm">{t("noSuppliers")}</p>}</div>
        <div>
          <Label htmlFor="payment-bank">{t("destination")}</Label><select id="payment-bank" className="dashboard-control mt-1 min-h-10 w-full rounded-md border p-2" value={form.bankAccountId} onChange={e=>change("bankAccountId",e.target.value)} disabled={!sources?.supplier}><option value="">{t("choose")}</option>{sources?.banks.map(row=><option key={row.id} value={row.id}>{row.label||t("maskedDestination")}</option>)}</select>
          {sources?.bankNext&&<Button variant="outline" className={`mt-2 ${action}`} onClick={()=>void loadSources({search,supplierId:form.supplierId,bankAfter:sources.bankNext!})}>{t("moreDestinations")}</Button>}
          {sources?.supplier&&!sources.banks.length&&<p className="mt-2 text-sm">{t("noDestinations")}</p>}
          {sources?.pendingBankChange&&<p role="status" className="mt-2 text-[var(--dash-warning)]">{t("pendingDestination")}</p>}
          {sources?.supplier?.id === form.supplierId && sources.canManageSupplierBank &&
            <Link prefetch={false} href={`/${locale}/dashboard/suppliersSystem/${encodeURIComponent(form.supplierId)}/bank?from=payment`} className="mt-2 inline-flex min-h-11 items-center text-sm font-medium text-[var(--dash-brand)] underline">{bankText("open")}</Link>}
        </div>
        <div className="grid gap-4 sm:grid-cols-2"><div><Label htmlFor="payment-method">{t("method")}</Label><select id="payment-method" className="dashboard-control mt-1 min-h-10 w-full rounded-md border p-2" value={form.method} onChange={e=>change("method",e.target.value as Form["method"])}>{methods.map(value=><option key={value} value={value} disabled={!eligibility.some(row=>row.method===value && row.eligible)}>{t(`methods.${value}`)}</option>)}</select></div><div><Label htmlFor="payment-date">{t("date")}</Label><Input id="payment-date" type="date" value={form.paymentDate} onChange={e=>{const paymentDate=e.target.value;change("paymentDate",paymentDate);void loadSources({search,supplierId:form.supplierId||undefined,paymentDate:paymentDate||undefined})}}/></div></div>
        {selectedMethod?.eligible && selectedMethod.proof && <p className="text-sm">{t(`eligibility.proof.${selectedMethod.proof}`)}</p>}
        {selectedMethod && !selectedMethod.eligible && <p role="status" className="text-sm text-[var(--dash-warning)]">{selectedMethod.reasonCode && t(`eligibility.reason.${selectedMethod.reasonCode}`)} {selectedMethod.nextActionCode && t(`eligibility.nextAction.${selectedMethod.nextActionCode}`)}</p>}
        {sources && !eligibility.length && <p role="status">{t("eligibility.eligibilityLoading")}</p>}
        {unavailable.length > 0 && <details className="text-sm"><summary className="cursor-pointer font-medium">{t("eligibility.eligibilityTitle")}</summary>
          <ul className="mt-2 space-y-2">{unavailable.map(row=><li key={row.method}><strong>{t(`methods.${row.method}`)}</strong> · {row.reasonCode && t(`eligibility.reason.${row.reasonCode}`)} {row.nextActionCode && t(`eligibility.nextAction.${row.nextActionCode}`)}</li>)}</ul>
        </details>}
        <fieldset className="space-y-3"><legend className="font-medium">{t("invoices")}</legend><p className="text-sm text-[var(--dash-text-soft)]">{t("allocationHelp")}</p>{sources?.supplier&&!sources.invoices.length&&<p>{t("noInvoices")}</p>}{sources?.invoices.map(row=>{const selected=form.allocations.find(value=>value.supplierInvoiceId===row.id);return <div key={row.id} className={`rounded-lg border p-3 ${selected?'border-[var(--dash-brand)] bg-[var(--dash-brand-soft)]':'border-[var(--dash-border)]'}`}><label className="flex items-start gap-3"><input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-[var(--dash-brand)]" checked={!!selected} disabled={Number(row.available)<=0&&!selected} onChange={e=>toggleInvoice(row.id,e.target.checked)}/><span className="min-w-0 break-words"><span className="font-medium">{row.number}</span><span className="block text-sm">{t("available")}: {row.available} {row.currency}</span></span></label>{selected&&<div className="mt-3"><Label htmlFor={`amount-${row.id}`}>{t("amountFor",{invoice:row.number})}</Label><Input id={`amount-${row.id}`} inputMode="decimal" value={selected.amount} onChange={e=>change("allocations",form.allocations.map(value=>value.supplierInvoiceId===row.id?{...value,amount:e.target.value}:value))}/></div>}</div>})}{sources?.invoiceNext&&<Button variant="outline" className={action} onClick={()=>void loadSources({search,supplierId:form.supplierId,invoiceAfter:sources.invoiceNext!})}>{t("moreInvoices")}</Button>}{form.allocations.filter(row=>!sources?.invoices.some(invoice=>invoice.id===row.supplierInvoiceId)).map(row=><div key={row.supplierInvoiceId} className="rounded-lg border border-[var(--dash-border)] p-3"><p className="break-all text-sm">{t("retainedAllocation")}: {row.amount} · {row.supplierInvoiceId}</p><Button variant="outline" className={`mt-2 ${action}`} onClick={()=>change("allocations",form.allocations.filter(value=>value.supplierInvoiceId!==row.supplierInvoiceId))}>{t("remove")}</Button></div>)}</fieldset>
        <div><Label htmlFor="payment-document">{t("document")}</Label><Input id="payment-document" type="url" value={form.documentReference} onChange={e=>change("documentReference",e.target.value)} maxLength={1000}/><p className="mt-1 text-sm text-[var(--dash-text-soft)]">{t("documentHelp")}</p></div>
        <div><Label htmlFor="payment-file">{t("file")}</Label><Input id="payment-file" type="file" onChange={e=>void hashFile(e.target.files?.[0])}/><p className="mt-1 text-sm text-[var(--dash-text-soft)]">{t("fileHelp")}</p></div>
        <div><Label htmlFor="payment-hash">{t("hash")}</Label><Input id="payment-hash" className="font-mono text-xs" value={form.documentSha256} onChange={e=>change("documentSha256",e.target.value)} maxLength={64}/></div>
        <div><Label htmlFor="payment-notes">{t("notes")}</Label><Textarea id="payment-notes" value={form.notes} onChange={e=>change("notes",e.target.value)} maxLength={1000}/></div>
      </fieldset><Button className={`dashboard-button-primary mt-4 ${action}`} disabled={locked||loading||!selectedMethod?.eligible||!sources||sources.pendingBankChange||!sources.banks.some(row=>row.id===form.bankAccountId)||!form.allocations.length} onClick={e=>{returnFocus.current=e.currentTarget;void review()}}>{t("review")}</Button>
      {sources&&<p className="mt-3 text-xs text-[var(--dash-text-soft)]">{t("checked")}: {time(sources.checkedAt)}</p>}
    </section>}
    <section className={panel} aria-labelledby="payment-queue"><h2 id="payment-queue" className="text-lg font-semibold">{t(mode==="request"?"myRequests":"queue")}</h2><form className="my-4 flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={e=>{e.preventDefault();void loadQueue()}}><div className="min-w-0 flex-1"><Label htmlFor="queue-search">{t("queueSearch")}</Label><Input id="queue-search" value={queueSearch} onChange={e=>setQueueSearch(e.target.value)} maxLength={120} disabled={locked||queueLoading}/></div><label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={all} onChange={e=>setAll(e.target.checked)} disabled={locked||queueLoading}/>{t("allStates")}</label><Button variant="outline" className={action} disabled={locked||queueLoading}>{t("refreshRequests")}</Button></form>
      {queueLoading&&<p role="status">{t("loading")}</p>}{queueError&&<p role="alert">{queueError}</p>}{!queueLoading&&queue?.rows.length===0&&<p>{t("empty")}</p>}
      <ul className="space-y-3">{queue?.rows.map(row=><li key={row.id} className="rounded-lg border border-[var(--dash-border)] p-3"><p className="break-words font-medium">{row.number}</p><p className="break-words text-sm">{row.supplierName}</p><p>{row.amount} {row.currency} · {status(row.status)}</p>{mode==="approve"&&row.independentApproverRequired&&(row.status==="DRAFT"||row.operation==="BIND_BANK_ROUTE")&&<p className="mt-1 text-sm text-[var(--dash-warning)]">{t("independent")}</p>}<div className="mt-3 flex flex-wrap gap-2">{mode==="approve"&&(row.status==="DRAFT"||row.operation==="BIND_BANK_ROUTE")&&<Button className={`dashboard-button-primary ${action}`} disabled={locked||queueLoading||row.independentApproverRequired} onClick={e=>{returnFocus.current=e.currentTarget;void review(row.id)}}>{t(row.operation==="BIND_BANK_ROUTE"?"eligibility.binding.title":"reviewRequest")}</Button>}<Button variant="outline" className={action} disabled={locked||historyLoading} onClick={()=>void loadHistory(row.id)}>{t("history")}</Button></div></li>)}</ul>
      {queue?.next&&<Button variant="outline" className={`mt-3 ${action}`} disabled={locked||queueLoading} onClick={()=>void loadQueue(queue.next!)}>{t("moreRequests")}</Button>}{queue&&<p className="mt-3 text-xs text-[var(--dash-text-soft)]">{t("checked")}: {time(queue.checkedAt)}</p>}
    </section>
    {(history||historyLoading||historyError)&&<section className={panel} aria-labelledby="payment-history"><h2 id="payment-history" className="text-lg font-semibold"><FileClock className="mr-2 inline h-5 w-5" aria-hidden="true"/>{t("history")}</h2>{historyLoading&&<p role="status">{t("loading")}</p>}{historyError&&<p role="alert">{historyError}</p>}{history&&<div className="mt-3 space-y-2"><p className="break-words">{history.number}</p><p>{t("currentState")}: {status(history.status)}{history.archived?` · ${t("archived")}`:""}</p><p>{t("requestedAt")}: {history.requestedAt?time(history.requestedAt):t("unverified")}{history.requesterId && " · "+history.requesterId}</p><p>{t("approvedAt")}: {history.approvedAt?time(history.approvedAt):t(history.status==="DRAFT"?"awaiting":"unverified")}{history.approverId && " · "+history.approverId}</p>
      {history.routeBinding && <div className="space-y-1 border-l-2 border-[var(--dash-border)] pl-3"><p>{t("eligibility.binding.record")} · {time(history.routeBinding.boundAt)}</p><p>{history.routeBinding.routeLabel}</p><p>{t("eligibility.binding.actor")} · {history.routeBinding.reviewerName || history.routeBinding.reviewerId}</p></div>}
      {history.recordedAt && <p>{t("eligibility.binding.execution")} · {time(history.recordedAt)}{history.recordedById && " · "+history.recordedById}</p>}{(!history.requestEventId||history.status!=="DRAFT"&&!history.approvalEventId)&&<p className="text-[var(--dash-warning)]">{t("evidence")}</p>}<p className="text-sm text-[var(--dash-text-soft)]">{t("notSettlement")}</p><Button variant="outline" className={action} disabled={historyLoading||busy} onClick={()=>void loadHistory(history.paymentRequestId)}>{t("refreshHistory")}</Button></div>}</section>}
    <Dialog open={open} onOpenChange={value=>{if(!busy){setOpen(value);setPassword("");if(!value&&!pending)setPreview(null)}}}><DialogContent closeLabel={t("close")} closeDisabled={busy} onCloseAutoFocus={e=>{if(returnFocus.current&&!returnFocus.current.disabled){e.preventDefault();returnFocus.current.focus()}}} className="dashboard-landing-theme dark max-h-[90dvh] max-w-2xl overflow-y-auto text-[var(--dash-text)] motion-reduce:animate-none"><DialogHeader><DialogTitle>{t(outcome?"recorded":pending?"recoverTitle":"reviewTitle")}</DialogTitle><DialogDescription>{t(preview?.operation==="BIND_BANK_ROUTE"?"eligibility.binding.effect":mode==="request"?"requestEffect":"approveEffect")}</DialogDescription></DialogHeader>
      {error&&<p role="alert"><AlertTriangle className="mr-2 inline h-4 w-4" aria-hidden="true"/>{error}</p>}
      {preview&&<div className="space-y-3"><p className="break-words text-lg font-medium">{preview.supplierName}</p><p className="text-xl font-semibold">{preview.total} {preview.currency}</p><p className="break-words">{t("destination")}: {preview.bankLabel||t("maskedDestination")}</p><p>{t("date")}: {preview.draft.paymentDate} · {t(`methods.${preview.draft.method}`)}</p>{preview.operation==="BIND_BANK_ROUTE"&&preview.routeLabel&&<p className="break-words font-medium">{t("eligibility.binding.account")} · {preview.routeLabel}</p>}<a href={preview.draft.documentReference} target="_blank" rel="noopener noreferrer" className="block break-all text-[var(--dash-brand)] underline">{t("openDocument")}</a><p className="break-all font-mono text-xs">{t("hash")}: {preview.draft.documentSha256}</p>{preview.draft.notes&&<p className="whitespace-pre-wrap break-words">{preview.draft.notes}</p>}<ul className="space-y-2">{preview.invoices.map(row=><li key={row.id} className="rounded-lg border border-[var(--dash-border)] p-3"><p className="break-words">{row.number}</p><p>{row.amount} {preview.currency}</p><p className="text-sm">{t("available")}: {row.available} {preview.currency}</p></li>)}</ul><p className="text-sm"><ShieldCheck className="mr-2 inline h-4 w-4" aria-hidden="true"/>{t("reviewHelp")}</p></div>}
      {pending&&<div className="space-y-2 text-sm"><p>{t("pending")}</p><p className="break-all">{t("reference")}: {pending.idempotencyKey}</p></div>}
      {outcome&&<div role="status" className="space-y-3"><p>{t("currentState")}: {status(outcome.status)}</p><p className="break-all text-xs">{t("reference")}: {outcome.paymentRequestId}</p><p>{t("notSettlement")}</p></div>}
      {!outcome&&needsPassword&&<div><Label htmlFor="payment-password">{t("password")}</Label><Input id="payment-password" type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} disabled={busy}/><p className="mt-1 text-xs">{t("passwordHelp")}</p></div>}
      <div className="flex flex-wrap gap-3 border-t border-[var(--dash-border)] pt-3">{!outcome&&(pending||preview)&&<Button className={`dashboard-button-primary ${action}`} onClick={()=>void confirm()} disabled={busy||needsPassword&&!password}>{busy?t("working"):t(pending?"retry":preview?.operation==="BIND_BANK_ROUTE"?"eligibility.binding.confirm":mode==="request"?"confirmRequest":"confirmApproval")}</Button>}<Button variant="outline" className={action} disabled={busy} onClick={()=>{setOpen(false);setPassword("");if(!pending)setPreview(null)}}>{t("close")}</Button>{outcome&&mode==="request"&&<Button variant="outline" className={action} onClick={reset}>{t("newRequest")}</Button>}</div>
    </DialogContent></Dialog>
  </main>
}
