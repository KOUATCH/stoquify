/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { readTransferTracking } from "../transfer-tracking-read.service"

jest.mock("server-only", () => ({}), { virtual: true })
jest.mock("@/prisma/db", () => ({ db: { $queryRaw: jest.fn() } }))

const stored = {
  allocationId: "a", lineId: "line", itemId: "item", serialNumber: null, batchNumber: "LOT",
  expiryDate: null, currency: "XAF", siteCurrency: "XAF",
  dispatchedQuantity: new Prisma.Decimal(2), dispatchedValue: new Prisma.Decimal(200),
  receivedQuantity: new Prisma.Decimal(1), receivedValue: new Prisma.Decimal(100),
  disposedQuantity: new Prisma.Decimal(0), disposedValue: new Prisma.Decimal(0),
  quarantinedQuantity: new Prisma.Decimal(0), quarantinedValue: new Prisma.Decimal(0),
  damageWrittenOffQuantity: new Prisma.Decimal(0), damageWrittenOffValue: new Prisma.Decimal(0),
  sourceQuantity: new Prisma.Decimal(7), sourceValue: new Prisma.Decimal(700),
  destinationQuantity: new Prisma.Decimal(2), destinationValue: new Prisma.Decimal(200),
  dispatchMovementId: "out", dispatchTime: new Date("2026-01-01T00:00:00Z"),
  receiptMovements: [{ id: "in", kind: "RECEIVE", occurredAt: "2026-01-02T00:00:00Z", quantity: 1, value: "100.00" }],
}

beforeEach(() => {
  jest.clearAllMocks()
})

it.each([
  { source: true, destination: false }, { source: false, destination: true },
])("keeps transfer history but withholds current stock outside the supplied sites %j", async sites => {
  ;(db.$queryRaw as jest.Mock).mockResolvedValueOnce([{ installed: true }]).mockResolvedValueOnce([stored])
  const [row] = await readTransferTracking("org", "transfer", sites)
  expect(row).toMatchObject({
    sourceQuantity: sites.source ? 7 : null, sourceValue: sites.source ? "700.00" : null,
    destinationQuantity: sites.destination ? 2 : null, destinationValue: sites.destination ? "200.00" : null,
    batchNumber: "LOT", currency: "XAF", inTransitQuantity: 1, inTransitValue: "100.00",
    movements: [expect.objectContaining({ kind: "DISPATCH", id: "out" }), expect.objectContaining({ kind: "RECEIVE", id: "in" })],
  })
})

it("returns no custody or site balances with neither grant", async () => {
  expect(await readTransferTracking("org", "transfer", { source: false, destination: false })).toEqual([])
  expect(db.$queryRaw).not.toHaveBeenCalled()
})

it("flags only outstanding expired or currency-mismatched allocations and allows expiry today (UTC)", async () => {
  const expired = new Date("2000-01-01T00:00:00Z")
  const today = new Date()
  ;(db.$queryRaw as jest.Mock).mockResolvedValueOnce([{ installed: false }]).mockResolvedValueOnce([
    { ...stored, expiryDate: expired }, { ...stored, siteCurrency: "EUR" },
    { ...stored, expiryDate: expired, receivedQuantity: stored.dispatchedQuantity, receivedValue: stored.dispatchedValue },
    { ...stored, expiryDate: today }, stored,
  ])
  const rows = await readTransferTracking("org", "transfer", { source: true, destination: true })
  expect(rows.map(row => row.receiptHold)).toEqual(["EXPIRED", "CURRENCY_CHANGED", undefined, undefined, undefined])
})
