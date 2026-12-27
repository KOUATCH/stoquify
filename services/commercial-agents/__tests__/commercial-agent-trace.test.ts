/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { valueAgentAllocations } from "../commercial-agent-stock"
import { assertAgentCustodyEvidence, assertSettlementTrace, readCommercialAgentTraceOptions, traceKey } from "../commercial-agent-trace"

jest.mock("@/services/accounting/periods.service", () => ({ getOpenPeriodForDate: jest.fn() }))
jest.mock("@/services/inventory/inventory-stock-event.service", () => ({ postCommercialAgentStockEventInTx: jest.fn() }))

const D = Prisma.Decimal
const today = "2026-12-16"
const nextDay = "2026-12-17"
const batch = { batchNumber: "L-12", expiryDate: new Date(today), serialNumber: null }
const serial = { ...batch, serialNumber: "SN-001" }
const sale = { soldQuantity: "1", saleableQuantity: "0", damagedQuantity: "0", missingQuantity: "0" }
const restock = { ...sale, soldQuantity: "0", saleableQuantity: "1" }
const held = { ...sale, soldQuantity: "0", damagedQuantity: "1" }

test("uses the local expiry day inclusively, prevents backdating expired sales and rechecks returns on approval", () => {
  expect(() => assertSettlementTrace(sale, batch, today, today)).not.toThrow()
  expect(() => assertSettlementTrace(sale, batch, today, nextDay)).toThrow(/expired/i)
  expect(() => assertSettlementTrace(sale, batch, today, nextDay, true)).not.toThrow()
  expect(() => assertSettlementTrace(sale, batch, nextDay, nextDay, true)).toThrow(/expired/i)
  expect(() => assertSettlementTrace(restock, batch, today, nextDay, true)).toThrow(/expired/i)
  expect(() => assertSettlementTrace(held, batch, today, nextDay)).toThrow(/expired/i)
  expect(() => assertSettlementTrace({ ...held, expiredQuantity: "1" }, batch, today, nextDay)).not.toThrow()
  expect(() => assertSettlementTrace({ ...held, expiredQuantity: "1" }, batch, today, today)).toThrow(/not expired/i)
  expect(() => assertSettlementTrace({ ...held, expiredQuantity: "2" }, batch, today, nextDay)).toThrow(/held/i)
})

test.each([
  { ...sale, missingQuantity: "1" },
  { ...sale, soldQuantity: "0.5", saleableQuantity: "0.5" },
  { ...sale, soldQuantity: "0" },
  { ...held, expiredQuantity: "0.5" },
  { ...held, qualityQuantity: "0.5" },
  { ...held, qualityQuantity: "0.3", awaitingQuantity: "0.7" },
])("a serialized unit cannot be split, duplicated or omitted %j", line => {
  expect(() => assertSettlementTrace(line, serial, today, today)).toThrow(/serial/i)
})

test("matches native event, movement and dispatch identities without conflating serials, batches or dates", () => {
  const base = { itemId: "A", ...serial }
  const native = { itemId: "A", batchNumber: serial.batchNumber, expiryDate: serial.expiryDate.toISOString(), serialNumbers: [serial.serialNumber] }
  expect(traceKey(native)).toBe(traceKey(base))
  expect(traceKey({ ...native, serialNumbers: ["OTHER"] })).not.toBe(traceKey(base))
  expect(traceKey({ ...native, batchNumber: "OTHER" })).not.toBe(traceKey(base))
  expect(traceKey({ ...native, expiryDate: nextDay })).not.toBe(traceKey(base))
  expect(traceKey({ itemId: "A" })).toBe(traceKey({ itemId: "A", batchNumber: null, expiryDate: null, serialNumbers: [] }))
})

test("allocates the aggregate weighted value across serials and preserves every cent including the last unit", () => {
  const pool = { itemId: "A", locationId: "source", quantityOnHand: new D(6), quantityAvailable: new D(6), totalValue: new D("2.00") }
  const units = [1, 2, 3, 4, 5, 6].map(i => ({ ...serial, serialNumber: "SER-" + i, quantity: new D(1) }))
  const first = valueAgentAllocations(pool, units.slice(0, 4), false)
  expect(first.map(row => row.carryingValue.toFixed(2))).toEqual(["0.33", "0.34", "0.33", "0.33"])
  expect(pool.totalValue.toFixed(2)).toBe("0.67")
  const rest = valueAgentAllocations(pool, units.slice(4), false)
  expect(rest.map(row => row.carryingValue.toFixed(2))).toEqual(["0.34", "0.33"])
  expect(pool.quantityAvailable.eq(0) && pool.quantityOnHand.eq(0) && pool.totalValue.eq(0)).toBe(true)
})

test("a dispatch identity change cannot pass approval even with matching total stock", async () => {
  const line = { ...serial, itemId: "A", dispatchId: "D", quantity: new D(1) }
  const movement = { ...batch, serialNumbers: [serial.serialNumber], itemId: "A", referenceId: "D",
    referenceNumber: "commercial-agent-dispatch-stock:D", quantity: new D(1) }
  const tx = { inventoryTransaction: { findMany: jest.fn().mockResolvedValue([movement]) } } as unknown as Prisma.TransactionClient
  await expect(assertAgentCustodyEvidence(tx, "org", "custody", [line])).resolves.toBeUndefined()
  await expect(assertAgentCustodyEvidence(tx, "org", "custody", [{ ...line, serialNumber: "DIFFERENT" }])).rejects.toThrow(/identity/i)
  const duplicates = { inventoryTransaction: { findMany: jest.fn().mockResolvedValue([movement, movement]) } } as unknown as Prisma.TransactionClient
  await expect(assertAgentCustodyEvidence(duplicates, "org", "custody", [line])).rejects.toThrow(/ambiguous/i)
})

test("excludes fully reserved batches from the picker and caps the balance by site availability", async () => {
  const lot = (batchNumber: string, quantity: number) => ({ batchNumber, expiryDate: batch.expiryDate, _sum: { quantity: new D(quantity) } })
  const tx = {
    inventoryLevel: { findFirst: jest.fn().mockResolvedValue({ quantityAvailable: new D(3), item: { trackBatches: true, trackExpiry: true } }) },
    commercialAgentRecall: { findMany: jest.fn().mockResolvedValue([]) },
    inventoryTransaction: { groupBy: jest.fn().mockResolvedValue([lot("A", 3), lot("B", 5), lot("C", 7)]) },
    deliveryTrackedPick: { groupBy: jest.fn().mockResolvedValue([lot("A", 3), lot("B", 3)]) },
  } as unknown as Prisma.TransactionClient
  const options = await readCommercialAgentTraceOptions(tx, { organizationId: "org", locationId: "site", itemId: "item", currentBusinessDate: today })
  expect(options).toEqual([
    { batchNumber: "B", expiryDate: today, serialNumber: null, quantity: "2" },
    { batchNumber: "C", expiryDate: today, serialNumber: null, quantity: "3" },
  ])
})
