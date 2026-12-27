import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { reviewSiteShortage } from "../site-shortage-review.service"
import { setSiteReorderPointInOrganization } from "../site-reorder-point.service"
import { readSiteProjectedSupply } from "../site-projected-supply.service"
import { siteProjectedSupplyFixture } from "./site-projected-supply.fixture"

const suite = process.env.RUN_SITE_SUPPLY_POSTGRES_TESTS === "1" ? describe : describe.skip
suite("read-only replenishment review on isolated PostgreSQL", () => {
  jest.setTimeout(120_000)
  beforeAll(async () => {
    const name = process.env.TRANSFER_CUSTODY_TEST_DATABASE!
    const url = new URL(process.env.DATABASE_URL!)
    expect(process.env.NODE_ENV).toBe("test")
    expect(name).toMatch(/^stoquify_transfer_test_m02c_[a-z0-9_]+$/)
    expect([url.hostname, url.pathname, url.port, url.searchParams.get("schema") ?? "public"]).toEqual([
      "127.0.0.1", "/" + name, process.env.TRANSFER_CUSTODY_TEST_PORT, "public",
    ])
    expect(await db.$queryRaw`SELECT current_database() AS db, inet_server_port() AS port, current_schema() AS schema`).toEqual([
      { db: name, port: Number(url.port), schema: "public" },
    ])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(() => db.$disconnect())

  it("returns one stable review with no writes; an off-page, equal-quantity date change or policy revision invalidates it", async () => {
    const f = await siteProjectedSupplyFixture()
    const org = f.organizationId
    await db.role.updateMany({ where: { organizationId: org, code: "administrator" },
      data: { permissions: { push: ["inventory.replenishment.manage"] } } })
    await db.item.update({ where: { id: f.itemId }, data: { reorderLevel: 9.25, reorderQuantity: 4 } })
    const level = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })
    const before = () => Promise.all([
      db.purchaseOrder.count({ where: { organizationId: org } }), db.stockTransfer.count({ where: { organizationId: org } }),
      db.businessEvent.count({ where: { organizationId: org } }), db.auditLog.count({ where: { organizationId: org } }),
      db.inventoryTransaction.count({ where: { organizationId: org } }),
      db.inventoryLevel.findUnique({ where: { id: level.id }, select: { version: true, updatedAt: true, quantityAvailable: true } }),
    ])
    const original = await before()
    const read = () => reviewSiteShortage(f.query, f.planner)
    const [a, b] = await Promise.all([read(), read()])
    expect(a).toMatchObject({ state: "SHORTFALL", projectedAvailable: 6, shortfall: 3.25, configuredOrderQuantity: 4,
      policy: { source: "ITEM_DEFAULT", threshold: 9.25, revision: 0 }, reviewedBy: f.planner.actorId })
    expect(a.revision).toMatch(/^[a-f0-9]{64}$/)
    expect(a.revision).toBe(b.revision)
    expect(await before()).toEqual(original)
    // The company may see an unassigned PO; until a destination is known it cannot change this site's demand.
    await db.role.updateMany({ where: { organizationId: org, code: "site_buyer" },
      data: { permissions: { push: ["inventory.replenishment.manage"] } } })
    await db.location.update({ where: { id: f.locationId }, data: { managerId: f.siteReader.actorId } })
    const inactive = await db.location.create({ data: { organizationId: org, name: "Unassigned destination", code: randomUUID(), isActive: false } })
    await db.purchaseOrder.create({ data: { organizationId: org, supplierId: f.supplierId, locationId: inactive.id, status: "APPROVED",
      orderNumber: randomUUID(), lines: { create: { itemId: f.itemId, orderedQuantity: 10, unitCost: 100, lineTotal: 1000 } } } })
    const global = await read(), scoped = await reviewSiteShortage(f.query, f.siteReader)
    expect(global.unassignedPurchase).toBe(10)
    expect(scoped.unassignedPurchase).toBeNull()
    expect([global.revision, scoped.revision]).toEqual([a.revision, a.revision])
    expect((await readSiteProjectedSupply({ ...f.query, pageSize: 1 }, f.siteReader)).rows[0].kind).toBe("GOODS_RECEIPT")
    await db.purchaseOrder.update({ where: { id: f.order.id }, data: { expectedDeliveryDate: new Date(Date.now() + 7 * 86_400_000) } })
    const changed = await read()
    expect(changed).toMatchObject({ projectedAvailable: 6, shortfall: 3.25 })
    expect(changed.revision).not.toBe(a.revision)
    await setSiteReorderPointInOrganization({ organizationId: org, actorId: f.planner.actorId, levelId: level.id,
      expectedRevision: 0, requestId: randomUUID(), mode: "OVERRIDE", reorderPoint: "6" })
    const at = await read()
    expect(at).toMatchObject({ state: "AT_THRESHOLD", shortfall: 0, configuredOrderQuantity: 4,
      policy: { source: "SITE_OVERRIDE", threshold: 6, revision: 1 } })
    expect(at.revision).not.toBe(changed.revision)
    expect((await read()).revision).toBe(at.revision)
    await db.inventoryLevel.update({ where: { id: level.id }, data: { version: { increment: 1 } } })
    expect((await read()).revision).not.toBe(at.revision)
  })

  it("preserves unknown purchases, missing site balances and ambiguous legacy zero, and rechecks scope and grants", async () => {
    const f = await siteProjectedSupplyFixture()
    await expect(reviewSiteShortage(f.query, f.planner)).rejects.toThrow("planning access")
    await db.role.updateMany({ where: { organizationId: f.organizationId }, data: { permissions: { push: ["inventory.replenishment.manage"] } } })
    const limited = await reviewSiteShortage(f.query, f.stockOnly)
    expect(limited).toMatchObject({ state: "PURCHASING_UNAVAILABLE", purchaseDue: null, projectedAvailable: null, shortfall: null })
    await expect(reviewSiteShortage(f.query, f.siteReader)).rejects.toThrow()
    expect(await reviewSiteShortage({ ...f.query, locationId: f.alternateId }, f.siteReader))
      .toMatchObject({ state: "MISSING_SITE_LEVEL", policy: null, shortfall: null })
    await db.inventoryLevel.update({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } }, data: { reorderPointMode: null, reorderPoint: 0 } })
    expect(await reviewSiteShortage(f.query, f.planner)).toMatchObject({ state: "UNCONFIRMED_THRESHOLD", shortfall: null, policy: { source: "LEGACY_ZERO" } })
    await db.session.delete({ where: { id: f.planner.sessionId } })
    await expect(reviewSiteShortage(f.query, f.planner)).rejects.toThrow()
  })
})
