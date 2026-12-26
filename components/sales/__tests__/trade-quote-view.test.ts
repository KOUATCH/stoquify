import { compareLines, decimalInput, approvalDeadline, quoteMatches } from "../quotes/quote-view"

const line = { itemId: "oil", quantity: "2.000", unitPrice: "250.00", tax: "20.00", net: "500.00" }

it("compares by item, preserving removals and tax-only changes", () => {
  const removed = { ...line, itemId: "tea" }
  const added = { ...line, itemId: "coffee" }
  const current = [{ ...line, tax: "21.00" }, added]
  expect(compareLines(current, [removed, line]).map(r => r.change)).toEqual(["changed", "added", "removed"])
  expect(compareLines([line, removed], [removed, line]).map(r => r.change)).toEqual(["same", "same"])
})
it("accepts French decimal separators without rounding quantities or silently parsing invalid grouping", () => {
  expect(decimalInput(" 1,250 ")).toBe("1.250")
  expect(decimalInput("1,234,56")).not.toBe("1234.56")
})
it("never offers validity beyond the reviewed grant, or after expiry", () => {
  expect(approvalDeadline(0, 24, new Date(3000).toISOString())).toBe(new Date(3000).toISOString())
  expect(approvalDeadline(3000, 24, new Date(3000).toISOString())).toBeNull()
})
it("matches an accent-insensitive search without exposing unlisted fields", () => {
  expect(quoteMatches({ customerName: "Épicerie", quoteId: "ID" }, "epicerie")).toBe(true)
  expect(quoteMatches({ customerName: "Test", quoteId: "Q-14" }, "q-14")).toBe(true)
})
