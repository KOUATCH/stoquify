/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { lockJournalPostingCatalogInTx, lockJournalPostingClosePeriodsInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { postCommercialAgentSaleInTx } from "../commercial-agent-posting"

jest.mock("@/services/accounting/journal-close-invalidation.service", () => ({ recordPostedJournalCloseInvalidationInTx: jest.fn() }))
jest.mock("@/services/accounting/journal-posting-order.service", () => ({ lockJournalPostingCatalogInTx: jest.fn(), lockJournalPostingClosePeriodsInTx: jest.fn() }))
jest.mock("@/services/accounting/periods.service", () => ({ getOpenPeriodForDate: jest.fn() }))
jest.mock("@/services/accounting/posting.service", () => ({ createLedgerPostingBatch: jest.fn() }))
jest.mock("@/services/accounting/source-link.service", () => ({ createAccountingSourceLink: jest.fn() }))

const D = Prisma.Decimal
const input = {
  organizationId: "organization", actorId: "accountant", settlementId: "settlement", taxAmount: "100.00", taxEvidenceReference: "TAX-REVIEW-001",
  accounts: { agentReceivableAccountId: "receivable", depositClearingAccountId: "deposit-clearing", salesRevenueAccountId: "revenue",
    outputTaxAccountId: "tax", costOfGoodsSoldAccountId: "cogs", inventoryAssetAccountId: "inventory" },
}

function fixture() {
  const settlement = {
    id: input.settlementId, agentId: "agent", approvedById: "reviewer", reviewedById: "reviewer", reviewedAt: new Date("2026-12-15T11:00:00Z"),
    status: "APPROVED", locationId: "branch", businessDate: new Date("2026-12-14T00:00:00Z"), reference: "DAY-01", currency: "XAF",
    salesTotal: new D("500.00"), stockEventId: "stock-event", agent: { custodyLocationId: "custody" },
    lines: [{ soldQuantity: new D("2.000"), lineAmount: new D("500.00"), dispatchLine: { itemId: "item", dispatch: { agentId: "agent" } } }],
  }
  const payload = {
    eventType: "stock.commercial_agent.settlement", sourceId: "settlement", metadata: { commercialAgentId: "agent", custodyLocationId: "custody" },
    lines: [{ itemId: "item", locationId: "custody", movementType: "SALE", referenceId: "settlement",
      referenceNumber: "commercial-agent-settlement-stock:settlement", quantity: "-2.000", acquisitionValue: "-35.15" }],
  }
  const movement = { id: "stock-issue", itemId: "item", locationId: "custody", referenceNumber: "commercial-agent-settlement-stock:settlement",
    quantity: new D("-2.000"), totalCost: new D("35.15"), reversalOfTransactionId: null, reversedByTransaction: null }
  const accounts = [
    { id: "receivable", type: "ASSET", normalBalance: "DEBIT" },
    { id: "deposit-clearing", type: "LIABILITY", normalBalance: "CREDIT", allowManualPost: true },
    { id: "revenue", type: "REVENUE", normalBalance: "CREDIT" },
    { id: "tax", type: "LIABILITY", normalBalance: "CREDIT" },
    { id: "cogs", type: "EXPENSE", normalBalance: "DEBIT" },
    { id: "inventory", type: "ASSET", normalBalance: "DEBIT", syscohadaClass: "311" },
  ]
  const tx = {
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => sql.join("").includes("FROM journals") ? [{ id: "sales-journal" }] : []),
    commercialAgentSettlement: { findFirst: jest.fn().mockResolvedValue(settlement) },
    businessEvent: { findFirst: jest.fn().mockResolvedValue({ payload, payloadHash: hashBusinessPayload(payload) }) },
    inventoryTransaction: { findMany: jest.fn().mockResolvedValue([movement]) },
    commercialAgentSalePosting: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }) => ({ ...data, id: "sale-posting" })),
    },
    accountingSourceLink: { findFirst: jest.fn().mockResolvedValue({ id: "source-link" }) },
    organizationAccountingSettings: { findUnique: jest.fn().mockResolvedValue({ accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2 }) },
    chartOfAccount: { findMany: jest.fn().mockResolvedValue(accounts) },
    journalEntry: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: "journal-entry" }) },
    ledgerPostingBatch: { update: jest.fn() },
  }
  return { tx, accounts, stockScope: movement, settlement, client: tx as unknown as Prisma.TransactionClient }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getOpenPeriodForDate).mockResolvedValue({ id: "period" } as Awaited<ReturnType<typeof getOpenPeriodForDate>>)
  jest.mocked(lockJournalPostingClosePeriodsInTx).mockResolvedValue(["period", "period-2"])
  jest.mocked(createLedgerPostingBatch).mockResolvedValue({ id: "batch", status: "PENDING" } as Awaited<ReturnType<typeof createLedgerPostingBatch>>)
})

test("posts approved net revenue, tax and the exact custody issue cost once", async () => {
  const { tx, client, settlement } = fixture()
  const sale = await postCommercialAgentSaleInTx(client, input)
  expect(sale).toMatchObject({ id: "sale-posting", journalEntryId: "journal-entry", postingBatchId: "batch" })
  expect([sale.grossAmount, sale.netAmount, sale.taxAmount, sale.costAmount].map(amount => amount.toFixed(2))).toEqual(["500.00", "400.00", "100.00", "35.15"])

  const entry = tx.journalEntry.create.mock.calls[0][0].data
  expect(entry).toMatchObject({ journalId: "sales-journal", periodId: "period", entryDate: settlement.businessDate, status: "POSTED" })
  expect(entry.lines.create.map(({ accountId, debit, credit }: { accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal }) =>
    [accountId, debit.toFixed(2), credit.toFixed(2)])).toEqual([
    ["receivable", "500.00", "0.00"], ["revenue", "0.00", "400.00"], ["tax", "0.00", "100.00"],
    ["cogs", "35.15", "0.00"], ["inventory", "0.00", "35.15"],
  ])
  expect(getOpenPeriodForDate).toHaveBeenCalledWith("organization", settlement.businessDate, client)
  expect(lockJournalPostingCatalogInTx).toHaveBeenCalledWith(client, "organization")
  expect(jest.mocked(lockJournalPostingCatalogInTx).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(getOpenPeriodForDate).mock.invocationCallOrder[0])
  expect(lockJournalPostingClosePeriodsInTx).toHaveBeenCalledWith(client, "organization", {
    periodId: "period", entryDate: settlement.businessDate, includeLaterPeriods: true,
  })
  expect(jest.mocked(lockJournalPostingClosePeriodsInTx).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(createLedgerPostingBatch).mock.invocationCallOrder[0])
  expect(createAccountingSourceLink).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "settlement", journalEntryId: "journal-entry" }), client, { actorId: "accountant" })
  expect(recordPostedJournalCloseInvalidationInTx).toHaveBeenCalledWith(client, "organization",
    expect.objectContaining({ affectedPeriodIds: ["period", "period-2"] }), expect.anything())

  tx.commercialAgentSalePosting.findFirst.mockResolvedValueOnce(sale)
  expect(await postCommercialAgentSaleInTx(client, { ...input, taxAmount: "100" })).toEqual(sale)
  expect(tx.journalEntry.create).toHaveBeenCalledTimes(1)
  tx.commercialAgentSalePosting.findFirst.mockResolvedValueOnce(sale)
  await expect(postCommercialAgentSaleInTx(client, { ...input, taxAmount: "99" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
})

test.each<[string, Record<string, string | boolean>]>([
  ["receivable", { mappingKey: "CASH_ON_HAND" }],
  ["inventory", { mappingKey: "BANK" }],
  ["receivable", { mappingKey: "MOBILE_MONEY_CLEARING" }],
  ["inventory", { syscohadaClass: "57" }],
  ["receivable", { normalBalance: "CREDIT" }],
  ["deposit-clearing", { normalBalance: "DEBIT" }],
  ["deposit-clearing", { allowManualPost: false }],
])("rejects an incompatible %s account %j before creating a posting", async (id, fields) => {
  const { accounts, tx, client } = fixture()
  tx.chartOfAccount.findMany.mockResolvedValue(accounts.map(account => account.id === id ? { ...account, ...fields } : account))
  await expect(postCommercialAgentSaleInTx(client, input)).rejects.toThrow(/accounts|clearing account/i)
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
})

test("refuses mismatched valuation or missing tax evidence before creating a journal", async () => {
  const { tx, client, stockScope } = fixture()
  await expect(postCommercialAgentSaleInTx(client, { ...input, taxEvidenceReference: "" })).rejects.toThrow(/evidence reference/i)
  tx.inventoryTransaction.findMany.mockResolvedValue([{ ...stockScope, totalCost: new D("35.14") }])
  await expect(postCommercialAgentSaleInTx(client, input)).rejects.toThrow(/sale cost or quantity/i)
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
})

test("matches separate serial issues for the same item and rejects an identity swap at unchanged totals", async () => {
  const { tx, client, settlement, stockScope } = fixture()
  const parts = [{ serialNumber: "S1", cost: "17.58" }, { serialNumber: "S2", cost: "17.57" }]
  const trace = { batchNumber: "LOT", expiryDate: new Date("2026-12-31") }
  const dispatch = settlement.lines[0].dispatchLine
  settlement.lines = parts.map(({ serialNumber }) => ({
    soldQuantity: new D(1), lineAmount: new D(250), dispatchLine: { ...dispatch, ...trace, serialNumber },
  }))
  const payload = {
    eventType: "stock.commercial_agent.settlement", sourceId: "settlement", metadata: { commercialAgentId: "agent", custodyLocationId: "custody" },
    lines: parts.map(({ serialNumber, cost }) => ({
      ...trace, expiryDate: trace.expiryDate.toISOString(), serialNumbers: [serialNumber], itemId: "item", locationId: "custody",
      movementType: "SALE", referenceId: "settlement", referenceNumber: stockScope.referenceNumber, quantity: "-1.000", acquisitionValue: "-" + cost,
    })),
  }
  tx.businessEvent.findFirst.mockResolvedValue({ payload, payloadHash: hashBusinessPayload(payload) })
  const movements = parts.map(({ serialNumber, cost }) => ({
    ...stockScope, ...trace, id: serialNumber, serialNumbers: [serialNumber], quantity: new D(-1), totalCost: new D(cost),
  }))
  tx.inventoryTransaction.findMany.mockResolvedValueOnce([movements[0], { ...movements[1], serialNumbers: ["S3"] }])
  await expect(postCommercialAgentSaleInTx(client, input)).rejects.toThrow(/custody/i)
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
  tx.inventoryTransaction.findMany.mockResolvedValue([...movements].reverse())
  const sale = await postCommercialAgentSaleInTx(client, input)
  expect(sale.costAmount.toFixed(2)).toBe("35.15")
  expect(tx.journalEntry.create).toHaveBeenCalledTimes(1)
})
