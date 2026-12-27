import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { createPurchaseOrderFromLegacyIntent, savePurchaseAuthoring } from "@/services/purchase-order/purchase-order-authoring.service"
import { emptyPurchaseAuthoring } from "@/services/purchase-order/purchase-order-authoring-contracts"
import { CreatePurchaseOrderSchema } from "@/services/purchase-order/purchase-order.schemas"
import { fixture, today } from "./purchase-commercial-basis.fixture"

const describePostgres = process.env.RUN_PURCHASE_ORDER_RETRIES_POSTGRES === "1" ? describe : describe.skip
const permissions = ["purchases.orders.create", "purchases.orders.read", "purchases.orders.update"]
const originalFlags = {
  ui: process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED,
  writes: process.env.PURCHASE_ORDER_AUTHORING_WRITES_ENABLED,
}

function setFlags(ui?: string, writes?: string) {
  if (ui === undefined) delete process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED
  else process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED = ui
  if (writes === undefined) delete process.env.PURCHASE_ORDER_AUTHORING_WRITES_ENABLED
  else process.env.PURCHASE_ORDER_AUTHORING_WRITES_ENABLED = writes
}

async function setup() {
  const f = await fixture()
  const actor = { ...f.buyer, permissions, orgId: f.organizationId, userId: f.buyer.actorId }
  const reviewer = { ...f.reviewer, permissions, orgId: f.organizationId, userId: f.reviewer.actorId }
  const payload = {
    organizationId: f.organizationId, createdById: actor.userId, supplierId: f.supplierId, locationId: f.locationId,
    date: today(), expectedDeliveryDate: today(), notes: "Original terms", shippingCost: 12.50,
    orderLines: [{ itemId: f.itemId, quantity: 2, unitPrice: 40, taxRate: 10, discount: 4 }],
  }
  return { f, actor, reviewer, payload }
}

describePostgres("purchase-order retry receipts on PostgreSQL", () => {
  beforeAll(async () => {
    const database = process.env.PURCHASING_RETRIES_TEST_DATABASE ?? ""
    const target = new URL(process.env.DATABASE_URL ?? "")
    if (!/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(database) || process.env.NODE_ENV !== "test"
      || target.hostname !== "127.0.0.1" || target.pathname !== `/${database}` || target.searchParams.get("schema") !== "public") {
      throw new Error("An explicitly named disposable purchasing database is required")
    }
    const [current] = await db.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`
    expect(current.database).toBe(database)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })

  beforeEach(() => setFlags("false", "false"))
  afterEach(() => setFlags(originalFlags.ui, originalFlags.writes))
  afterAll(async () => { await db.$disconnect() })

  it("commits one order and one numbered receipt under concurrent creates, changed payloads, and flag transitions", async () => {
    const { f, actor, reviewer, payload } = await setup()
    const id = randomUUID()
    const command = { id, kind: "create" as const, payload }
    const [first, second] = await Promise.all([
      createPurchaseOrderFromLegacyIntent(actor, command),
      createPurchaseOrderFromLegacyIntent(actor, command),
    ])
    expect(first).toMatchObject({ requestReference: id, orderId: expect.any(String), orderNumber: expect.any(String) })
    expect(first).toEqual(second)
    setFlags("true", "true")
    await expect(createPurchaseOrderFromLegacyIntent(actor, command)).resolves.toEqual(first)
    await expect(savePurchaseAuthoring(actor, { id, expectedRevision: 0, title: "Conflicting draft", content: emptyPurchaseAuthoring() })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    const draftId = randomUUID()
    await savePurchaseAuthoring(actor, { id: draftId, expectedRevision: 0, title: "Reserved draft", content: emptyPurchaseAuthoring() })
    await expect(createPurchaseOrderFromLegacyIntent(reviewer, { ...command, id: draftId })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    setFlags("true", "false")
    await expect(createPurchaseOrderFromLegacyIntent(actor, { id, kind: "create" })).resolves.toEqual(first)
    await expect(createPurchaseOrderFromLegacyIntent(actor, { ...command, payload: { ...payload, notes: "Different" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(createPurchaseOrderFromLegacyIntent(reviewer, { id, kind: "create" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    const otherOrg = await setup()
    await expect(createPurchaseOrderFromLegacyIntent(otherOrg.actor, { id, kind: "create" })).resolves.toBeNull()
    const records = await db.businessEvent.findMany({ where: { organizationId: f.organizationId, idempotencyKey: `purchase-order-authoring-intent:${id}` } })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ eventType: "purchase_order.authoring_intent", schemaVersion: 2, status: "APPLIED", sourceId: first?.orderId })
    expect(await db.purchaseOrder.count({ where: { organizationId: f.organizationId } })).toBe(1)
    await db.session.delete({ where: { id: actor.sessionId } })
    await expect(createPurchaseOrderFromLegacyIntent(actor, { id, kind: "create" })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("rolls back the new PO number when PostgreSQL rejects the result receipt", async () => {
    const { f, actor, payload } = await setup()
    const id = randomUUID(), trigger = "po_retry_" + id.replaceAll("-", "")
    const command = { id, kind: "create" as const, payload }
    const sequence = { organizationId: f.organizationId, documentType: "PURCHASE_ORDER", scopeKey: "GLOBAL" }
    await db.$executeRawUnsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."idempotencyKey" = 'purchase-order-authoring-intent:${id}' THEN RAISE EXCEPTION 'Synthetic PO receipt failure'; END IF;
        RETURN NEW;
      END $$`)
    try {
      await db.$executeRawUnsafe(`CREATE TRIGGER ${trigger} BEFORE INSERT ON business_events FOR EACH ROW EXECUTE FUNCTION ${trigger}()`)
      await expect(createPurchaseOrderFromLegacyIntent(actor, command)).rejects.toThrow()
      expect(await db.purchaseOrder.count({ where: { organizationId: f.organizationId } })).toBe(0)
      expect(await db.documentSequence.findFirst({ where: sequence })).toBeNull()
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigger} ON business_events`)
      await db.$executeRawUnsafe(`DROP FUNCTION ${trigger}()`)
    }
    const result = await createPurchaseOrderFromLegacyIntent(actor, command)
    expect(result?.orderNumber).toBe("PO-000001")
    await expect(createPurchaseOrderFromLegacyIntent(actor, command)).resolves.toEqual(result)
    expect((await db.documentSequence.findFirstOrThrow({ where: sequence })).nextValue).toBe(2)
  })

  it("recovers the same clone after its source changes, rejects reuse, and preserves quoted amounts", async () => {
    const { f, actor, payload } = await setup()
    const source = (await createPurchaseOrderFromLegacyIntent(actor, { id: randomUUID(), kind: "create", payload }))!
    const command = { id: randomUUID(), kind: "clone" as const, payload: { id: source.orderId, organizationId: f.organizationId } }
    const [first, second] = await Promise.all([
      createPurchaseOrderFromLegacyIntent(actor, command),
      createPurchaseOrderFromLegacyIntent(actor, command),
    ])
    expect(first).toEqual(second)
    expect(first?.orderNumber).not.toEqual(source.orderNumber)
    const stored = await db.purchaseOrder.findUniqueOrThrow({ where: { id: first!.orderId }, include: { lines: true } })
    expect(stored.status).toBe("DRAFT")
    expect(stored.total.toFixed(2)).toBe("96.50")
    expect(stored.lines[0].receivedQuantity.isZero()).toBe(true)
    await db.purchaseOrder.update({ where: { id: source.orderId }, data: { deletedAt: new Date(), notes: "Changed after creation" } })
    await expect(createPurchaseOrderFromLegacyIntent(actor, command)).resolves.toEqual(first)
    await expect(createPurchaseOrderFromLegacyIntent(actor, { ...command, payload: { ...command.payload, overrides: { notes: "Different" } } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(createPurchaseOrderFromLegacyIntent(actor, { id: command.id, kind: "create" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(createPurchaseOrderFromLegacyIntent(actor, { ...command, id: randomUUID(), recoverOnly: true })).resolves.toBeNull()
    expect(await db.purchaseOrder.count({ where: { organizationId: f.organizationId } })).toBe(2)
  })

  it("recovers a previously retained v1 intent and rolls back a rejected new order without leaving evidence", async () => {
    const { f, actor, payload } = await setup()
    const id = randomUUID()
    const invalid = { id, kind: "create" as const, payload: { ...payload, supplierId: randomUUID() } }
    await expect(createPurchaseOrderFromLegacyIntent(actor, { id, kind: "create" })).resolves.toBeNull()
    await expect(createPurchaseOrderFromLegacyIntent(actor, invalid)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(await db.businessEvent.count({ where: { organizationId: f.organizationId, idempotencyKey: `purchase-order-authoring-intent:${id}` } })).toBe(0)
    const legacyId = randomUUID()
    await db.$transaction(async tx => {
      const content = { supplierId: payload.supplierId, locationId: payload.locationId, date: payload.date,
        expectedDeliveryDate: payload.expectedDeliveryDate, paymentTerms: "Net 30 days", notes: payload.notes,
        shippingCost: "12.5", orderLines: [{ itemId: f.itemId, quantity: "2", unitPrice: "40", taxRate: "10", discount: "4", notes: "" }] }
      const { event } = await recordBusinessEventInTx(tx, { actorId: actor.userId, organizationId: f.organizationId, eventSource: "INTERNAL",
        eventType: "purchase_order.authoring_intent", schemaVersion: 1, idempotencyKey: `purchase-order-authoring-intent:${legacyId}`, occurredAt: new Date(),
        payload: { draftId: legacyId, kind: "create", inputHash: hashBusinessPayload({ version: 1, kind: "create", payload: CreatePurchaseOrderSchema.parse(payload) }), content }, outboxMessages: [] })
      await markBusinessEventAppliedInTx(tx, f.organizationId, event.id)
    })
    const retained = await createPurchaseOrderFromLegacyIntent(actor, { id: legacyId, kind: "create" })
    await expect(createPurchaseOrderFromLegacyIntent(actor, { id: legacyId, kind: "create", payload })).resolves.toEqual(retained)
    const replaced = await createPurchaseOrderFromLegacyIntent(actor, { id, kind: "create", payload })
    expect(replaced?.orderId).not.toBe(retained?.orderId)
    expect(await db.purchaseOrder.count({ where: { organizationId: f.organizationId } })).toBe(2)
  })
})
