import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { db } from "@/prisma/db"
import { importProviderStatement } from "@/services/payments/statement-import.service"
import { runPaymentReconciliation } from "@/services/reconciliation/payment-reconciliation-run.service"
import { listSupplierPaymentReturnReviews, loadSupplierPaymentReturnReview, queueSupplierPaymentReturn } from "../supplier-payment-return.service"
import { historicalSupplierReturnProof, importReturnFixtureLine, supplierReturnEconomicState, supplierReturnReviewFixture } from "./supplier-payment-return.fixture"

type Fixture = Awaited<ReturnType<typeof supplierReturnReviewFixture>>
function economicState(f: Fixture) {
  return supplierReturnEconomicState({ organizationId:f.organizationId,supplierId:f.supplierId,paymentId:f.paymentId,
    invoiceIds:[f.firstInvoice,f.secondInvoice],periodId:f.period.id,runId:f.run.runId,debitId:f.debit.id })
}
const suite = process.env.RUN_SUPPLIER_PAYMENT_RETURN_POSTGRES === "1" ? describe : describe.skip
suite("attributable supplier payment returns held for Finance on real PostgreSQL", () => {
  jest.setTimeout(300_000)
  beforeAll(async () => {
    const name = process.env.PAYMENT_ELIGIBILITY_TEST_DATABASE!, url = new URL(process.env.DATABASE_URL!)
    expect([process.env.NODE_ENV,url.hostname,url.port,url.pathname,url.searchParams.get("schema") ?? "public"]).toEqual([
      "test","127.0.0.1",process.env.PAYMENT_ELIGIBILITY_TEST_PORT,"/"+name,"public"])
    expect(name).toMatch(/^stoquify_treasury_test_m05_[a-f0-9]{8}$/)
    expect(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`).toEqual([{ name, port: Number(url.port), schema: "public" }])
    for (const migration of ["20261121110000_supplier_payment_return_review","20261121111000_scope_bank_close_invalidation","20261121111500_guard_undated_bank_evidence"]) {
      const checksum = createHash("sha256").update(await readFile(path.join(process.cwd(),"prisma/migrations",migration,"migration.sql"))).digest("hex")
      expect(await db.$queryRaw`SELECT checksum FROM _prisma_migrations WHERE migration_name=${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`).toEqual([{checksum}])
    }
    const protectedSources = await db.$queryRaw<Array<{ tableName: string }>>`SELECT tgrelid::regclass::text AS "tableName"
      FROM pg_trigger WHERE tgfoid='invalidate_close_on_bank_source_change()'::regprocedure AND tgenabled='O'
        AND (tgtype::int & 3)=3 GROUP BY tgrelid HAVING (bit_or(tgtype::int) & 28)=28 ORDER BY 1`
    expect(protectedSources.map(row => row.tableName)).toEqual([
      "business_events", "match_records", "payment_exceptions", "payment_transactions", "provider_events",
      "reconciliation_runs", "statement_files", "statement_lines", "suspense_items",
    ])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(() => db.$disconnect())

  it("retains a unique XAF 100 July credit for Finance, preserves June sign-off and 60/40 settled invoices, and denies duplicate consumption", async () => {
    const f = await supplierReturnReviewFixture(), before = await economicState(f)
    expect(before).toEqual(f.beforeJuly)
    expect(before.invoices.map((i: { amountPaid: string })=>i.amountPaid).sort()).toEqual(["40","60"])
    expect(before.period.status).toBe("CLOSED")
    expect(before.run).toMatchObject({ status:"SIGNED",certificateHash:f.certificate.certificateHash })
    expect(before.matches).toHaveLength(1)
    const inspect = () => loadSupplierPaymentReturnReview(f.paymentId,f.preparer)
    const initial = await inspect()
    expect(initial).toMatchObject({ eligible:true,canPrepare:true,ambiguous:false,review:null,
      candidates:[{ statementLineId:f.credit.line.id,amount:"100.00",currency:"XAF" }] })
    const command = { paymentId:f.paymentId, statementLineId:f.credit.line.id, expectedRevision:initial.candidates[0].revision, idempotencyKey:randomUUID() }
    // Additional native uploads use distinct bank IDs. Neither proximity nor a partial amount substitutes for explicit identity.
    for (const changes of [{amount:"75.00"},{originalProviderTransactionId:"OTHER"},{originalProviderReference:"OTHER"},
      {originalProviderReference:undefined,originalProviderTransactionId:undefined}]) {
      const other = await importReturnFixtureLine(f,{...f.creditInput,...changes,providerTransactionId:"OTHER-"+randomUUID(),providerReference:randomUUID()})
      await expect(queueSupplierPaymentReturn({...command,statementLineId:other.line.id,idempotencyKey:randomUUID()},f.preparer)).rejects.toThrow(/evidence/i)
    }
    expect((await inspect()).candidates).toEqual(initial.candidates)
    await expect(queueSupplierPaymentReturn(command,f.finance)).rejects.toThrow(/authority/i)
    await expect(loadSupplierPaymentReturnReview(f.paymentId,{...f.finance,organizationId:randomUUID()})).rejects.toThrow()
    await expect(queueSupplierPaymentReturn({...command,expectedRevision:"a".repeat(64)},f.preparer)).rejects.toThrow(/evidence/i)
    await db.session.update({ where:{id:f.preparer.sessionId},data:{assuranceVerifiedAt:new Date(Date.now()-600_000)} })
    await expect(queueSupplierPaymentReturn(command,f.preparer)).rejects.toThrow(/password/i)
    await db.session.update({ where:{id:f.preparer.sessionId},data:{assuranceVerifiedAt:new Date()} })
    await db.role.updateMany({ where:{organizationId:f.organizationId,users:{some:{id:f.requester.actorId}}},
      data:{permissions:{push:["accounting.journal.read","payments.reconciliation.read","payments.reconciliation.exception.resolve"]}} })
    await expect(queueSupplierPaymentReturn(command,f.requester)).rejects.toThrow(/independent/i)
    const retry = await Promise.all([queueSupplierPaymentReturn(command,f.preparer),queueSupplierPaymentReturn(command,f.preparer)])
    expect(retry.map(r=>r.replayed).sort()).toEqual([false,true])
    expect(retry[0].review).toEqual(retry[1].review)
    const review = retry[0].review
    expect(review).toMatchObject({ status:"FINANCE_REVIEW",organizationId:f.organizationId,amount:"100.00",currency:"XAF",
      originalDebitLineId:f.debit.id,statementLineId:f.credit.line.id,originalPeriodStatus:"CLOSED",originalPeriodId:f.period.id,
      returnPeriodId:f.secondPeriod.id,originalReceiptId:f.proof.receiptId,actorId:f.preparer.actorId })
    const originalInvoices = new Map<string,string>(before.invoices.map((invoice:{id:string;invoiceNumber:string})=>[invoice.id,invoice.invoiceNumber]))
    expect(review.allocations).toHaveLength(2)
    expect(review.allocations).toEqual(expect.arrayContaining([
      {invoiceId:f.firstInvoice,invoiceNumber:originalInvoices.get(f.firstInvoice),amount:"60.00"},
      {invoiceId:f.secondInvoice,invoiceNumber:originalInvoices.get(f.secondInvoice),amount:"40.00"},
    ]))
    expect(await listSupplierPaymentReturnReviews({},f.finance)).toEqual({rows:[review],nextCursor:null})
    expect((await loadSupplierPaymentReturnReview(f.paymentId,f.finance)).review).toEqual(review)
    await expect(queueSupplierPaymentReturn({...command,idempotencyKey:randomUUID()},f.denied)).rejects.toThrow(/already/i)
    await expect(queueSupplierPaymentReturn({...command,statementLineId:f.debit.id},f.preparer)).rejects.toThrow()
    process.env.SUPPLIER_PAYMENT_RETURN_REVIEW_ENABLED="false"
    try {
      expect(await queueSupplierPaymentReturn(command,f.preparer)).toEqual({review,replayed:true})
      expect((await listSupplierPaymentReturnReviews({},f.finance)).rows).toEqual([review])
    } finally { process.env.SUPPLIER_PAYMENT_RETURN_REVIEW_ENABLED="true" }
    await importProviderStatement(f.credit.args)
    expect(await db.statementLine.count({where:{organizationId:f.organizationId,providerTransactionId:f.credit.line.providerTransactionId}})).toBe(1)
    expect(await db.auditLog.count({where:{organizationId:f.organizationId,entityId:f.paymentId,action:"SUPPLIER_PAYMENT_RETURN_FINANCE_REVIEW"}})).toBe(1)
    await expect(db.$executeRaw`DELETE FROM supplier_payment_return_reviews WHERE id=${review.id}`).rejects.toThrow(/retained evidence/i)
    await expect(db.matchRecord.create({data:{organizationId:f.organizationId,providerAccountId:f.providerAccountId,statementLineId:f.credit.line.id,
      rule:"MANUAL",status:"APPROVED",currencyCode:"XAF",amountMatched:100}})).rejects.toThrow(/Finance review/i)
    // A simulated unrelated incoming transaction presents the exact same bank ID, reference, currency and amount.
    const competing = await db.paymentTransaction.create({ data:{ organizationId:f.organizationId,providerAccountId:f.providerAccountId,
      direction:"INBOUND",state:"CONFIRMED",amount:100,currencyCode:"XAF",providerTransactionId:f.credit.line.providerTransactionId,
      providerReference:f.credit.line.providerReference,occurredAt:f.credit.line.occurredAt,sourceType:"RETURN_REVIEW_TEST_RECEIPT",sourceId:randomUUID() } })
    const julyRun = await runPaymentReconciliation({ organizationId:f.organizationId,providerAccountId:f.providerAccountId,
      runById:f.preparer.actorId,accountingPeriodId:f.secondPeriod.id })
    expect(julyRun.matchCount).toBe(0)
    expect(await db.matchRecord.count({where:{organizationId:f.organizationId,paymentTransactionId:competing.id}})).toBe(0)
    expect(await db.paymentException.count({ where:{organizationId:f.organizationId,statementLineId:f.credit.line.id,type:"MANUAL_REVIEW_REQUIRED",
      evidence:{path:["rule"],equals:"BANK_RETURN_FINANCE_REVIEW"}} })).toBe(1)
    const historical = await historicalSupplierReturnProof(f)
    expect(historical.signed).toMatchObject({status:"SIGNED",certificateHash:f.certificate.certificateHash})
    expect(historical.pack).toMatchObject({content:f.storedPack.canonicalContent,documentDigest:f.storedPack.canonicalContentSha256,isCertified:true})
    expect(await economicState(f)).toEqual(before)
  })

  it("recognizes a single original bank reference, then withholds attribution when a second full credit independently cites the original transaction", async () => {
    const f = await supplierReturnReviewFixture("reference"), before = await economicState(f)
    expect(before).toEqual(f.beforeJuly)
    const one = await loadSupplierPaymentReturnReview(f.paymentId,f.preparer)
    expect(one.candidates.map(c=>c.statementLineId)).toEqual([f.credit.line.id])
    await importReturnFixtureLine(f,{...f.creditInput,providerTransactionId:"RETURN-"+randomUUID(),providerReference:randomUUID(),
      originalProviderReference:undefined,originalProviderTransactionId:f.debit.providerTransactionId!})
    expect(await loadSupplierPaymentReturnReview(f.paymentId,f.preparer)).toMatchObject({ambiguous:true,canPrepare:false,candidates:[],review:null})
    await expect(queueSupplierPaymentReturn({paymentId:f.paymentId,statementLineId:f.credit.line.id,expectedRevision:one.candidates[0].revision,
      idempotencyKey:randomUUID()},f.preparer)).rejects.toThrow(/ambiguous/i)
    expect(await listSupplierPaymentReturnReviews({},f.finance)).toEqual({rows:[],nextCursor:null})
    const daily = await runPaymentReconciliation({organizationId:f.organizationId,providerAccountId:f.providerAccountId,
      runById:f.preparer.actorId,businessDate:new Date("2026-07-08T00:00:00Z")})
    expect(daily.status).toBe("NEEDS_REVIEW")
    expect(await economicState(f)).toEqual(before)
    const signed = await historicalSupplierReturnProof(f)
    expect(signed.pack.content).toBe(f.storedPack.canonicalContent)
    // An undated bank event remains genuinely unscoped; rolling back its fixture write must also recover the June pack.
    await expect(db.$transaction(async tx => {
      const event = await tx.providerEvent.create({data:{organizationId:f.organizationId,providerAccountId:f.providerAccountId,
        providerEventId:randomUUID(),eventType:"UNCLASSIFIED",receivedAt:new Date("2026-07-09T08:00:00Z"),rawPayload:{},rawPayloadHash:createHash("sha256").update("{}").digest("hex")}})
      const changed = await tx.closePackExport.findUniqueOrThrow({where:{id:f.storedPack.id}})
      expect(changed.metadata).toMatchObject({staleState:{sourceCode:"CLOSE_SOURCE_REVISION_CHANGED",sourceTable:"provider_events",sourceId:event.id}})
      throw new Error("roll back the isolated unknown-date control")
    })).rejects.toThrow("roll back the isolated unknown-date control")
    expect(await economicState(f)).toEqual(before)
    // A later-arriving statement covering June must flag June while preserving the original certificate bytes.
    const lateJune = await importReturnFixtureLine(f,{direction:"CREDIT",providerTransactionId:"LATE-JUNE-"+randomUUID(),
      providerReference:randomUUID(),amount:"9.00",occurredAt:new Date("2026-06-29T11:00:00Z")})
    const afterJune = await economicState(f)
    expect(afterJune.closePacks[0]).toMatchObject({id:f.storedPack.id,contentHash:f.storedPack.contentHash,
      canonicalContent:f.storedPack.canonicalContent,canonicalContentSha256:f.storedPack.canonicalContentSha256,
      metadata:{staleState:{status:"EVIDENCE_STALE",sourceCode:"PAYMENT_STATEMENT_IMPORT",sourceId:lateJune.line.statementFileId}}})
    expect(afterJune.run).toEqual(before.run)
    expect(afterJune.journals).toEqual(before.journals)
    expect(afterJune.invoices).toEqual(before.invoices)
  })
})
