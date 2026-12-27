import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { postPOSStockIssue } from "../inventory-stock-event.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { assertTransferCustodyPostgresFixture } from "./transfer-custody-postgres.fixture"
import { command, serialGroup, warehouse } from "./tracked-stock-transfer.fixture"

const suite = process.env.RUN_TRANSFER_CUSTODY_POSTGRES_TESTS === "1" ? describe : describe.skip
suite("POS stock issues while a tracked shipment is in transit", () => {
  beforeAll(assertTransferCustodyPostgresFixture)
  afterAll(async () => { await db.$disconnect() })

  it("rejects stale-quantity sales at both transfer sites and preserves normal sales and unrelated negative-stock policy", async () => {
    const f = await warehouse()
    const draft = await f.approved(serialGroup("S1", "S2"))
    const { transfer } = await transitionStockTransfer(command(draft, "DISPATCH", f.buyer.actorId))
    const sites = [f.locationId, f.to]
    await db.location.updateMany({
      where: { organizationId: f.organizationId, id: { in: sites } },
      data: { allowNegativeStock: true },
    })
    const other = await db.location.create({
      data: { organizationId: f.organizationId, name: "Independent till", code: randomUUID(), type: "STORE", allowNegativeStock: true },
    })
    await db.inventoryLevel.create({ data: { itemId: f.itemId, locationId: other.id } })
    const sell = (locationId: string, quantity: number, saleId: string = randomUUID()) => postPOSStockIssue({
      organizationId: f.organizationId, saleId, orderNumber: saleId, locationId, actorId: f.buyer.actorId,
      lines: [{ itemId: f.itemId, quantity, unitCost: 100 }],
    })

    const before = await f.position(transfer)
    const serials = await f.registry()
    const deniedSales = [randomUUID(), randomUUID()]
    await expect(sell(f.locationId, 2, deniedSales[0])).rejects.toThrow(/insufficient/i)
    await expect(sell(f.to, 1, deniedSales[1])).rejects.toThrow(/insufficient/i)
    expect(await db.inventoryTransaction.count({
      where: { organizationId: f.organizationId, referenceId: { in: deniedSales } },
    })).toBe(0)
    expect(await db.businessEvent.count({
      where: { organizationId: f.organizationId, sourceId: { in: deniedSales } },
    })).toBe(0)
    expect(await f.position(transfer)).toEqual(before)
    expect(await f.registry()).toEqual(serials)

    // Checkout may still use the one physical unit left at the source.
    await sell(f.locationId, 1)
    expect(await f.position(transfer)).toEqual({ source: [0, 0], transit: [2, 200], destination: [0, 0] })
    // The existing negative-stock policy remains effective outside this transfer.
    await sell(other.id, 1)
    const otherLevel = await db.inventoryLevel.findUniqueOrThrow({
      where: { itemId_locationId: { itemId: f.itemId, locationId: other.id } },
    })
    expect(otherLevel.quantityOnHand.toNumber()).toBe(-1)
    expect(await db.serialNumber.count({
      where: { organizationId: f.organizationId, itemId: f.itemId, inTransitTransferLineId: transfer.lines[0].id, status: "IN_TRANSIT", locationId: null },
    })).toBe(2)
  }, 120_000)
})
