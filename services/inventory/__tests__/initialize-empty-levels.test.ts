import type { Prisma } from "@prisma/client"
import { initializeEmptyInventorySites } from "../initialize-empty-levels.service"

function fixture() {
  const tx = {
    item: { findFirst: jest.fn().mockResolvedValue({ inventoryLevels: [{ locationId: "existing" }] }) },
    location: { count: jest.fn().mockResolvedValue(2) },
    inventoryTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
    inventoryLevel: { createMany: jest.fn() },
  }
  const initialize = () => initializeEmptyInventorySites(
    tx as unknown as Prisma.TransactionClient, "org", "item", ["existing", "new", "new"],
  )
  return { tx, initialize }
}

it("creates only the missing zero projection and leaves existing levels untouched on retry", async () => {
  const { tx, initialize } = fixture()
  await initialize()
  expect(tx.item.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: "item", organizationId: "org", isActive: true, isDiscontinued: false, deletedAt: null, trackInventory: true },
  }))
  expect(tx.location.count).toHaveBeenCalledWith({
    where: { organizationId: "org", id: { in: ["existing", "new"] }, isActive: true, deletedAt: null },
  })
  expect(tx.inventoryTransaction.findFirst).toHaveBeenCalledWith({
    where: { itemId: "item", locationId: { in: ["new"] } }, select: { id: true },
  })
  expect(tx.inventoryLevel.createMany).toHaveBeenCalledWith({
    data: [{ itemId: "item", locationId: "new" }], skipDuplicates: true,
  })
  tx.item.findFirst.mockResolvedValue({ inventoryLevels: [{ locationId: "new" }, { locationId: "existing" }] })
  await initialize()
  expect(tx.inventoryLevel.createMany).toHaveBeenCalledTimes(1)
})

it("refuses an inactive, untracked or cross-tenant item", async () => {
  const { tx, initialize } = fixture()
  tx.item.findFirst.mockResolvedValue(null)
  await expect(initialize()).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(tx.inventoryLevel.createMany).not.toHaveBeenCalled()
})

it("refuses the entire batch when one site is outside the active organization", async () => {
  const { tx, initialize } = fixture()
  tx.location.count.mockResolvedValue(1)
  await expect(initialize()).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(tx.inventoryLevel.createMany).not.toHaveBeenCalled()
})

it("blocks an invented zero balance when movement history requires reconciliation", async () => {
  const { tx, initialize } = fixture()
  tx.inventoryTransaction.findFirst.mockResolvedValue({ id: "prior-movement" })
  await expect(initialize()).rejects.toMatchObject({ code: "CONFLICT" })
  expect(tx.inventoryLevel.createMany).not.toHaveBeenCalled()
})
