import { Prisma } from "@prisma/client"
import { calculateCommissionFromCollections, commercialAgentCommissionPeriod } from "../commercial-agent-commission"

const amount = (value: string) => new Prisma.Decimal(value)
const march = commercialAgentCommissionPeriod("2025-03", "Africa/Douala", new Date("2025-06-01T00:00:00Z"))
const april = commercialAgentCommissionPeriod("2025-04", "Africa/Douala", new Date("2025-06-01T00:00:00Z"))

function collection(id: string, value: string, instant: string) {
  return { id, evidenceJournalLineId: `receipt-${id}`, journalEntryId: `journal-${id}`, postingBatchId: `batch-${id}`, verifiedAt: new Date(instant), amount: amount(value) }
}

const sale = {
  id: "posting-1", settlementId: "settlement-1", journalEntryId: "sales-journal", postingBatchId: "sales-batch",
  grossAmount: amount("119.25"), netAmount: amount("100.21"), taxAmount: amount("19.04"),
}

it("earns in the local month of full verification and rounds the posted net rather than gross", () => {
  const sales = [{ ...sale, allocations: [
    collection("later", "49.25", "2025-03-31T23:05:00Z"),
    collection("earlier", "70.00", "2025-03-30T12:00:00Z"),
  ] }]
  expect(calculateCommissionFromCollections({ ...march, ratePercent: "7.2500", scale: 2, sales }).netSales.toFixed(2)).toBe("0.00")
  const earned = calculateCommissionFromCollections({ ...april, ratePercent: "7.2500", scale: 2, sales })
  expect(earned.netSales.toFixed(2)).toBe("100.21")
  expect(earned.commissionAmount.toFixed(2)).toBe("7.27")
  expect(earned.lines[0].allocations.map(record => record.id)).toEqual(["earlier", "later"])
})

it("omits receipts completed after the statement cutoff and forbids over-allocation", () => {
  const date = "2025-03-30T12:00:00Z"
  const input = { ...march, ratePercent: "7.25", scale: 2 }
  expect(calculateCommissionFromCollections({ ...input, sales: [{ ...sale, allocations: [collection("partial", "1", date)] }] }).lines).toEqual([])
  expect(() => calculateCommissionFromCollections({ ...input, sales: [{ ...sale, allocations: [collection("excess", "120", date)] }] }))
    .toThrow(/exceed/)
  expect(() => calculateCommissionFromCollections({ ...input, sales: [{ ...sale, allocations: [collection("same", "49.25", date), collection("same", "70", date)] }] }))
    .toThrow(/repeated/)
})

it("rejects current months and rates outside the decimal policy", () => {
  expect(() => commercialAgentCommissionPeriod("2025-03", "Africa/Douala", new Date("2025-03-31T22:59:59Z"))).toThrow(/ended/)
  expect(() => calculateCommissionFromCollections({ ...march, ratePercent: "100.0001", scale: 2, sales: [] })).toThrow(/exceed 100/)
})
