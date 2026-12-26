import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { publishPaymentReconciliationNotification } from "../payment-reconciliation-notifications"
import { runPaymentReconciliation } from "../payment-reconciliation-run.service"

jest.mock("server-only", () => ({}))
jest.mock("@/services/modules/module-admission.service", () => ({ assertModuleNewWorkInTx: jest.fn() }))
jest.mock("@/services/reconciliation/payment-reconciliation-notifications", () => ({ publishPaymentReconciliationNotification: jest.fn() }))
jest.mock("@/prisma/db", () => ({ db: {
  $transaction: jest.fn(), $queryRaw: jest.fn(),
  accountingPeriod: { findMany: jest.fn() }, closeRun: { findMany: jest.fn() },
  providerAccount: { findFirst: jest.fn() },
  reconciliationRun: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  paymentTransaction: { findMany: jest.fn() }, providerEvent: { findMany: jest.fn(), update: jest.fn() },
  statementLine: { findMany: jest.fn(), update: jest.fn() }, matchRecord: { create: jest.fn(), findMany: jest.fn() },
  paymentException: { create: jest.fn(), update: jest.fn() }, suspenseItem: { create: jest.fn() },
} }))
const mocks = db as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock; $queryRaw: jest.Mock }
const amount = (value: string | number) => new Prisma.Decimal(value)
const payment = (id = "p1", extra = {}) => ({ id, amount: amount("100.25"), currencyCode: "XAF", providerTransactionId: `txn-${id}`, providerReference: `ref-${id}`, direction: "INBOUND", state: "CONFIRMED", ...extra })
const event = (id = "e1", extra = {}) => ({ id, providerEventId: id, eventType: "PAYMENT_SUCCEEDED", providerTransactionId: "txn-p1", providerReference: "ref-p1", amount: amount("100.25"), currencyCode: "XAF", direction: "INBOUND", status: "VERIFIED", signatureValid: true, ...extra })
const line = (id = "l1", extra = {}) => ({ id, fingerprint: id, providerTransactionId: "txn-p1", providerReference: "ref-p1", amount: amount("100.25"), currencyCode: "XAF", direction: "CREDIT", status: "UNMATCHED", ...extra })
const run = () => runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "pa1", businessDate: new Date("2026-09-05T00:00:00Z"), correlationId: "auto-proof" })
const saved = () => mocks.reconciliationRun.update.mock.calls[0][0].data
const account = (providerCode = "mtn-momo") => ({ id: "pa1", providerCode, currencyCode: "XAF", status: "ACTIVE", paymentRailId: "rail1", paymentRail: { id: "rail1", type: "MOBILE_MONEY", isActive: true }, settlementLedgerAccountId: "a1", suspenseLedgerAccountId: "a2", settlementAccounts: [{ id: "s1" }] })
const lockRows = (query: { sql: string }) => query.sql.includes("transaction_isolation") ? [{ isolationLevel: "serializable" }] : [{ id: "pa1" }]

async function expectSingleHold(reason: string, sources: { providerEventId?: string; statementLineId?: string }) {
  expect(await run()).toMatchObject({ matchCount: 0, exceptionCount: 1, suspenseCount: 1, status: "NEEDS_REVIEW" })
  expect(saved().matchedAmount.toFixed(2)).toBe("0.00")
  expect(mocks.matchRecord.create).not.toHaveBeenCalled()
  expect(mocks.providerEvent.update).not.toHaveBeenCalled()
  expect(mocks.statementLine.update).not.toHaveBeenCalled()
  expect(mocks.paymentException.create).toHaveBeenCalledTimes(1)
  expect(mocks.paymentException.create.mock.calls[0][0].data).toMatchObject({
    ...sources, reconciliationRunId: "r1", paymentTransactionId: "p1", status: "OPEN",
    type: "MANUAL_REVIEW_REQUIRED", evidence: { mismatchReasons: [reason] },
  })
  expect(mocks.suspenseItem.create).toHaveBeenCalledTimes(1)
  expect(mocks.suspenseItem.create.mock.calls[0][0].data).toMatchObject({
    reconciliationRunId: "r1", paymentTransactionId: "p1", status: "OPEN", evidence: { exceptionId: "x1" },
  })
  expect(mocks.paymentException.update).toHaveBeenCalledWith({ where: { id: "x1", organizationId: "org-1" }, data: { suspenseItemId: "s1" } })
  expect(publishPaymentReconciliationNotification).not.toHaveBeenCalledWith(expect.objectContaining({ type: "payment-reconciliation.run.ready-for-signoff" }), expect.anything())
}

describe("automatic reconciliation evidence and amount truth", () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mocks.$queryRaw.mockImplementation(async query => lockRows(query))
    mocks.accountingPeriod.findMany.mockResolvedValue([])
    mocks.closeRun.findMany.mockResolvedValue([])
    mocks.$transaction.mockImplementation(async (work) => work(mocks))
    mocks.providerAccount.findFirst.mockResolvedValue(account())
    mocks.reconciliationRun.findFirst.mockResolvedValue(null)
    mocks.reconciliationRun.create.mockResolvedValue({ id: "r1" })
    mocks.reconciliationRun.update.mockResolvedValue({ id: "r1" })
    mocks.paymentTransaction.findMany.mockResolvedValue([payment()])
    mocks.providerEvent.findMany.mockResolvedValue([event()])
    mocks.statementLine.findMany.mockResolvedValue([])
    mocks.matchRecord.findMany.mockResolvedValue([])
    mocks.matchRecord.create.mockResolvedValue({ id: "m1" })
    mocks.paymentException.create.mockResolvedValue({ id: "x1" })
    mocks.suspenseItem.create.mockResolvedValue({ id: "s1" })
  })

  it("locks payment sources before loading them and refuses an obsolete transaction snapshot without matching", async () => {
    mocks.$queryRaw.mockImplementation(async query => {
      if (query.sql.includes("payment_transactions")) throw { code: "P2010", meta: { code: "40001" } }
      return lockRows(query)
    })
    await expect(run()).rejects.toMatchObject({ code: "CONFLICT" })
    expect(mocks.paymentTransaction.findMany).not.toHaveBeenCalled()
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
    expect(mocks.paymentException.create).not.toHaveBeenCalled()
    expect(mocks.reconciliationRun.update).not.toHaveBeenCalled()
    const lock = mocks.$queryRaw.mock.calls.find(([query]) => query.sql.includes("payment_transactions"))![0]
    expect(lock.sql).toContain("ORDER BY id FOR SHARE")
    expect(lock.values).toEqual(expect.arrayContaining(["org-1", "pa1"]))
  })
  it("does not disguise a source-lock database failure as a retryable conflict", async () => {
    const failure = { code: "P2010", meta: { code: "42P01" } }
    mocks.$queryRaw.mockRejectedValue(failure)
    await expect(run()).rejects.toBe(failure)
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
  })
  it("counts only successful matches when missing and mismatched evidence coexist", async () => {
    mocks.paymentTransaction.findMany.mockResolvedValue([payment(), payment("p2", { amount: amount("20.10") }), payment("p3", { amount: amount("80.15") })])
    mocks.providerEvent.findMany.mockResolvedValue([event(), event("e2", { providerTransactionId: "txn-p2", providerReference: "ref-p2", amount: amount("19.10") })])
    expect(await run()).toMatchObject({ matchCount: 1, exceptionCount: 2, suspenseAmount: "100.25", status: "NEEDS_REVIEW" })
    expect(saved().matchedAmount.toFixed(2)).toBe("100.25")
    expect(saved().totalInternalAmount.toFixed(2)).toBe("200.50")
    expect(saved().suspenseAmount.toFixed(2)).toBe("100.25")
  })

  it("reports zero matched money when every internal payment lacks evidence", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([])
    expect(await run()).toMatchObject({ matchCount: 0, exceptionCount: 1, suspenseAmount: "100.25" })
    expect(saved().matchedAmount.toFixed(2)).toBe("0.00")
    expect(mocks.paymentException.update).toHaveBeenCalledWith({ where: { id: "x1", organizationId: "org-1" }, data: { suspenseItemId: "s1" } })
    expect(mocks.suspenseItem.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ evidence: expect.objectContaining({ exceptionId: "x1" }) }) }))
  })

  it("does not publish a completed run if the exception link cannot be stored", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([])
    mocks.paymentException.update.mockRejectedValue(new Error("Link write failed"))
    await expect(run()).rejects.toThrow("Link write failed")
    expect(mocks.reconciliationRun.update).not.toHaveBeenCalled()
  })

  it.each(["OUTBOUND", "INTERNAL", null])("does not match an inbound payment to provider direction %s", async direction => {
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { direction })])
    expect(await run()).toMatchObject({ matchCount: 0, status: "NEEDS_REVIEW" })
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
    expect(mocks.paymentException.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "MANUAL_REVIEW_REQUIRED", evidence: expect.objectContaining({ mismatchReasons: expect.arrayContaining(["PROVIDER_EVENT_DIRECTION"]) }) }) }))
  })

  it.each(["DEBIT", "FEE", "REVERSAL", "UNKNOWN"])("does not treat statement direction %s as an inbound credit", async direction => {
    mocks.providerEvent.findMany.mockResolvedValue([])
    mocks.statementLine.findMany.mockResolvedValue([line("l1", { direction })])
    expect(await run()).toMatchObject({ matchCount: 0, status: "NEEDS_REVIEW" })
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
  })

  it("matches outbound evidence only when both event and statement agree", async () => {
    mocks.paymentTransaction.findMany.mockResolvedValue([payment("p1", { direction: "OUTBOUND" })])
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { direction: "OUTBOUND" })])
    mocks.statementLine.findMany.mockResolvedValue([line("l1", { direction: "DEBIT" })])
    expect(await run()).toMatchObject({ matchCount: 1, exceptionCount: 0 })
    expect(saved().matchedAmount.toFixed(2)).toBe("100.25")
  })

  it("does not trust a VERIFIED label with failed signature verification", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { signatureValid: false })])
    expect(await run()).toMatchObject({ matchCount: 0, status: "NEEDS_REVIEW" })
    expect(mocks.paymentException.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "SIGNATURE_FAILURE" }) }))
  })

  it("does not let a statement supply the amount missing from a linked event", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { amount: null })])
    mocks.statementLine.findMany.mockResolvedValue([line()])
    expect(await run()).toMatchObject({ matchCount: 0, status: "NEEDS_REVIEW" })
  })

  describe.each([false, true])("10,000 XAF with a separate valid payment (reverse order %s)", reverse => {
    it.each([
      { name: "same identity", eventChange: {}, statement: null, reason: null },
      { name: "different event ID", eventChange: { providerTransactionId: "other" }, statement: null, reason: "PROVIDER_TRANSACTION_ID_CONFLICT" },
      { name: "different statement ID", eventChange: {}, statement: { providerTransactionId: "other" }, reason: "PROVIDER_TRANSACTION_ID_CONFLICT" },
      { name: "provider declined", eventChange: { eventType: "PAYMENT_FAILED" }, statement: null, reason: "PROVIDER_EVENT_OUTCOME" },
      { name: "50 XAF short", eventChange: { amount: amount(9950) }, statement: null, reason: "PROVIDER_EVENT_AMOUNT" },
      { name: "absent amount", eventChange: { amount: null }, statement: null, reason: "PROVIDER_EVENT_AMOUNT_MISSING" },
      { name: "invalid signature", eventChange: { signatureValid: false }, statement: null, reason: "PROVIDER_EVENT_SIGNATURE" },
      { name: "different direction", eventChange: { direction: "OUTBOUND" }, statement: null, reason: "PROVIDER_EVENT_DIRECTION" },
      { name: "different currency", eventChange: { currencyCode: "USD" }, statement: null, reason: "PROVIDER_EVENT_CURRENCY" },
      { name: "two confirming sources", eventChange: {}, statement: {}, reason: null },
    ])("$name", async ({ eventChange, statement, reason }) => {
      const ordered = <T,>(rows: T[]) => reverse ? rows.reverse() : rows
      const principal = { amount: amount(10000) }
      const other = { providerTransactionId: "txn-p2", providerReference: "ref-p2" }
      mocks.paymentTransaction.findMany.mockResolvedValue(ordered([payment("p1", principal), payment("p2")]))
      mocks.providerEvent.findMany.mockResolvedValue(ordered([event("e1", { ...principal, ...eventChange }), event("e2", other)]))
      mocks.statementLine.findMany.mockResolvedValue(ordered([...(statement ? [line("l1", { ...principal, ...statement })] : []), line("l2", other)]))
      expect(await run()).toMatchObject({
        matchCount: reason ? 1 : 2, exceptionCount: reason ? 1 : 0, suspenseCount: reason ? 1 : 0,
        suspenseAmount: reason ? "10000.00" : "0.00", status: reason ? "NEEDS_REVIEW" : "READY_FOR_SIGNOFF",
      })
      expect(saved().matchedAmount.toFixed(2)).toBe(reason ? "100.25" : "10100.25")
      const allocated = mocks.matchRecord.create.mock.calls.map(([{ data }]) => data.paymentTransactionId).sort()
      expect(allocated).toEqual(reason ? ["p2"] : ["p1", "p2"])
      if (reason) {
        expect(mocks.paymentException.create.mock.calls[0][0].data).toMatchObject({
          paymentTransactionId: "p1", providerEventId: "e1", evidence: { mismatchReasons: [reason] },
        })
      }
    })
  })

  it.each([false, true])("leaves duplicate external candidates for review regardless of order (%s)", async reverse => {
    const candidates = [event(), event("e2")]
    mocks.providerEvent.findMany.mockResolvedValue(reverse ? candidates.reverse() : candidates)
    expect(await run()).toMatchObject({ matchCount: 0, exceptionCount: 1, suspenseAmount: "100.25" })
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
    expect(mocks.paymentException.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "DUPLICATE_PROVIDER_REFERENCE", evidence: expect.objectContaining({ providerEventIds: ["e1", "e2"] }) }) }))
  })

  it("does not pick an arbitrary statement when an exact ID and reference point to different rows", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([])
    mocks.statementLine.findMany.mockResolvedValue([line("l1", { providerReference: "different" }), line("l2", { providerTransactionId: "different" })])
    expect(await run()).toMatchObject({ matchCount: 0, exceptionCount: 1 })
  })

  it.each([false, true])("does not give shared reference evidence to the first of two internal payments (%s)", async reverse => {
    const payments = [payment("p1", { providerTransactionId: null, providerReference: "shared" }), payment("p2", { providerTransactionId: null, providerReference: "shared" })]
    mocks.paymentTransaction.findMany.mockResolvedValue(reverse ? payments.reverse() : payments)
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { providerTransactionId: null, providerReference: "shared" })])
    expect(await run()).toMatchObject({ matchCount: 0, exceptionCount: 2, suspenseAmount: "200.50" })
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
  })

  it("keeps exact-ID matching available when no conflicting reference candidate exists", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { providerReference: null })])
    expect(await run()).toMatchObject({ matchCount: 1, exceptionCount: 0 })
    expect(mocks.matchRecord.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rule: "EXACT_PROVIDER_TRANSACTION_ID" }) }))
  })

  it.each([
    [null, "txn-p1"], ["txn-p1", null], [null, null],
  ])("records a reference fallback when an ID is absent (%s, %s)", async (paymentId, eventId) => {
    mocks.paymentTransaction.findMany.mockResolvedValue([payment("p1", { providerTransactionId: paymentId })])
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { providerTransactionId: eventId })])
    expect(await run()).toMatchObject({ matchCount: 1, exceptionCount: 0 })
    expect(mocks.matchRecord.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rule: "EXACT_PROVIDER_REFERENCE" }) }))
  })

  it.each([
    ["payment and provider", "txn-p1", "txn-other", undefined],
    ["payment and statement", "txn-p1", undefined, "txn-other"],
    ["payment and provider despite agreeing statement", "txn-p1", "txn-other", "txn-p1"],
    ["payment and statement despite agreeing provider", "txn-p1", "txn-p1", "txn-other"],
    ["provider and statement", null, "txn-p1", "txn-other"],
    ["statement and provider", null, "txn-other", "txn-p1"],
  ])("holds a shared reference with conflicting IDs between %s", async (_, internalId, eventId, lineId) => {
    mocks.paymentTransaction.findMany.mockResolvedValue([payment("p1", { providerTransactionId: internalId })])
    mocks.providerEvent.findMany.mockResolvedValue(eventId ? [event("e1", { providerTransactionId: eventId })] : [])
    mocks.statementLine.findMany.mockResolvedValue(lineId ? [line("l1", { providerTransactionId: lineId })] : [])
    await expectSingleHold("PROVIDER_TRANSACTION_ID_CONFLICT", {
      providerEventId: eventId ? "e1" : undefined, statementLineId: lineId ? "l1" : undefined,
    })
  })

  it.each([
    ["ref-p1", "other", "ref-p1"], ["ref-p1", "ref-p1", "other"], [null, "ref-p1", "other"],
  ])("holds a shared transaction ID with conflicting references (%s, %s, %s)", async (internalRef, eventRef, lineRef) => {
    mocks.paymentTransaction.findMany.mockResolvedValue([payment("p1", { providerReference: internalRef })])
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { providerReference: eventRef })])
    mocks.statementLine.findMany.mockResolvedValue([line("l1", { providerReference: lineRef })])
    await expectSingleHold("PROVIDER_REFERENCE_CONFLICT", { providerEventId: "e1", statementLineId: "l1" })
  })

  it.each([
    "PAYMENT_FAILED", "PAYMENT_PENDING", "PAYMENT_CANCELLED", "PAYMENT_REVERSED", "PAYMENT_REFUNDED",
    "PAYMENT_EVENT", "PAYMENT_SUCCEEDED_REVERSED", "UNRECOGNIZED", "", undefined,
  ])("holds signed %s even if the statement agrees", async eventType => {
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { eventType })])
    mocks.statementLine.findMany.mockResolvedValue([line()])
    await expectSingleHold("PROVIDER_EVENT_OUTCOME", { providerEventId: "e1", statementLineId: "l1" })
  })

  it.each([
    { name: "only the event shares the payment reference", eventChange: {}, lineChange: { providerReference: "different" }, reason: "PROVIDER_REFERENCE_CONFLICT" },
    { name: "only the line shares the payment reference", eventChange: { providerReference: null, eventType: "PAYMENT_FAILED" }, lineChange: {}, reason: "PROVIDER_EVENT_OUTCOME" },
  ])("holds indirect evidence together when $name", async ({ eventChange, lineChange, reason }) => {
    mocks.paymentTransaction.findMany.mockResolvedValue([payment("p1", { providerTransactionId: null })])
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", eventChange)])
    mocks.statementLine.findMany.mockResolvedValue([line("l1", lineChange)])
    expect(await run()).toMatchObject({ matchCount: 0, exceptionCount: 1, suspenseCount: 1, status: "NEEDS_REVIEW" })
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
    expect(mocks.paymentException.create.mock.calls[0][0].data).toMatchObject({
      providerEventId: "e1", statementLineId: "l1", paymentTransactionId: "p1",
      evidence: { mismatchReasons: ["INDIRECT_EXTERNAL_EVIDENCE", reason] },
    })
  })

  it("cannot reuse a successful event type for a provider with no matching contract", async () => {
    mocks.providerAccount.findFirst.mockResolvedValue(account("other"))
    await expectSingleHold("PROVIDER_EVENT_OUTCOME", { providerEventId: "e1" })
  })

  it("holds a processed failure without a statement", async () => {
    mocks.providerEvent.findMany.mockResolvedValue([event("e1", { eventType: "PAYMENT_FAILED", status: "PROCESSED" })])
    await expectSingleHold("PROVIDER_EVENT_OUTCOME", { providerEventId: "e1" })
  })

  it.each([false, true])("holds success plus cancellation for one identity in either order (%s)", async reverse => {
    const events = [event(), event("e2", { eventType: "PAYMENT_CANCELLED" })]
    mocks.providerEvent.findMany.mockResolvedValue(reverse ? events.reverse() : events)
    expect(await run()).toMatchObject({ status: "NEEDS_REVIEW", matchCount: 0, exceptionCount: 1, suspenseCount: 1 })
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
    expect(mocks.providerEvent.update).not.toHaveBeenCalled()
    expect(mocks.paymentException.create.mock.calls[0][0].data.evidence.providerEventIds).toEqual(["e1", "e2"])
  })

  it.each(["paymentTransactionId", "providerEventId", "statementLineId"])("does not allocate previously matched %s again", async field => {
    mocks.statementLine.findMany.mockResolvedValue([line()])
    mocks.matchRecord.findMany.mockResolvedValue([{ id: "old-match", paymentTransactionId: null, providerEventId: null, statementLineId: null, [field]: { paymentTransactionId: "p1", providerEventId: "e1", statementLineId: "l1" }[field] }])
    await expect(run()).rejects.toThrow(/already allocated/i)
    expect(mocks.matchRecord.create).not.toHaveBeenCalled()
    expect(mocks.suspenseItem.create).not.toHaveBeenCalled()
    expect(mocks.paymentException.create).not.toHaveBeenCalled()
    expect(mocks.matchRecord.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-1", providerAccountId: "pa1", status: { in: ["AUTO_MATCHED", "APPROVED", "CORRECTED"] } }) }))
  })
})
