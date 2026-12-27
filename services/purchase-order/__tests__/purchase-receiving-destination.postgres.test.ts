import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { approvedOrder, fixture, ledgerBalances, type Fixture } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import type { PurchaseReceivingDraft } from "../purchase-receiving-contracts"
import { confirmPurchaseReceiving, getPurchaseReceivingWorkbench, previewPurchaseReceiving } from "../purchase-receiving-workbench.service"
import { PurchaseReceivingDestinationUnavailableError } from "../purchase-receiving-destination"

type Order = Awaited<ReturnType<typeof approvedOrder>>
const realPostgres = process.env.RUN_PURCHASE_RECEIVING_POSTGRES_TESTS === "1" ? describe : describe.skip

function delivery(order: Order, locationId?: string, supplierDeliveryReference = `NOTE-${randomUUID()}`): PurchaseReceivingDraft {
  return {
    kind: "receive", orderId: order.id, ...(locationId ? { locationId } : {}), supplierDeliveryReference,
    inspectionOutcome: "PASSED", items: [{ lineId: order.lines[0].id, receivedQuantity: 4 }],
  }
}

async function alternate(f: Fixture) {
  return db.location.create({ data: { organizationId: f.organizationId, name: "Receiving warehouse annex", code: "ANNEX", type: "WAREHOUSE" } })
}

async function review(f: Fixture, draft: PurchaseReceivingDraft) {
  const preview = await previewPurchaseReceiving(draft, f.reviewer)
  return { preview, command: { draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() } }
}

realPostgres("reviewed receiving destinations on PostgreSQL", () => {
  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL ?? "")
    const name = process.env.POSTED_PURCHASE_CORRECTIONS_TEST_DATABASE ?? ""
    if (process.env.NODE_ENV !== "test" || !/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(name) ||
      target.hostname !== "127.0.0.1" || target.port !== "62386" || target.pathname !== `/${name}` || target.searchParams.get("schema") !== "public") {
      throw new Error("Run only on the explicitly named disposable purchasing database.")
    }
    const [identity] = await db.$queryRaw<Array<{ name: string; port: number }>>`SELECT current_database() AS name, inet_server_port() AS port`
    expect(identity?.name).toBe(name)
    expect(Number(identity?.port)).toBe(62386)
  })

  afterAll(async () => { await db.$disconnect() })

  it("uses the reviewed alternate for receipt, stock and receipt-linked accrual, and replays after deactivation", async () => {
    const f = await fixture(), order = await approvedOrder(f), site = await alternate(f)
    const { preview, command } = await review(f, delivery(order, site.id))
    expect(preview.location).toBe(site.name)
    const receipt = await confirmPurchaseReceiving(command, f.reviewer)
    expect(receipt).toMatchObject({ disposition: "RECEIVED", stockStatus: "recorded", accountingStatus: "posted", quantity: "4" })
    expect(await db.goodsReceipt.findUnique({ where: { id: receipt.goodsReceiptId } })).toMatchObject({ locationId: site.id, purchaseOrderId: order.id })
    expect(await db.purchaseOrder.findUnique({ where: { id: order.id } })).toMatchObject({ locationId: f.locationId })
    const movements = await db.inventoryTransaction.findMany({ where: { organizationId: f.organizationId, referenceType: "GOODS_RECEIPT", referenceId: receipt.goodsReceiptId } })
    expect(movements).toHaveLength(1)
    expect(movements[0].locationId).toBe(site.id)
    expect(movements[0].quantity.toString()).toBe("4")
    expect(movements[0].totalCost.toFixed(2)).toBe("380.00")
    expect(await db.inventoryLevel.count({ where: { itemId: f.itemId, locationId: f.locationId } })).toBe(0)
    expect(await db.journalEntry.count({ where: { organizationId: f.organizationId, sourceId: receipt.goodsReceiptId, sourceType: "GOODS_RECEIPT", status: "POSTED" } })).toBe(1)
    await expect(ledgerBalances(f.organizationId)).resolves.toMatchObject({ INVENTORY: "380.00", GRNI: "-380.00" })
    await db.location.update({ where: { id: site.id }, data: { isActive: false } })
    await expect(confirmPurchaseReceiving(command, f.reviewer)).resolves.toEqual({ ...receipt, replayed: true })
    expect(await db.goodsReceipt.count({ where: { purchaseOrderId: order.id } })).toBe(1)
    await expect(previewPurchaseReceiving(delivery(order, f.locationId, command.draft.kind === "receive" ? command.draft.supplierDeliveryReference : undefined), f.reviewer)).rejects.toThrow(/supplier delivery reference/i)
  })

  it("lists supported same-tenant active sites and rejects foreign, inactive, deleted, and quarantine destinations", async () => {
    const f = await fixture(), order = await approvedOrder(f), site = await alternate(f)
    const foreign = await db.organization.create({ data: { slug: `other-receiving-${randomUUID()}`, name: "Other receiving tenant", country: "CM", currency: "XAF", requestedModules: [] } })
    const invalid = await Promise.all([
      db.location.create({ data: { organizationId: foreign.id, name: "Foreign warehouse", code: "FOREIGN", type: "WAREHOUSE" } }),
      db.location.create({ data: { organizationId: f.organizationId, name: "Inactive warehouse", code: "INACTIVE", type: "WAREHOUSE", isActive: false } }),
      db.location.create({ data: { organizationId: f.organizationId, name: "Deleted warehouse", code: "DELETED", type: "WAREHOUSE", deletedAt: new Date() } }),
      db.location.create({ data: { organizationId: f.organizationId, name: "Quarantine", code: "QUARANTINE", type: "QUARANTINE" } }),
    ])
    const model = await getPurchaseReceivingWorkbench(order.id, f.reviewer)
    expect(model.destinations.map(row => row.id).sort()).toEqual([f.locationId, site.id].sort())
    for (const location of invalid) {
      await expect(previewPurchaseReceiving(delivery(order, location.id), f.reviewer)).rejects.toBeInstanceOf(PurchaseReceivingDestinationUnavailableError)
    }
    expect(await db.goodsReceipt.count({ where: { purchaseOrderId: order.id } })).toBe(0)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId } })).toBe(0)
  })

  it("requires fresh review when a selected site changes and preserves an omitted legacy destination", async () => {
    const f = await fixture(), order = await approvedOrder(f), site = await alternate(f)
    const oldDestination = await review(f, delivery(order, site.id))
    await db.location.update({ where: { id: site.id }, data: { name: "Renamed receiving annex" } })
    await expect(confirmPurchaseReceiving(oldDestination.command, f.reviewer)).rejects.toThrow(/reviewed receiving information changed/i)
    const renewed = await review(f, delivery(order, site.id))
    await db.location.update({ where: { id: site.id }, data: { isActive: false } })
    await expect(confirmPurchaseReceiving(renewed.command, f.reviewer)).rejects.toBeInstanceOf(PurchaseReceivingDestinationUnavailableError)
    expect(await db.goodsReceipt.count({ where: { purchaseOrderId: order.id } })).toBe(0)
    expect(await db.journalEntry.count({ where: { organizationId: f.organizationId } })).toBe(0)
    const legacy = await review(f, delivery(order))
    const created = await confirmPurchaseReceiving(legacy.command, f.reviewer)
    expect(await db.goodsReceipt.findUnique({ where: { id: created.goodsReceiptId } })).toMatchObject({ locationId: f.locationId })
  })

  const browserOutput = process.env.PURCHASE_RECEIVING_DESTINATION_BROWSER_FIXTURE
  if (browserOutput) it("seeds the isolated authenticated receiving destination browser order", async () => {
    const f = await fixture(), order = await approvedOrder(f), site = await alternate(f)
    await db.location.create({ data: { organizationId: f.organizationId, name: "Quarantine area", code: "QUARANTINE", type: "QUARANTINE" } })
    const password = `Synthetic-${randomUUID()}!`, hash = await hashPassword(password)
    const user = await db.user.update({ where: { id: f.reviewer.actorId }, data: { password: hash }, select: { email: true } })
    await db.account.create({ data: { userId: f.reviewer.actorId, accountId: f.reviewer.actorId, providerId: "credential", password: hash } })
    writeFileSync(browserOutput, JSON.stringify({ organizationId: f.organizationId, orderId: order.id, itemId: f.itemId,
      plannedLocationId: f.locationId, alternate: { id: site.id, name: site.name, code: site.code }, actor: { email: user.email, password } }), "utf8")
  })
})
