import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving, previewPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { readSiteProjectedSupply } from "../site-projected-supply.service"
import { recordTransferShortage } from "../transfer-shortage.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { createStockTransfer } from "../inventory-transfer.service"
import { siteProjectedSupplyFixture, projectionViewer } from "./site-projected-supply.fixture"
import { approvedOrder, fixture, receiptCommand } from "./purchase-commercial-basis.fixture"
import { transferShortageFixture } from "./transfer-shortage.fixture"
import { command } from "./tracked-stock-transfer.fixture"

const suite = process.env.RUN_SITE_SUPPLY_POSTGRES_TESTS === "1" ? describe : describe.skip
suite("site projected supply on isolated PostgreSQL", () => {
  jest.setTimeout(180_000)
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    const name = process.env.TRANSFER_CUSTODY_TEST_DATABASE!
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

  it("replaces the stale on-order cache with the approved ten-unit order, accepted receipts and actual reservations", async () => {
    const f = await fixture()
    const planner = await projectionViewer(f.organizationId, "administrator", true)
    const order = await approvedOrder(f, 0, 0)
    const q = { organizationId: f.organizationId, itemId: f.itemId, locationId: f.locationId }
    expect((await readSiteProjectedSupply(q, planner)).summary).toMatchObject({ available: null, purchaseDue: 10, projectedAvailable: null })
    await confirmPurchaseReceiving(await receiptCommand(f, order, 2), f.reviewer)
    const level = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })
    expect(level.quantityOnOrder.toString()).toBe("0")
    expect((await readSiteProjectedSupply(q, planner)).summary).toMatchObject({ available: 2, reserved: 0, accepted: 2, purchaseDue: 8, projectedAvailable: 10 })
    await db.inventoryLevel.update({ where: { id: level.id }, data: { quantityReserved: 1, quantityAvailable: 1 } })
    expect((await readSiteProjectedSupply(q, planner)).summary).toMatchObject({ available: 1, reserved: 1, purchaseDue: 8, projectedAvailable: 9 })
  })

  it("reconciles mixed receipt, released inspection, actual delivery site, dated open commitments and document paging", async () => {
    const f = await siteProjectedSupplyFixture()
    const first = await readSiteProjectedSupply({ ...f.query, pageSize: 2 }, f.planner)
    expect(first.summary).toMatchObject({ available: 2, reserved: 0, transferInTransit: 0, purchaseDue: 4,
      held: 3, rejected: 1, accepted: 2, projectedAvailable: 6, unassignedPurchase: 0 })
    expect(first.totalRows).toBe(4)
    const second = await readSiteProjectedSupply({ ...f.query, pageSize: 2, page: 2 }, f.planner)
    expect(second.summary).toEqual(first.summary)
    const rows = [...first.rows, ...second.rows]
    expect(new Set(rows.map(r => r.id)).size).toBe(4)
    expect(rows.filter(r => r.contributes)).toEqual([expect.objectContaining({ documentId: f.order.id, quantity: 4 })])
    for (const row of rows) expect(row.href).toBe("/dashboard/purchase-orders/" + f.order.id + (row.kind === "GOODS_RECEIPT" ? "?tab=receipts" : ""))
    expect((await readSiteProjectedSupply({ ...f.query, page: 400 }, f.planner)).rows).toEqual([])
    const held = rows.find(r => r.reason === "HELD")!
    const draft = { kind: "resolve" as const, orderId: f.order.id, goodsReceiptId: held.documentId!, decision: "ACCEPT" as const, reason: "Inspection verified" }
    await expect(previewPurchaseReceiving(draft, f.reviewer)).rejects.toThrow("different authorized receiver")
    const resolution = await previewPurchaseReceiving(draft, f.buyer)
    await confirmPurchaseReceiving({ draft, expectedRevision: resolution.revision, idempotencyKey: randomUUID() }, f.buyer)
    const moved = { kind: "receive" as const, orderId: f.order.id, locationId: f.alternateId,
      inspectionOutcome: "PASSED" as const, items: [{ lineId: f.order.lines[0].id, receivedQuantity: 2 }] }
    const preview = await previewPurchaseReceiving(moved, f.reviewer)
    await confirmPurchaseReceiving({ draft: moved, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.reviewer)
    const after = await readSiteProjectedSupply(f.query, f.planner)
    expect(after.summary).toMatchObject({ available: 5, accepted: 5, held: 0, rejected: 1, purchaseDue: 2, projectedAvailable: 7 })
    const alt = await readSiteProjectedSupply({ ...f.query, locationId: f.alternateId }, f.siteReader)
    expect(alt.summary).toMatchObject({ available: 2, accepted: 2, purchaseDue: 0, projectedAvailable: 2, unassignedPurchase: null })
    expect(alt.rows).toEqual([expect.objectContaining({ kind: "GOODS_RECEIPT", quantity: 2, href: null })])
    // Seed retained document states for historical/cancelled and unassignable sites, without changing posted receipt evidence.
    const past = new Date("2001-01-01T00:00:00Z")
    await db.purchaseOrder.update({ where: { id: f.order.id }, data: { expectedDeliveryDate: past } })
    const archivedDestination = await db.location.create({ data: { organizationId: f.organizationId, name: "Former warehouse", code: randomUUID(), isActive: false } })
    for (const [status, locationId, qty] of [["APPROVED", archivedDestination.id, 6], ["CANCELLED", f.locationId, 5], ["SUBMITTED", f.locationId, 9]] as const) {
      await db.purchaseOrder.create({ data: { organizationId: f.organizationId, supplierId: f.supplierId,
        locationId, status, orderNumber: randomUUID(), expectedDeliveryDate: past,
        lines: { create: { itemId: f.itemId, orderedQuantity: qty, unitCost: 100, lineTotal: qty * 100 } } } })
    }
    const aged = await readSiteProjectedSupply(f.query, f.planner)
    expect(aged.summary).toMatchObject({ purchaseDue: 2, overdue: 2, unassignedPurchase: 6, projectedAvailable: 7 })
    expect(aged.rows.filter(r => r.contributes)).toEqual([expect.objectContaining({ reason: "PURCHASE_OVERDUE", quantity: 2 })])
    expect(aged.rows).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "PURCHASE_CANCELLED", quantity: 5, contributes: false }),
      expect.objectContaining({ reason: "DESTINATION_UNCERTAIN", quantity: 6, contributes: false })]))
  })

  it("preserves unknown stock, denies foreign or revoked scope, and redacts purchasing independently of inventory", async () => {
    const f = await siteProjectedSupplyFixture()
    expect((await readSiteProjectedSupply({ ...f.query, locationId: f.alternateId }, f.planner)).summary)
      .toMatchObject({ available: null, reserved: null, purchaseDue: 0, projectedAvailable: null })
    const limited = await readSiteProjectedSupply(f.query, f.stockOnly)
    expect(limited.purchaseVisible).toBe(false)
    expect(limited.summary).toMatchObject({ available: 2, purchaseDue: null, accepted: null, held: null, overdue: null, uncertain: null, projectedAvailable: null })
    expect(limited.rows).toEqual([])
    await expect(readSiteProjectedSupply(f.query, f.siteReader)).rejects.toThrow()
    await expect(readSiteProjectedSupply({ ...f.query, organizationId: "other" }, f.planner)).rejects.toThrow()
    await db.session.delete({ where: { id: f.planner.sessionId } })
    await expect(readSiteProjectedSupply(f.query, f.planner)).rejects.toThrow()
  })

  it("separates live allocation shortages from reliable transfer supply and removes a financed disposition once", async () => {
    const f = await transferShortageFixture()
    const planner = await projectionViewer(f.organizationId, "administrator", true)
    const q = { organizationId: f.organizationId, itemId: f.itemId, locationId: f.destination }
    const read = () => readSiteProjectedSupply(q, planner)
    expect((await read()).summary).toMatchObject({ available: 1, transferInTransit: 2, transferUncertain: 0, projectedAvailable: 3 })
    const { transferId, allocationId } = f.missing
    const stamp = async () => (await db.stockTransfer.findUniqueOrThrow({ where: { id: transferId } })).updatedAt.toISOString()
    const base = { organizationId: f.organizationId, transferId, allocationId, reason: "Independent delivery count" }
    const opened = await recordTransferShortage({ ...base, operation: "REPORT", quantity: "1", requestId: randomUUID(), expectedUpdatedAt: await stamp() }, f.receiver)
    expect((await read()).summary).toMatchObject({ transferInTransit: 1, transferUncertain: 1, available: 1, projectedAvailable: 2 })
    await recordTransferShortage({ ...base, operation: "CONFIRM", caseId: opened.caseId, requestId: randomUUID(), expectedUpdatedAt: await stamp() }, f.manager)
    await recordTransferShortage({ ...base, operation: "WRITE_OFF", caseId: opened.caseId, requestId: randomUUID(), expectedUpdatedAt: await stamp() }, f.finance)
    expect((await read()).summary).toMatchObject({ transferInTransit: 1, transferUncertain: 0, available: 1, projectedAvailable: 2 })
  })

  it("counts signed ordinary dispatch and partial receipt once, flags undocumented transit separately", async () => {
    const f = await siteProjectedSupplyFixture()
    await db.role.updateMany({ where: { organizationId: f.organizationId, code: "PURCHASE_FIXTURE" },
      data: { permissions: { push: ["inventory.levels.read", "inventory.stock.transfer", "inventory.transfer.approve"] } } })
    const q = { ...f.query, locationId: f.alternateId }
    const read = () => readSiteProjectedSupply(q, f.planner)
    const expected = new Date(Date.now() + 7 * 86_400_000)
    await approvedOrder({ ...f, locationId: f.alternateId }, 0, 0)
    let t = (await createStockTransfer({ organizationId: f.organizationId, createdById: f.buyer.actorId, requestedDate: expected,
      fromLocationId: f.locationId, toLocationId: f.alternateId, lines: [{ itemId: f.itemId, requestedQuantity: 2 }] })).transfer
    for (const [op, actor] of [["SUBMIT", f.buyer], ["APPROVE", f.reviewer], ["DISPATCH", f.buyer]] as const)
      t = (await transitionStockTransfer(command(t, op, actor.actorId))).transfer
    expect((await read()).summary).toMatchObject({ transferInTransit: 2, transferUncertain: 0, purchaseDue: 10, projectedAvailable: 12 })
    await transitionStockTransfer({ ...command(t, "RECEIVE", f.reviewer.actorId), lines: [{ lineId: t.lines[0].id, quantity: 1 }] })
    const after = await read()
    expect(after.summary).toMatchObject({ available: 1, transferInTransit: 1, purchaseDue: 10, projectedAvailable: 12 })
    expect(after.rows).toContainEqual(expect.objectContaining({ reason: "TRANSFER_IN_TRANSIT", dueDate: expected.toISOString().slice(0, 10), href: "/dashboard/inventory/transfers/" + t.id }))
    await db.inventoryLevel.update({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.alternateId } }, data: { quantityInTransit: { increment: 2 } } })
    const anomaly = await read()
    expect(anomaly.summary).toMatchObject({ transferInTransit: 1, transferUncertain: 2, purchaseDue: 10, projectedAvailable: 12 })
    expect(anomaly.rows).toContainEqual(expect.objectContaining({ reason: "UNEXPLAINED_TRANSIT", quantity: 2, contributes: false, href: null }))
  })
})
