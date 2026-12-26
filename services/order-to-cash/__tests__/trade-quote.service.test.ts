import { calculateQuoteSnapshot, saveTradeQuoteDraftInTx } from "../trade-quote.service"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import type { Prisma } from "@prisma/client"

jest.mock("server-only", () => ({}))
const line = { itemId: "sku", quantity: "1.500", unitPrice: "10.10", tax: "0.20" }
const tx = { $queryRaw: jest.fn(), $executeRaw: jest.fn() } as unknown as Prisma.TransactionClient
const scope = { organizationId: "org", locationId: "site" }

it("keeps exact line amounts and recalculates totals on the server", () => {
  const result = calculateQuoteSnapshot([line, { ...line, itemId: "b", quantity: "1" }])
  expect(result).toMatchObject({ subtotal: "25.25", tax: "0.40", total: "25.65" })
  expect(calculateQuoteSnapshot([{ ...line, quantity: "0.500", unitPrice: "0.01" }]).subtotal).toBe("0.01")
})
it.each(["0", "-1", "1.0035", "Infinity", "1e8", "1.2abc"])("rejects invalid quantity %s", quantity => {
  expect(() => calculateQuoteSnapshot([{ ...line, quantity }])).toThrow()
})
it("rejects negative prices, negative tax, overflow and empty quotes", () => {
  for (const lines of [[], [{ ...line, unitPrice: "-1" }], [{ ...line, tax: "-1" }],
    [{ ...line, quantity: "999999999", unitPrice: "999999999" }]])
    expect(() => calculateQuoteSnapshot(lines)).toThrow()
})
it("denies staff and worker paths by default without reading any sensitive rows", async () => {
  const previous = process.env.STOQUIFY_TRANSFORMATION_ENABLED
  delete process.env.STOQUIFY_TRANSFORMATION_ENABLED
  try {
    expect(await isTransformationEnabledInTx(tx, { ...scope, capability: "external_commands" })).toBe(false)
    await expect(saveTradeQuoteDraftInTx(tx, { ...scope, actorId: "a", sessionId: "s", sessionToken: "t",
      customerId: "c", quoteId: "q", expectedVersion: 0, currency: "XAF", lines: [line], commandId: "one", pricingHash: "x" })).rejects.toThrow()
    expect(tx.$queryRaw).not.toHaveBeenCalled()
    expect(tx.$executeRaw).not.toHaveBeenCalled()
  } finally {
    if (previous !== undefined) process.env.STOQUIFY_TRANSFORMATION_ENABLED = previous
  }
})
