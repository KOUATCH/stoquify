import { createHash, randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { getRetainedClosePackExport } from "@/services/accounting/close-assurance-pack.service"
import { closeAccountingPeriod } from "@/services/accounting/periods.service"
import { lockCloseSourceRevisionInTx } from "@/services/accounting/close-source-revision.service"
import { importProviderStatement } from "@/services/payments/statement-import.service"
import { confirmPurchaseReceiving, previewPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { approvePurchaseOrder, createPurchaseOrder, executePurchaseOrderLifecycle, getPurchaseOrderApprovalPreview, getPurchaseOrderLifecyclePreview } from "@/services/purchase-order/purchase-order.service"
import { runPaymentReconciliation } from "@/services/reconciliation/payment-reconciliation-run.service"
import { getReconciliationRunDetail, signReconciliationRun } from "@/services/reconciliation/payment-reconciliation-certification.service"
import { invoiceDraft } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmInvoicePreparation, previewInvoicePreparation } from "../invoice-preparation.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "../invoice-approval.service"
import { confirmPaymentRequestApproval, previewPaymentRequest, reviewPaymentRequestApproval, submitPaymentRequest } from "../payment-request.service"
import { confirmPaymentRelease, previewPaymentRelease } from "../payment-release.service"
import { decidePaymentReconciliation, finalizePaymentReconciliation, previewPaymentReconciliation, proposePaymentReconciliation, reviewPaymentReconciliation } from "../payment-reconciliation-service"
import { paymentDraft, supplierPaymentEligibilityFixture } from "./payment-method-eligibility.fixture"

type Base = Awaited<ReturnType<typeof supplierPaymentEligibilityFixture>>
const june = new Date("2026-06-12T11:00:00.000Z")
const july = new Date("2026-07-08T11:00:00.000Z")
async function settledInvoice(f: Base, price: number) {
  const day = june.toISOString().slice(0,10)
  const order = await createPurchaseOrder({ organizationId: f.organizationId, createdById: f.buyer.actorId, locationId: f.locationId,
    supplierId: f.supplierId, date: day, expectedDeliveryDate: day, shippingCost: 0,
    orderLines: [{ itemId: f.itemId, quantity: 1, unitPrice: price, discount: 0, taxRate: 0 }] })
  const submit = await getPurchaseOrderLifecyclePreview(order.id, f.buyer, "submit")
  await executePurchaseOrderLifecycle(order.id, f.buyer, { kind: "submit", expectedRevision: submit.revision, idempotencyKey: randomUUID() })
  const approval = await getPurchaseOrderApprovalPreview(order.id, f.reviewer)
  await approvePurchaseOrder(order.id, f.organizationId, f.reviewer.actorId, { ...f.reviewer, expectedRevision: approval.revision, idempotencyKey: randomUUID() })
  const poLine = await db.purchaseOrderLine.findFirstOrThrow({ where: { purchaseOrderId: order.id } })
  const receipt = { kind: "receive" as const, orderId: order.id, inspectionOutcome: "PASSED" as const, items: [{ lineId: poLine.id, receivedQuantity: 1 }] }
  const receiptPreview = await previewPurchaseReceiving(receipt, f.reviewer)
  const goods = await confirmPurchaseReceiving({ draft: receipt, expectedRevision: receiptPreview.revision, idempotencyKey: randomUUID() },f.reviewer)
  const line = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: goods.goodsReceiptId } })
  const draft = invoiceDraft(f,[line],false)
  Object.assign(draft.lines[0], { unitCost: String(price), discount: "0", freight: "0", taxRate: "0", taxAmount: "0" })
  const checked = await previewInvoicePreparation(draft,f.buyer)
  const prepared = await confirmInvoicePreparation({ draft, expectedRevision: checked.revision, idempotencyKey: randomUUID() },f.buyer)
  const reviewed = await previewInvoiceApproval({ invoiceId: prepared.invoiceId },f.reviewer)
  await confirmInvoiceApproval({ invoiceId: prepared.invoiceId, expectedRevision: reviewed.revision, idempotencyKey: randomUUID() },f.reviewer)
  return prepared.invoiceId
}

export async function importReturnFixtureLine(f: Pick<Base,"organizationId"|"providerAccountId"|"reconciler">,
  input: { direction: "DEBIT" | "CREDIT"; providerTransactionId: string; providerReference: string; amount: string;
    occurredAt: Date; originalProviderTransactionId?: string; originalProviderReference?: string }) {
  const at = input.occurredAt.toISOString(), day = at.slice(0,10)
  const content = JSON.stringify({ formatVersion: "stoquify-statement-v1", providerCode: "TR_BANK", providerAccountId: f.providerAccountId,
    currencyCode: "XAF", periodStart: day+"T00:00:00.000Z", periodEnd: day+"T23:59:59.999Z",
    lines: [{ ...input, occurredAt: at, currencyCode: "XAF" }] })
  const args = { organizationId: f.organizationId, providerAccountId: f.providerAccountId, rawContent: content,
    fileName: day + ".json", importedById: f.reconciler.actorId }
  const receipt = await importProviderStatement(args)
  const line = await db.statementLine.findFirstOrThrow({ where: { organizationId: f.organizationId, statementFileId: receipt.statementFileId } })
  return { args, line }
}

/** Real posted invoices, bank payment, independent M06 decisions, signed June run, and a normal July bank upload. */
export async function supplierReturnReviewFixture(identity: "both"|"reference"|"transaction" = "both") {
  jest.useFakeTimers({ now: june, doNotFake: ["nextTick","setImmediate","clearImmediate","setTimeout","clearTimeout","setInterval","clearInterval","performance","hrtime","queueMicrotask"] })
  try {
    const f = await supplierPaymentEligibilityFixture(), org = f.organizationId
    const period = await db.accountingPeriod.findFirstOrThrow({ where: { organizationId: org } })
    await db.accountingPeriod.update({ where: { id: period.id }, data: { name: "June 2026", startDate: new Date("2026-06-01T00:00:00Z"), endDate: new Date("2026-06-30T23:59:59.999Z") } })
    const secondPeriod = await db.accountingPeriod.create({ data: { organizationId: org, fiscalYearId: period.fiscalYearId, periodNumber: 2,
      name: "July 2026", startDate: new Date("2026-07-01T00:00:00Z"), endDate: new Date("2026-07-31T23:59:59.999Z") } })
    const firstInvoice = await settledInvoice(f,60), secondInvoice = await settledInvoice(f,40)
    const request = { ...paymentDraft(f,"BANK_TRANSFER"), allocations: [{ supplierInvoiceId: firstInvoice, amount: "60.00" },{ supplierInvoiceId: secondInvoice, amount: "40.00" }] }
    const requestPreview = await previewPaymentRequest(request,f.requester)
    const { paymentRequestId: paymentId } = await submitPaymentRequest({ draft: request, expectedRevision: requestPreview.revision, idempotencyKey: randomUUID() },f.requester)
    const payApproval = await reviewPaymentRequestApproval(paymentId,f.approver)
    await confirmPaymentRequestApproval({ paymentRequestId: paymentId, expectedRevision: payApproval.revision, idempotencyKey: randomUUID() },f.approver)
    const reference = "OUT-"+randomUUID(), transactionId = "BANK-"+randomUUID()
    const release = { paymentRequestId: paymentId, executionReference: reference, executedAt: june.toISOString(),
      evidenceUri: "https://example.invalid/synthetic-release", evidenceSha256: "5".repeat(64) }
    const releasePreview = await previewPaymentRelease(release,f.recorder)
    await confirmPaymentRelease({ draft: release, expectedRevision: releasePreview.revision, idempotencyKey: randomUUID() }, f.recorder)
    const { line: debit } = await importReturnFixtureLine(f,{ direction: "DEBIT", providerTransactionId: transactionId, providerReference: reference, amount: "100.00", occurredAt: june })
    const permissions = ["accounting.journal.read","payments.reconciliation.read","payments.reconciliation.exception.resolve","payments.reconciliation.sign","accounting.close.read","accounting.close.export"]
    await db.role.updateMany({ where: { organizationId: org, users: { some: { id: f.denied.actorId } } }, data: { permissions: { push: permissions } } })
    await db.role.updateMany({ where: { organizationId: org, users: { some: { id: f.binder.actorId } } }, data: { permissions: { push: permissions.slice(0,2) } } })
    const evidence = { paymentRequestId: paymentId, evidence: { kind: "BANK_STATEMENT" as const, statementLineId: debit.id } }
    const checked = await previewPaymentReconciliation(evidence,f.reconciler)
    const proposed = await proposePaymentReconciliation({ draft: evidence, expectedRevision: checked.revision, idempotencyKey: randomUUID() },f.reconciler)
    const review = await reviewPaymentReconciliation(paymentId,f.denied)
    await decidePaymentReconciliation({ paymentRequestId: paymentId, proposalId: proposed.receiptId!, decision: "APPROVE", reason:"Confirmed the originating bank debit",
      expectedRevision: review.revision, idempotencyKey: randomUUID() },f.denied)
    const run = await runPaymentReconciliation({ organizationId: org, providerAccountId: f.providerAccountId, runById: f.reconciler.actorId, accountingPeriodId: period.id })
    const ready = await reviewPaymentReconciliation(paymentId, f.denied)
    const proof = await finalizePaymentReconciliation({ paymentRequestId: paymentId, expectedRevision: ready.revision, idempotencyKey: randomUUID() },f.denied)
    const certificate = await signReconciliationRun({ organizationId: org, runId: run.runId, signedById: f.denied.actorId,
      control: { actorPermissions: permissions, now: june, lastAuthAt: june } })
    jest.setSystemTime(july)
    // Seed the retained independent close pack as in the period-control PG suite. The actual close service must accept it.
    const storedPack = await db.$transaction(async tx => {
      const sourceRevision = await lockCloseSourceRevisionInTx(tx,org)
      const closeRun = await tx.closeRun.create({ data: { organizationId:org,periodId:period.id,status:"CERTIFIED",
        runById:f.reconciler.actorId,createdAt:new Date(+july-1000),completedAt:new Date(+july-500),metadata:{sourceRevision} } })
      const exportId = randomUUID(), watermarkId = randomUUID(), correlationId = randomUUID()
      const digest = (value: string) => "sha256:" + createHash("sha256").update(value).digest("hex")
      const input = { kind:"AQSTOQFLOW_CLOSE_ASSURANCE_PACK",version:1,organization:{id:org},period:{id:period.id},
        closeRun:{id:closeRun.id},summaries:{rowCount:1},bankCertificate:certificate.certificateHash }
      const contentHash = digest(JSON.stringify(input))
      const canonicalContent = JSON.stringify({...input,export:{exportId,mode:"CERTIFIED",watermarkId,contentHash,correlationId,
        generatedAt:july.toISOString(),generatedById:f.denied.actorId,redaction:"Synthetic fixture",certificationLimitations:["Synthetic close input"]}})
      const exportRequestHash = digest(JSON.stringify({closeRunId:closeRun.id,mode:"CERTIFIED",organizationId:org,version:1}))
      const pack = await tx.closePackExport.create({data:{id:exportId,organizationId:org,periodId:period.id,closeRunId:closeRun.id,watermarkId,
        contentHash,canonicalContent,canonicalContentSha256:digest(canonicalContent),exportRequestHash,correlationId,rowCount:1,
        isCertified:true,exportedById:f.denied.actorId,exportedAt:july}})
      await tx.closeRun.update({where:{id:closeRun.id},data:{metadata:{sourceRevision,certifiedExportId:pack.id,certifiedContentHash:contentHash,certifiedById:f.denied.actorId}}})
      return pack
    })
    await closeAccountingPeriod(org,period.id,f.denied.actorId,{expectedVersion:0,actorPermissions:["accounting.period.close"],lastAuthAt:july})
    const beforeJuly = await supplierReturnEconomicState({organizationId:org,supplierId:f.supplierId,paymentId,
      invoiceIds:[firstInvoice,secondInvoice],periodId:period.id,runId:run.runId,debitId:debit.id})
    expect(beforeJuly.period.status).toBe("CLOSED")
    expect(beforeJuly.closePacks).toHaveLength(1)
    expect(beforeJuly.closePacks[0].metadata?.staleState).toBeUndefined()
    expect(beforeJuly.closePacks[0].canonicalContent).toBe(storedPack.canonicalContent)
    const creditInput = { direction: "CREDIT" as const, providerTransactionId: "RETURN-"+randomUUID(), providerReference: "RETURN-REF-"+randomUUID(),
      ...(identity !== "reference" ? { originalProviderTransactionId: transactionId } : {}),
      ...(identity !== "transaction" ? { originalProviderReference: reference } : {}), amount: "100.00", occurredAt: july }
    const credit = await importReturnFixtureLine(f,creditInput)
    jest.useRealTimers()
    await db.session.updateMany({ where: { id: { in: [f.requester.sessionId,f.approver.sessionId,f.binder.sessionId,f.recorder.sessionId,f.denied.sessionId,f.reconciler.sessionId] } },
      data: { expiresAt: new Date(Date.now()+3_600_000), assuranceVerifiedAt: new Date() } })
    return { ...f, paymentId, firstInvoice, secondInvoice, debit, credit, creditInput, period, secondPeriod, run, proof, certificate,
      beforeJuly,storedPack,preparer: f.reconciler, finance: f.binder }
  } finally { jest.useRealTimers() }
}

/** Normal Finance historical reads, including receipt integrity and live session/role checks. */
export async function historicalSupplierReturnProof(f: Awaited<ReturnType<typeof supplierReturnReviewFixture>>) {
  const signed = await getReconciliationRunDetail(f.organizationId,f.run.runId)
  const pack = await getRetainedClosePackExport(f.organizationId,{exportId:f.storedPack.id,mode:"CERTIFIED"},{actorId:f.denied.actorId,
    lastAuthAt:new Date(),actorPermissions:["accounting.close.export"],session:{id:f.denied.sessionId,token:f.denied.sessionToken}})
  return {signed:signed.run,pack}
}

/** Read-only comparison of a synthetic payment, its original matching/signature, historical accounts and close receipts. */
export async function supplierReturnEconomicState(f: {
  organizationId: string; supplierId: string; paymentId: string; invoiceIds: string[]; periodId: string; runId: string; debitId: string
}) {
  const org = f.organizationId
  const [invoices, supplier, journals, batches, payment, allocations, period, run, matches, closePacks, periodReceipts] = await Promise.all([
    db.supplierInvoice.findMany({ where: { organizationId: org, id: { in: f.invoiceIds } }, orderBy: { id: "asc" } }),
    db.supplier.findFirstOrThrow({ where: { id: f.supplierId, organizationId: org }, select: { currentBalance: true } }),
    db.journalEntry.findMany({ where: { organizationId: org }, include: { lines: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } }),
    db.ledgerPostingBatch.findMany({ where: { organizationId: org }, orderBy: { id: "asc" } }),
    db.supplierPayment.findFirstOrThrow({ where: { organizationId: org, id: f.paymentId } }),
    db.supplierPaymentAllocation.findMany({ where: { organizationId: org, supplierPaymentId: f.paymentId }, orderBy: { supplierInvoiceId: "asc" } }),
    db.accountingPeriod.findUniqueOrThrow({ where: { id: f.periodId } }),
    db.reconciliationRun.findUniqueOrThrow({ where: { id: f.runId } }),
    db.matchRecord.findMany({ where: { organizationId: org, statementLineId: f.debitId }, orderBy: { id: "asc" } }),
    db.closePackExport.findMany({ where: { organizationId: org, periodId:f.periodId }, orderBy:{ id:"asc" } }),
    db.periodControlEvent.findMany({ where: { organizationId: org, periodId:f.periodId }, orderBy:{version:"asc"} }),
  ])
  return JSON.parse(JSON.stringify({ invoices,supplier,journals,batches,payment,allocations,period,run,matches,closePacks,periodReceipts }))
}
