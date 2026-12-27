import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { Prisma } from "@prisma/client"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { approvedOrder, fixture, invoiceDraft, ledgerBalances, type Fixture } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmInvoiceApproval, previewInvoiceApproval } from "@/services/purchasing/invoice-approval.service"
import { confirmInvoicePreparation, loadInvoicePreparationSources, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import { approvePostedReceiptCorrection, getPostedReceiptCorrectionReview, requestPostedReceiptCorrection } from "../posted-receipt-correction.service"
import type { PurchaseReceivingDraft } from "../purchase-receiving-contracts"
import { confirmPurchaseReceiving, getPurchaseReceivingWorkbench, previewPurchaseReceiving } from "../purchase-receiving-workbench.service"
import { DuplicateSupplierDeliveryReferenceError } from "../supplier-delivery-reference.server"

const describePostgres = process.env.RUN_PURCHASE_RECEIVING_POSTGRES_TESTS === "1" ? describe : describe.skip
type MixedDraft = Extract<PurchaseReceivingDraft, { kind: "receiveMixed" }>
type Receiver = Fixture["reviewer"]

async function trackedOrder() {
  const f = await fixture()
  await db.item.update({ where: { id: f.itemId }, data: { trackBatches: true, trackSerialNumbers: true, trackExpiry: true } })
  const order = await approvedOrder(f)
  const orderLineId = order.lines[0].id
  const expiryDate = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const tracking = (disposition: "A" | "H" | "R", quantity: number) => ({
    batchNumber: `BATCH-${disposition}`, expiryDate,
    serialNumbers: Array.from({ length: quantity }, (_, index) => `SERIAL-${disposition}-${index + 1}`),
  })
  const draft: MixedDraft = {
    kind: "receiveMixed", orderId: order.id, locationId: f.locationId, supplierDeliveryReference: "BL-MIXED-01",
    allocations: [
      { lineId: orderLineId, disposition: "ACCEPT", receivedQuantity: 2, ...tracking("A", 2) },
      { lineId: orderLineId, disposition: "HOLD", receivedQuantity: 2, reason: "Packaging requires an independent visual review.", ...tracking("H", 2) },
      { lineId: orderLineId, disposition: "REJECT", receivedQuantity: 1, reason: "Transit damage made this unit unusable.", ...tracking("R", 1) },
    ],
  }
  return { f, order, orderLineId, expiryDate, draft }
}

async function reviewedCommand<Draft extends PurchaseReceivingDraft>(draft: Draft, receiver: Receiver) {
  const preview = await previewPurchaseReceiving(draft, receiver)
  return { preview, command: { draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() } }
}

async function stockAndSerials(f: Fixture) {
  const stock = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })
  const serials = await db.serialNumber.findMany({ where: { organizationId: f.organizationId }, select: { serialNumber: true }, orderBy: { serialNumber: "asc" } })
  return { quantity: stock.quantityAvailable.toFixed(3), value: stock.totalValue.toFixed(2), serials: serials.map(row => row.serialNumber) }
}

describePostgres("mixed physical deliveries on PostgreSQL", () => {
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
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })

  afterAll(async () => { await db.$disconnect() })

  it("posts accepted units only, independently releases held units, and bills only the two accepted receipt sources", async () => {
    const { f, order, orderLineId, expiryDate, draft } = await trackedOrder()
    const overCapacity: MixedDraft = { ...draft, allocations: [
      { ...draft.allocations[0], receivedQuantity: 8, serialNumbers: Array.from({ length: 8 }, (_, index) => `OVER-CAPACITY-${index + 1}`) },
      ...draft.allocations.slice(1),
    ] }
    await expect(previewPurchaseReceiving(overCapacity, f.reviewer)).rejects.toThrow("combined inspection quantities")
    const { preview, command } = await reviewedCommand(draft, f.reviewer)
    expect(preview).toMatchObject({ disposition: "MIXED", quantity: "5" })
    expect(new Prisma.Decimal(preview.value).toFixed(2)).toBe("190.00")
    const received = await confirmPurchaseReceiving(command, f.reviewer)
    if (received.kind !== "receiveMixed") throw new Error("Expected a mixed receipt decision.")
    expect(received).toMatchObject({ disposition: "MIXED", replayed: false })
    expect(received.components).toHaveLength(3)
    const accepted = received.components.find(row => row.disposition === "RECEIVED")!
    const held = received.components.find(row => row.disposition === "HELD")!
    const rejected = received.components.find(row => row.disposition === "REJECTED")!
    expect(accepted).toMatchObject({ quantity: "2", stockStatus: "recorded", accountingStatus: "posted" })
    expect(new Prisma.Decimal(accepted.value).toFixed(2)).toBe("190.00")
    expect(held).toMatchObject({ quantity: "2", stockStatus: "unavailable", accountingStatus: "not_started" })
    expect(rejected).toMatchObject({ quantity: "1", stockStatus: "unavailable", accountingStatus: "not_started" })
    expect(new Set(received.components.map(row => row.goodsReceiptId)).size).toBe(3)

    const grouped = await getPurchaseReceivingWorkbench(order.id, f.reviewer)
    expect(grouped.lines).toEqual([expect.objectContaining({ id: orderLineId, received: "2", held: "2", available: "6" })])
    expect(grouped.receipts).toHaveLength(3)
    expect(grouped.receipts.every(row => row.delivery?.id === received.deliveryId && row.delivery.supplierDeliveryReference === draft.supplierDeliveryReference)).toBe(true)
    expect(grouped.receipts.find(row => row.id === held.goodsReceiptId)).toMatchObject({
      canAccept: false, canReject: true, inspectionLines: [expect.objectContaining({ reason: draft.allocations[1].reason, quantity: "2" })],
    })
    expect(grouped.receipts.find(row => row.id === rejected.goodsReceiptId)).toMatchObject({
      canAccept: false, canReject: false, inspectionLines: [expect.objectContaining({ reason: draft.allocations[2].reason, quantity: "1" })],
    })
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PARTIALLY_RECEIVED")
    await expect(stockAndSerials(f)).resolves.toEqual({ quantity: "2.000", value: "190.00", serials: ["SERIAL-A-1", "SERIAL-A-2"] })
    const acceptedMovement = await db.inventoryTransaction.findFirstOrThrow({ where: { organizationId: f.organizationId, referenceId: accepted.goodsReceiptId, type: "PURCHASE_RECEIPT" } })
    expect(acceptedMovement).toMatchObject({ batchNumber: "BATCH-A", serialNumbers: ["SERIAL-A-1", "SERIAL-A-2"] })
    expect(acceptedMovement.expiryDate?.toISOString().slice(0, 10)).toBe(expiryDate)
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "190.00", GRNI: "-190.00" })

    const before = await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)
    const acceptedLine = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: accepted.goodsReceiptId } })
    const heldLine = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: held.goodsReceiptId } })
    const rejectedLine = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: rejected.goodsReceiptId } })
    expect(before.receipts.map(row => [row.id, row.available])).toEqual([[acceptedLine.id, "2"]])
    for (const line of [heldLine, rejectedLine]) {
      await expect(previewInvoicePreparation(invoiceDraft(f, [line]), f.buyer)).rejects.toThrow()
    }

    const release = { kind: "resolve", orderId: order.id, goodsReceiptId: held.goodsReceiptId, decision: "ACCEPT", reason: "Independent inspection verified the held units." } as const
    await expect(reviewedCommand(release, f.reviewer)).rejects.toMatchObject({ code: "SOD_VIOLATION" })
    const { command: resolution } = await reviewedCommand(release, f.buyer)
    const released = await confirmPurchaseReceiving(resolution, f.buyer)
    expect(released).toMatchObject({ goodsReceiptId: held.goodsReceiptId, disposition: "RECEIVED", stockStatus: "recorded", accountingStatus: "posted", replayed: false })
    await expect(confirmPurchaseReceiving(resolution, f.buyer)).resolves.toEqual({ ...released, replayed: true })
    await expect(confirmPurchaseReceiving(command, f.reviewer)).resolves.toEqual({ ...received, replayed: true })
    await expect(stockAndSerials(f)).resolves.toEqual({ quantity: "4.000", value: "380.00", serials: ["SERIAL-A-1", "SERIAL-A-2", "SERIAL-H-1", "SERIAL-H-2"] })
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "380.00", GRNI: "-380.00" })
    const after = await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)
    expect(after.receipts.map(row => row.id).sort()).toEqual([acceptedLine.id, heldLine.id].sort())
    expect(after.receipts.every(row => row.available === "2")).toBe(true)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, type: "PURCHASE_RECEIPT" } })).toBe(2)
    const releasedMovement = await db.inventoryTransaction.findFirstOrThrow({ where: { organizationId: f.organizationId, referenceId: held.goodsReceiptId, type: "PURCHASE_RECEIPT" } })
    expect(releasedMovement).toMatchObject({ batchNumber: "BATCH-H", serialNumbers: ["SERIAL-H-1", "SERIAL-H-2"] })
    expect(releasedMovement.expiryDate?.toISOString().slice(0, 10)).toBe(expiryDate)
    expect(await db.journalEntry.count({ where: { organizationId: f.organizationId, sourceType: "GOODS_RECEIPT" } })).toBe(2)

    const invoice = invoiceDraft(f, [acceptedLine, heldLine])
    const prepared = await previewInvoicePreparation(invoice, f.buyer)
    expect(prepared).toMatchObject({ subtotal: "380.00", tax: "40.00", total: "420.00", variance: "0.00" })
    const saved = await confirmInvoicePreparation({ draft: invoice, expectedRevision: prepared.revision, idempotencyKey: randomUUID() }, f.buyer)
    const approval = await previewInvoiceApproval({ invoiceId: saved.invoiceId }, f.reviewer)
    expect(approval.blockers).toEqual([])
    await expect(confirmInvoiceApproval({ invoiceId: saved.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.reviewer))
      .resolves.toMatchObject({ ledgerStatus: "POSTED", total: "420.00" })
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "380.00", GRNI: "0.00", INPUT_VAT: "40.00", ACCOUNTS_PAYABLE: "-420.00" })
  }, 180_000)

  it("serializes competing normalized supplier references and replays only the winning immutable manifest", async () => {
    const { f, order, orderLineId, expiryDate, draft } = await trackedOrder()
    const firstDraft = { ...draft, supplierDeliveryReference: " BL-77  ÉTÉ " }
    const duplicate = { ...draft, supplierDeliveryReference: "bl-77 E\u0301TE\u0301" }
    const [{ command: first }, { command: second }] = await Promise.all([reviewedCommand(firstDraft, f.reviewer), reviewedCommand(duplicate, f.reviewer)])
    const outcomes = await Promise.allSettled([confirmPurchaseReceiving(first, f.reviewer), confirmPurchaseReceiving(second, f.reviewer)])
    expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1)
    const winner = outcomes[0].status === "fulfilled" ? 0 : 1
    const committed = outcomes[winner], refused = outcomes[1 - winner]
    if (committed.status !== "fulfilled" || refused.status !== "rejected") throw new Error("Expected one committed manifest and one blocked duplicate.")
    expect(refused.reason).toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    const retained = [first, second][winner]
    await expect(confirmPurchaseReceiving(retained, f.reviewer)).resolves.toEqual({ ...committed.value, replayed: true })
    await expect(confirmPurchaseReceiving({ ...retained, draft: { ...retained.draft, supplierDeliveryReference: "CHANGED" } }, f.reviewer))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    const legacyDraft: Extract<PurchaseReceivingDraft, { kind: "receive" }> = {
      kind: "receive", orderId: order.id, supplierDeliveryReference: "BL-77 ÉTÉ", inspectionOutcome: "PASSED",
      items: [{ lineId: orderLineId, receivedQuantity: 1, batchNumber: "OTHER-BATCH", expiryDate, serialNumbers: ["OTHER-SERIAL"] }],
    }
    await expect(previewPurchaseReceiving(legacyDraft, f.reviewer)).rejects.toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    expect(await db.purchaseDelivery.count({ where: { organizationId: f.organizationId, purchaseOrderId: order.id } })).toBe(1)
    expect(await db.goodsReceipt.count({ where: { organizationId: f.organizationId, purchaseOrderId: order.id } })).toBe(3)
  }, 180_000)

  it("rolls back the manifest, all receipt partitions, serials, stock and accounting at the final retained decision", async () => {
    const { f, order, orderLineId, draft } = await trackedOrder()
    const { command } = await reviewedCommand(draft, f.reviewer)
    const eventKey = `purchase-receiving-decision:${command.idempotencyKey}`
    const stem = `mixed_test_${randomUUID().replaceAll("-", "")}`
    const probe = `${stem}_probe`
    const interrupt = `${stem}_abort`
    const trigger = `${stem}_trigger`
    const isFixtureId = (value: string) => /^[a-z0-9]+$/.test(value)
    if (!isFixtureId(f.organizationId) || !isFixtureId(order.id) || !/^purchase-receiving-decision:[a-f0-9-]+$/.test(eventKey)) throw new Error("Unexpected test identity format.")

    try {
      await db.$executeRawUnsafe(`CREATE SEQUENCE "${probe}"`)
      await db.$executeRawUnsafe(`CREATE FUNCTION "${interrupt}"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."organizationId" = '${f.organizationId}' AND NEW."idempotencyKey" = '${eventKey}' THEN
          IF (SELECT count(*) FROM goods_receipts WHERE "organizationId" = '${f.organizationId}' AND "purchaseOrderId" = '${order.id}') = 3
            AND (SELECT count(*) FROM inventory_transactions WHERE "organizationId" = '${f.organizationId}' AND type = 'PURCHASE_RECEIPT') = 1
            AND (SELECT count(*) FROM journal_entries WHERE "organizationId" = '${f.organizationId}' AND "sourceType" = 'GOODS_RECEIPT') = 1 THEN
            PERFORM nextval('${probe}');
          END IF;
          RAISE EXCEPTION 'Synthetic failure at the mixed receiving retained decision';
        END IF;
        RETURN NEW;
      END;
      $$`)
      await db.$executeRawUnsafe(`CREATE TRIGGER "${trigger}" BEFORE INSERT ON business_events FOR EACH ROW EXECUTE FUNCTION "${interrupt}"()`)
      await expect(confirmPurchaseReceiving(command, f.reviewer)).rejects.toThrow()
      const [attempt] = await db.$queryRawUnsafe<Array<{ is_called: boolean }>>(`SELECT is_called FROM "${probe}"`)
      expect(attempt?.is_called).toBe(true)
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${trigger}" ON business_events`)
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${interrupt}"()`)
      await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS "${probe}"`)
    }

    const tenant = { organizationId: f.organizationId }
    expect(await db.purchaseDelivery.count({ where: { ...tenant, purchaseOrderId: order.id } })).toBe(0)
    expect(await db.goodsReceipt.count({ where: { ...tenant, purchaseOrderId: order.id } })).toBe(0)
    expect(await db.goodsReceiptLine.count({ where: { purchaseOrderLineId: orderLineId } })).toBe(0)
    expect(await db.goodsReceiptInspection.count({ where: tenant })).toBe(0)
    expect(await db.serialNumber.count({ where: tenant })).toBe(0)
    expect(await db.inventoryTransaction.count({ where: tenant })).toBe(0)
    expect(await db.inventoryLevel.count({ where: { itemId: f.itemId } })).toBe(0)
    expect(await db.ledgerPostingBatch.count({ where: tenant })).toBe(0)
    expect(await db.businessEvent.count({ where: { ...tenant, idempotencyKey: eventKey } })).toBe(0)
    expect((await db.purchaseOrderLine.findUniqueOrThrow({ where: { id: orderLineId } })).receivedQuantity.toString()).toBe("0")

    const retried = await confirmPurchaseReceiving(command, f.reviewer)
    expect(retried).toMatchObject({ kind: "receiveMixed", replayed: false })
    await expect(confirmPurchaseReceiving(command, f.reviewer)).resolves.toEqual({ ...retried, replayed: true })
    expect(await db.goodsReceipt.count({ where: { ...tenant, purchaseOrderId: order.id } })).toBe(3)
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "190.00", GRNI: "-190.00" })
  }, 180_000)

  it("retains a rejected-only delivery without tracking fields, stock, accrual or billable capacity", async () => {
    const { f, order, orderLineId, draft } = await trackedOrder()
    const rejection: MixedDraft = { ...draft, allocations: [{ lineId: orderLineId, disposition: "REJECT", receivedQuantity: 2, reason: "Rejected at unloading because the shipment was crushed." }] }
    const { command } = await reviewedCommand(rejection, f.reviewer)
    const decision = await confirmPurchaseReceiving(command, f.reviewer)
    if (decision.kind !== "receiveMixed") throw new Error("Expected a mixed receipt decision.")
    expect(decision.components).toEqual([expect.objectContaining({ disposition: "REJECTED", quantity: "2", stockStatus: "unavailable", accountingStatus: "not_started" })])
    const read = await getPurchaseReceivingWorkbench(order.id, f.reviewer)
    expect(read.lines[0]).toMatchObject({ received: "0", held: "0", available: "10" })
    expect(read.receipts).toEqual([expect.objectContaining({ id: decision.components[0].goodsReceiptId, status: "REJECTED", canAccept: false, canReject: false })])
    expect((await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)).receipts).toEqual([])
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId } })).toBe(0)
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({})
  }, 180_000)

  it("corrects the posted anchor while retaining the physical reference and sibling inspection records", async () => {
    const f = await fixture()
    const order = await approvedOrder(f)
    const lineId = order.lines[0].id
    const maker = await db.user.findUniqueOrThrow({ where: { id: f.reviewer.actorId }, select: { roles: { select: { id: true } } } })
    await db.role.updateMany({ where: { organizationId: f.organizationId, id: { in: maker.roles.map(role => role.id) } }, data: { permissions: { push: "purchasing.returns.post" } } })

    const draft: MixedDraft = {
      kind: "receiveMixed", orderId: order.id, supplierDeliveryReference: "BL-DÉPÔT-01",
      allocations: [
        { lineId, disposition: "ACCEPT", receivedQuantity: 2 },
        { lineId, disposition: "HOLD", receivedQuantity: 2, reason: "Packaging remains in independent review." },
        { lineId, disposition: "REJECT", receivedQuantity: 1, reason: "Transit damage made the unit unusable." },
      ],
    }
    const { command } = await reviewedCommand(draft, f.reviewer)
    const received = await confirmPurchaseReceiving(command, f.reviewer)
    if (received.kind !== "receiveMixed") throw new Error("Expected a mixed receipt decision.")
    const accepted = received.components.find(row => row.disposition === "RECEIVED")!
    const source = { orderId: order.id, receiptId: accepted.goodsReceiptId }
    const anchor = await db.goodsReceipt.findUniqueOrThrow({ where: { id: source.receiptId } })
    expect(anchor.supplierDeliveryReference).toBe(draft.supplierDeliveryReference)
    const review = await getPostedReceiptCorrectionReview(source, f.reviewer)
    const { requestId } = await requestPostedReceiptCorrection({
      ...source, reason: "Correct this posted allocation without altering the remaining delivery dispositions.",
      expectedRevision: review.revision, requestReference: randomUUID(),
    }, f.reviewer)
    await approvePostedReceiptCorrection({ ...source, requestId, expectedRevision: review.revision }, f.buyer)

    const retained = await getPurchaseReceivingWorkbench(order.id, f.reviewer)
    const expected = received.components.map(row => ({ id: row.goodsReceiptId, status: row.disposition === "RECEIVED" ? "CANCELLED" : row.disposition }))
    expect(retained.receipts.map(row => ({ id: row.id, status: row.status }))).toEqual(expect.arrayContaining(expected))
    expect(retained.receipts.every(row => row.delivery?.id === received.deliveryId && row.delivery.supplierDeliveryReference === draft.supplierDeliveryReference)).toBe(true)
    expect(retained.lines[0]).toMatchObject({ received: "0", held: "2", available: "8" })
    const redelivery = { ...draft, supplierDeliveryReference: " bl-de\u0301po\u0302t-01 " }
    await expect(previewPurchaseReceiving(redelivery, f.reviewer)).rejects.toBeInstanceOf(DuplicateSupplierDeliveryReferenceError)
    await expect(confirmPurchaseReceiving(command, f.reviewer)).resolves.toEqual({ ...received, replayed: true })
  }, 180_000)

  const browserFixture = process.env.PURCHASE_RECEIVING_MIXED_BROWSER_FIXTURE
  if (browserFixture) it("seeds a new tracked order and two independent receivers for Chrome", async () => {
    const { f, order, orderLineId, expiryDate } = await trackedOrder()
    const [maker, checker] = await Promise.all([f.reviewer, f.buyer].map(async ({ actorId }) => {
      const password = `Synthetic-${randomUUID()}!`
      const hash = await hashPassword(password)
      const { email } = await db.user.update({ where: { id: actorId }, data: { password: hash }, select: { email: true } })
      await db.account.create({ data: { userId: actorId, accountId: actorId, providerId: "credential", password: hash } })
      return { actorId, email, password }
    }))
    writeFileSync(browserFixture, JSON.stringify({ organizationId: f.organizationId, orderId: order.id, orderNumber: order.orderNumber,
      locationId: f.locationId, itemId: f.itemId, supplierId: f.supplierId, orderLineId, expiryDate, maker, checker }), "utf8")
  })
})
