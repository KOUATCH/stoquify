import { Prisma } from "@prisma/client"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { PosShiftClosedPayloadV1 } from "@/services/leakage/pos-shift-cash-shortage-contracts"
import { postCashDrawerClose, reviewCashDrawerClose } from "../postings/post-cash-drawer-close"

const mockTx = {
  $queryRaw: jest.fn(),
  businessEvent: { findUnique: jest.fn() },
  pOSSession: { findFirst: jest.fn() },
  cashDrawerTransaction: { findMany: jest.fn() },
  auditLog: { findMany: jest.fn() },
  ledgerPostingBatch: { findFirst: jest.fn(), update: jest.fn() },
  journal: { findFirst: jest.fn() },
  journalEntry: { create: jest.fn() },
  organizationAccountingSettings: { findUnique: jest.fn() },
  chartOfAccount: { findMany: jest.fn() },
  postingRule: { findFirst: jest.fn() },
}

jest.mock("@/prisma/db", () => ({
  db: { $transaction: (run: (tx: typeof mockTx) => unknown) => run(mockTx) },
}))
jest.mock("@/services/modules/module-entitlement.service", () => ({
  evaluateModuleAccessInTx: async () => ({ allowed: true }),
}))
jest.mock("../journal-posting-order.service", () => ({
  lockJournalPostingCatalogInTx: async () => undefined,
  lockJournalPostingClosePeriodsInTx: async () => ["period"],
}))
jest.mock("../periods.service", () => ({
  getOpenPeriodForDate: async () => ({ id: "period", controlVersion: 0 }),
}))
jest.mock("../posting.service", () => ({
  assertEntryAccountsPostable: async () => undefined,
  createLedgerPostingBatch: async () => ({ id: "batch", status: "PENDING" }),
}))
jest.mock("../posting-rules.service", () => ({
  requireActivePostingRule: () => mockTx.postingRule.findFirst(),
}))
jest.mock("../journal-close-invalidation.service", () => ({
  recordPostedJournalCloseInvalidationInTx: async () => undefined,
}))
jest.mock("../source-link.service", () => ({
  createAccountingSourceLink: async () => undefined,
}))
jest.mock("@/services/controls/sensitive-action.service", () => ({
  evaluateSensitiveAction: () => ({ allowed: true }),
  auditSensitiveActionDecision: async () => undefined,
}))

const d = (amount: string | number) => new Prisma.Decimal(amount)
const reviewer = { organizationId: "org", actorId: "reviewer", actorPermissions: ["accounting.journal.post"] }
const sessionId = "shift"

function fixture(variance: number) {
  const payload: PosShiftClosedPayloadV1 = {
    evidenceVersion: 1, organizationId: "org", sessionId, sessionNumber: "S-1",
    terminalId: "terminal", locationId: "location", cashDrawerId: "drawer",
    closingTransactionId: "count", actorId: "cashier", authorityMode: "SELF",
    openedAt: "2026-11-20T10:00:00.000Z", closedAt: "2026-11-20T15:00:00.000Z",
    currency: "XAF", openingBalance: "100", expectedBalance: "100",
    countedBalance: String(100 + variance), variance: String(variance),
    varianceDirection: variance < 0 ? "SHORTAGE" : variance > 0 ? "OVERAGE" : "BALANCED",
    explanation: variance ? "Recounted twice." : null,
    totals: { sales: "0", tax: "0", discount: "0", transactionCount: 0, cash: "0", card: "0",
      mobileMoney: "0", bankTransfer: "0", credit: "0" },
  }
  const occurredAt = new Date(payload.closedAt)
  const payloadHash = hashBusinessPayload(payload)
  mockTx.businessEvent.findUnique.mockResolvedValue({
    id: "event", organizationId: "org", eventType: "pos.shift.closed", eventSource: "POS", schemaVersion: 1,
    status: "APPLIED", idempotencyKey: "pos-shift:shift:closed",
    payloadHash, payload, occurredAt, processedAt: occurredAt,
    actorId: "cashier", locationId: "location", registerId: "terminal", sourceType: "CASH_DRAWER_CLOSE", sourceId: "shift",
    documentHash: hashBusinessPayload({
      evidenceVersion: 1, organizationId: "org", sessionId, actorId: "cashier",
      countedBalance: payload.countedBalance, explanation: payload.explanation,
    }),
  })
  mockTx.pOSSession.findFirst.mockResolvedValue({ sessionNumber: "S-1", startTime: new Date(payload.openedAt),
    endTime: occurredAt, openingBalance: d(100), expectedBalance: d(100), closingBalance: d(payload.countedBalance),
    variance: d(variance), notes: payload.explanation })
  mockTx.cashDrawerTransaction.findMany.mockResolvedValue([{ id: "count", cashDrawerId: "drawer", userId: "cashier",
    amount: d(payload.countedBalance), balanceBefore: d(100), balanceAfter: d(payload.countedBalance) }])
  mockTx.auditLog.findMany.mockResolvedValue([{ changes: { after: {
    status: "CLOSED", closedAt: payload.closedAt, countedBalance: payload.countedBalance, variance: payload.variance,
    varianceDirection: payload.varianceDirection, explanation: payload.explanation, cashDrawerId: "drawer",
    closingTransactionId: "count", businessEventId: "event", evidenceHash: payloadHash,
  } } }])
  mockTx.organizationAccountingSettings.findUnique.mockResolvedValue({ accountingEnabled: true, baseCurrency: "XAF" })
  mockTx.ledgerPostingBatch.findFirst.mockResolvedValue(null)
  mockTx.journal.findFirst.mockResolvedValue({ id: "journal" })
  mockTx.journalEntry.create.mockResolvedValue({ id: "entry", entryNumber: "CDC-1" })
  mockTx.chartOfAccount.findMany.mockResolvedValue([
    { id: "cash", code: "571", nameEn: "Cash on Hand", nameFr: "Caisse", type: "ASSET", mappingKey: "CASH_ON_HAND" },
    { id: "expense", code: "658", nameEn: "Cash shortage", nameFr: "Manquant", type: "EXPENSE" },
    { id: "income", code: "758", nameEn: "Cash overage", nameFr: "Excédent", type: "REVENUE" },
  ])
  const line = (drawerVarianceDirection: string, side: string, account: { accountId: string } | { mappingKey: string }) => ({
    condition: { drawerVarianceDirection }, amountSource: "SOURCE_AMOUNT", multiplier: d(1), side, ...account,
  })
  mockTx.postingRule.findFirst.mockResolvedValue({ id: "rule", lines: [
    line("SHORTAGE", "DEBIT", { accountId: "expense" }),
    line("SHORTAGE", "CREDIT", { mappingKey: "CASH_ON_HAND" }),
    line("OVERAGE", "DEBIT", { mappingKey: "CASH_ON_HAND" }),
    line("OVERAGE", "CREDIT", { accountId: "income" }),
  ] })
}

beforeEach(() => jest.clearAllMocks())

test.each([[-5, "expense", "cash"], [5, "cash", "income"]])(
  "posts only the absolute %s verified variance to the corresponding accounts",
  async (variance, debitAccount, creditAccount) => {
    fixture(variance)
    const review = await reviewCashDrawerClose(reviewer, sessionId)
    expect(review).toMatchObject({ status: "REVIEW", amount: "5.00" })
    if (review.status !== "REVIEW") throw new Error("Review unavailable")
    const result = await postCashDrawerClose({ ...reviewer, sessionId, reviewDigest: review.reviewDigest,
      lastAuthAt: new Date(), assertCurrentAuthority: async () => reviewer.actorPermissions })
    expect(result).toMatchObject({ status: "POSTED", journalEntryId: "entry" })
    const { data } = mockTx.journalEntry.create.mock.calls[0][0]
    expect(data).toMatchObject({ status: "POSTED", sourceId: sessionId, postedById: reviewer.actorId })
    expect(data.lines.create).toMatchObject([
      { accountId: debitAccount, debit: d(5), credit: d(0), locationId: "location" },
      { accountId: creditAccount, debit: d(0), credit: d(5), locationId: "location" },
    ])
  },
)

test("balances need no entry and the original cashier cannot review a variance", async () => {
  fixture(0)
  await expect(reviewCashDrawerClose(reviewer, sessionId)).resolves.toMatchObject({ status: "NOT_REQUIRED" })
  fixture(-5)
  await expect(reviewCashDrawerClose({ ...reviewer, actorId: "cashier" }, sessionId)).rejects.toThrow("different authorized reviewer")
  expect(mockTx.journalEntry.create).not.toHaveBeenCalled()
})

test("a changed digest or mismatched retained cash count blocks writing", async () => {
  fixture(5)
  await expect(postCashDrawerClose({ ...reviewer, sessionId, reviewDigest: "stale",
    lastAuthAt: new Date(), assertCurrentAuthority: async () => reviewer.actorPermissions })).rejects.toThrow("configuration changed")
  mockTx.cashDrawerTransaction.findMany.mockResolvedValue([])
  await expect(reviewCashDrawerClose(reviewer, sessionId)).rejects.toThrow("cannot be verified")
  expect(mockTx.journalEntry.create).not.toHaveBeenCalled()
})

test("a sales revenue account cannot be used for an overage", async () => {
  fixture(5)
  mockTx.chartOfAccount.findMany.mockResolvedValue([
    { id: "cash", type: "ASSET", mappingKey: "CASH_ON_HAND" },
    { id: "expense", type: "EXPENSE", mappingKey: "CASH_SHORTAGE_EXPENSE" },
    { id: "income", type: "REVENUE", mappingKey: "SALES_REVENUE" },
  ])
  await expect(reviewCashDrawerClose(reviewer, sessionId)).rejects.toThrow("Configure one cash drawer rule")
  expect(mockTx.journalEntry.create).not.toHaveBeenCalled()
})
