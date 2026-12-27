import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving, previewPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import type { PurchaseReceivingDraft } from "@/services/purchase-order/purchase-receiving-contracts"
import { loadInvoicePreparationSources } from "@/services/purchasing/invoice-preparation.service"
import { createStockTransfer, postStockTransfer } from "../inventory-transfer.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { listStockTransferRecords } from "../inventory-read.service"
import { approvedOrder, fixture } from "./purchase-commercial-basis.fixture"
import { assertTransferCustodyPostgresFixture } from "./transfer-custody-postgres.fixture"

jest.setTimeout(120000)
const describePostgres = process.env.RUN_TRANSFER_CUSTODY_POSTGRES_TESTS === "1" ? describe : describe.skip
type Transfer = Awaited<ReturnType<typeof createStockTransfer>>["transfer"]
type PolicyFlag = "trackSerialNumbers" | "trackBatches" | "trackExpiry"

async function stockFixture(tracking: Partial<Record<PolicyFlag, boolean>> = {}) {
  const f = await fixture()
  await db.role.updateMany({ where: { organizationId: f.organizationId }, data: {
    permissions: { push: ["inventory.stock.transfer", "inventory.levels.read", "inventory.transfer.approve"] },
  } })
  if (Object.keys(tracking).length) await db.item.update({ where: { id: f.itemId }, data: tracking })
  const order = await approvedOrder(f, 0, 0)
  const draft = { kind: "receive" as const, orderId: order.id, locationId: f.locationId,
    inspectionOutcome: "PASSED" as const, items: [{ lineId: order.lines[0].id, receivedQuantity: 2,
      ...(tracking.trackSerialNumbers ? { serialNumbers: ["S1", "S2"] } : {}),
      ...(tracking.trackBatches ? { batchNumber: "LOT" } : {}),
      ...(tracking.trackExpiry ? { expiryDate: new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10) } : {}),
    }] }
  const preview = await previewPurchaseReceiving(draft, f.reviewer)
  await confirmPurchaseReceiving({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.reviewer)
  const destination = await db.location.create({ data: { organizationId: f.organizationId, name: "Transfer destination", code: randomUUID(), type: "STORE" } })
  const create = async (items = [{ itemId: f.itemId, requestedQuantity: 2 }]) => (await createStockTransfer({
    organizationId: f.organizationId, createdById: f.buyer.actorId, fromLocationId: f.locationId, toLocationId: destination.id, lines: items,
  })).transfer
  const approve = async (transfer: Transfer) => {
    const submitted = await transitionStockTransfer(command(transfer, "SUBMIT", f.buyer.actorId))
    return (await transitionStockTransfer(command(submitted.transfer, "APPROVE", f.reviewer.actorId))).transfer
  }
  const direct = (transfer: Transfer) => ({ transferId: transfer.id, approvedById: f.reviewer.actorId, organizationId: f.organizationId, idempotencyKey: randomUUID() })
  const level = (locationId: string) => db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId } } })
  return { ...f, destinationId: destination.id, create, approve, direct, level }
}

function command(transfer: Transfer, operation: "SUBMIT" | "APPROVE" | "DISPATCH" | "RECEIVE", actorId: string, quantity = 1) {
  return { organizationId: transfer.organizationId, transferId: transfer.id, actorId, operation,
    requestId: randomUUID(), expectedUpdatedAt: transfer.updatedAt.toISOString(),
    ...(operation === "DISPATCH" ? { locationId: transfer.fromLocationId } : {}),
    ...(operation === "RECEIVE" ? { locationId: transfer.toLocationId, lines: [{ lineId: transfer.lines[0].id, quantity }] } : {}),
  }
}

async function snapshot(transfer: Transfer) {
  const organizationId = transfer.organizationId
  return Promise.all([
    db.stockTransfer.findUniqueOrThrow({ where: { id: transfer.id }, include: { lines: { orderBy: { id: "asc" } } } }),
    db.inventoryLevel.findMany({ where: { itemId: { in: transfer.lines.map(line => line.itemId) } }, orderBy: { id: "asc" } }),
    db.serialNumber.findMany({ where: { organizationId }, orderBy: { id: "asc" } }),
    db.inventoryTransaction.count({ where: { organizationId } }),
    db.businessEvent.count({ where: { organizationId } }),
    db.businessEventOutbox.count({ where: { organizationId } }),
    db.journalEntry.count({ where: { organizationId } }),
    db.auditLog.count({ where: { organizationId, entityId: transfer.id } }),
  ])
}

describePostgres("intersite custody containment on isolated PostgreSQL", () => {
  beforeAll(assertTransferCustodyPostgresFixture)
  afterAll(async () => { await db.$disconnect() })

  it("keeps both received serials, quantities, carrying value and all posting evidence at their original position through both writers", async () => {
    const f = await stockFixture({ trackBatches: true, trackExpiry: true, trackSerialNumbers: true })
    const lifecycle = await f.approve(await f.create())
    const direct = await f.create()
    const before = await snapshot(lifecycle)
    const draftBefore = await snapshot(direct)
    await expect(transitionStockTransfer(command(lifecycle, "DISPATCH", f.buyer.actorId))).rejects.toThrow("custody evidence")
    await expect(postStockTransfer(f.direct(direct))).rejects.toThrow("custody evidence")
    expect(await snapshot(lifecycle)).toEqual(before)
    expect(await snapshot(direct)).toEqual(draftBefore)
    expect((await f.level(f.locationId)).quantityOnHand.toNumber()).toBe(2)
    expect((await f.level(f.locationId)).totalValue.toNumber()).toBe(200)
    expect(await db.serialNumber.count({ where: { organizationId: f.organizationId, locationId: f.locationId } })).toBe(2)
  })

  it.each<PolicyFlag>(["trackSerialNumbers", "trackBatches", "trackExpiry"])("rechecks %s changed after draft/approval before any mixed-line posting", async flag => {
    const f = await stockFixture()
    const other = await db.item.create({ data: { organizationId: f.organizationId, sku: randomUUID(), slug: randomUUID(), nameEn: "Ordinary stock", imageUrls: [], trackInventory: true, costPrice: 100, sellingPrice: 150 } })
    await db.inventoryLevel.create({ data: { itemId: other.id, locationId: f.locationId, quantityOnHand: 1, quantityAvailable: 1, totalValue: 100, averageCost: 100 } })
    const items = [{ itemId: other.id, requestedQuantity: 1 }, { itemId: f.itemId, requestedQuantity: 2 }]
    const lifecycle = await f.approve(await f.create(items))
    const direct = await f.create(items)
    await db.item.update({ where: { id: f.itemId }, data: { [flag]: true } })
    const before = await snapshot(lifecycle)
    const draftBefore = await snapshot(direct)
    await expect(transitionStockTransfer(command(lifecycle, "DISPATCH", f.buyer.actorId))).rejects.toThrow("custody evidence")
    await expect(postStockTransfer(f.direct(direct))).rejects.toThrow("custody evidence")
    expect(await snapshot(lifecycle)).toEqual(before)
    expect(await snapshot(direct)).toEqual(draftBefore)
  })

  it("excludes held and rejected serials from transfer capacity and billable sources after a mixed delivery", async () => {
    const f = await stockFixture({ trackSerialNumbers: true })
    const order = await approvedOrder(f, 0, 0)
    const lineId = order.lines[0].id
    const draft: Extract<PurchaseReceivingDraft, { kind: "receiveMixed" }> = {
      kind: "receiveMixed", orderId: order.id, locationId: f.locationId, supplierDeliveryReference: randomUUID(),
      allocations: [
        { lineId, disposition: "ACCEPT", receivedQuantity: 1, serialNumbers: ["A-1"] },
        { lineId, disposition: "HOLD", receivedQuantity: 1, serialNumbers: ["H-1"], reason: "Inspection pending for this unit." },
        { lineId, disposition: "REJECT", receivedQuantity: 1, serialNumbers: ["R-1"], reason: "Unit damaged during shipment." },
      ],
    }
    const preview = await previewPurchaseReceiving(draft, f.reviewer)
    const result = await confirmPurchaseReceiving({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.reviewer)
    if (result.kind !== "receiveMixed") throw new Error("Expected three dispositions for this delivery")
    const accepted = result.components.find(part => part.disposition === "RECEIVED")!
    const receivedLines = await db.goodsReceiptLine.findMany({ where: { purchaseOrderLineId: lineId } })
    const sources = await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)
    const offered = sources.receipts.filter(row => receivedLines.some(line => line.id === row.id))
    expect(offered.map(row => [row.id, row.available])).toEqual([
      [receivedLines.find(line => line.goodsReceiptId === accepted.goodsReceiptId)!.id, "1"],
    ])
    const level = await f.level(f.locationId)
    expect([level.quantityAvailable.toNumber(), level.totalValue.toNumber()]).toEqual([3, 300])
    expect(await db.serialNumber.count({ where: { organizationId: f.organizationId, serialNumber: { in: ["H-1", "R-1"] } } })).toBe(0)
    await expect(f.create([{ itemId: f.itemId, requestedQuantity: 5 }])).rejects.toThrow(/insufficient/i)
    const approved = await f.approve(await f.create([{ itemId: f.itemId, requestedQuantity: 3 }]))
    const before = await snapshot(approved)
    await expect(transitionStockTransfer(command(approved, "DISPATCH", f.buyer.actorId))).rejects.toThrow("custody evidence")
    expect(await snapshot(approved)).toEqual(before)
  })

  it("receives ordinary stock in parts with exact value, replays a committed receipt and blocks unsafe remaining reception", async () => {
    const f = await stockFixture()
    const approved = await f.approve(await f.create())
    const dispatch = command(approved, "DISPATCH", f.buyer.actorId)
    const { transfer: shipped } = await transitionStockTransfer(dispatch)
    const receive = command(shipped, "RECEIVE", f.reviewer.actorId)
    const { transfer: partial } = await transitionStockTransfer(receive)
    expect(partial.status).toBe("PARTIALLY_RECEIVED")
    expect((await f.level(f.destinationId)).totalValue.toNumber()).toBe(100)
    await db.item.update({ where: { id: f.itemId }, data: { trackBatches: true } })
    const before = await snapshot(partial)
    expect((await transitionStockTransfer(receive)).replayed).toBe(true)
    const finish = command(partial, "RECEIVE", f.reviewer.actorId)
    await expect(transitionStockTransfer(finish)).rejects.toThrow("custody evidence")
    await expect(transitionStockTransfer({ ...receive, notes: "changed payload" })).rejects.toThrow("different")
    expect(await snapshot(partial)).toEqual(before)
    await db.item.update({ where: { id: f.itemId }, data: { trackBatches: false } })
    const concurrent = await Promise.all([transitionStockTransfer(finish), transitionStockTransfer(finish)])
    expect(concurrent.map(x => x.replayed).sort()).toEqual([false, true])
    expect(concurrent[0].transfer.status).toBe("COMPLETED")
    expect((await f.level(f.locationId)).quantityOnHand.toNumber()).toBe(0)
    const dest = await f.level(f.destinationId)
    expect([dest.quantityOnHand.toNumber(), dest.totalValue.toNumber(), dest.quantityInTransit.toNumber()]).toEqual([2, 200, 0])
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, referenceId: approved.id } })).toBe(3)
  })


  it.each<PolicyFlag>(["trackSerialNumbers", "trackBatches", "trackExpiry"])("protects source custody recorded under %s after the live flag is disabled", async flag => {
    const f = await stockFixture({ [flag]: true })
    const transfer = await f.approve(await f.create())
    const direct = await f.create()
    await db.item.update({ where: { id: f.itemId }, data: { [flag]: false } })
    const before = await snapshot(transfer)
    await expect(transitionStockTransfer(command(transfer, "DISPATCH", f.buyer.actorId))).rejects.toThrow("custody evidence")
    await expect(postStockTransfer(f.direct(direct))).rejects.toThrow("custody evidence")
    expect(await snapshot(transfer)).toEqual(before)
  })

  it("requires supervised receipt of a historically traced dispatch even if no current flag or source serial remains", async () => {
    const f = await stockFixture()
    const transfer = await f.approve(await f.create())
    const { transfer: shipped } = await transitionStockTransfer(command(transfer, "DISPATCH", f.buyer.actorId))
    // Simulate an imported, older dispatch whose stock movement retained a lot.
    await db.inventoryTransaction.updateMany({ where: { organizationId: f.organizationId, referenceId: shipped.id, type: "TRANSFER_OUT" }, data: { batchNumber: "LEGACY-OUT" } })
    const before = await snapshot(shipped)
    await expect(transitionStockTransfer(command(shipped, "RECEIVE", f.reviewer.actorId))).rejects.toThrow("custody evidence")
    expect(await snapshot(shipped)).toEqual(before)
    expect((await f.level(f.destinationId)).quantityInTransit.toNumber()).toBe(2)
  })

  it("orders a concurrent newly-enabled tracking policy before the stale dispatcher", async () => {
    const f = await stockFixture()
    const transfer = await f.approve(await f.create())
    const before = await snapshot(transfer)
    let submit!: Promise<string>
    await db.$transaction(async tx => {
      const [writer] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      await tx.item.update({ where: { id: f.itemId }, data: { trackSerialNumbers: true } })
      submit = transitionStockTransfer(command(transfer, "DISPATCH", f.buyer.actorId)).then(() => "posted", error => error.message)
      // Observe PostgreSQL's lock dependency, then commit the policy edit.
      let blocked = false
      for (let attempt = 0; attempt < 200 && !blocked; attempt++) {
        const [wait] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity a
            WHERE a.datname = current_database() AND ${writer.pid}::int = ANY(pg_blocking_pids(a.pid))) AS waiting
        `
        blocked = wait.waiting
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(blocked).toBe(true)
    }, { timeout: 15000 })
    expect(await submit).toContain("custody evidence")
    expect(await snapshot(transfer)).toEqual(before)
  })


  it("rolls back the actual receipt event, quantity and valuation if the movement write fails after execution", async () => {
    const f = await stockFixture()
    const transfer = await f.approve(await f.create())
    const { transfer: shipped } = await transitionStockTransfer(command(transfer, "DISPATCH", f.buyer.actorId))
    const receive = command(shipped, "RECEIVE", f.reviewer.actorId)
    const before = await snapshot(shipped)
    const failing = db.$extends({ query: { inventoryTransaction: { async create({ args, query }) {
      const movement = await query(args)
      if (movement.referenceId === transfer.id && movement.type === "TRANSFER_IN") throw new Error("Injected failure after real movement")
      return movement
    } } } })
    await expect(transitionStockTransfer(receive, failing as unknown as typeof db)).rejects.toThrow("Injected failure")
    expect(await snapshot(shipped)).toEqual(before)
    expect((await transitionStockTransfer(receive)).transfer.status).toBe("PARTIALLY_RECEIVED")
  })

  it("denies foreign-tenant, wrong-site and revoked actors with zero new stock or evidence", async () => {
    const f = await stockFixture()
    const submitted = (await transitionStockTransfer(command(await f.create(), "SUBMIT", f.buyer.actorId))).transfer
    const beforeSelfApproval = await snapshot(submitted)
    await expect(transitionStockTransfer(command(submitted, "APPROVE", f.buyer.actorId))).rejects.toThrow(/another authorized user/i)
    expect(await snapshot(submitted)).toEqual(beforeSelfApproval)
    const directDraft = await f.create()
    const beforeDirectApproval = await snapshot(directDraft)
    await expect(postStockTransfer({ ...f.direct(directDraft), approvedById: f.buyer.actorId })).rejects.toThrow(/separate approver/i)
    await db.role.updateMany({ where: { organizationId: f.organizationId }, data: { permissions: ["inventory.levels.read", "inventory.stock.transfer"] } })
    await expect(transitionStockTransfer(command(submitted, "APPROVE", f.reviewer.actorId))).rejects.toThrow(/approval permission/i)
    await expect(postStockTransfer(f.direct(directDraft))).rejects.toThrow(/approval permission/i)
    expect(await snapshot(directDraft)).toEqual(beforeDirectApproval)
    // Existing deployments may retain the legacy approval grant.
    await db.role.updateMany({ where: { organizationId: f.organizationId }, data: { permissions: { push: "APPROVE_STOCK_TRANSFERS" } } })
    const transfer = (await transitionStockTransfer(command(submitted, "APPROVE", f.reviewer.actorId))).transfer
    const draft = await f.create()
    const direct = f.direct(draft)
    const dispatch = command(transfer, "DISPATCH", f.buyer.actorId)
    const before = await snapshot(transfer)
    const beforeDirect = await snapshot(draft)
    const foreign = await fixture()
    await expect(transitionStockTransfer({ ...dispatch, organizationId: foreign.organizationId, actorId: foreign.buyer.actorId })).rejects.toThrow()
    await expect(postStockTransfer({ ...direct, organizationId: foreign.organizationId, approvedById: foreign.reviewer.actorId })).rejects.toThrow()
    await db.role.updateMany({ where: { organizationId: f.organizationId }, data: { code: "branch_manager" } })
    await db.location.update({ where: { id: f.destinationId }, data: { managerId: f.buyer.actorId } })
    const site = { isActive: true as const, deletedAt: null, managerId: f.buyer.actorId }
    expect((await listStockTransferRecords(f.organizationId, site)).map(row => row.id)).toContain(transfer.id)
    expect(await listStockTransferRecords(f.organizationId, { ...site, managerId: f.reviewer.actorId })).toEqual([])
    await expect(transitionStockTransfer(dispatch)).rejects.toThrow(/site/i)
    await expect(postStockTransfer(direct)).rejects.toThrow(/site/i)
    await db.location.update({ where: { id: f.locationId }, data: { managerId: f.reviewer.actorId } })
    // The compatibility writer would also confirm the receiving site in this single call.
    await expect(postStockTransfer(direct)).rejects.toThrow(/site/i)
    await db.location.update({ where: { id: f.locationId }, data: { managerId: f.buyer.actorId } })
    await db.role.updateMany({ where: { organizationId: f.organizationId }, data: { permissions: ["inventory.levels.read"] } })
    await expect(transitionStockTransfer(dispatch)).rejects.toThrow()
    await expect(postStockTransfer(direct)).rejects.toThrow()
    expect(await snapshot(transfer)).toEqual(before)
    expect(await snapshot(draft)).toEqual(beforeDirect)
  })

  it("preserves both transfers and all stock evidence in a closed accounting period", async () => {
    const f = await stockFixture()
    const approved = await f.approve(await f.create())
    const draft = await f.create()
    await db.$transaction(async tx => {
      const period = await tx.accountingPeriod.findFirstOrThrow({ where: { organizationId: f.organizationId } })
      const now = new Date()
      const receipt = await tx.periodControlEvent.create({ data: {
        organizationId: f.organizationId, periodId: period.id, version: period.controlVersion + 1,
        operation: "CLOSE", fromStatus: "OPEN", toStatus: "CLOSED", actorId: f.reviewer.actorId,
        reason: "Closed-period fixture for a stock transfer", idempotencyKey: randomUUID(),
        sourceRevision: String(period.controlVersion), approval: { syntheticFixture: true }, createdAt: now,
      } })
      await tx.accountingPeriod.update({ where: { id: period.id }, data: {
        status: "CLOSED", closedAt: now, lockedAt: now, closedById: f.reviewer.actorId,
        controlVersion: receipt.version, lastControlEventId: receipt.id,
      } })
    })
    const beforeApproved = await snapshot(approved)
    const beforeDraft = await snapshot(draft)
    await expect(transitionStockTransfer(command(approved, "DISPATCH", f.buyer.actorId))).rejects.toThrow(/period/i)
    await expect(postStockTransfer(f.direct(draft))).rejects.toThrow(/period/i)
    expect(await snapshot(approved)).toEqual(beforeApproved)
    expect(await snapshot(draft)).toEqual(beforeDraft)
  })

  it("posts ordinary stock via the one-step writer once across a concurrent retry and a subsequent policy change", async () => {
    const f = await stockFixture()
    const draft = await f.create()
    const post = { ...f.direct(draft), documentHash: "fixture-commercial-evidence" }
    const results = await Promise.all([postStockTransfer(post), postStockTransfer(post)])
    expect(results.map(result => result.replayed).sort()).toEqual([false, true])
    expect((await f.level(f.destinationId)).totalValue.toNumber()).toBe(200)
    await db.item.update({ where: { id: f.itemId }, data: { trackExpiry: true } })
    const before = await snapshot(draft)
    expect((await postStockTransfer(post)).replayed).toBe(true)
    await expect(postStockTransfer({ ...post, documentHash: "different" })).rejects.toThrow("different")
    expect(await snapshot(draft)).toEqual(before)
    // Historical incomplete evidence must never turn a retry into a successful posting.
    await db.businessEvent.update({ where: { id: results[0].eventId }, data: { status: "FAILED" } })
    const incomplete = await snapshot(draft)
    await expect(postStockTransfer(post)).rejects.toThrow("incomplete")
    expect(await snapshot(draft)).toEqual(incomplete)
  })
})
