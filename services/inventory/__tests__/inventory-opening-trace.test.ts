import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { postOpeningStock } from "../inventory-stock-event.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/purchase-order/receipt-recognition-source", () => ({ readReceiptRecognitionSource: jest.fn() }))
jest.mock("@/services/purchasing/receipt-return-recognition", () => ({ validateReceiptReturnStockAllocationInTx: jest.fn() }))
jest.mock("../inventory-close-invalidation.service", () => ({ recordInventoryValuationCloseInvalidationInTx: jest.fn() }))

const source = {
  organizationId: "org-1", itemId: "item-1", locationId: "warehouse-1", createdById: "maker-1",
  occurredAt: new Date("2026-06-15T07:00:00Z"), quantity: 120, unitCost: 20,
  batchNumber: "BL-071", expiryDate: new Date("2026-09-01T00:00:00Z"),
}
const item = { trackInventory: true, trackBatches: true, trackExpiry: true, trackSerialNumbers: false }

function fixture() {
  const period = {
    id: "period-1", organizationId: source.organizationId, status: "OPEN",
    startDate: new Date("2026-06-01T00:00:00Z"), endDate: new Date("2026-06-30T23:59:59Z"),
  }
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([period]),
    item: { findFirst: jest.fn().mockResolvedValue(item) },
    location: { findFirst: jest.fn().mockResolvedValue({ allowNegativeStock: false }) },
    ledgerPostingBatch: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "batch-1" }),
      update: jest.fn().mockResolvedValue({ id: "batch-1" }),
    },
    ledgerAuditEvent: { create: jest.fn() },
    businessEvent: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "event-1" }),
      update: jest.fn(),
    },
    inventoryLevel: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    inventoryTransaction: { create: jest.fn().mockResolvedValue({ id: "movement-1" }) },
    auditLog: { create: jest.fn() },
  }
  const evidence = { businessEventAudit: { create: jest.fn() }, businessEventAnomaly: { upsert: jest.fn() } }
  // Conflict evidence is the only independent transaction allowed during an in-transaction posting.
  const transaction = db.$transaction as jest.Mock
  transaction.mockReset().mockImplementation(run => run(evidence))
  return { tx, client: tx as unknown as Prisma.TransactionClient, transaction, evidence }
}

it("preserves the opening lot, expiry, event, cost and ledger review blocker across retries", async () => {
  const { tx, client, transaction, evidence } = fixture()
  const first = await postOpeningStock(source, client)
  expect(first).toMatchObject({ eventId: "event-1", postingBatchId: "batch-1", movementTransactionIds: ["movement-1"], replayed: false })
  expect(first.totalCost.toFixed(2)).toBe("2400.00")
  expect(tx.inventoryTransaction.create.mock.calls[0][0].data).toMatchObject({
    itemId: source.itemId, locationId: source.locationId, type: "INITIAL_STOCK", batchNumber: source.batchNumber,
    effectiveAt: source.occurredAt, expiryDate: source.expiryDate, serialNumbers: [], timeProvenance: "EXPLICIT_SOURCE_TIME",
  })
  const level = tx.inventoryLevel.create.mock.calls[0][0].data
  expect([level.quantityAvailable.toString(), level.quantityOnHand.toString(), level.totalValue.toString()]).toEqual(["120", "120", "2400"])
  const event = tx.businessEvent.create.mock.calls[0][0].data
  expect(event.payload.lines[0]).toMatchObject({ batchNumber: source.batchNumber, expiryDate: source.expiryDate.toISOString() })
  const blocker = tx.ledgerPostingBatch.update.mock.calls[0][0].data
  expect(blocker).toMatchObject({
    status: "FAILED", metadata: { blockerCode: "OPENING_STOCK_LEDGER_REVIEW", documentHash: first.documentHash },
  })
  tx.ledgerPostingBatch.findFirst.mockResolvedValue({ id: "batch-1", ...tx.ledgerPostingBatch.create.mock.calls[0][0].data, ...blocker })
  tx.businessEvent.findUnique.mockResolvedValue({ id: "event-1", ...event, status: "APPLIED" })
  await expect(postOpeningStock(source, client)).resolves.toMatchObject({
    replayed: true, eventId: "event-1", postingBatchId: "batch-1", movementTransactionIds: [],
  })
  expect(transaction).not.toHaveBeenCalled()
  for (const change of [
    { batchNumber: "BL-072" }, { expiryDate: new Date("2026-09-02") }, { occurredAt: new Date("2026-06-16") },
  ]) {
    await expect(postOpeningStock({ ...source, ...change }, client)).rejects.toThrow("idempotency key")
  }
  expect(evidence.businessEventAudit.create).toHaveBeenCalledTimes(3)
  tx.businessEvent.findUnique.mockResolvedValueOnce(null)
  await expect(postOpeningStock({ ...source, idempotencyKey: "second-key" }, client)).rejects.toThrow("original idempotency key")
  expect(tx.ledgerPostingBatch.update).toHaveBeenCalledTimes(1)
  expect(tx.businessEvent.create).toHaveBeenCalledTimes(1)
  expect(tx.inventoryLevel.create).toHaveBeenCalledTimes(1)
  expect(tx.inventoryTransaction.create).toHaveBeenCalledTimes(1)
})

it.each([
  { trackInventory: false }, { trackBatches: false }, { trackExpiry: false }, { trackSerialNumbers: true },
])("refuses incompatible tracked opening policy %j", async policy => {
  const { tx, client } = fixture()
  tx.item.findFirst.mockResolvedValue({ ...item, ...policy })
  await expect(postOpeningStock(source, client)).rejects.toThrow("Opening batch and expiry")
  expect(tx.inventoryLevel.create).not.toHaveBeenCalled()
  expect(tx.inventoryTransaction.create).not.toHaveBeenCalled()
  expect(tx.businessEvent.update).not.toHaveBeenCalled()
})

it.each([
  { batchNumber: "" }, { batchNumber: " BL-071" }, { quantity: 0 }, { quantity: -1 }, { unitCost: -1 },
  { expiryDate: new Date("invalid") }, { expiryDate: new Date("2026-06-14") }, { expiryDate: new Date("2026-06-18T09:00:00Z") },
])("rejects unsafe tracked opening values %j", async change => {
  const { tx, client } = fixture()
  await expect(postOpeningStock({ ...source, ...change }, client)).rejects.toThrow(/opening/i)
  expect(tx.inventoryTransaction.create).not.toHaveBeenCalled()
})

it("propagates a missing open period before any posting or projection writes", async () => {
  const { tx, client } = fixture()
  tx.$queryRaw.mockResolvedValueOnce([])
  await expect(postOpeningStock(source, client)).rejects.toThrow("open accounting period")
  expect(tx.ledgerPostingBatch.create).not.toHaveBeenCalled()
  expect(tx.businessEvent.create).not.toHaveBeenCalled()
  expect(tx.inventoryLevel.create).not.toHaveBeenCalled()
})
