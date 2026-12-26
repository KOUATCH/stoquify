import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { recordTransferDamage } from "../transfer-damage.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { command, serialGroup } from "./tracked-stock-transfer.fixture"
import { transferDamageFixture } from "./transfer-damage.fixture"

const suite = process.env.RUN_TRANSFER_DAMAGE_POSTGRES === "1" ? describe : describe.skip

suite("legacy stock writers with units in destination quarantine", () => {
  beforeAll(async () => {
    const name = process.env.TRANSFER_DAMAGE_TEST_DATABASE
    const url = new URL(process.env.DATABASE_URL!)
    expect(name).toMatch(/^stoquify_transfer_damage_test_[a-f0-9]{8}$/)
    expect([process.env.NODE_ENV, url.hostname, url.pathname, url.port, url.searchParams.get("schema") ?? "public"]).toEqual([
      "test", "127.0.0.1", "/" + name, process.env.TRANSFER_DAMAGE_TEST_PORT, "public",
    ])
    expect(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`)
      .toEqual([{ name, port: Number(url.port), schema: "public" }])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(() => db.$disconnect())

  it("rejects over-issuing or over-reserving, while leaving saleable stock and other sites usable", async () => {
    const f = await transferDamageFixture()
    await transitionStockTransfer(command(f.transfer, "RECEIVE", f.receiverId, serialGroup(f.sound.serial)))
    const { updatedAt } = await db.stockTransfer.findUniqueOrThrow({ where: { id: f.transfer.id }, select: { updatedAt: true } })
    await recordTransferDamage({
      operation: "INTAKE", organizationId: f.organizationId, transferId: f.transfer.id,
      allocationId: f.releasable.allocationId, quantity: "1", requestId: randomUUID(),
      expectedUpdatedAt: updatedAt.toISOString(), reason: "The receiver set aside the identified damaged unit.",
    }, f.receiver)
    const levels = () => db.inventoryLevel.findMany({
      where: { itemId: f.itemId, locationId: { in: [f.source, f.destination] } }, orderBy: { id: "asc" },
      select: { id: true, locationId: true, quantityOnHand: true, quantityAvailable: true, quantityQuarantined: true, quarantinedValue: true },
    })
    const before = await levels()
    const destination = before.find(row => row.locationId === f.destination)!
    expect([destination.quantityAvailable, destination.quantityQuarantined, destination.quarantinedValue].map(v => v.toNumber())).toEqual([1, 1, 100])
    // These statements exercise the older writer's columns without relying on the updated service.
    const check = { code: "P2010", meta: expect.objectContaining({ code: "23514", message: expect.stringContaining("Quarantined units") }) }
    await expect(db.$executeRaw`UPDATE inventory_levels SET "quantityOnHand"="quantityOnHand"-2 WHERE id=${destination.id}`).rejects.toMatchObject(check)
    await expect(db.$executeRaw`UPDATE inventory_levels SET "quantityAvailable"="quantityAvailable"-2 WHERE id=${destination.id}`).rejects.toMatchObject(check)

    const rollback = new Error("Roll back the permitted test writes")
    await expect(db.$transaction(async tx => {
      expect(await tx.$executeRaw`UPDATE inventory_levels SET "quantityAvailable"="quantityAvailable"-1,
        "quantityOnHand"="quantityOnHand"-1 WHERE id=${destination.id}`).toBe(1)
      const other = before.find(row => row.locationId === f.source)!
      expect(other.quantityQuarantined.toNumber()).toBe(0)
      expect(await tx.$executeRaw`UPDATE inventory_levels SET "quantityAvailable"="quantityAvailable"-1,
        "quantityOnHand"="quantityOnHand"-1 WHERE id=${other.id}`).toBe(1)
      throw rollback
    })).rejects.toBe(rollback)
    expect(await levels()).toEqual(before)
  }, 120000)
})
