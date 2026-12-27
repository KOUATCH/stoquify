import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { Prisma } from "@prisma/client"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { approvedOrder, fixture, invoiceDraft, receiptCommand, type Fixture } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmInvoiceMatchException, previewInvoiceMatchException } from "@/services/purchasing/invoice-match-exception.service"
import { confirmInvoicePreparation, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import { postPurchaseReturn, reversePurchaseReturn } from "@/services/purchasing/purchase-return-credit.service"
import { confirmPurchaseReceiving, previewPurchaseReceiving } from "../purchase-receiving-workbench.service"
import { loadPurchaseExceptions } from "../purchase-exceptions.service"
import { buildEnvelopePayload } from "../supplier-po-acknowledgement.service"

const orderRead = "purchases.orders.read"
const invoiceView = "purchasing.ap.invoice.view"
const invoicePrepare = "purchasing.ap.invoice.prepare"
const managerGrants = [orderRead, invoiceView, invoicePrepare, "purchasing.ap.match.review"]
const describePostgres = process.env.RUN_PURCHASE_EXCEPTIONS_POSTGRES === "1" ? describe : describe.skip

async function addInvitation(f: Fixture, orderId: string, issuedAt: Date, expiresAt: Date) {
  const order = await db.purchaseOrder.findUniqueOrThrow({ where: { id: orderId }, include: {
    organization: true, supplier: true, location: true,
    lines: { orderBy: { createdAt: "asc" }, include: { item: true } },
  } })
  const payload = buildEnvelopePayload(order)
  const contentHash = hashBusinessPayload(payload)
  const envelope = await db.supplierPoEnvelope.upsert({
    where: { organizationId_purchaseOrderId_contentHash: { organizationId: f.organizationId, purchaseOrderId: orderId, contentHash } },
    create: { organizationId: f.organizationId, purchaseOrderId: orderId, supplierId: f.supplierId, payload,
      sourceStateHash: hashBusinessPayload({ orderId, contentHash }), contentHash, idempotencyKey: randomUUID(), correlationId: randomUUID(),
      businessEventId: randomUUID(), createdById: f.buyer.actorId },
    update: {},
  })
  return db.supplierPoAccessToken.create({ data: { envelopeId: envelope.id, organizationId: f.organizationId,
    tokenHash: hashBusinessPayload(randomUUID()), jtiHash: hashBusinessPayload(randomUUID()), envelopeContentHash: contentHash,
    idempotencyKey: randomUUID(), correlationId: randomUUID(), businessEventId: randomUUID(),
    issuedAt, expiresAt, issuedById: f.buyer.actorId } })
}

async function sources() {
  const f = await fixture()
  const now = new Date()
  const order = await approvedOrder(f)
  const lateOrder = await db.purchaseOrder.update({ where: { id: order.id }, data: { expectedDeliveryDate: new Date(now.getTime() - 3 * 86400000) } })
  const invitation = await addInvitation(f, lateOrder.id, new Date(now.getTime() - 86400000), new Date(now.getTime() - 3600000))
  const heldOrder = await approvedOrder(f)
  const heldDraft = { kind: "receive" as const, orderId: heldOrder.id, inspectionOutcome: "INCOMPLETE" as const,
    inspectionReason: "Condition still requires review", items: [{ lineId: heldOrder.lines[0].id, receivedQuantity: 3 }] }
  const heldPreview = await previewPurchaseReceiving(heldDraft, f.reviewer)
  const held = await confirmPurchaseReceiving({ draft: heldDraft, expectedRevision: heldPreview.revision, idempotencyKey: randomUUID() }, f.reviewer)
  const receiptOrder = await approvedOrder(f)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, receiptOrder, 7), f.reviewer)
  const line = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
  const draft = invoiceDraft(f, [{ id: line.id, receivedQuantity: new Prisma.Decimal(2) }], false)
  const prepare = await previewInvoicePreparation(draft, f.buyer)
  const invoice = await confirmInvoicePreparation({ draft, expectedRevision: prepare.revision, idempotencyKey: randomUUID() }, f.buyer)
  const request = { kind: "request" as const, invoiceId: invoice.invoiceId, reason: "Synthetic tax variance needs review",
    evidenceReference: "https://example.invalid/synthetic-tax-variance", expiresAt: new Date(now.getTime() + 3600000).toISOString() }
  const review = await previewInvoiceMatchException(request, f.buyer)
  const exception = await confirmInvoiceMatchException({ draft: request, expectedRevision: review.revision, idempotencyKey: randomUUID() }, f.buyer)
  return { f, now, lateOrder, invitation, heldOrder, held, receiptOrder, receipt, line, invoice, exception }
}

async function browserActor(organizationId: string, code: string, permissions: readonly string[], actorId?: string) {
  const password = `Synthetic-${randomUUID()}!`
  const hash = await hashPassword(password)
  const role = await db.role.create({ data: { organizationId, code, nameEn: code, permissions: [...permissions] } })
  const user = actorId ? await db.user.update({ where: { id: actorId }, data: { password: hash, roles: { set: [{ id: role.id }] } } })
    : await db.user.create({ data: { organizationId, email: `${randomUUID()}@example.invalid`, name: code, password: hash,
      isActive: true, isVerified: true, emailVerified: true, mfaBackupCodes: [], roles: { connect: { id: role.id } } } })
  await db.account.create({ data: { userId: user.id, accountId: user.id, providerId: "credential", password: hash } })
  return { email: user.email, password, actorId: user.id }
}

describePostgres("purchasing exception register on PostgreSQL", () => {
  beforeAll(async () => {
    const database = process.env.PURCHASE_EXCEPTIONS_TEST_DATABASE ?? ""
    const target = new URL(process.env.DATABASE_URL ?? "")
    if (!/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(database) || process.env.NODE_ENV !== "test" ||
      !["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== `/${database}` || target.searchParams.get("schema") !== "public") {
      throw new Error("An explicitly named disposable purchase database is required")
    }
    const [current] = await db.$queryRaw<Array<{ database: string }>>`select current_database() as database`
    expect(current.database).toBe(database)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })

  afterAll(async () => { await db.$disconnect() })

  it("links five queues without exposing restricted queues, held capacity, or unrelated tenants", async () => {
    const { f, now, lateOrder, invitation, held, line, invoice } = await sources()
    const unrelated = await fixture()
    const data = await loadPurchaseExceptions({ organizationId: f.organizationId, permissions: managerGrants }, now)
    expect(data.queues.map(queue => queue.kind)).toEqual(["lateDelivery", "awaitingAcknowledgment", "heldReceipt", "invoiceMismatch", "receiptToInvoice"])
    expect(data.queues[0].rows).toMatchObject([{ id: lateOrder.id, since: lateOrder.expectedDeliveryDate?.toISOString(), ownerName: null }])
    expect(data.queues[1].rows).toMatchObject([{ id: lateOrder.id, since: invitation.expiresAt.toISOString(), ownerName: null }])
    expect(data.queues[2].rows).toMatchObject([{ id: held.goodsReceiptId, ownerName: null }])
    expect(data.queues[3].rows).toMatchObject([{ id: invoice.invoiceId, reviewRequested: true, amount: { value: "190.00", currency: "XAF" } }])
    expect(data.queues[4].rows).toMatchObject([{ id: line.id, quantity: "5", amount: { value: "525.00", currency: "XAF" } }])
    expect((await loadPurchaseExceptions({ organizationId: unrelated.organizationId, permissions: managerGrants }, now)).queues.every(queue => !queue.rows.length)).toBe(true)

    const visibleKinds = async (permissions: string[]) => (await loadPurchaseExceptions({ organizationId: f.organizationId, permissions }, now)).queues.map(queue => queue.kind)
    expect(await visibleKinds([orderRead])).toEqual(["lateDelivery", "awaitingAcknowledgment", "heldReceipt"])
    expect(await visibleKinds([invoiceView])).toEqual(["invoiceMismatch"])
    expect(await visibleKinds([invoicePrepare])).toEqual(["receiptToInvoice"])
    expect(await visibleKinds(["purchasing.ap.invoice.approve"])).toEqual([])

    await addInvitation(f, lateOrder.id, now, new Date(now.getTime() + 3600000))
    expect((await loadPurchaseExceptions({ organizationId: f.organizationId, permissions: [orderRead] }, now)).queues[1].rows).toEqual([])
  })

  it("reduces availability for an uninvoiced return and restores it on its retained reversal", async () => {
    const f = await fixture()
    const order = await approvedOrder(f)
    const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
    const line = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
    const getCapacity = async () => (await loadPurchaseExceptions({ organizationId: f.organizationId, permissions: [invoicePrepare] })).queues[0].rows
    expect(await getCapacity()).toMatchObject([{ id: line.id, quantity: "4", amount: { value: "420.00", currency: "XAF" } }])
    const returned = await postPurchaseReturn({ organizationId: f.organizationId, purchaseOrderId: order.id, goodsReceiptId: receipt.goodsReceiptId,
      postedById: f.reviewer.actorId, idempotencyKey: randomUUID(), reason: "Damaged unit returned", lines: [{ sourceGoodsReceiptLineId: line.id, quantity: 1 }] })
    expect(await getCapacity()).toMatchObject([{ id: line.id, quantity: "3", amount: { value: "315.00", currency: "XAF" } }])
    await reversePurchaseReturn({ organizationId: f.organizationId, purchaseReturnId: returned.purchaseReturn.id,
      postedById: f.reviewer.actorId, idempotencyKey: randomUUID(), reason: "Unit came back from supplier" })
    expect(await getCapacity()).toMatchObject([{ id: line.id, quantity: "4", amount: { value: "420.00", currency: "XAF" } }])
  })

  const browserFixture = process.env.PURCHASE_EXCEPTIONS_BROWSER_FIXTURE
  if (browserFixture) it("seeds genuine buyer, warehouse, and AP browser scenarios", async () => {
    const { f, lateOrder, heldOrder, held, receiptOrder, receipt, invoice } = await sources()
    const [manager, warehouse, payables] = await Promise.all([
      browserActor(f.organizationId, "EXCEPTION_MANAGER", managerGrants, f.reviewer.actorId),
      browserActor(f.organizationId, "EXCEPTION_WAREHOUSE", [orderRead, "purchases.orders.receive"]),
      browserActor(f.organizationId, "EXCEPTION_PAYABLES", [invoiceView, invoicePrepare], f.buyer.actorId),
    ])
    writeFileSync(browserFixture, JSON.stringify({ organizationId: f.organizationId, manager, warehouse, payables,
      lateOrderId: lateOrder.id, heldOrderId: heldOrder.id, heldReceiptId: held.goodsReceiptId,
      invoiceId: invoice.invoiceId, receiptOrderId: receiptOrder.id, receiptId: receipt.goodsReceiptId,
      labels: { lateOrder: lateOrder.orderNumber, heldReceipt: held.receiptNumber, invoice: invoice.invoiceNumber, receipt: receipt.receiptNumber },
    }), "utf8")
  })
})
