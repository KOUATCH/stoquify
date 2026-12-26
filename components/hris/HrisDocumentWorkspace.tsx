"use client"
import {useEffect,useRef,useState} from "react"
import {Button} from "@/components/ui/button"
import {Input} from "@/components/ui/input"
import {Label} from "@/components/ui/label"
import {Card,CardContent,CardHeader,CardTitle} from "@/components/ui/card"
import {HrisDocumentRetentionControls} from "./HrisDocumentRetentionControls"
import {useHrisFreshAuth} from "./useHrisFreshAuth"
import type {listEmployeeDocuments} from "@/services/hris/employee-document.service"
export type DocumentWorkspace=Awaited<ReturnType<typeof listEmployeeDocuments>>
export type DocumentTransport=(command:string,input?:any)=>Promise<any>
const statusText:Record<string,[string,string]>={UPLOADING:["Upload outcome pending — retry the same file","Résultat du dépôt en attente — réessayez le même fichier"],QUARANTINED:["Quarantined — scan pending","En quarantaine — analyse en attente"],PENDING_REVIEW:["Scan clear — independent review pending","Analyse terminée — vérification indépendante en attente"],AVAILABLE:["Available","Disponible"],SUPERSEDED:["Replaced — original retained","Remplacé — original conservé"],REJECTED:["Rejected — unavailable","Refusé — indisponible"],DELETE_PENDING:["Deletion pending — access disabled","Suppression en attente — accès désactivé"],DELETED:["Deleted — retained audit record","Supprimé — trace conservée"]}
export function HrisDocumentWorkspace({locale,execute:transport}:{locale:"en"|"fr";execute:DocumentTransport}){
 const fr=locale==="fr",t=(en:string,frText:string)=>fr?frText:en
 const [data,setData]=useState<DocumentWorkspace|null>(null),[error,setError]=useState(""),[notice,setNotice]=useState(""),[busy,setBusy]=useState(false),[title,setTitle]=useState(""),[policy,setPolicy]=useState(""),[file,setFile]=useState<File|null>(null),[expiresAt,setExpiresAt]=useState(""),[replaces,setReplaces]=useState(""),[retry,setRetry]=useState<{metadata:object;file:File}|null>(null),[review,setReview]=useState<{id:string;revision:number;decision:"APPROVE"|"REJECT"}|null>(null),[reason,setReason]=useState(""),[ack,setAck]=useState(false)
 const message=useRef<HTMLParagraphElement>(null)
 const [decisionRetry,setDecisionRetry]=useState<any>(null)
 const recovery=useHrisFreshAuth(locale,"original-documents")
 const mounted=useRef(true),accessGeneration=useRef(0),passwordRequested=useRef(false)
 function failure(error:unknown){
  const code=(error as {code?:string})?.code
  if(code==="FRESH_AUTH_REQUIRED")return t("Verify your password, then retry the same request. Your entries are retained.","Vérifiez votre mot de passe, puis réessayez la même demande. Vos saisies sont conservées.")
  if(["FORBIDDEN","AUTH_REQUIRED","TENANT_SCOPE_VIOLATION"].includes(code??""))return t("Access is no longer authorized. Private documents and drafts were cleared. Restore access, then refresh status.","L’accès n’est plus autorisé. Les documents et brouillons confidentiels ont été effacés. Rétablissez l’accès, puis actualisez le statut.")
  if((error as {status?:number})?.status && (error as {status:number}).status<500)return t("The request was refused. Check the current status and correct the request before retrying.","La demande a été refusée. Vérifiez le statut actuel et corrigez la demande avant de réessayer.")
  return t("The outcome is unconfirmed. Refresh the status or retry the same request.","Le résultat est incertain. Actualisez le statut ou réessayez la même demande.")
 }
 async function execute(command:string,input?:any){
  const current=accessGeneration.current
  try{const result=await transport(command,input);if(!mounted.current||current!==accessGeneration.current)throw Object.assign(Error('Access changed'),{code:'FORBIDDEN'});if(command==='DOWNLOAD'&&result?.blob instanceof Blob){const blob=result.blob,url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='employment-document.'+(blob.type==='application/pdf'?'pdf':blob.type==='image/png'?'png':'jpg');a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}return result}
  catch(error){if(mounted.current&&current===accessGeneration.current){const code=(error as {code?:string})?.code
   if(code==="FRESH_AUTH_REQUIRED"){passwordRequested.current=true;recovery.requestVerification()}
   if(["FORBIDDEN","AUTH_REQUIRED","TENANT_SCOPE_VIOLATION"].includes(code??"")){accessGeneration.current++;setData(null);setTitle("");setPolicy("");setFile(null);setExpiresAt("");setReplaces("");setRetry(null);setReview(null);setReason("");setAck(false);setDecisionRetry(null);setNotice("")}
   setError(failure(error));if(code!=="FRESH_AUTH_REQUIRED")setTimeout(()=>message.current?.focus(),0)
  }throw error}
 }
 async function refresh(){const current=accessGeneration.current,next=await execute("LIST");if(!mounted.current||current!==accessGeneration.current)return;setData(next);if(review&&!decisionRetry){setReview(null);setAck(false)}return next}
 const currentExecute=useRef(execute)
 useEffect(()=>{currentExecute.current=execute})
 useEffect(()=>{
  mounted.current=true
  const current=accessGeneration.current
  currentExecute.current("LIST").then(d=>{if(mounted.current&&current===accessGeneration.current)setData(d)}).catch(()=>{})
  const invalidate=()=>{mounted.current=false;accessGeneration.current++}
  return invalidate
 },[transport])
 async function run(fn:()=>Promise<void>){passwordRequested.current=false;setBusy(true);setError("");setNotice("");let fresh=false;try{await fn()}catch(error){fresh=(error as {code?:string})?.code==="FRESH_AUTH_REQUIRED";if(mounted.current)setError(failure(error))}finally{setBusy(false);if(!fresh&&!passwordRequested.current)setTimeout(()=>message.current?.focus(),0)}}
 async function refreshAfterSave(){try{await refresh()}catch(error){const code=(error as {code?:string})?.code;setError(t("Saved. ","Enregistré. ")+(["FORBIDDEN","AUTH_REQUIRED","TENANT_SCOPE_VIOLATION"].includes(code??"")?failure(error):t("Refresh status before continuing. Verify your password first if requested.","Actualisez le statut avant de continuer. Vérifiez d’abord votre mot de passe si demandé.")))}}
 async function upload(){if(!file&&!retry)return;const envelope=retry??{metadata:{employeeId:data?.employeeId,title,policyCode:policy,idempotencyKey:crypto.randomUUID(),...(expiresAt?{expiresAt:new Date(expiresAt+'T12:00:00Z').toISOString()}:{}),...(replaces?{replacesDocumentId:replaces}:{})},file:file!};setRetry(envelope);await execute("UPLOAD",envelope);setRetry(null);setFile(null);setTitle("");setReplaces("");setNotice(t("Upload recorded. Download becomes available after scanning and independent review.","Dépôt enregistré. Le téléchargement sera disponible après analyse et vérification indépendante."));await refreshAfterSave()}
 return <main className="dashboard-landing-theme dark min-h-screen"><div className="dashboard-landing-content space-y-4 min-w-0 p-4"><h1 className="text-2xl font-semibold">{t("Employment documents","Documents du personnel")}</h1><p className="text-sm text-muted-foreground">{t("Protected originals, review status and replacement history.","Originaux protégés, statut de vérification et historique des remplacements.")}</p>
 <p ref={message} tabIndex={-1} role={error?"alert":"status"} className="break-words">{error||notice}</p>
 <Button disabled={busy} variant="outline" onClick={()=>run(async()=>{await refresh();setNotice(t("Status refreshed.","Statut actualisé."))})}>{t("Refresh status","Actualiser le statut")}</Button>
 {!data&&!error&&<p role="status">{t("Loading documents…","Chargement des documents…")}</p>}
 {data&&<><Card><CardHeader><CardTitle>{t("Upload a document","Déposer un document")}</CardTitle></CardHeader><CardContent>
 {!data.policies.length?<p>{t("Uploads are unavailable until an approved document policy is configured.","Le dépôt sera disponible lorsqu’une politique documentaire approuvée sera configurée.")}</p>:<form className="space-y-3" onSubmit={e=>{e.preventDefault();void run(upload)}}>
 <fieldset disabled={busy||!!retry} className="space-y-3"><div><Label htmlFor="document-title">{t("Document title","Titre du document")}</Label><Input id="document-title" required minLength={2} maxLength={120} value={title} onChange={e=>setTitle(e.target.value)}/></div>
 <div><Label htmlFor="document-policy">{t("Document policy","Politique documentaire")}</Label><select id="document-policy" required className="w-full rounded-md border bg-background p-2" value={policy} onChange={e=>setPolicy(e.target.value)}><option value="">{t("Choose a policy","Choisir une politique")}</option>{data.policies.map(p=><option key={p.code} value={p.code}>{fr?p.nameFr:p.nameEn}</option>)}</select></div>
 <div><Label htmlFor="document-file">{t("PDF, PNG or JPEG — up to 5 MB","PDF, PNG ou JPEG — 5 Mo maximum")}</Label><Input id="document-file" type="file" required accept="application/pdf,image/png,image/jpeg" onChange={e=>setFile(e.target.files?.[0]??null)}/></div>
 <div><Label htmlFor="document-expiry">{t("Validity expiry (optional)","Fin de validité (facultative)")}</Label><Input id="document-expiry" type="date" value={expiresAt} onChange={e=>setExpiresAt(e.target.value)}/></div>
 <div><Label htmlFor="document-replaces">{t("Replaces (optional)","Remplace (facultatif)")}</Label><select id="document-replaces" className="w-full rounded-md border bg-background p-2" value={replaces} onChange={e=>setReplaces(e.target.value)}><option value="">{t("New document","Nouveau document")}</option>{data.documents.filter(d=>d.status==="AVAILABLE").map(d=><option key={d.id} value={d.id}>{d.title}</option>)}</select></div></fieldset>
 {retry&&<p>{t("The original request is retained for a safe retry. Its fields are locked until the outcome is confirmed.","La demande initiale est conservée pour réessayer sans doublon. Ses champs restent verrouillés jusqu’à confirmation.")}</p>}
 {retry&&<Button variant="outline" type="button" disabled={busy} onClick={()=>{setRetry(null);setFile(null);setTitle("");setNotice(t("Previous requests remain in the document history. Choose a corrected file for a new request.","Les demandes précédentes restent dans l’historique. Choisissez un fichier corrigé pour une nouvelle demande."))}}>{t("Start a new upload","Commencer un nouveau dépôt")}</Button>}
 <Button disabled={busy||(!retry&&(!file||!policy||title.length<2))} type="submit">{retry?t("Retry same upload","Réessayer le même dépôt"):t("Upload for review","Déposer pour vérification")}</Button></form>}
 </CardContent></Card>
 {data.historyTruncated&&<p role="status">{t("Showing the latest 200 records. Ask HR for older retained history.","Les 200 derniers documents sont affichés. Demandez l’historique conservé aux RH.")}</p>}
 {!data.documents.length&&<p>{t("No documents in your authorized scope.","Aucun document dans votre périmètre autorisé.")}</p>}
 <div className="space-y-3">{data.documents.map(d=><Card key={d.id} data-document-id={d.id}><CardHeader><CardTitle className="break-words">{d.title}</CardTitle></CardHeader><CardContent className="space-y-2 break-words"><p>{statusText[d.status]?.[fr?1:0]??d.status}</p><p className="text-sm">{fr?d.policy.nameFr:d.policy.nameEn} · {Math.ceil(d.byteLength/1024)} KB</p>
 {d.expiresAt&&<p>{t("Valid until: ","Valide jusqu’au : ")}{new Date(d.expiresAt).toLocaleDateString(locale)}</p>}
 <p>{d.employeeVisible?t("Visible to the linked employee","Visible par l’employé lié"):t("Restricted HR original","Original RH à accès restreint")}</p>
 {d.needsReplacement&&<p role="status">{t("Expired: upload a replacement and select this original.","Expiré : déposez un remplacement en sélectionnant cet original.")}</p>}
 {d.replacesDocumentId&&<p className="text-sm">{t("Linked replacement. Earlier evidence is retained.","Remplacement lié. Les preuves antérieures sont conservées.")}</p>}
 <p className="text-sm">{t("Retain until: ","Conserver jusqu’au : ")}{new Date(d.retainUntil).toLocaleDateString(locale)}{d.legalHold?t(" · Legal hold"," · Conservation obligatoire"):""}{d.evidenceBound?t(" · Bound evidence"," · Preuve liée"):""}</p>
 <div className="flex flex-wrap gap-2">{(["AVAILABLE","SUPERSEDED"].includes(d.status)||d.status==="PENDING_REVIEW"&&data.canReview)&&<Button variant="outline" disabled={busy} onClick={()=>run(async()=>{await execute("DOWNLOAD",{documentId:d.id});setNotice(t("Protected download prepared.","Téléchargement protégé préparé."))})}>{t("Download original","Télécharger l’original")}</Button>}
 {d.status==="PENDING_REVIEW"&&data.canReview&&<><Button disabled={busy||!!decisionRetry} onClick={()=>{setReview({id:d.id,revision:d.revision,decision:"APPROVE"});setAck(false);setReason("")}}>{t("Review approval","Vérifier l’approbation")}</Button><Button variant="outline" disabled={busy||!!decisionRetry} onClick={()=>{setReview({id:d.id,revision:d.revision,decision:"REJECT"});setAck(false);setReason("")}}>{t("Review rejection","Vérifier le refus")}</Button></>}</div>
 {review?.id===d.id&&<form className="space-y-2 border-t pt-3" onSubmit={e=>{e.preventDefault();void run(async()=>{const envelope=decisionRetry??{documentId:review.id,revision:review.revision,decision:review.decision,acknowledged:ack,reason};setDecisionRetry(envelope);try{await execute("REVIEW",envelope)}catch(e){if((e as {status?:number}).status===409){setDecisionRetry(null);setAck(false);setReview(null);await refresh()}throw e}setDecisionRetry(null);setReview(null);setAck(false);setNotice(t("Document decision recorded.","Décision documentaire enregistrée."));await refreshAfterSave()})}}><p>{review.decision==="APPROVE"?t("Approval releases this original to its authorized audience.","L’approbation rend cet original accessible à son public autorisé."):t("Rejection keeps the original unavailable.","Le refus maintient l’original indisponible.")}</p><Label htmlFor="document-reason">{t("Decision reason","Motif de décision")}</Label><Input id="document-reason" disabled={busy||!!decisionRetry} value={reason} minLength={8} maxLength={500} required onChange={e=>setReason(e.target.value)}/><label className="flex items-start gap-2"><input type="checkbox" disabled={busy||!!decisionRetry} checked={ack} onChange={e=>setAck(e.target.checked)}/>{t("I inspected the original, policy, validity and replacement link.","J’ai vérifié l’original, la politique, la validité et le lien de remplacement.")}</label><Button disabled={busy||!ack||reason.trim().length<8} type="submit">{t("Record decision","Enregistrer la décision")}</Button></form>}
 {data.canRetain&&d.status!=="DELETED"&&<HrisDocumentRetentionControls key={d.id+':'+d.revision} document={d} locale={locale} execute={execute} refresh={refreshAfterSave}/>}
 </CardContent></Card>)}</div></>}
 {recovery.dialog}</div></main>
}
