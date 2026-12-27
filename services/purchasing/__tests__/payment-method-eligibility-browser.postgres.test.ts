import { createHash, randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"
import { runPaymentReconciliation } from "@/services/reconciliation/payment-reconciliation-run.service"
import { fridayAtMonthEnd, supplierBankCalendarFixture } from "./supplier-bank-debit-calendar.fixture"
import { supplierReturnEconomicState, supplierReturnReviewFixture } from "./supplier-payment-return.fixture"
import { recordedCashAwaitingPosting } from "./payment-cash-recovery.fixture"
import { supplierPaymentEligibilityBrowserFixture } from "./payment-method-eligibility.fixture"

async function guardedManifest() {
  const name = process.env.PAYMENT_ELIGIBILITY_TEST_DATABASE,
    port = Number(process.env.PAYMENT_ELIGIBILITY_TEST_PORT)
  const url = new URL(process.env.DATABASE_URL!),
    manifest = path.resolve(process.env.PAYMENT_ELIGIBILITY_BROWSER_MANIFEST!)
  expect(name).toMatch(/^stoquify_treasury_test_m05_[a-f0-9]+$/)
  expect([
    url.protocol,
    url.hostname,
    url.pathname,
    Number(url.port),
    url.searchParams.get("schema") ?? "public",
  ]).toEqual(["postgresql:", "127.0.0.1", "/" + name, port, "public"])
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-payment-method-[a-f0-9-]+\.json$/)
  expect(
    await db.$queryRaw<
      Array<{ name: string; port: number }>
    >`SELECT current_database() AS name, inet_server_port() AS port`,
  ).toEqual([{ name, port }])
  return manifest
}

const setup = process.env.RUN_SUPPLIER_PAYMENT_ELIGIBILITY_BROWSER === "1" ? it : it.skip
setup(
  "prepares authenticated supplier-payment actors in the named disposable database",
  async () => {
    const manifest = await guardedManifest()
    const calendar = process.env.SUPPLIER_BANK_CALENDAR_BROWSER === "1" ? await supplierBankCalendarFixture(fridayAtMonthEnd(-1)) : null
    if (calendar) jest.useRealTimers()
    const returned = process.env.SUPPLIER_BANK_RETURN_BROWSER === "1" ? await supplierReturnReviewFixture() : null
    const ordinary = calendar || returned ? null : await supplierPaymentEligibilityBrowserFixture()
    const f = calendar?.f ?? returned ?? ordinary!
    const org = await db.organization.findUniqueOrThrow({
      where: { id: f.organizationId },
      select: { slug: true },
    })
    expect(org.slug).toMatch(/^purchase-financial-/)
    async function credential(actor: { actorId: string; organizationId: string }) {
      expect(actor.organizationId).toBe(f.organizationId)
      const password = randomUUID() + "aA9!",
        hash = await hashPassword(password)
      const user = await db.user.update({
        where: { id: actor.actorId, organizationId: f.organizationId },
        data: { password: hash },
        select: { email: true, id: true, firstName: true, lastName: true },
      })
      await db.account.upsert({
        where: { providerId_accountId: { providerId: "credential", accountId: user.id } },
        create: { userId: user.id, accountId: user.id, providerId: "credential", password: hash },
        update: { password: hash },
      })
      return {
        id: user.id,
        email: user.email,
        password,
        name: [user.firstName, user.lastName].filter(Boolean).join(" "),
      }
    }
    if (returned) {
      const source = {
        organizationId: returned.organizationId, supplierId: returned.supplierId, paymentId: returned.paymentId,
        invoiceIds: [returned.firstInvoice, returned.secondInvoice], periodId: returned.period.id,
        runId: returned.run.runId, debitId: returned.debit.id,
      }
      const before = await supplierReturnEconomicState(source)
      expect(before.run.status).toBe("SIGNED")
      expect(before.period.status).toBe("CLOSED")
      expect(before.closePacks).toHaveLength(1)
      expect(before.closePacks[0].isCertified).toBe(true)
      expect(JSON.stringify(before.closePacks[0].metadata)).not.toContain("EVIDENCE_STALE")
      expect(before.invoices.map((i: { amountPaid: string }) => i.amountPaid).sort()).toEqual(["40", "60"])
      const baselineDigest = createHash("sha256").update(JSON.stringify(before)).digest("hex")
      await writeFile(manifest, JSON.stringify({
        organizationId: source.organizationId, source, baselineDigest, paymentNumber: before.payment.paymentNumber,
        debitReference: returned.debit.providerReference, creditReference: returned.credit.line.providerReference,
        creditId: returned.credit.line.id, debitTransaction: returned.debit.providerTransactionId,
        creditTransaction: returned.credit.line.providerTransactionId, receiptId: returned.proof.receiptId,
        allocations: before.invoices.map((i: { id: string; invoiceNumber: string }) => ({
          invoiceNumber: i.invoiceNumber, amount: i.id === returned.firstInvoice ? "60.00" : "40.00",
        })),
        preparer: await credential(returned.preparer), finance: await credential(returned.finance),
      }), { flag: "wx", mode: 0o600 })
      return
    }
    if (calendar) {
      const reviewer = await credential(f.denied)
      const preparer = await credential(f.reconciler)
      await writeFile(manifest, JSON.stringify({organizationId:f.organizationId,paymentId:calendar.paymentId,providerId:f.providerAccountId,
        friday:calendar.fridayDay,tuesday:calendar.tuesdayDay,lineId:calendar.debit.id,journalId:calendar.journal.id,preparer,reviewer}),
        {flag:"wx",mode:0o600})
      return
    }
    if (!ordinary) throw new Error("Missing Treasury fixture")
    const invoice = await db.supplierInvoice.findFirstOrThrow({
      where: { id: f.invoiceId, organizationId: f.organizationId },
      select: { invoiceNumber: true },
    })
    const [approved, legacy, legacyBank] = await Promise.all(
      [ordinary.approvedBankPaymentId, ordinary.legacyPaymentId, ordinary.legacyBankPaymentId].map((id) =>
        db.supplierPayment.findFirstOrThrow({
          where: { id, organizationId: f.organizationId },
          select: { id: true, paymentNumber: true, method: true, status: true },
        }),
      ),
    )
    const cashPending = await recordedCashAwaitingPosting(f)
    const data = {
      cashPending,
      organizationId: f.organizationId,
      supplierId: f.supplierId,
      bankAccountId: f.bankAccountId,
      invoiceId: f.invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      settlementAccountId: f.settlementAccountId,
      providerAccountId: f.providerAccountId,
      approved,
      legacy,
      legacyBank,
      requester: await credential(f.requester),
      approver: await credential(f.approver),
      recorder: await credential(f.recorder),
      reconciler: await credential(f.reconciler),
      binder: await credential(f.binder),
    }
    await writeFile(manifest, JSON.stringify(data), { flag: "wx", mode: 0o600 })
  },
  360000,
)
const runCalendar = process.env.SUPPLIER_BANK_CALENDAR_BROWSER === "match" ? it : it.skip
runCalendar("runs the actual bank reconciliation for the admitted browser payment", async () => {
  const manifest = await guardedManifest()
  const saved = JSON.parse(await readFile(manifest, "utf8"))
  const payment = await db.supplierPayment.findFirstOrThrow({where:{id:saved.paymentId,organizationId:saved.organizationId}})
  const org = await db.organization.findUniqueOrThrow({where:{id:payment.organizationId},select:{slug:true}})
  expect(org.slug).toMatch(/^purchase-financial-/)
  const tx = await db.paymentTransaction.findFirstOrThrow({where:{sourceType:"SUPPLIER_PAYMENT",sourceId:payment.id,organizationId:payment.organizationId}})
  expect(tx).toMatchObject({state:"CONFIRMED",providerAccountId:saved.providerId})
  const period = await db.accountingPeriod.findFirstOrThrow({where:{organizationId:payment.organizationId,status:"OPEN",
    startDate:{lte:payment.paymentDate},endDate:{gte:payment.paymentDate}}})
  const run = await runPaymentReconciliation({organizationId:payment.organizationId,providerAccountId:saved.providerId,
    accountingPeriodId:period.id,runById:saved.preparer.id})
  expect(run).toMatchObject({matchCount:1,exceptionCount:0,status:"READY_FOR_SIGNOFF"})
},180000)
const checkReturn = process.env.SUPPLIER_BANK_RETURN_BROWSER === "verify" ? it : it.skip
checkReturn("verifies the retained finances after the signed-in return intake", async () => {
  const manifest = await guardedManifest()
  const saved = JSON.parse(await readFile(manifest, "utf8"))
  const state = await supplierReturnEconomicState(saved.source)
  expect(createHash("sha256").update(JSON.stringify(state)).digest("hex")).toBe(saved.baselineDigest)
  const org = saved.organizationId, payment = saved.source.paymentId
  expect(await db.auditLog.count({ where: { organizationId: org, entityId: payment, action: "SUPPLIER_PAYMENT_RETURN_FINANCE_REVIEW" } })).toBe(1)
  expect(await db.statementLine.findMany({ where: { organizationId: org, id: { in: [saved.creditId, saved.source.debitId] } },
    orderBy: { direction: "asc" }, select: { id: true, status: true } })).toEqual(expect.arrayContaining([
    { id: saved.creditId, status: "UNMATCHED" }, { id: saved.source.debitId, status: "MATCHED" },
  ]))
  const cases = await db.$queryRaw<Array<{ review: { status: string; allocations: Array<{ amount: string }> } }>>`
    SELECT review FROM supplier_payment_return_reviews WHERE "organizationId"=${org} AND "paymentId"=${payment}`
  expect(cases).toHaveLength(1)
  expect(cases[0].review).toMatchObject({ status: "FINANCE_REVIEW", originalReceiptId: saved.receiptId,
    originalDebitLineId: saved.source.debitId, statementLineId: saved.creditId, amount: "100.00", currency: "XAF" })
  expect(cases[0].review.allocations.map(row => row.amount).sort()).toEqual(["40.00", "60.00"])
}, 120000)
afterAll(async () => {
  await db.$disconnect()
})
