import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { db } from "@/prisma/db"
import { approvePurchaseOrder, createPurchaseOrderInTx, executePurchaseOrderLifecycle, getPurchaseOrderApprovalPreview, getPurchaseOrderDraftForActor,
  getPurchaseOrderLifecyclePreview, updatePurchaseOrder } from "@/services/purchase-order/purchase-order.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { createStockTransfer, postStockTransfer } from "../inventory-transfer.service"
import { firmSiteShortage, firmSiteShortageGroup, getSiteShortageFirming } from "../site-shortage-firming.service"
import { readBranchReplenishment } from "../branch-replenishment.service"
import { siteShortageFirmingFixture } from "./site-shortage-firming.fixture"

type Fixture = Awaited<ReturnType<typeof siteShortageFirmingFixture>>
async function commands(f: Fixture) {
  const view = await getSiteShortageFirming(f.query, f.planner)
  const base = { ...f.query, expectedRevision: view.review.revision, previousDecisionId: view.previousDecisionId,
    quantity: "4", expectedDate: new Date(Date.now() + 172_800_000).toISOString().slice(0,10) }
  return { view,
    po: { ...base, requestId: randomUUID(), kind: "PURCHASE_ORDER" as const, supplierId: f.supplierId,
      unitPrice: "101.25", taxRate: "19.250", expectedCurrency: view.currency },
    move: { ...base, requestId: randomUUID(), kind: "TRANSFER" as const, fromLocationId: f.alternateId },
  }
}
async function counts(f: Fixture) {
  return {
    orders: await db.purchaseOrder.count({ where: { organizationId: f.organizationId } }),
    transfers: await db.stockTransfer.count({ where: { organizationId: f.organizationId } }),
    decisions: Number((await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM site_shortage_decisions WHERE "organizationId"=${f.organizationId}`)[0].n),
    journal: await db.journalEntry.count({ where: { organizationId: f.organizationId } }),
    levels: (await db.inventoryLevel.findMany({ where: { itemId: f.itemId }, orderBy: { locationId: "asc" } })).map(row => [
      row.locationId, row.quantityOnHand.toString(), row.quantityAvailable.toString(), row.quantityInTransit.toString(), row.totalValue.toString(),
    ]),
  }
}
const describeDatabase = process.env.RUN_SITE_SHORTAGE_FIRMING_POSTGRES === "1" ? describe : describe.skip
const testGroups = process.env.RUN_SITE_SHORTAGE_GROUP_POSTGRES === "1"
const itGroup = testGroups ? it : it.skip

async function groupFixture() {
  const f = await siteShortageFirmingFixture()
  process.env.BRANCH_REPLENISHMENT_PILOT_ORGANIZATION_ID = f.organizationId
  process.env.BRANCH_REPLENISHMENT_PILOT_LOCATION_ID = f.locationId
  const unit = await db.unit.create({ data: { organizationId: f.organizationId, symbol: "ea", nameEn: "Each" } })
  const lines = await Promise.all(["A", "B"].map(async code => {
    const sku = `GROUP-${code}-${randomUUID()}`
    const item = await db.item.create({ data: { organizationId: f.organizationId, slug: sku, sku, nameEn: sku,
      imageUrls: [], trackInventory: true, reorderLevel: 10, sellingPrice: 150, costPrice: 100, unitId: unit.id } })
    await db.inventoryLevel.create({ data: { itemId: item.id, locationId: f.locationId, quantityOnHand: 5, quantityAvailable: 5 } })
    await db.itemSupplier.create({ data: { itemId: item.id, supplierId: f.supplierId, minOrderQuantity: 1, leadTimeDays: 1,
      unitCost: 100, lastPurchaseDate: new Date() } })
    const view = await getSiteShortageFirming({ ...f.query, itemId: item.id }, f.planner)
    expect(view.review).toMatchObject({ state: "SHORTFALL", shortfall: 5 })
    return { itemId: item.id, expectedRevision: view.review.revision, previousDecisionId: view.previousDecisionId,
      quantity: "4", unitPrice: "101.25", taxRate: "19.250" }
  }))
  const expectedDate = new Date(Date.now() + 172_800_000).toISOString().slice(0, 10)
  const cmd = { organizationId: f.organizationId, locationId: f.locationId, requestId: randomUUID(), kind: "PURCHASE_ORDER" as const,
    supplierId: f.supplierId, expectedCurrency: "XAF", expectedDate, planningCutoff: expectedDate, lines }
  return { f, cmd }
}

describeDatabase("site shortage firming with real PostgreSQL", () => {
  jest.setTimeout(150_000)
  beforeAll(async () => {
    const database = process.env.SITE_SHORTAGE_FIRMING_TEST_DATABASE, url = new URL(process.env.DATABASE_URL!)
    expect(process.env.NODE_ENV).toBe("test")
    expect(database).toMatch(/^stoquify_shortage_firm_test_[a-f0-9]{8}$/)
    expect([url.hostname, url.port, url.pathname, url.searchParams.get("schema") ?? "public"]).toEqual([
      "127.0.0.1", process.env.SITE_SHORTAGE_FIRMING_TEST_PORT, "/" + database, "public",
    ])
    expect(await db.$queryRaw`SELECT current_database() AS database, inet_server_port() AS port, current_schema() AS schema`).toEqual([
      { database, port: Number(url.port), schema: "public" },
    ])
    const migrations = ["20261121100000_site_shortage_firming", "20261121100500_guard_amended_shortage_drafts"]
    if (testGroups) migrations.push("20261128120000_grouped_site_shortage_drafts")
    for (const migration of migrations) {
      const sql = await readFile(path.join(process.cwd(), "prisma", "migrations", migration, "migration.sql"))
      const checksum = createHash("sha256").update(sql).digest("hex")
      expect(await db.$queryRaw`SELECT checksum FROM _prisma_migrations WHERE migration_name=${migration}
        AND finished_at IS NOT NULL AND rolled_back_at IS NULL`).toEqual([{ checksum }])
    }
    expect(await db.$queryRaw`SELECT tgname AS name FROM pg_trigger WHERE tgrelid='site_shortage_decisions'::regclass
      AND NOT tgisinternal AND tgenabled='O' ORDER BY tgname`).toEqual([
      { name: "site_shortage_amended_document_guard" }, { name: "site_shortage_decision_guard" },
      ...(testGroups ? [{ name: "site_shortage_native_document_claim" }] : []),
    ])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(() => db.$disconnect())

  itGroup("accounts for 100 branch products against an independently seeded stock and supply mix", async () => {
    const f = await siteShortageFirmingFixture()
    const role = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "administrator" } })
    await db.role.update({ where: { id: role.id }, data: { permissions: [...role.permissions, "purchases.suppliers.read"] } })
    const unit = await db.unit.create({ data: { organizationId: f.organizationId, symbol: "ea", nameEn: "Each" } })
    const otherSupplier = await db.supplier.create({ data: { organizationId: f.organizationId, name: "Another synthetic supplier", code: randomUUID() } })
    const fixtureRows = Array.from({ length: 100 }, (_, index): { id: string; index: number } => ({ id: randomUUID(), index }))
    await db.item.createMany({ data: fixtureRows.map(({ id, index }) => ({ id, organizationId: f.organizationId,
      slug: id, sku: id, nameEn: `Branch fixture ${index}`, trackInventory: true, reorderLevel: 10, imageUrls: [],
      unitId: unit.id, costPrice: 100, sellingPrice: 150 })) })
    await db.inventoryLevel.createMany({ data: fixtureRows.map(({ id, index }) => ({ itemId: id, locationId: f.locationId,
      quantityOnHand: index < 60 ? 12 : 5, quantityAvailable: index < 60 ? 12 : 5 })) })
    await db.inventoryLevel.createMany({ data: fixtureRows.slice(95).map(({ id }) => ({ itemId: id, locationId: f.alternateId,
      quantityOnHand: 20, quantityAvailable: 20 })) })
    await db.itemSupplier.createMany({ data: fixtureRows.slice(80, 95).map(({ id, index }) => ({ itemId: id,
      supplierId: index < 88 ? f.supplierId : otherSupplier.id, unitCost: 100, leadTimeDays: 1, lastPurchaseDate: new Date() })) })
    const cutoff = new Date(Date.now() + 172_800_000).toISOString().slice(0, 10)
    const order = await db.$transaction(tx => createPurchaseOrderInTx(tx, { organizationId: f.organizationId, createdById: f.buyer.actorId,
      date: new Date().toISOString().slice(0, 10), expectedDeliveryDate: cutoff, shippingCost: 0, locationId: f.locationId,
      supplierId: f.supplierId, orderLines: fixtureRows.slice(60, 80).map(row => ({ itemId: row.id, quantity: 10, unitPrice: 100, taxRate: 0, discount: 0 })) }))
    const submit = await getPurchaseOrderLifecyclePreview(order.id, f.buyer, "submit")
    await executePurchaseOrderLifecycle(order.id, f.buyer, { kind: "submit", expectedRevision: submit.revision, idempotencyKey: randomUUID() })
    const approve = await getPurchaseOrderApprovalPreview(order.id, f.reviewer)
    await approvePurchaseOrder(order.id, f.organizationId, f.reviewer.actorId,
      { ...f.reviewer, expectedRevision: approve.revision, idempotencyKey: randomUUID() })
    const before = await counts(f)
    const review = await readBranchReplenishment({ locationId: f.locationId, itemIds: fixtureRows.map(row => row.id), cutoff }, f.planner)
    expect(review.rows).toHaveLength(100)
    expect(review.counts).toMatchObject({ COVERED: 80, SHORTFALL: 20 })
    expect(review.groups.map(group => [group.kind, group.lines.length]).sort()).toEqual([
      ["PURCHASE_ORDER", 7], ["PURCHASE_ORDER", 8], ["TRANSFER", 5],
    ])
    const rows = new Map(review.rows.map(row => [row.id, row]))
    for (const { id, index } of fixtureRows) {
      const row = rows.get(id)
      expect(row?.review.state).toBe(index < 80 ? "COVERED" : "SHORTFALL")
      expect(row?.proposal?.kind ?? null).toBe(index < 80 ? null : index < 95 ? "PURCHASE_ORDER" : "TRANSFER")
    }
    expect(await counts(f)).toEqual(before)

    const trackedIds = fixtureRows.slice(0, 10).map(row => row.id)
    const unpricedIds = fixtureRows.slice(80, 95).map(row => row.id)
    await db.item.updateMany({ where: { id: { in: trackedIds }, organizationId: f.organizationId }, data: { trackBatches: true } })
    await db.inventoryLevel.updateMany({ where: { locationId: f.locationId, itemId: { in: trackedIds } }, data: { quantityOnHand: 5, quantityAvailable: 5 } })
    await db.itemSupplier.updateMany({ where: { itemId: { in: unpricedIds } }, data: { unitCost: null } })
    const exceptions = await readBranchReplenishment({ locationId: f.locationId, itemIds: fixtureRows.map(row => row.id), cutoff }, f.planner)
    expect(exceptions.rows).toHaveLength(100)
    expect(exceptions.rows.filter(row => row.exceptions.length > 0)).toHaveLength(25)
    for (const row of exceptions.rows) {
      if (trackedIds.includes(row.id)) expect(row).toMatchObject({ exceptions: ["TRACKED_STOCK"], proposal: null })
      if (unpricedIds.includes(row.id)) expect(row).toMatchObject({ exceptions: ["SUPPLIER_TERMS"], proposal: null })
    }
    expect(await counts(f)).toEqual(before)
  })

  itGroup("retains exact links for one grouped native draft and replays the reviewed request after the feature is paused", async () => {
    const { f, cmd } = await groupFixture()
    const before = await counts(f)
    const [first, retry] = await Promise.all([firmSiteShortageGroup(cmd, f.planner),
      firmSiteShortageGroup({ ...cmd, lines: [...cmd.lines].reverse() }, f.planner)])
    expect([first.replayed, retry.replayed].sort()).toEqual([false, true])
    expect(retry).toEqual({ ...first, replayed: retry.replayed })
    const native = await db.purchaseOrder.findUniqueOrThrow({ where: { id: first.documentId }, include: { lines: true } })
    expect(native).toMatchObject({ status: "DRAFT", supplierId: f.supplierId, locationId: f.locationId, createdById: f.planner.actorId })
    expect(first.lines).toHaveLength(2)
    for (const line of native.lines) {
      expect(first.lines).toContainEqual(expect.objectContaining({ itemId: line.itemId, nativeLineId: line.id }))
      expect([line.orderedQuantity.toString(), line.unitCost.toString(), line.taxRate.toString()]).toEqual(["4", "101.25", "19.25"])
    }
    expect(await counts(f)).toEqual({ ...before, orders: before.orders + 1, decisions: 2 })
    const priorFlag = process.env.BRANCH_REPLENISHMENT_GROUP_WRITES_ENABLED
    process.env.BRANCH_REPLENISHMENT_GROUP_WRITES_ENABLED = "false"
    try {
      expect(await firmSiteShortageGroup(cmd, f.planner)).toEqual({ ...first, replayed: true })
      await expect(firmSiteShortageGroup({ ...cmd, lines: cmd.lines.map(line => ({ ...line, unitPrice: "102" })) }, f.planner)).rejects.toThrow()
      await expect(firmSiteShortageGroup({ ...cmd, requestId: randomUUID() }, f.planner)).rejects.toThrow(/paused/i)
    } finally { process.env.BRANCH_REPLENISHMENT_GROUP_WRITES_ENABLED = priorFlag }
    await db.purchaseOrderLine.update({ where: { id: first.lines[0].nativeLineId }, data: { unitCost: 105 } })
    expect((await getSiteShortageFirming({ ...f.query, itemId: first.lines[0].itemId }, f.planner)).active).toMatchObject({ state: "CHANGED" })
  })

  itGroup("rejects a stale member atomically and prevents grouped and legacy requests from claiming the same destination", async () => {
    const { f, cmd } = await groupFixture()
    const before = await counts(f)
    const [first, second] = cmd.lines
    await expect(firmSiteShortageGroup({ ...cmd, lines: [first, { ...second, expectedRevision: "0".repeat(64) }] }, f.planner)).rejects.toThrow(/changed/i)
    expect(await counts(f)).toEqual(before)
    const { lines: _lines, planningCutoff: _cutoff, ...shared } = cmd
    const single = { ...shared, ...first, requestId: randomUUID() }
    const results = await Promise.allSettled([firmSiteShortageGroup(cmd, f.planner), firmSiteShortage(single, f.secondPlanner)])
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"])
    const after = await counts(f)
    expect(after).toMatchObject({ orders: before.orders + 1, transfers: before.transfers, journal: before.journal, levels: before.levels })
    expect(after.decisions).toBe(results[0].status === "fulfilled" ? 2 : 1)
  })

  itGroup("independently approves a grouped transfer and rechecks donor capacity before approval and dispatch", async () => {
    const { f, cmd } = await groupFixture()
    const role = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "administrator" } })
    await db.role.update({ where: { id: role.id }, data: { permissions: [...role.permissions, "inventory.transfer.approve"] } })
    const donorKey = { itemId: cmd.lines[0].itemId, locationId: f.alternateId }
    await db.inventoryLevel.createMany({ data: cmd.lines.map(({ itemId }) => ({ itemId, locationId: f.alternateId,
      quantityOnHand: 16, quantityAvailable: 16, totalValue: 1600, averageCost: 100 })) })
    const tuneDonor = (available: number) => db.inventoryLevel.update({ where: { itemId_locationId: donorKey },
      data: { quantityAvailable: available, quantityReserved: 16 - available } })
    const grouped = await firmSiteShortageGroup({ organizationId: cmd.organizationId, locationId: cmd.locationId,
      requestId: cmd.requestId, kind: "TRANSFER", expectedDate: cmd.expectedDate, planningCutoff: cmd.planningCutoff,
      fromLocationId: f.alternateId, lines: cmd.lines.map(({ unitPrice: _price, taxRate: _tax, ...line }) => line) }, f.planner)
    const native = await db.stockTransfer.findUniqueOrThrow({ where: { id: grouped.documentId }, include: { lines: true } })
    expect(native).toMatchObject({ status: "DRAFT", fromLocationId: f.alternateId, toLocationId: f.locationId })
    expect(native.lines).toHaveLength(2)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, referenceId: native.id } })).toBe(0)
    const claim = { organizationId: f.organizationId, transferId: native.id }
    const submitted = await transitionStockTransfer({ ...claim, actorId: f.planner.actorId,
      operation: "SUBMIT", requestId: randomUUID(), expectedUpdatedAt: native.updatedAt.toISOString() })
    const approve = { ...claim, actorId: f.secondPlanner.actorId, operation: "APPROVE" as const,
      requestId: randomUUID(), expectedUpdatedAt: submitted.transfer.updatedAt.toISOString() }
    await expect(transitionStockTransfer({ ...approve, actorId: f.planner.actorId })).rejects.toThrow(/another authorized user/i)
    await tuneDonor(12)
    await expect(transitionStockTransfer(approve)).rejects.toThrow(/donor|floor|headroom/i)
    await tuneDonor(16)
    const approved = await transitionStockTransfer(approve)
    await expect(postStockTransfer({ ...claim, approvedById: f.secondPlanner.actorId })).rejects.toThrow(/reviewed transfer workflow/i)
    const dispatch = { ...claim, actorId: f.secondPlanner.actorId, operation: "DISPATCH" as const,
      requestId: randomUUID(), expectedUpdatedAt: approved.transfer.updatedAt.toISOString(), locationId: f.alternateId }
    await tuneDonor(13)
    await expect(transitionStockTransfer(dispatch)).rejects.toThrow(/donor|floor|headroom/i)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, referenceId: native.id } })).toBe(0)
    await tuneDonor(16)
    const dispatched = await transitionStockTransfer(dispatch)
    expect(dispatched.transfer.status).toBe("IN_TRANSIT")
    const donor = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: donorKey } })
    expect(donor.quantityAvailable.toNumber()).toBe(12)
  })

  it("creates a priced native PO, recovers a lost reply while paused, and replaces a cancelled PO only after a new review", async () => {
    const f = await siteShortageFirmingFixture(), { view, po, move } = await commands(f)
    expect(view).toMatchObject({ canPurchase: true, canTransfer: true, currency: "XAF", active: null, review: { state: "SHORTFALL" } })
    expect(view.sources).toContainEqual(expect.objectContaining({ id: f.alternateId, available: 20 }))
    expect(view.suppliers).toContainEqual(expect.objectContaining({ id: f.supplierId }))
    const before = await counts(f), created = await firmSiteShortage(po, f.planner)
    const document = await db.purchaseOrder.findUniqueOrThrow({ where: { id: created.decision.documentId }, include: { lines: true } })
    expect(document).toMatchObject({ status: "DRAFT", createdById: f.planner.actorId, supplierId: f.supplierId, locationId: f.locationId })
    expect(document.lines).toHaveLength(1)
    const [line] = document.lines
    expect([line.itemId, line.orderedQuantity.toString(), line.unitCost.toString(), line.taxRate.toString()]).toEqual([f.itemId,"4","101.25","19.25"])
    expect(await firmSiteShortage(po, f.planner)).toEqual({ ...created, replayed: true })
    await expect(firmSiteShortage({ ...po, unitPrice: "105.00" }, f.planner)).rejects.toThrow()
    await expect(firmSiteShortage(move, f.secondPlanner)).rejects.toThrow(/already exists/i)
    const editor = { organizationId: f.organizationId, updatedById: f.planner.actorId,
      sessionId: f.planner.sessionId, sessionToken: f.planner.sessionToken }
    const editable = await getPurchaseOrderDraftForActor(document.id, editor)
    await updatePurchaseOrder({ ...editor, id: document.id, locationId: f.alternateId, expectedRevision: editable.editRevision!, idempotencyKey: randomUUID(),
      orderLines: [{ itemId: f.itemId, quantity: 5, unitPrice: 101.25, taxRate: 19.25, discount: 0 }] })
    expect((await getSiteShortageFirming(f.query, f.planner)).active).toMatchObject({ id: created.decision.id, state: "CHANGED" })
    await expect(firmSiteShortage(move, f.planner)).rejects.toThrow(/edited/i)
    // Exercise the durable guard independently of the application check. The native document must roll back with the failed decision.
    await expect(db.$transaction(async tx => {
      const { transfer } = await createStockTransfer({ organizationId: f.organizationId, createdById: f.planner.actorId,
        fromLocationId: f.alternateId, toLocationId: f.locationId, lines: [{ itemId: f.itemId, requestedQuantity: "4" }] }, tx)
      await tx.$executeRaw`INSERT INTO site_shortage_decisions
        (id,"organizationId","itemId","locationId","actorId","requestId","requestHash","reviewRevision",review,generation,
         "previousDecisionId",kind,"stockTransferId","documentNumber",quantity)
        SELECT ${randomUUID()},"organizationId","itemId","locationId","actorId",${randomUUID()},"requestHash","reviewRevision",review,
          2,id,'TRANSFER',${transfer.id},${transfer.transferNumber},quantity FROM site_shortage_decisions WHERE id=${created.decision.id}`
    })).rejects.toThrow(/still pending/i)
    expect(await counts(f)).toEqual({ ...before, orders: before.orders + 1, decisions: 1 })
    const preview = await getPurchaseOrderLifecyclePreview(document.id, f.planner, "cancel")
    await executePurchaseOrderLifecycle(document.id, f.planner, { kind: "cancel", reason: "Use available stock at the other site",
      expectedRevision: preview.revision, idempotencyKey: randomUUID() })
    process.env.SITE_SHORTAGE_FIRMING_ENABLED = "false"
    try {
      expect(await firmSiteShortage(po, f.planner)).toEqual({ ...created, replayed: true })
      expect((await getSiteShortageFirming(f.query, f.planner)).history[0]).toMatchObject({ state: "CANCELLED" })
      await expect(firmSiteShortage(move, f.planner)).rejects.toThrow(/paused/i)
    } finally { process.env.SITE_SHORTAGE_FIRMING_ENABLED = "true" }
    await expect(firmSiteShortage(move, f.planner)).rejects.toThrow(/changed/i)
    const fresh = await commands(f)
    expect(fresh.view.previousDecisionId).toBe(created.decision.id)
    const replacement = await firmSiteShortage(fresh.move, f.secondPlanner)
    expect(replacement.decision).toMatchObject({ kind: "TRANSFER", state: "PENDING", actorId: f.secondPlanner.actorId })
    const transfer = await db.stockTransfer.findUniqueOrThrow({ where: { id: replacement.decision.documentId }, include: { lines: true } })
    expect(transfer).toMatchObject({ status: "DRAFT", fromLocationId: f.alternateId, toLocationId: f.locationId })
    expect(transfer.lines[0].requestedQuantity.toString()).toBe("4")
    expect((await getSiteShortageFirming(f.query, f.planner)).active).toEqual(replacement.decision)
    expect(await counts(f)).toEqual({ ...before, orders: before.orders + 1, transfers: 1, decisions: 2 })
    await expect(db.$executeRaw`UPDATE site_shortage_decisions SET quantity=5 WHERE id=${replacement.decision.id}`).rejects.toThrow(/retained evidence/)
    await expect(db.$executeRaw`DELETE FROM site_shortage_decisions WHERE id=${created.decision.id}`).rejects.toThrow(/retained evidence/)
  })

  it("commits exactly one draft across planners and channels, and returns the winning request after a concurrent retry", async () => {
    const f = await siteShortageFirmingFixture(), { po, move } = await commands(f), before = await counts(f)
    const requests = [firmSiteShortage(po, f.planner), firmSiteShortage(move, f.secondPlanner), firmSiteShortage(po, f.planner)]
    const [a,b,c] = await Promise.allSettled(requests)
    if (b.status === "fulfilled") {
      expect(a.status).toBe("rejected")
      expect(c.status).toBe("rejected")
      expect(await firmSiteShortage(move, f.secondPlanner)).toEqual({ ...b.value, replayed: true })
    } else {
      if (a.status !== "fulfilled") throw a.reason
      if (c.status !== "fulfilled") throw c.reason
      expect(a.value.decision).toEqual(c.value.decision)
      expect([a.value.replayed,c.value.replayed].sort()).toEqual([false,true])
    }
    const after = await counts(f)
    expect(after.orders - before.orders + after.transfers - before.transfers).toBe(1)
    expect(after).toMatchObject({ decisions: 1, journal: before.journal, levels: before.levels })
  })

  it("recovers simultaneous transfer retries, replaces a cancelled transfer, and counts only a separately approved PO as new supply", async () => {
    const f = await siteShortageFirmingFixture(), { move } = await commands(f), before = await counts(f)
    const results = await Promise.all([firmSiteShortage(move, f.planner), firmSiteShortage(move, f.planner)])
    const draft = results[0].decision
    expect(results[1].decision).toEqual(draft)
    expect(results.map(r => r.replayed).sort()).toEqual([false, true])
    await expect(firmSiteShortage(move, f.secondPlanner)).rejects.toThrow()
    const native = await db.stockTransfer.findUniqueOrThrow({ where: { id: draft.documentId } })
    await transitionStockTransfer({ organizationId: f.organizationId, actorId: f.planner.actorId, transferId: native.id,
      operation: "CANCEL", notes: "The supplying site needs its stock", requestId: randomUUID(), expectedUpdatedAt: native.updatedAt.toISOString() })
    const fresh = await commands(f)
    expect(fresh.view.history[0].state).toBe("CANCELLED")
    const replacement = await firmSiteShortage(fresh.po, f.planner), orderId = replacement.decision.documentId
    const submit = await getPurchaseOrderLifecyclePreview(orderId, f.planner, "submit")
    await executePurchaseOrderLifecycle(orderId, f.planner, { kind: "submit", expectedRevision: submit.revision, idempotencyKey: randomUUID() })
    expect((await getSiteShortageFirming(f.query, f.planner)).active).toMatchObject({ documentStatus: "SUBMITTED", state: "PENDING" })
    const approve = await getPurchaseOrderApprovalPreview(orderId, f.reviewer)
    await approvePurchaseOrder(orderId, f.organizationId, f.reviewer.actorId,
      { ...f.reviewer, expectedRevision: approve.revision, idempotencyKey: randomUUID() })
    const reconciled = await commands(f)
    expect(reconciled.view).toMatchObject({ active: null, review: { projectedAvailable: 10, state: "AT_THRESHOLD" } })
    expect(reconciled.view.history[0]).toMatchObject({ documentId: orderId, state: "COMMITTED", documentStatus: "APPROVED" })
    await expect(firmSiteShortage(reconciled.move, f.planner)).rejects.toThrow(/shortfall/i)
    expect(await counts(f)).toEqual({ ...before, orders: before.orders + 1, transfers: 1, decisions: 2 })
  })

  it("rejects stale evidence, invalid quantity, inaccessible sites or suppliers and unauthorized or expired sessions without creating a draft", async () => {
    const f = await siteShortageFirmingFixture(), { po, move } = await commands(f), before = await counts(f)
    await expect(firmSiteShortage({ ...po, expectedCurrency: "EUR" }, f.planner)).rejects.toThrow(/currency/i)
    await expect(firmSiteShortage({ ...po, supplierId: randomUUID() }, f.planner)).rejects.toThrow()
    await expect(firmSiteShortage({ ...move, quantity: "21" }, f.planner)).rejects.toThrow(/inventory|stock/i)
    await expect(firmSiteShortage({ ...move, expectedDate: "2000-01-01" }, f.planner)).rejects.toThrow(/date/i)
    await expect(firmSiteShortage(po, f.stockOnly)).rejects.toThrow(/permission/i)
    await expect(firmSiteShortage({ ...po, organizationId: randomUUID() }, f.planner)).rejects.toThrow(/organization/i)
    const admin = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "administrator" } })
    await db.role.update({ where: { id: admin.id }, data: { permissions: admin.permissions.filter(key => key !== "inventory.stock.transfer") } })
    await expect(firmSiteShortage(move, f.planner)).rejects.toThrow(/authority/i)
    await db.role.update({ where: { id: admin.id }, data: { permissions: admin.permissions } })
    const restricted = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "site_buyer" } })
    await db.role.update({ where: { id: restricted.id }, data: { permissions: admin.permissions } })
    await expect(firmSiteShortage(po, f.siteReader)).rejects.toThrow(/site/i)
    await db.location.update({ where: { id: f.locationId }, data: { managerId: f.siteReader.actorId } })
    await db.location.update({ where: { id: f.alternateId }, data: { managerId: null } })
    expect((await getSiteShortageFirming(f.query, f.siteReader)).sources).toEqual([])
    await expect(firmSiteShortage(move, f.siteReader)).rejects.toThrow(/source site/i)
    process.env.PURCHASE_ORDER_AUTHORING_WRITES_ENABLED = "false"
    try {
      expect((await getSiteShortageFirming(f.query, f.planner)).canPurchase).toBe(false)
      await expect(firmSiteShortage(po, f.planner)).rejects.toThrow(/unavailable/i)
    } finally { process.env.PURCHASE_ORDER_AUTHORING_WRITES_ENABLED = "true" }
    await db.item.update({ where: { id: f.itemId }, data: { trackSerialNumbers: true } })
    await expect(firmSiteShortage(po, f.planner)).rejects.toThrow(/changed/i)
    const fresh = await commands(f)
    await expect(firmSiteShortage({ ...fresh.move, quantity: "0.5" }, f.planner)).rejects.toThrow(/whole units/i)
    await db.session.update({ where: { id: f.planner.sessionId }, data: { expiresAt: new Date(Date.now() - 1000) } })
    await expect(firmSiteShortage(fresh.po, f.planner)).rejects.toThrow(/access/i)
    expect(await counts(f)).toEqual(before)
  })
})
