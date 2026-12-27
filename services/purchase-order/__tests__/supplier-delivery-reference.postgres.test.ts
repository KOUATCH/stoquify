import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { approvedOrder, fixture, type Fixture } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { approvePostedReceiptCorrection, getPostedReceiptCorrectionReview, requestPostedReceiptCorrection } from "../posted-receipt-correction.service"
import type { PurchaseReceivingDraft } from "../purchase-receiving-contracts"
import { confirmPurchaseReceiving, getPurchaseReceivingWorkbench, previewPurchaseReceiving } from "../purchase-receiving-workbench.service"
import { DuplicateSupplierDeliveryReferenceError, isSupplierDeliveryReferenceConstraint } from "../supplier-delivery-reference.server"

const describePostgres = process.env.RUN_PURCHASE_RECEIVING_POSTGRES_TESTS === "1" ? describe : describe.skip
type Order = Awaited<ReturnType<typeof approvedOrder>>

function delivery(order: Order, receivedQuantity: number, supplierDeliveryReference?: string): Extract<PurchaseReceivingDraft, { kind: "receive" }> {
  return {
    kind: "receive", orderId: order.id, inspectionOutcome: "PASSED",
    ...(supplierDeliveryReference ? { supplierDeliveryReference } : {}),
    items: [{ lineId: order.lines[0].id, receivedQuantity }],
  }
}

async function command(f: Fixture, draft: PurchaseReceivingDraft) {
  const { revision } = await previewPurchaseReceiving(draft, f.reviewer)
  return { draft, expectedRevision: revision, idempotencyKey: randomUUID() }
}

describePostgres("supplier delivery references on PostgreSQL", () => {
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

  it("posts one receipt for concurrent normalized duplicates and replays the exact successful command", async () => {
    const f = await fixture(), order = await approvedOrder(f)
    const submissions = await Promise.all([
      command(f, delivery(order, 2, " BL-2026  É1 ")),
      command(f, delivery(order, 4, "bl-2026 E\u03011")),
    ])
    const outcomes = await Promise.allSettled(submissions.map(request => confirmPurchaseReceiving(request, f.reviewer)))
    const winner = outcomes.findIndex(result => result.status === "fulfilled")
    expect(winner).toBeGreaterThanOrEqual(0)
    const committed = outcomes[winner], blocked = outcomes[1 - winner]
    if (committed.status !== "fulfilled" || blocked.status !== "rejected") throw new Error("Expected one committed receipt and one blocked duplicate.")
    expect(blocked.reason).toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    expect(blocked.reason.receiptNumber).toBe(committed.value.receiptNumber)
    await expect(confirmPurchaseReceiving(submissions[winner], f.reviewer)).resolves.toEqual({ ...committed.value, replayed: true })
    await expect(confirmPurchaseReceiving({ ...submissions[winner], draft: delivery(order, 1, "Different reference") }, f.reviewer))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })

    const receipt = await db.goodsReceipt.findUniqueOrThrow({ where: { id: committed.value.goodsReceiptId } })
    expect(receipt).toMatchObject({ supplierDeliveryReference: submissions[winner].draft.kind === "receive" && submissions[winner].draft.supplierDeliveryReference!.trim(), supplierDeliveryReferenceKey: "bl-2026 é1", supplierDeliveryReferenceReleasedAt: null })
    expect(await db.goodsReceipt.count({ where: { organizationId: f.organizationId, purchaseOrderId: order.id } })).toBe(1)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, type: "PURCHASE_RECEIPT", referenceId: receipt.id } })).toBe(1)
    expect(await db.journalEntry.count({ where: { organizationId: f.organizationId, sourceType: "GOODS_RECEIPT" } })).toBe(1)
    const line = await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: order.lines[0].id } })
    expect(line.receivedQuantity.toString()).toBe(committed.value.quantity)

    const write = db.goodsReceipt.create({ data: {
      organizationId: f.organizationId, purchaseOrderId: order.id, locationId: f.locationId, receiptNumber: `MANUAL-${randomUUID()}`,
      supplierDeliveryReference: "bl-2026 é1", supplierDeliveryReferenceKey: "bl-2026 é1",
    } })
    try { await write; throw new Error("Database accepted a duplicate delivery reference.") }
    catch (error) { expect(isSupplierDeliveryReferenceConstraint(error)).toBe(true) }
  })

  it("permits unreferenced receipts, separate shipments and one supplier note across two different orders", async () => {
    const f = await fixture(), order = await approvedOrder(f), otherOrder = await approvedOrder(f)
    const previous = await command(f, delivery(order, 1))
    const unreferenced = await confirmPurchaseReceiving(previous, f.reviewer)
    expect(unreferenced.supplierDeliveryReference).toBeUndefined()
    await expect(confirmPurchaseReceiving(previous, f.reviewer)).resolves.toEqual({ ...unreferenced, replayed: true })
    await confirmPurchaseReceiving(await command(f, delivery(order, 1)), f.reviewer)
    await confirmPurchaseReceiving(await command(f, delivery(order, 2, "BL-01")), f.reviewer)
    await confirmPurchaseReceiving(await command(f, delivery(order, 3, "BL-02")), f.reviewer)
    await confirmPurchaseReceiving(await command(f, delivery(otherOrder, 1, "BL-01")), f.reviewer)
    const history = await getPurchaseReceivingWorkbench(order.id, f.reviewer)
    expect(history.receipts.map(receipt => receipt.supplierDeliveryReference)).toEqual(["BL-02", "BL-01", null, null])
    expect(history.lines[0]).toMatchObject({ received: "7", available: "3" })
  })

  it("retains the reference of a held, rejected or soft-deleted receipt", async () => {
    const f = await fixture(), order = await approvedOrder(f)
    const original = delivery(order, 2, "HOLD-01")
    const held = await confirmPurchaseReceiving(await command(f, { ...original, inspectionOutcome: "INCOMPLETE", inspectionReason: "Count withheld" }), f.reviewer)
    expect(held.disposition).toBe("HELD")
    await expect(previewPurchaseReceiving(original, f.reviewer)).rejects.toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    const reject = await command(f, { kind: "resolve", orderId: order.id, goodsReceiptId: held.goodsReceiptId, decision: "REJECT", reason: "Supplier short shipment" })
    const rejected = await confirmPurchaseReceiving(reject, f.reviewer)
    expect(rejected).toMatchObject({ disposition: "REJECTED", supplierDeliveryReference: "HOLD-01" })
    await expect(previewPurchaseReceiving(original, f.reviewer)).rejects.toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    await db.goodsReceipt.update({ where: { id: held.goodsReceiptId }, data: { deletedAt: new Date() } })
    await expect(previewPurchaseReceiving(original, f.reviewer)).rejects.toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, type: "PURCHASE_RECEIPT" } })).toBe(0)
  })

  it("releases the reference only after posted correction while retaining both receipts", async () => {
    const f = await fixture(), order = await approvedOrder(f)
    const buyer = await db.user.findUniqueOrThrow({ where: { id: f.buyer.actorId }, select: { roles: true } })
    await db.role.updateMany({ where: { organizationId: f.organizationId, id: { in: buyer.roles.map(role => role.id) } }, data: { permissions: { push: "purchasing.returns.post" } } })
    const sent = await command(f, delivery(order, 2, "BL-CORRECTED"))
    const first = await confirmPurchaseReceiving(sent, f.reviewer)
    const source = { orderId: order.id, receiptId: first.goodsReceiptId }
    const review = await getPostedReceiptCorrectionReview(source, f.reviewer)
    const { requestId } = await requestPostedReceiptCorrection({ ...source, reason: "Posted quantity needs a clerical correction", expectedRevision: review.revision, requestReference: randomUUID() }, f.reviewer)
    await expect(previewPurchaseReceiving(delivery(order, 3, "bl-corrected"), f.reviewer)).rejects.toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    const approved = await approvePostedReceiptCorrection({ ...source, requestId, expectedRevision: review.revision }, f.buyer)
    const replacement = await confirmPurchaseReceiving(await command(f, delivery(order, 3, "BL-CORRECTED")), f.reviewer)
    await expect(confirmPurchaseReceiving(sent, f.reviewer)).resolves.toEqual({ ...first, replayed: true })
    expect(replacement.goodsReceiptId).not.toBe(first.goodsReceiptId)
    const preserved = await db.goodsReceipt.findUniqueOrThrow({ where: { id: first.goodsReceiptId } })
    expect(preserved).toMatchObject({ status: "CANCELLED", supplierDeliveryReference: "BL-CORRECTED", supplierDeliveryReferenceReleasedAt: new Date(approved.correctionAt) })
    const history = await getPurchaseReceivingWorkbench(order.id, f.reviewer)
    expect(history.receipts.map(row => [row.status, row.supplierDeliveryReference])).toEqual([["RECEIVED", "BL-CORRECTED"], ["CANCELLED", "BL-CORRECTED"]])
    expect(history.lines[0].received).toBe("3")
  })

  const browserFixture = process.env.PURCHASE_DELIVERY_REFERENCE_BROWSER_FIXTURE
  if (browserFixture) it("prepares a separate approved order for the authenticated browser journey", async () => {
    const f = await fixture(), order = await approvedOrder(f)
    const password = `Synthetic-${randomUUID()}!`, hash = await hashPassword(password)
    const user = await db.user.update({ where: { id: f.reviewer.actorId }, data: { password: hash }, select: { email: true } })
    await db.account.create({ data: { userId: f.reviewer.actorId, accountId: f.reviewer.actorId, providerId: "credential", password: hash } })
    writeFileSync(browserFixture, JSON.stringify({ organizationId: f.organizationId, orderId: order.id, orderNumber: order.orderNumber,
      itemId: f.itemId, locationId: f.locationId, actor: { email: user.email, password } }), "utf8")
  })
})
