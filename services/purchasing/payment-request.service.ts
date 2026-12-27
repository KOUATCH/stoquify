import "server-only"
import { assertIndependentBankReviewer, needsHistoricalBankReview, readBankBindingInTx, recordBankBindingInTx, replayBankBinding } from "./payment-bank-route-binding"
import { requireSupplierPaymentRouteInTx } from "./payment-method-eligibility"
import { randomUUID } from "crypto"
import { Prisma } from "@prisma/client"
import { paymentRequestTransaction as transaction } from "./payment-request-transaction"
import { BusinessRuleError, ConflictError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { lockSupplierPaymentSources, readSupplierPaymentBalances } from "./supplier-payment-balance"
import { paymentRequestAuthority } from "./payment-request-authority"
import { PAYMENT_REQUEST_EVENT, PAYMENT_REQUEST_APPROVAL_EVENT, paymentRequestEventKey, readVerifiedPaymentRequest, readVerifiedPaymentApproval } from "./payment-request-evidence"
import { approveSupplierPaymentWithControls } from "./ap-control.service"
import { paymentRequestApprovalSchema, type PaymentRequestApproval } from "./payment-request-contracts"
import { paymentRequestCommandSchema, paymentRequestDraftSchema, paymentRequestScopeSchema, type PaymentRequestCommand, type PaymentRequestDraft, type PaymentRequestPreview, type PaymentRequestScope } from "./payment-request-contracts"


const normalize = (input: PaymentRequestDraft): PaymentRequestDraft => ({ ...input, allocations: input.allocations.map(row => ({...row,amount:new Prisma.Decimal(row.amount).toFixed(2)})).sort((a,b)=>a.supplierInvoiceId.localeCompare(b.supplierInvoiceId)) })

export function publicPaymentTerms<T extends {settlementRoute:unknown}>({settlementRoute: _route,...preview}:T) { return preview }

/** Shared terms read inside an already-authorized transaction; never establishes actor authority. */
export async function readPaymentTermsInTx(tx: Prisma.TransactionClient, draft: PaymentRequestDraft, scope: PaymentRequestScope, fresh: boolean, options:{retained?:unknown;lock?:boolean} = {}): Promise<PaymentRequestPreview & {settlementRoute:Awaited<ReturnType<typeof requireSupplierPaymentRouteInTx>>}> {
  await lockSupplierPaymentSources(tx,scope.organizationId,draft.supplierId,draft.allocations.map(row=>row.supplierInvoiceId))
  const supplier = await tx.supplier.findFirst({where:{id:draft.supplierId,organizationId:scope.organizationId,isActive:true,deletedAt:null},select:{id:true,name:true}})
  const bank = await tx.supplierBankAccount.findFirst({where:{id:draft.bankAccountId,organizationId:scope.organizationId,supplierId:draft.supplierId,status:"APPROVED",deletedAt:null}})
  if (!supplier || !bank) throw new NotFoundError("Supplier or approved payment destination is unavailable.")
  if (await tx.supplierBankChangeRequest.count({where:{organizationId:scope.organizationId,supplierId:draft.supplierId,status:"PENDING"}})) throw new BusinessRuleError("A pending destination change must be resolved before requesting payment.")
  const invoices = await tx.supplierInvoice.findMany({where:{organizationId:scope.organizationId,supplierId:draft.supplierId,id:{in:draft.allocations.map(row=>row.supplierInvoiceId)},deletedAt:null,status:{in:["POSTED","PAYMENT_PENDING"]}},orderBy:{id:"asc"}})
  if(invoices.length!==draft.allocations.length)throw new BusinessRuleError("Every payment allocation must reference an eligible invoice for this supplier.")
  const currency=invoices[0].currency,balances=await readSupplierPaymentBalances(tx,scope.organizationId,invoices,currency),credits=await tx.supplierCreditNote.findMany({where:{organizationId:scope.organizationId,supplierInvoiceId:{in:invoices.map(row=>row.id)}},orderBy:{id:"asc"}})
  const rows=draft.allocations.map(allocation=>{const invoice=invoices.find(row=>row.id===allocation.supplierInvoiceId)!,available=balances.get(invoice.id)!;if(new Prisma.Decimal(allocation.amount).gt(available))throw new BusinessRuleError("Payment allocation exceeds the current invoice balance after credits.");return{id:invoice.id,number:invoice.invoiceNumber,available:available.toFixed(2),amount:allocation.amount}})
  const settlementRoute=await requireSupplierPaymentRouteInTx(tx,{organizationId:scope.organizationId,method:draft.method,currency,paymentDate:new Date(draft.paymentDate+"T00:00:00Z")},options)
  const total=rows.reduce((sum,row)=>sum.plus(row.amount),new Prisma.Decimal(0)).toFixed(2),revision=hashBusinessPayload({version:1,draft,invoices,credits,bank,supplier,total,currency,settlementRoute})
  return {organizationId:scope.organizationId,actorId:scope.actorId,draft,revision,total,currency,settlementRoute,supplierName:supplier.name,bankLabel:[bank.bankName,bank.accountNumberMasked,bank.mobileMoneyProvider,bank.mobileMoneyPhoneMasked].filter(Boolean).join(" · "),checkedAt:new Date().toISOString(),fresh,invoices:rows}
}
export async function previewPaymentRequest(input: PaymentRequestDraft, scopeInput: PaymentRequestScope) {
  const draft=normalize(paymentRequestDraftSchema.parse(input)),scope=paymentRequestScopeSchema.parse(scopeInput)
  return transaction(async tx=>{const authority=await paymentRequestAuthority(tx,scope,"request",false);return publicPaymentTerms(await readPaymentTermsInTx(tx,draft,scope,authority.fresh))})
}
export async function submitPaymentRequest(input: PaymentRequestCommand, scopeInput: PaymentRequestScope) {
  const parsed=paymentRequestCommandSchema.parse(input),draft=normalize(parsed.draft),scope=paymentRequestScopeSchema.parse(scopeInput),requestHash=hashBusinessPayload({draft,expectedRevision:parsed.expectedRevision,requesterId:scope.actorId}),key=paymentRequestEventKey(parsed.idempotencyKey)
  return transaction(async tx=>{
    await paymentRequestAuthority(tx,scope,"request",true)
    const replay=await tx.businessEvent.findFirst({where:{organizationId:scope.organizationId,eventSource:"INTERNAL",idempotencyKey:key}})
    if(replay){const verified=await readVerifiedPaymentRequest(tx,scope.organizationId,replay.sourceId!);if(verified.payload.requestHash!==requestHash||verified.payment.requestedById!==scope.actorId)throw new IdempotencyConflictError("This request reference already belongs to different payment terms.");return{paymentRequestId:verified.payment.id,eventId:verified.event.id,requesterId:verified.payment.requestedById,status:verified.payment.status,replayed:true}}
    const preview=await readPaymentTermsInTx(tx,draft,scope,true,{lock:true})
    if(preview.revision!==parsed.expectedRevision)throw new ConflictError("Payment sources changed. Review the current terms before submitting.")
    const id=randomUUID(),at=new Date(),payload={version:1,paymentRequestId:id,organizationId:scope.organizationId,requesterId:scope.actorId,draft,total:preview.total,currency:preview.currency,reviewedRevision:preview.revision,requestHash,settlementRoute:preview.settlementRoute,requestedAt:at.toISOString()}
    await tx.supplierPayment.create({data:{id,organizationId:scope.organizationId,supplierId:draft.supplierId,bankAccountId:draft.bankAccountId,paymentNumber:`REQ-${id}`,status:"DRAFT",method:draft.method,amount:new Prisma.Decimal(preview.total),currency:preview.currency,paymentDate:new Date(draft.paymentDate+"T00:00:00Z"),idempotencyKey:key,documentHash:`sha256:${draft.documentSha256}`,evidenceHash:`sha256:${hashBusinessPayload(payload)}`,requestedById:scope.actorId,notes:draft.notes,metadata:{requestVersion:1,requestHash,settlementRoute:preview.settlementRoute},allocations:{create:draft.allocations.map(row=>({organizationId:scope.organizationId,supplierInvoiceId:row.supplierInvoiceId,amount:new Prisma.Decimal(row.amount)}))}}})
    const event=await recordBusinessEventInTx(tx,{organizationId:scope.organizationId,eventType:PAYMENT_REQUEST_EVENT,eventSource:"INTERNAL",idempotencyKey:key,actorId:scope.actorId,occurredAt:at,sourceType:"SUPPLIER_PAYMENT",sourceId:id,documentHash:`sha256:${draft.documentSha256}`,payload})
    if(!event.created)throw new ConflictError("Request evidence already exists. Retry the same request reference.")
    await markBusinessEventAppliedInTx(tx,scope.organizationId,event.event.id)
    await tx.auditLog.create({data:{organizationId:scope.organizationId,userId:scope.actorId,entityType:"SupplierPayment",entityId:id,action:"SUPPLIER_PAYMENT_REQUESTED",changes:{eventId:event.event.id,requestHash,reviewedRevision:preview.revision,amount:preview.total,currency:preview.currency}}})
    return{paymentRequestId:id,eventId:event.event.id,requesterId:scope.actorId,status:"DRAFT" as const,replayed:false}
  })
}

async function approvalPlan(tx: Prisma.TransactionClient, paymentRequestId: string, scope: PaymentRequestScope, fresh: boolean) {
  await tx.$queryRaw`SELECT id FROM supplier_payments WHERE id = ${paymentRequestId} AND "organizationId" = ${scope.organizationId} FOR UPDATE`
  const request=await readVerifiedPaymentRequest(tx,scope.organizationId,paymentRequestId)
  if(request.payment.requestedById===scope.actorId)throw new BusinessRuleError("An independent approver must review this payment request.","SOD_VIOLATION")
  if(request.payment.status==="APPROVED" && request.payment.method==="BANK_TRANSFER"){
    const approval=await readVerifiedPaymentApproval(tx,scope.organizationId,paymentRequestId)
    assertIndependentBankReviewer(approval,scope.actorId)
    if(!needsHistoricalBankReview(approval) || await readBankBindingInTx(tx,approval)) throw new ConflictError("This payment already has an approved bank route.")
    const terms=await readPaymentTermsInTx(tx,request.draft,scope,fresh,{lock:true})
    if(!terms.settlementRoute || terms.total!==request.payment.amount.toFixed(2) || terms.currency!==request.payment.currency) throw new ConflictError("The original payment terms changed.")
    const provider=await tx.providerAccount.findFirstOrThrow({where:{id:terms.settlementRoute.providerAccountId,organizationId:scope.organizationId},select:{displayName:true,externalAccountMasked:true}})
    const routeLabel=[provider.displayName,provider.externalAccountMasked].filter(Boolean).join(" · ")
    return {...terms,operation:"BIND_BANK_ROUTE" as const,routeLabel,paymentRequestId,requesterId:request.payment.requestedById,requestEventId:request.event.id,revision:hashBusinessPayload({version:1,operation:"BIND_BANK_ROUTE",paymentRequestId,sourceRevision:terms.revision,approvalHash:approval.approvalEvent.payloadHash,routeLabel})}
  }
  if(request.payment.status!=="DRAFT")throw new ConflictError("This payment request is no longer awaiting approval.")
  const preview=await readPaymentTermsInTx(tx,request.draft,scope,fresh,{retained:request.payload.settlementRoute})
  if(preview.total!==request.payment.amount.toFixed(2)||preview.currency!==request.payment.currency)throw new ConflictError("The requested payment terms changed.")
  return {...preview,operation:"APPROVE" as const,routeLabel:null,paymentRequestId,requesterId:request.payment.requestedById,requestEventId:request.event.id,revision:hashBusinessPayload({version:1,sourceRevision:preview.revision,paymentRequestId,requestHash:request.event.payloadHash})}
}
export async function reviewPaymentRequestApproval(paymentRequestId: string, scopeInput: PaymentRequestScope) {
  const scope=paymentRequestScopeSchema.parse(scopeInput)
  paymentRequestApprovalSchema.shape.paymentRequestId.parse(paymentRequestId)
  return transaction(async tx=>{const authority=await paymentRequestAuthority(tx,scope,"approve",false);return publicPaymentTerms(await approvalPlan(tx,paymentRequestId,scope,authority.fresh))})
}
export async function confirmPaymentRequestApproval(input: PaymentRequestApproval, scopeInput: PaymentRequestScope) {
  const parsed=paymentRequestApprovalSchema.parse(input),scope=paymentRequestScopeSchema.parse(scopeInput)
  return transaction(async tx=>{
    const authority=await paymentRequestAuthority(tx,scope,"approve",true)
    await tx.$queryRaw`SELECT id FROM supplier_payments WHERE id = ${parsed.paymentRequestId} AND "organizationId" = ${scope.organizationId} FOR UPDATE`
    const request=await readVerifiedPaymentRequest(tx,scope.organizationId,parsed.paymentRequestId)
    if(request.payment.requestedById===scope.actorId)throw new BusinessRuleError("An independent approver must review this payment request.","SOD_VIOLATION")
    const metadata=request.payment.metadata as Record<string,unknown> | null
    if(request.payment.status!=="DRAFT"){
      const evidence=await readVerifiedPaymentApproval(tx,scope.organizationId,request.payment.id)
      if(needsHistoricalBankReview(evidence) && scope.actorId!==request.payment.approvedById){
        assertIndependentBankReviewer(evidence,scope.actorId)
        const prior=await readBankBindingInTx(tx,evidence)
        if(prior){replayBankBinding(prior,parsed,scope.actorId);return {paymentRequestId:request.payment.id,status:request.payment.status,replayed:true}}
        if(request.payment.status!=="APPROVED")throw new ConflictError("Only an approved unpaid request can be bound to its bank route.")
        const review=await approvalPlan(tx,parsed.paymentRequestId,scope,true)
        if(review.operation!=="BIND_BANK_ROUTE"||!review.settlementRoute||review.revision!==parsed.expectedRevision)throw new ConflictError("The proposed bank route changed. Review it before confirming.")
        await paymentRequestAuthority(tx,scope,"approve",true)
        await recordBankBindingInTx(tx,evidence,parsed,scope,review.settlementRoute,review.routeLabel)
        return {paymentRequestId:request.payment.id,status:request.payment.status,replayed:false}
      }
      if(evidence.approvalPayload.idempotencyKey!==parsed.idempotencyKey||evidence.approvalPayload.reviewedRevision!==parsed.expectedRevision)throw new IdempotencyConflictError("This request has different retained approval evidence.")
      if(request.payment.approvedById!==scope.actorId||metadata?.requestApprovalKey!==parsed.idempotencyKey||metadata?.requestApprovalRevision!==parsed.expectedRevision)throw new IdempotencyConflictError("This request already has a different approval decision.")
      return{paymentRequestId:request.payment.id,status:request.payment.status,replayed:true}
    }
    const preview=await approvalPlan(tx,parsed.paymentRequestId,scope,true)
    if(preview.revision!==parsed.expectedRevision)throw new ConflictError("Request evidence changed. Review the current payment request again.")
    const result=await approveSupplierPaymentWithControls({supplierPaymentRequestId:request.payment.id,organizationId:scope.organizationId,supplierId:request.draft.supplierId,bankAccountId:request.draft.bankAccountId,method:request.draft.method,paymentDate:request.draft.paymentDate,requestedById:request.payment.requestedById,approvedById:scope.actorId,allocations:request.draft.allocations,documentHash:request.payment.documentHash!,evidenceHash:request.payment.evidenceHash!,notes:request.draft.notes,idempotencyKey:`payment-approval:${parsed.idempotencyKey}`},{organizationId:scope.organizationId,actorId:scope.actorId,actorPermissions:authority.permissions,lastAuthAt:authority.lastAuthAt},tx)
    const approvedAt=new Date(),event=await recordBusinessEventInTx(tx,{organizationId:scope.organizationId,eventType:PAYMENT_REQUEST_APPROVAL_EVENT,eventSource:"INTERNAL",idempotencyKey:`payment-request-approval:${parsed.idempotencyKey}`,actorId:scope.actorId,occurredAt:approvedAt,sourceType:"SUPPLIER_PAYMENT",sourceId:request.payment.id,payload:{version:1,paymentRequestId:request.payment.id,requestEventId:request.event.id,requestHash:request.event.payloadHash,approverId:scope.actorId,settlementRoute:preview.settlementRoute,reviewedRevision:parsed.expectedRevision,idempotencyKey:parsed.idempotencyKey,approvedAt:approvedAt.toISOString()}})
    if(!event.created)throw new ConflictError("Approval evidence already exists. Retry the same decision.")
    await markBusinessEventAppliedInTx(tx,scope.organizationId,event.event.id)
    await tx.supplierPayment.update({where:{id:request.payment.id},data:{approvedAt,metadata:{...(result.supplierPayment.metadata as Record<string,Prisma.InputJsonValue>),requestApprovalKey:parsed.idempotencyKey,requestApprovalRevision:parsed.expectedRevision}}})
    return{paymentRequestId:result.supplierPayment.id,status:result.supplierPayment.status,replayed:false}
  })
}
