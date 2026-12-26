import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { remittanceFinancialState } from "@/tests/e2e/customer-remittance-fixture"
import { foreignCurrencyReceipt } from "@/services/order-to-cash/__tests__/customer-receipt-lookup.fixture"
import { certifyAndCloseShipmentPeriod } from "@/services/order-to-cash/__tests__/delivery-shipment.fixture"
import { getCustomerSettlementWorkbench } from "../customer-settlement-workbench.service"
import { collectCustomerSettlementWithControls } from "../customer-settlement.service"
import { reverseCustomerSettlementWithControls } from "../customer-settlement-reversal.service"
import { statementReceiptCreditInTx } from "../customer-receipt-credit-statement"
import { approveCustomerReceiptCredit, applyCustomerReceiptCredit, proposeCustomerReceiptCredit, declineCustomerReceiptCredit,
  undoCustomerReceiptCreditApplication, reverseCustomerReceiptCredit, listPendingCustomerReceiptCredits } from "../customer-receipt-credit.service"
import { creditFixture, guardReceiptCreditDatabase } from "./customer-receipt-credit.fixture"

jest.mock("@/lib/security/auth-session", () => ({ SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 } }))
const suite = process.env.RUN_M12_RECEIPT_CREDIT === "1" ? describe : describe.skip
type Fixture = Awaited<ReturnType<typeof creditFixture>>
type Actor = Fixture["actors"]["maker"]

async function withCreditPaused<T>(callback: () => Promise<T>) {
  const original = process.env.CUSTOMER_RECEIPT_CREDIT_ENABLED
  process.env.CUSTOMER_RECEIPT_CREDIT_ENABLED = "false"
  try { return await callback() }
  finally {
    if (original === undefined) delete process.env.CUSTOMER_RECEIPT_CREDIT_ENABLED
    else process.env.CUSTOMER_RECEIPT_CREDIT_ENABLED = original
  }
}

function economic(f: Fixture) {
  return remittanceFinancialState(db, { organizationId: f.f.organizationId, customerId: f.f.customerId,
    invoiceIds: [f.first.id, f.second.id, f.third.id], receiptId: f.receipt.id })
}

async function ordinaryCashier(a: Actor) {
  const role = await db.role.findUniqueOrThrow({ where: { id: a.roleId } })
  const session = await db.session.findUniqueOrThrow({ where: { id: a.sessionId } })
  return { organizationId: a.organizationId, actorId: a.actorId, actorPermissions: role.permissions, lastAuthAt: session.assuranceVerifiedAt! }
}

function checkJournal(id: string | undefined, journalType: string, sides: Array<[string, string, string]>) {
  return db.journalEntry.findUniqueOrThrow({ where: { id: id! }, include: { journal: true, lines: { include: { account: true } } } }).then(j => {
    expect([j.currency, j.status, j.journal.type]).toEqual(["XAF", "POSTED", journalType])
    expect(j.lines.map(l => [l.account.mappingKey, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual(sides.sort())
    return j
  })
}
async function snapshot(f: Fixture, gross: string, amounts?: [string, string, string, string, string, string]) {
  const snap = await f.statement()
  expect(snap.closingBalance).toBe(gross)
  if (!amounts) expect(snap.payload).not.toHaveProperty("customerCredit")
  else {
    const [received, applied, restored, reversed, closing, netCustomerBalance] = amounts
    expect(snap.payload).toMatchObject({ customerCredit: { opening: "0.00", received, applied, restored, reversed, closing, netCustomerBalance } })
  }
  return snap
}

suite("Confirmed bank receipt and unapplied customer credit", () => {
  jest.setTimeout(300_000)
  beforeAll(guardReceiptCreditDatabase)
  afterAll(() => db.$disconnect())

  it("separates XAF 60/30/10, applies the credit without cash, and independently undoes and reverses the source", async () => {
    const f = await creditFixture(), { maker, checker, independent, denied } = f.actors
    const { organizationId, customerId } = f.f, effectiveDate = f.effectiveDate
    const prior = await snapshot(f, "100.00")
    const saved = () => db.customerStatementSnapshot.findUniqueOrThrow({ where: { id: prior.statementId }, select: { statementPayload: true, contentHash: true, recordedThrough: true } })
    const sealed = await saved(), original = await economic(f), input = f.propose()
    const viewActor = { organizationId, actorUserId: maker.actorId, permissions: ["finance.receivables.collect"] }
    const lookup = { customerId, referenceId: f.first.id }
    const firstPage = await getCustomerSettlementWorkbench({ ...lookup, receiptLookup: { wholeReceipt: true } }, viewActor)
    expect(firstPage.providerReceipts.map(r => r.id)).not.toContain(f.receipt.id)
    expect(firstPage.nextReceiptPage).toBeDefined()
    const found = await getCustomerSettlementWorkbench({ ...lookup, receiptLookup: { wholeReceipt: true, search: f.receipt.reference } }, viewActor)
    expect(found.providerReceipts).toEqual([expect.objectContaining({ id: f.receipt.id, amount: "100.00" })])

    await expect(proposeCustomerReceiptCredit(denied, input)).rejects.toThrow(/authority/i)
    const [first, replay] = await Promise.all([proposeCustomerReceiptCredit(maker, input), proposeCustomerReceiptCredit(maker, input)])
    expect(first.creditId).toBe(replay.creditId)
    expect([first.replayed, replay.replayed].sort()).toEqual([false, true])
    const { creditId } = first
    const originalDates = await db.customerReceivableDocumentState.findMany({ where: { documentId: { in: [f.first.id, f.second.id] },
      organizationId }, select: { effectiveAt: true } })
    const expectedEffectiveAt = new Date(Math.max(+original.payment.confirmedAt!, ...originalDates.map(row => +row.effectiveAt)))
    const timestamps = await db.$queryRaw<Array<{ proposal: Date; event: Date }>>`SELECT c."effectiveAt" AS proposal,e."effectiveAt" AS event
      FROM customer_receipt_credits c JOIN customer_receipt_credit_events e ON e."creditId"=c.id AND e.operation='PROPOSE'
      WHERE c.id=${creditId} AND c."organizationId"=${organizationId}`
    expect(timestamps).toEqual([{ proposal: expectedEffectiveAt, event: expectedEffectiveAt }])
    await expect(proposeCustomerReceiptCredit(maker, { ...input, reason: "Changed allocation justification" })).rejects.toThrow(/different/i)
    expect(await listPendingCustomerReceiptCredits(checker)).toEqual([expect.objectContaining({ creditId, receiptReference: f.receipt.reference, originalCredit: "10.00" })])
    expect(await economic(f)).toEqual(original)
    await snapshot(f, "100.00")
    const review = { creditId, commandId: randomUUID() }
    const approve = () => approveCustomerReceiptCredit(checker, review)
    await expect(approveCustomerReceiptCredit(maker, review)).rejects.toThrow(/authority|independent/i)
    await db.role.update({ where: { id: maker.roleId }, data: { permissions: { push: "accounting.journal.post" } } })
    await expect(approveCustomerReceiptCredit(maker, review)).rejects.toThrow(/independent/i)
    await withCreditPaused(async () => {
      await expect(approve()).rejects.toThrow(/paused/i)
      await expect(proposeCustomerReceiptCredit(maker, { ...input, paymentTransactionId: f.exactReceipt.id,
        allocations: [input.allocations[0]], commandId: randomUUID() })).rejects.toThrow(/paused/i)
    })
    const approval = await approve()
    expect(await approve()).toMatchObject({ ...approval, replayed: true })
    await checkJournal(approval.journalEntryId, "BANK", [["BANK", "100.00", "0.00"], ["ACCOUNTS_RECEIVABLE", "0.00", "90.00"], ["CUSTOMER_UNAPPLIED_CREDIT", "0.00", "10.00"]])
    const allocations = await db.customerSettlementAllocation.findMany({ where: { organizationId, customerSettlementId: approval.settlementId } })
    expect(Object.fromEntries(allocations.map(a => [a.customerReceivableDocumentId, a.amount.toFixed(2)]))).toEqual({ [f.first.id]: "60.00", [f.second.id]: "30.00" })
    const approved = await economic(f)
    expect(approved.payment).toMatchObject({ sourceType: "CUSTOMER_SETTLEMENT", sourceId: approval.settlementId, ledgerPostingBatchId: expect.any(String) })
    expect(approved.customer.currentBalance.toFixed(2)).toBe("10.00")
    const held = await snapshot(f, "10.00", ["10.00", "0.00", "0.00", "0.00", "10.00", "0.00"])
    const applyInput = { creditId, documentId: f.third.id, amount: "10.00", effectiveDate, reason: "Apply held cash to the third invoice", commandId: randomUUID() }
    const applications = await withCreditPaused(() => Promise.allSettled([applyInput, { ...applyInput, commandId: randomUUID() }].map(i =>
      applyCustomerReceiptCredit(checker, i).then(value => ({ value, input: i })))))
    const win = applications.find(r => r.status === "fulfilled")
    if (!win || win.status !== "fulfilled") throw applications.find(r => r.status === "rejected")?.reason
    expect(applications.filter(a => a.status === "fulfilled")).toHaveLength(1)
    const applied = win.value.value
    expect(await applyCustomerReceiptCredit(checker, win.value.input)).toMatchObject({ ...applied, replayed: true })
    await checkJournal(applied.journalEntryId, "ADJUSTMENT", [["CUSTOMER_UNAPPLIED_CREDIT", "10.00", "0.00"], ["ACCOUNTS_RECEIVABLE", "0.00", "10.00"]])
    const paid = await economic(f)
    expect(paid.payment).toEqual(approved.payment)
    expect(paid.customer.currentBalance.toFixed(2)).toBe("0.00")
    expect(paid.settlements).toBe(approved.settlements)
    await snapshot(f, "0.00", ["10.00", "10.00", "0.00", "0.00", "0.00", "0.00"])
    const reverse = { creditId, effectiveDate, reason: "Bank recalled original remittance", commandId: randomUUID() }
    await expect(reverseCustomerReceiptCredit(independent, reverse)).rejects.toThrow(/undo all outstanding/i)
    const actor = await ordinaryCashier(independent)
    await expect(reverseCustomerSettlementWithControls({ customerSettlementId: approval.settlementId!, reversalDate: new Date(),
      reason: reverse.reason, idempotencyKey: randomUUID(), correlationId: randomUUID(), documentHash: "a".repeat(64), evidenceHash: "b".repeat(64) },
    { ...actor, freshAuth: { lastAuthAt: actor.lastAuthAt, claims: { userId: actor.actorId, tenantId: organizationId,
      assuranceOrganizationId: organizationId, assuranceLevel: 1, lastAuthAt: +actor.lastAuthAt } } })).rejects.toThrow(/credit/i)
    const correction = { creditId, applicationId: applied.applicationId!, effectiveDate, reason: "Undo the allocation before bank reversal", commandId: randomUUID() }
    await expect(undoCustomerReceiptCreditApplication(checker, correction)).rejects.toThrow(/different Finance reviewer/i)
    expect(await economic(f)).toEqual(paid)
    const undo = await withCreditPaused(() => undoCustomerReceiptCreditApplication(independent, correction))
    expect(await undoCustomerReceiptCreditApplication(independent, correction)).toMatchObject({ ...undo, replayed: true })
    const undoEntry = await checkJournal(undo.journalEntryId, "ADJUSTMENT", [["ACCOUNTS_RECEIVABLE", "10.00", "0.00"], ["CUSTOMER_UNAPPLIED_CREDIT", "0.00", "10.00"]])
    expect(undoEntry.reversalOfEntryId).toBe(applied.journalEntryId)
    await snapshot(f, "10.00", ["10.00", "10.00", "10.00", "0.00", "10.00", "0.00"])
    const reverseResult = await withCreditPaused(() => reverseCustomerReceiptCredit(independent, reverse))
    expect(await reverseCustomerReceiptCredit(independent, reverse)).toMatchObject({ ...reverseResult, replayed: true })
    const reversal = await checkJournal(reverseResult.journalEntryId, "BANK", [["BANK", "0.00", "100.00"], ["ACCOUNTS_RECEIVABLE", "90.00", "0.00"], ["CUSTOMER_UNAPPLIED_CREDIT", "10.00", "0.00"]])
    expect(reversal.reversalOfEntryId).toBe(approval.journalEntryId)
    const end = await economic(f)
    expect(end.customer.currentBalance.toFixed(2)).toBe("100.00")
    expect(end.settlements).toBe(original.settlements + 1)
    expect(end.allocations).toBe(original.allocations + 2)
    const latest = new Map(end.invoiceStates.map(s => [s.documentId, s]))
    expect([f.first, f.second, f.third].map(d => [latest.get(d.id)!.paidAmount.toFixed(2), latest.get(d.id)!.unpaidAmount.toFixed(2)]))
      .toEqual([["0.00", "60.00"], ["0.00", "30.00"], ["0.00", "10.00"]])
    await snapshot(f, "100.00", ["10.00", "10.00", "10.00", "10.00", "0.00", "100.00"])
    expect(await saved()).toEqual(sealed)
    const archive = await db.customerStatementSnapshot.findUniqueOrThrow({ where: { id: held.statementId } })
    const cutoff = { organizationId, customerId, currency: "XAF", periodStart: archive.periodStart, periodEnd: archive.periodEnd, generatedAt: archive.recordedThrough }
    const historicallyKnown = await db.$transaction(tx => statementReceiptCreditInTx(tx, cutoff, archive.closingBalance, 20))
    expect(historicallyKnown).toMatchObject({ closing: "10.00", applied: "0.00", restored: "0.00", reversed: "0.00" })
    const previousDay = new Date(effectiveDate + "T00:00:00.000Z")
    previousDay.setTime(previousDay.getTime() - 1)
    expect(await db.$transaction(tx => statementReceiptCreditInTx(tx, { ...cutoff, periodStart: new Date(0),
      periodEnd: previousDay, generatedAt: new Date() }, archive.closingBalance, 20))).toBeNull()
    const events = await db.$queryRaw<Array<{ operation: string; actorId: string; journalEntryId: string | null }>>`SELECT operation,"actorId","journalEntryId" FROM customer_receipt_credit_events WHERE "organizationId"=${organizationId} AND "creditId"=${creditId} ORDER BY "createdAt",id`
    expect(events.map(e => [e.operation, e.actorId, e.journalEntryId])).toEqual([
      ["PROPOSE", maker.actorId, null], ["APPROVE", checker.actorId, approval.journalEntryId],
      ["APPLY", checker.actorId, applied.journalEntryId], ["UNDO", independent.actorId, undo.journalEntryId],
      ["REVERSE", independent.actorId, reverseResult.journalEntryId],
    ])
    await expect(db.$executeRaw`UPDATE customer_receipt_credit_events SET reason='Changed' WHERE "creditId"=${creditId}`).rejects.toThrow()
  })

  it("rejects another tenant, site, currency, missing liability mapping, closed period, and stale password assurance", async () => {
    const f = await creditFixture(), foreign = await creditFixture(), { maker, checker } = f.actors
    const input = f.propose(), prior = await economic(f)
    await expect(proposeCustomerReceiptCredit(foreign.actors.maker, input)).rejects.toThrow(/unclaimed confirmed/i)
    await expect(proposeCustomerReceiptCredit(maker, { ...input, customerId: foreign.f.customerId })).rejects.toThrow(/belonging to this customer/i)
    const euro = await foreignCurrencyReceipt(f.f.organizationId, 100)
    await expect(proposeCustomerReceiptCredit(maker, { ...input, paymentTransactionId: euro.id })).rejects.toThrow(/settlement currency/i)
    await db.role.update({ where: { id: f.f.otherSiteManager.roleId }, data: { permissions: { push: "finance.receivables.collect" } } })
    await expect(proposeCustomerReceiptCredit(f.f.otherSiteManager, input)).rejects.toThrow(/site/i)
    await db.chartOfAccount.update({ where: { id: f.liability.id }, data: { isActive: false } })
    await expect(proposeCustomerReceiptCredit(maker, input)).rejects.toThrow(/dedicated active/i)
    await db.chartOfAccount.update({ where: { id: f.liability.id }, data: { isActive: true } })
    await db.session.update({ where: { id: maker.sessionId }, data: { assuranceVerifiedAt: new Date(Date.now() - 360_000) } })
    await expect(proposeCustomerReceiptCredit(maker, input)).rejects.toThrow(/password/i)
    await db.session.update({ where: { id: maker.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    const { creditId } = await proposeCustomerReceiptCredit(maker, input)
    const period = await db.accountingPeriod.findFirstOrThrow({ where: { organizationId: f.f.organizationId, status: "OPEN" } })
    // End this synthetic period after all original postings, then close it through the retained approval.
    await db.accountingPeriod.update({ where: { id: period.id }, data: { endDate: new Date() } })
    await certifyAndCloseShipmentPeriod(f.f, period)
    expect((await db.accountingPeriod.findUniqueOrThrow({ where: { id: period.id } })).status).toBe("CLOSED")
    await expect(approveCustomerReceiptCredit(checker, { creditId, commandId: randomUUID() })).rejects.toThrow(/period/i)
    expect(await economic(f)).toEqual(prior)
  })

  it("keeps an exactly allocated XAF90 receipt on the ordinary collection path", async () => {
    const f = await creditFixture(), actor = await ordinaryCashier(f.actors.maker)
    const input = { customerId: f.f.customerId, paymentTransactionId: f.exactReceipt.id, externalReference: f.exactReceipt.reference,
      amount: "90.00", method: "BANK_TRANSFER" as const, settlementDate: new Date(), idempotencyKey: randomUUID(), correlationId: randomUUID(),
      evidenceHash: "d".repeat(64), documentHash: "e".repeat(64),
      allocations: [f.first, f.second].map(d => ({ customerReceivableDocumentId: d.id, amount: d.totalAmount.toFixed(2) })) }
    const posted = await collectCustomerSettlementWithControls(input, actor)
    expect(await collectCustomerSettlementWithControls(input, actor)).toMatchObject({ settlementId: posted.settlementId, replayed: true })
    await checkJournal(posted.journalEntryId, "BANK", [["BANK", "90.00", "0.00"], ["ACCOUNTS_RECEIVABLE", "0.00", "90.00"]])
    await snapshot(f, "10.00")
    expect(await db.$queryRaw`SELECT id FROM customer_receipt_credits WHERE "organizationId"=${f.f.organizationId}`).toEqual([])
  })

  it("reserves the original bank evidence across both writers until an independent reviewer declines", async () => {
    const f = await creditFixture(), { maker, checker } = f.actors, origin = await economic(f), proposal = f.propose()
    const first = await proposeCustomerReceiptCredit(maker, proposal)
    const actor = await ordinaryCashier(maker)
    const exact = { customerId: f.f.customerId, paymentTransactionId: f.receipt.id, externalReference: f.receipt.reference,
      amount: "100.00", method: "BANK_TRANSFER" as const, settlementDate: new Date(), idempotencyKey: randomUUID(),
      correlationId: randomUUID(), evidenceHash: "f".repeat(64), documentHash: "a".repeat(64),
      allocations: [f.first, f.second, f.third].map(d => ({ customerReceivableDocumentId: d.id, amount: d.totalAmount.toFixed(2) })) }
    await expect(collectCustomerSettlementWithControls(exact, actor)).rejects.toThrow(/pending|review|reserv|proposal/i)
    expect(await economic(f)).toEqual(origin)
    const decline = { creditId: first.creditId, reason: "Customer supplied allocation for the whole receipt", commandId: randomUUID() }
    await db.role.update({ where: { id: maker.roleId }, data: { permissions: { push: "accounting.journal.post" } } })
    await expect(declineCustomerReceiptCredit(maker, decline)).rejects.toThrow(/independent|different/i)
    const declined = await withCreditPaused(() => declineCustomerReceiptCredit(checker, decline))
    expect(await declineCustomerReceiptCredit(checker, decline)).toMatchObject({ ...declined, replayed: true })
    expect(await economic(f)).toEqual(origin)
    const second = await proposeCustomerReceiptCredit(maker, { ...proposal, commandId: randomUUID() })
    expect(second.creditId).not.toBe(first.creditId)
    await declineCustomerReceiptCredit(checker, { ...decline, creditId: second.creditId, commandId: randomUUID() })
    const posted = await collectCustomerSettlementWithControls(exact, actor)
    expect(await collectCustomerSettlementWithControls(exact, actor)).toMatchObject({ settlementId: posted.settlementId, replayed: true })
    await checkJournal(posted.journalEntryId, "BANK", [["BANK", "100.00", "0.00"], ["ACCOUNTS_RECEIVABLE", "0.00", "100.00"]])
    const result = await economic(f)
    expect(result.customer.currentBalance.toFixed(2)).toBe("0.00")
    expect(result.settlements).toBe(origin.settlements + 1)
    expect(result.allocations).toBe(origin.allocations + 3)
    await snapshot(f, "0.00")
  })
})
