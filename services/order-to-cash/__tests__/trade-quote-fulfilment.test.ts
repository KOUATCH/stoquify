import { Prisma } from "@prisma/client"
import { quoteDraftLine } from "../trade-quote-conversion.service"
import { assertApprovedOrder, allocateQuoteSlice, requireBillableQuoteSplit } from "../trade-quote-fulfilment.service"

jest.mock("@/prisma/db", () => ({ db: {} }))

const d = (n: number | string) => new Prisma.Decimal(n)
const line = {
  itemId: "sku", quantity: "10.000", unitPrice: "9500.00", taxRate: "19.250",
  tax: "15335.43", net: "79664.57", total: "95000.00", taxInclusive: true,
}
const terms = {
  organizationId: "org", customerId: "buyer", locationId: "site", currency: "XAF",
  subtotal: line.net, tax: line.tax, total: line.total, lines: [line],
}
const draft = {
  organizationId: "org", customerId: "buyer", locationId: "site", organization: { currency: "XAF" },
  createdById: "issuer", priceTaxSnapshotHash: "original", shippingCost: d(0), discount: d(0),
  subtotal: d(line.net), taxAmount: d(line.tax), total: d(line.total), lines: [quoteDraftLine(line)],
  dueDate: null, deliveryAddress: null,
}
const bound = { terms, convertedById: "issuer", priceTaxSnapshotHash: "original" }

it("accepts the exact native order and rejects changes even under the original snapshot hash", () => {
  expect(() => assertApprovedOrder(draft, bound)).not.toThrow()
  for (const changed of [{ customerId: "other" }, { locationId: "other" }, { organizationId: "other" },
    { organization: { currency: "EUR" } }, { shippingCost: d(1) }, { discount: d(1) }, { subtotal: d(1) },
    { total: d(1) }, { taxAmount: d(1) }, { dueDate: new Date() }, { deliveryAddress: {} },
    { createdById: "other" }, { priceTaxSnapshotHash: "new" }, { lines: [] }, { lines: [...draft.lines, ...draft.lines] }]) {
    expect(() => assertApprovedOrder({ ...draft, ...changed }, bound)).toThrow(/approval/)
  }
  for (const changed of [{ itemId: "other" }, { quantity: d(5), unitPrice: d(19000) }, { taxRate: d(0) },
    { taxAmount: d(0) }, { lineTotal: d(1) }, { discount: d(1) }]) {
    expect(() => assertApprovedOrder({ ...draft, lines: [{ ...draft.lines[0], ...changed }] }, bound)).toThrow(/approval/)
  }
})

const zero = { qty: d(0), net: d(0), tax: d(0), discount: d(0) }
it.each([
  [line, "47798.74", "9201.26", "57000.00", "38000.00"],
  [{ ...line, quantity: "12", unitPrice: "0.05", net: "0.49", tax: "0.11", total: "0.60" }, "0.24", "0.06", "0.30", "0.30"],
  [{ ...line, taxInclusive: false, net: "95000", tax: "18287.50", total: "113287.50" }, "57000.00", "10972.50", "67972.50", "45315.00"],
] as const)("conserves the approved basis on partial quantities %#", (approved, net, tax, gross, remaining) => {
  const first = allocateQuoteSlice(approved, zero, d(6))
  expect([first.net, first.tax, first.gross].map(v => v.toFixed(2))).toEqual([net, tax, gross])
  const prior = { ...first, qty: d(6) }
  const last = allocateQuoteSlice(approved, prior, d(approved.quantity).minus(6))
  expect(last.gross.toFixed(2)).toBe(remaining)
  expect(first.tax.plus(last.tax).eq(approved.tax)).toBe(true)
  expect(first.net.plus(last.net).eq(approved.net)).toBe(true)
  expect(() => allocateQuoteSlice(approved, { ...prior, tax: prior.tax.plus("0.01") }, d(1))).toThrow()
  expect(() => allocateQuoteSlice(approved, prior, d(approved.quantity))).toThrow()
})

it("keeps tiny inclusive splits billable and flags sub-cent custody for review before posting", () => {
  const small = { ...line, quantity: "1", unitPrice: "1", net: "0.84", tax: "0.16", total: "1" }
  const first = allocateQuoteSlice(small, zero, d("0.031"))
  expect(first.gross.eq("0.03")).toBe(true)
  expect(() => requireBillableQuoteSplit(small, d("0.001"), d("0.969"))).toThrow(/quantity/)
  expect(() => requireBillableQuoteSplit(small, d("0.996"), d(1))).toThrow(/quantity/)
  expect(() => requireBillableQuoteSplit(small, d("0.010"), d("0.969"))).not.toThrow()
  const next = allocateQuoteSlice(small, { ...first, qty: d("0.031") }, d("0.010"))
  expect(next.net.gte(0)).toBe(true)
  expect(next.gross.toFixed(2)).toBe("0.01")
})
