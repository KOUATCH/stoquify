import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { authorizeDeliveryInTx } from "../delivery-authority"
import { DELIVERY_BULK_HEADER, groupDeliveryBulkRows, parseDeliveryBulkTable } from "../delivery-bulk-intake.contracts"
import { previewDeliveryBulkIntake } from "../delivery-bulk-intake.service"

jest.mock("server-only", () => ({}))
jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("../delivery-authority", () => ({ authorizeDeliveryInTx: jest.fn() }))

const actor = { organizationId: "test-tenant", actorId: "test-actor", sessionId: "test-session", sessionToken: "test-token" }
const table = (...rows: string[]) => [DELIVERY_BULK_HEADER, ...rows].join("\n")
const exact = "test-reference\ttest-customer\ttest-sku\tea\t2.125"
const tx = {
  organization: { findUniqueOrThrow: jest.fn() },
  customer: { findMany: jest.fn() },
  item: { findMany: jest.fn() },
}
const item = (price = "10", symbol = "ea") => ({
  id: "test-item", sku: "test-sku", sellingPrice: new Prisma.Decimal(price), trackSerialNumbers: false,
  unit: { id: "test-unit", symbol, isActive: true, organizationId: actor.organizationId },
  taxRate: { rate: new Prisma.Decimal("10"), isActive: true, organizationId: actor.organizationId },
})
const originalEnabled = process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED

beforeEach(() => {
  jest.clearAllMocks()
  process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED = "true"
  jest.mocked(db.$transaction).mockImplementation(async callback => callback(tx as never))
  jest.mocked(authorizeDeliveryInTx).mockResolvedValue({ permissions: ["sales.orders.create"], siteScope: { managerId: actor.actorId, isActive: true, deletedAt: null } })
  tx.organization.findUniqueOrThrow.mockResolvedValue({ currency: "XAF" })
  tx.customer.findMany.mockResolvedValue([{ id: "test-customer-id", code: "test-customer", name: "Synthetic buyer", paymentTerms: 30 }])
  tx.item.findMany.mockResolvedValue([item()])
})

afterAll(() => {
  if (originalEnabled === undefined) delete process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED
  else process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED = originalEnabled
})

test("preserves source line numbers, exact identifiers and grouped rows across BOM and CRLF", () => {
  const text = "\uFEFF" + table(exact, "", "test-reference\ttest-customer\tsecond\tkg\t3").replaceAll("\n", "\r\n")
  const { groups, unassigned } = groupDeliveryBulkRows(parseDeliveryBulkTable(text))
  expect(unassigned).toEqual([])
  expect(groups).toHaveLength(1)
  expect(groups[0].map(row => [row.line, row.quantity])).toEqual([[2, "2.125"], [4, "3"]])
})

test("rejects mismatched headers, excessive orders, byte limit and excessive lines", () => {
  expect(() => parseDeliveryBulkTable("reference\titem\n1\t2")).toThrow("required order table header")
  expect(() => parseDeliveryBulkTable(table(...Array.from({ length: 41 }, (_, index) => exact.replace("test-reference", String(index)))))).toThrow("40 orders")
  expect(() => parseDeliveryBulkTable(table(exact + "é".repeat(20_000)))).toThrow("byte limit")
  expect(() => parseDeliveryBulkTable(table(...Array(201).fill(exact)))).toThrow("200 order lines")
})

test("reads exact tenant/site catalog facts and binds price revision to reviewed data", async () => {
  const input = { locationId: "test-location", text: table(exact) }
  const first = await previewDeliveryBulkIntake(input, actor)
  expect(authorizeDeliveryInTx).toHaveBeenCalledWith(tx, actor, "sales.orders.create", "test-location", "read")
  expect(tx.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
    organizationId: actor.organizationId, code: { in: ["test-customer"] }, locationAssignments: { some: { organizationId: actor.organizationId, locationId: "test-location" } },
  }) }))
  expect(tx.item.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: actor.organizationId, sku: { in: ["test-sku"] } }) }))
  expect(first.orders[0]).toMatchObject({ ready: true, priceRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
    rows: [expect.objectContaining({ itemId: "test-item", unitPrice: "10.00", taxRate: "10.000" })] })
  tx.item.findMany.mockResolvedValue([item("11")])
  const second = await previewDeliveryBulkIntake(input, actor)
  expect(second.orders[0].priceRevision).not.toBe(first.orders[0].priceRevision)
})

test("holds whole orders for unrecognized items, wrong units, or repeated products", async () => {
  const text = table(exact, exact, "other-reference\ttest-customer\ttest-sku\tBOX\t1", "other-reference\ttest-customer\tunknown\tea\t1",
    "another-reference\ttest-customer\ttest-sku\tea\t1")
  const output = await previewDeliveryBulkIntake({ locationId: "test-location", text }, actor)
  expect(output.orders.map(order => [order.ready, order.rows.flatMap(row => row.issues)])).toEqual([
    [false, ["DUPLICATE_ITEM", "DUPLICATE_ITEM"]], [false, ["UNIT", "ITEM"]], [true, []],
  ])
  expect(output.orders[0].priceRevision).toBeNull()
})

test("accounts for a row with missing identity and keeps other orders on hold", async () => {
  const text = table(exact, "\ttest-customer\ttest-sku\tea\t2")
  const output = await previewDeliveryBulkIntake({ locationId: "test-location", text }, actor)
  expect(output.unassigned).toMatchObject([{ line: 3, issues: ["FORMAT", "UNASSIGNED_ROW"] }])
  expect(output.orders[0]).toMatchObject({ ready: false, priceRevision: null })
})

test("requires a new revision for a named exclusion and advances unrelated ready orders", async () => {
  const input = { locationId: "test-location", text: table(exact, exact, exact.replace("test-reference", "unrelated")) }
  const held = await previewDeliveryBulkIntake(input, actor)
  expect(held.orders.map(order => order.ready)).toEqual([false, true])
  const reviewed = await previewDeliveryBulkIntake({ ...input, exclusions: [{ line: 3, reason: "Duplicate order line" }] }, actor)
  expect(reviewed.orders.map(order => order.ready)).toEqual([true, true])
  expect(reviewed.orders[0].rows[1]).toMatchObject({ issues: ["DUPLICATE_ITEM"], exclusionReason: "Duplicate order line" })
  expect(reviewed.orders[0].rows[0]).toMatchObject({ itemId: "test-item", issues: [] })
  expect(reviewed.orders[1].priceRevision).toBe(held.orders[1].priceRevision)
  await expect(previewDeliveryBulkIntake({ ...input, exclusions: [{ line: 4, reason: "A clean line cannot be excluded" }] }, actor))
    .rejects.toThrow(/exclude only/i)
  await expect(previewDeliveryBulkIntake({ ...input, exclusions: [{ line: 6, reason: "A missing line cannot be excluded" }] }, actor))
    .rejects.toThrow(/selected order/i)
})

test("rejects disabled feature or denied site before fetching any catalog details", async () => {
  const input = { locationId: "test-location", text: table(exact) }
  delete process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED
  await expect(previewDeliveryBulkIntake(input, actor)).rejects.toThrow()
  expect(db.$transaction).not.toHaveBeenCalled()
  process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED = "true"
  jest.mocked(authorizeDeliveryInTx).mockRejectedValueOnce(new Error("site denied"))
  await expect(previewDeliveryBulkIntake(input, actor)).rejects.toThrow("site denied")
  expect(tx.item.findMany).not.toHaveBeenCalled()
  expect(tx.customer.findMany).not.toHaveBeenCalled()
})
