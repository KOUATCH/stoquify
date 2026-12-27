import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { createStockTransfer } from "../inventory-transfer.service"

jest.mock("server-only", () => ({}))
jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/modules/module-admission.service", () => ({ assertModuleNewWorkInTx: jest.fn() }))
jest.mock("../transfer-site-authority", () => ({ assertTransferSiteAuthorityInTx: jest.fn() }))

const input = { organizationId: "org", createdById: "maker", fromLocationId: "from", toLocationId: "to",
  lines: [{ itemId: "item", requestedQuantity: "1" }] }
const tx = {
  $queryRaw: jest.fn(),
  location: { findFirst: jest.fn() },
  item: { findMany: jest.fn() },
  inventoryLevel: { findUnique: jest.fn() },
  stockTransfer: { create: jest.fn() },
  auditLog: { create: jest.fn() },
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(db.$transaction).mockImplementation(async callback => callback(tx as never))
  tx.location.findFirst.mockImplementation(async ({ where }) => ({ id: where.id, isActive: true, deletedAt: null }))
  tx.item.findMany.mockResolvedValue([{ id: "item", isActive: true, isDiscontinued: false, trackInventory: true, costPrice: "2" }])
  tx.inventoryLevel.findUnique.mockResolvedValue({ quantityAvailable: "10" })
  tx.$queryRaw.mockImplementation(async (query: Prisma.Sql) => query.sql.includes("max(substring") ? [{ number: "9" }] : [])
  tx.stockTransfer.create.mockImplementation(async ({ data }) => ({ id: "new-transfer", transferNumber: data.transferNumber }))
})

const collision = () => new Prisma.PrismaClientKnownRequestError("fixture collision", {
  code: "P2002", clientVersion: "fixture", meta: { target: ["organizationId", "transferNumber"] },
})

test("takes the donor and numbering locks before allocating the next native TR number", async () => {
  const result = await createStockTransfer(input)
  expect(result.transfer.transferNumber).toBe("TR-000010")
  expect(tx.$queryRaw.mock.calls.map(([query]) => query.values)).toEqual([
    [JSON.stringify(["site-shortage-draft", "org", "item", "from"])],
    [JSON.stringify(["stock-transfer-number", "org"])], ["org"],
  ])
  expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.inventoryLevel.findUnique.mock.invocationCallOrder[0])
  expect(tx.$queryRaw.mock.invocationCallOrder[2]).toBeLessThan(tx.stockTransfer.create.mock.invocationCallOrder[0])
})

test("retries a known numbering collision using a new standalone transaction", async () => {
  tx.stockTransfer.create.mockRejectedValueOnce(collision())
  await expect(createStockTransfer(input)).resolves.toMatchObject({ transfer: { transferNumber: "TR-000010" } })
  expect(db.$transaction).toHaveBeenCalledTimes(2)
  expect(tx.auditLog.create).toHaveBeenCalledTimes(1)
})

test("lets the composing transaction owner retry a unique number collision", async () => {
  const error = collision()
  tx.stockTransfer.create.mockRejectedValueOnce(error)
  await expect(createStockTransfer(input, tx as unknown as Prisma.TransactionClient)).rejects.toBe(error)
  expect(db.$transaction).not.toHaveBeenCalled()
  expect(tx.auditLog.create).not.toHaveBeenCalled()
})
