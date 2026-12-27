import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { readPaymentReconciliationMatchInTx, readPaymentReconciliationSourceInTx } from "../payment-reconciliation-evidence"
import { runPaymentReconciliation } from "@/services/reconciliation/payment-reconciliation-run.service"
import { fridayAtMonthEnd, supplierBankCalendarFixture } from "./supplier-bank-debit-calendar.fixture"
import { readBankDebitCalendarInTx } from "../supplier-bank-debit-calendar"
import {
  decidePaymentReconciliation, finalizePaymentReconciliation, loadPaymentReconciliationEvidenceChoices,
  previewPaymentReconciliation, proposePaymentReconciliation, reviewPaymentReconciliation,
} from "../payment-reconciliation-service"

const suite = process.env.RUN_SUPPLIER_PAYMENT_ELIGIBILITY_POSTGRES === "1" ? describe : describe.skip
suite("bank debit settlement calendar on isolated PostgreSQL", () => {
  beforeAll(async () => {
    const name = process.env.PAYMENT_ELIGIBILITY_TEST_DATABASE
    const url = new URL(process.env.DATABASE_URL!)
    expect(name).toMatch(/^stoquify_treasury_test_m05_[a-f0-9]{8}$/)
    expect([process.env.NODE_ENV, url.hostname, url.pathname, url.port, url.searchParams.get("schema") ?? "public"])
      .toEqual(["test", "127.0.0.1", "/" + name, process.env.PAYMENT_ELIGIBILITY_TEST_PORT, "public"])
    expect(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`)
      .toEqual([{name, port:Number(url.port), schema:"public"}])
  })
  afterAll(() => db.$disconnect())

  it("admits Friday's original payment against Tuesday's debit and requires coverage before finalizing", async () => {
    const previous = process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED
    try {
      const {f, fridayDay, tuesdayDay, paymentId, journal, debit, calendarId} = await supplierBankCalendarFixture(fridayAtMonthEnd())
      const execution = new Date(fridayDay + "T11:00:00Z")
      await db.$transaction(async tx => {
        for (const [org, provider, currency] of [
          [randomUUID(), f.providerAccountId, "XAF"], [f.organizationId, randomUUID(), "XAF"], [f.organizationId, f.providerAccountId, "USD"],
        ]) expect(await readBankDebitCalendarInTx(tx, org, provider, currency, execution, calendarId)).toBeNull()
      })
      await expect(db.$executeRaw`UPDATE supplier_bank_debit_calendars SET "cutoffMinute"=1 WHERE id=${calendarId}`)
        .rejects.toMatchObject({code:"P2010",meta:expect.objectContaining({code:"23514"})})
      const choices = () => loadPaymentReconciliationEvidenceChoices(paymentId, f.reconciler)
      process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED = "false"
      expect(await choices()).toMatchObject({rows:[], dateReview:true})
      process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED = "true"
      const timing = {calendarId, executionLocalDate:fridayDay, statementLocalDate:tuesdayDay, elapsedBusinessDays:1}
      expect(await choices()).toMatchObject({ambiguous:false,rows:[{statementLineId:debit.id,timing}]})
      const evidence = {paymentRequestId:paymentId,evidence:{kind:"BANK_STATEMENT" as const,statementLineId:debit.id}}
      const preview = await previewPaymentReconciliation(evidence,f.reconciler)
      const proposal = await proposePaymentReconciliation({draft:evidence,expectedRevision:preview.revision,idempotencyKey:randomUUID()},f.reconciler)
      const reviewed = await reviewPaymentReconciliation(paymentId,f.denied)
      const command = {paymentRequestId:paymentId,proposalId:proposal.receiptId!,decision:"APPROVE" as const,
        reason:"Verified both dates and the bank calendar.",expectedRevision:reviewed.revision,idempotencyKey:randomUUID()}
      const approvals = await Promise.all([decidePaymentReconciliation(command,f.denied),decidePaymentReconciliation(command,f.denied)])
      expect(approvals.map(r=>r.replayed).sort()).toEqual([false,true])
      process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED = "false"
      const admitted = await reviewPaymentReconciliation(paymentId,f.denied)
      expect(admitted).toMatchObject({status:"ADMITTED",evidenceCurrent:true,canFinalize:false,statementEvidence:{timing}})
      const period = await db.accountingPeriod.findFirstOrThrow({where:{organizationId:f.organizationId,status:"OPEN"}})
      const run = await runPaymentReconciliation({organizationId:f.organizationId,providerAccountId:f.providerAccountId,
        runById:f.reconciler.actorId,accountingPeriodId:period.id})
      expect(run).toMatchObject({status:"READY_FOR_SIGNOFF",matchCount:1,exceptionCount:0})
      // Model an older imported link to a run that covers the debit, but begins after the original payment.
      const rollback = new Error("Restore the independently generated test run")
      await expect(db.$transaction(async tx => {
        const onlyDebit = new Date(tuesdayDay + "T00:00:00.000Z")
        await tx.reconciliationRun.update({where:{id:run.runId},data:{periodStart:onlyDebit,periodEnd:new Date(+onlyDebit + 86_400_000)}})
        const source = await readPaymentReconciliationSourceInTx(tx,f.organizationId,paymentId)
        await expect(readPaymentReconciliationMatchInTx(tx,source,debit.id)).rejects.toMatchObject({code:"REVIEW_REQUIRED"})
        throw rollback
      })).rejects.toBe(rollback)
      const ready = await reviewPaymentReconciliation(paymentId,f.denied)
      expect(ready).toMatchObject({canFinalize:true,bankMatch:{runId:run.runId}})
      const finalize = {paymentRequestId:paymentId,expectedRevision:ready.revision,idempotencyKey:randomUUID()}
      expect(await finalizePaymentReconciliation(finalize,f.denied)).toMatchObject({status:"RECONCILED",replayed:false})
      expect(await finalizePaymentReconciliation(finalize,f.denied)).toMatchObject({status:"RECONCILED",replayed:true})
      expect(await db.matchRecord.count({where:{organizationId:f.organizationId,statementLineId:debit.id}})).toBe(1)
      expect(await db.journalEntry.findMany({where:{organizationId:f.organizationId,sourceId:paymentId},select:{id:true}})).toEqual([{id:journal.id}])
      const events = await db.businessEvent.findMany({where:{organizationId:f.organizationId,sourceId:paymentId,eventType:"supplier.payment.reconciliation_reviewed"}})
      expect(events).toHaveLength(3)
      for (const event of events) expect(event.payload).toMatchObject({evidenceSnapshot:{statementLineId:debit.id,timing}})
    } finally {
      jest.useRealTimers()
      if (previous === undefined) delete process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED
      else process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED = previous
    }
  }, 240000)
})
