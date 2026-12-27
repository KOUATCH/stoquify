import type { Prisma } from "@prisma/client"
import { priceTradeLine, quoteAuthorityInTx } from "../trade-quote-pricing.service"
import { approveTradeQuoteInTx, previewTradeQuotePricingInTx, saveTradeQuoteDraftInTx } from "../trade-quote.service"

jest.mock("server-only", () => ({}))
jest.mock("../delivery-authority", () => ({ authorizeDeliveryInTx: jest.fn() }))
jest.mock("@/services/modules/transformation-access.service", () => ({ isTransformationEnabledInTx: async () => true }))

const policy = {
  standardPrice: "10000.00", costPrice: "7000.00", floorPrice: "9000.00", minimumMarginPercent: "10.000",
  taxInclusive: true, taxRate: "19.250",
}

it.each([
  ["10", "79664.57", "15335.43", "95000.00"],
  ["6", "47798.74", "9201.26", "57000.00"],
  ["4", "31865.83", "6134.17", "38000.00"],
])("prices %s tax-inclusive units from the approved gross", (quantity, net, tax, total) => {
  expect(priceTradeLine(policy, quantity, "9500.00")).toMatchObject({ net, tax, total })
})

it("uses native half-up rounding on the exclusive line before calculating tax", () => {
  const exclusive = { ...policy, taxInclusive: false, standardPrice: "12.00", costPrice: "7.00", floorPrice: "9", taxRate: "10" }
  expect(priceTradeLine(exclusive, "1.500", "10.10")).toMatchObject({ net: "15.15", tax: "1.52", total: "16.67" })
  expect(priceTradeLine(exclusive, "0.500", "10.01")).toMatchObject({ net: "5.01", tax: "0.50", total: "5.51" })
})

it.each([
  { floorPrice: "9500.01" }, { costPrice: "0" }, { costPrice: "8000.00" },
  { minimumMarginPercent: "13" }, { taxRate: "-1" }, { taxRate: "100.001" },
])("rejects a disallowed policy or insufficient net margin %p", change => {
  expect(() => priceTradeLine({ ...policy, ...change }, "10", "9500.00")).toThrow()
})

const draft = {
  organizationId: "org", locationId: "site", quoteId: "q", actorId: "seller", sessionId: "s", sessionToken: "t",
  expectedVersion: 0, customerId: "customer", currency: "XAF", commandId: "draft", reason: "volume agreement",
  lines: [{ itemId: "sku", unitPrice: "9500", quantity: "10", tax: "15335.43" }],
}
const expiresAt = new Date("2040-01-01T00:00:00.000Z")
const grant = { revision: 1, expiresAt, revokedAt: null }
function fixture() {
  const query = jest.fn()
  const execute = jest.fn().mockResolvedValue(1)
  const tx = { $queryRaw: query, $executeRaw: execute } as unknown as Prisma.TransactionClient
  return { query, tx, execute }
}

function preparePricing(save = false, revision = 1) {
  const result = fixture()
  const { query } = result
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([]) // Lock and current revision
  if (save) query.mockResolvedValueOnce([]) // Command replay
  query.mockResolvedValueOnce([grant])
    .mockResolvedValueOnce([{ isActive: true, isVerified: true, emailVerified: true, isLocked: false, lockedUntil: null }])
    .mockResolvedValueOnce([{ code: "seller", permissions: ["sales.orders.create"] }])
    .mockResolvedValueOnce([{ id: "site" }])
    .mockResolvedValueOnce([{ assignment: "a", assignedAt: "1", email: "private@example.invalid", phone: null, country: "CM" }])
    .mockResolvedValueOnce([{ unitId: null, taxRateId: "vat" }])
    .mockResolvedValueOnce([{ id: "vat" }])
    .mockResolvedValueOnce([{ ...policy, itemId: "sku", revision, expiresAt }])
    .mockResolvedValueOnce([{ valid: true }])
  return result
}

it("only commits exact reviewed totals and keeps cost and contact data private", async () => {
  const preview = await previewTradeQuotePricingInTx(preparePricing().tx, draft)
  expect(preview).toMatchObject({ total: "95000.00", tax: "15335.43" })
  expect(JSON.stringify(preview)).not.toMatch(/costPrice|floorPrice|reason|marginPercent|private@example/)
  const { tx, execute } = preparePricing(true)
  await expect(saveTradeQuoteDraftInTx(tx, { ...draft, pricingHash: preview.pricingHash })).resolves.toMatchObject({ version: 1 })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(execute.mock.calls)).not.toContain("private@example")
})

it("does not add included tax twice when checking the draft storage limit", async () => {
  const lines = [{ ...draft.lines[0], quantity: "100000000", tax: "153354297693.92" }]
  const preview = await previewTradeQuotePricingInTx(preparePricing().tx, { ...draft, lines })
  expect(preview).toMatchObject({ total: "950000000000.00", tax: "153354297693.92" })
  await expect(saveTradeQuoteDraftInTx(preparePricing(true).tx, { ...draft, lines,
    pricingHash: preview.pricingHash })).resolves.toMatchObject({ version: 1 })
})

it("blocks both an altered tax and a newer policy with otherwise identical totals", async () => {
  const { pricingHash } = await previewTradeQuotePricingInTx(preparePricing().tx, draft)
  const stale = preparePricing(true, 2)
  await expect(saveTradeQuoteDraftInTx(stale.tx, { ...draft, pricingHash })).rejects.toThrow("Prices or taxes changed")
  const changed = preparePricing(true)
  await expect(saveTradeQuoteDraftInTx(changed.tx, { ...draft, pricingHash,
    lines: [{ ...draft.lines[0], tax: "0" }] })).rejects.toThrow("Prices or taxes changed")
  expect(changed.execute).not.toHaveBeenCalled()
  expect(stale.execute).not.toHaveBeenCalled()
})

it("requires an exception reason and does not split one item across lines", async () => {
  await expect(previewTradeQuotePricingInTx(preparePricing().tx, { ...draft, reason: " " })).rejects.toThrow()
  await expect(previewTradeQuotePricingInTx(preparePricing().tx, { ...draft, lines: [...draft.lines, ...draft.lines] })).rejects.toThrow()
})

it("rejects a revoked grant even if an older revision exists", async () => {
  const { query, tx } = fixture()
  query.mockResolvedValueOnce([{ ...grant, revision: 2, revokedAt: new Date() }]).mockResolvedValueOnce([grant])
  await expect(quoteAuthorityInTx(tx, draft, draft.actorId, "PROPOSE", 1)).rejects.toThrow("unavailable")
  expect(query).toHaveBeenCalledTimes(1)
})

it("denies the author before any approval is inserted", async () => {
  const { tx, query, execute } = fixture()
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...draft, version: 1 }])
  await expect(approveTradeQuoteInTx(tx, { ...draft, version: 1, pricingHash: "pending", expiresAt })).rejects.toThrow("unavailable")
  expect(execute).not.toHaveBeenCalled()
})
