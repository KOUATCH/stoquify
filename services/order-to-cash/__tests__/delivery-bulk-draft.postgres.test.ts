import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { DELIVERY_BULK_HEADER } from "../delivery-bulk-intake.contracts"
import { createReviewedDeliveryBulkDraft, previewDeliveryBulkIntake, recoverReviewedDeliveryBulkDraft } from "../delivery-bulk-intake.service"
import { createDeliveryOrder } from "../delivery-order.service"
import { deliveryCreditFixture } from "./delivery-credit.fixture"

const suite = process.env.RUN_DELIVERY_BULK_DRAFT_POSTGRES === "1" ? describe : describe.skip

async function fixture() {
  const f = await deliveryCreditFixture()
  const sku = `ITEM-${randomUUID()}`
  const customerCode = `CUSTOMER-${randomUUID()}`
  const unit = await db.unit.create({ data: { organizationId: f.organizationId, symbol: "ea", nameEn: "Each" } })
  await db.item.update({ where: { id: f.itemId }, data: { sku, unitId: unit.id } })
  await db.customer.update({ where: { id: f.customerId }, data: { code: customerCode, isActive: true } })
  const table = (reference: string, extraLine = "") => [DELIVERY_BULK_HEADER, `${reference}\t${customerCode}\t${sku}\tea\t1`, extraLine].filter(Boolean).join("\n")
  const manual = (reference: string) => ({ ...f.sales, locationId: f.locationId, customerId: f.customerId,
    commandId: randomUUID(), externalReference: reference, lines: [{ itemId: f.itemId, quantity: "1" }],
  })
  const prepare = async (reference: string, exclusions: { line: number; reason: string }[] = []) => {
    const text = table(reference, exclusions.length ? `${reference}\t${customerCode}\tUNKNOWN\tea\t1` : "")
    const input = { locationId: f.locationId, text, exclusions }
    const preview = await previewDeliveryBulkIntake(input, f.sales)
    expect(preview.orders[0]).toMatchObject({ ready: true, priceRevision: expect.any(String) })
    return { ...input, commandId: randomUUID(), reference, customerCode, expectedPriceRevision: preview.orders[0].priceRevision! }
  }
  return { ...f, manual, prepare }
}

suite("PostgreSQL reviewed Trade Delivery drafts", () => {
  jest.setTimeout(120000)
  const previewFlag = process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED
  const draftsFlag = process.env.STOQUIFY_DELIVERY_BULK_DRAFTS_ENABLED

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect(url.hostname).toBe("127.0.0.1")
    expect(url.pathname.slice(1)).toMatch(/^stoquify_delivery_test_m08a_[a-f0-9]{8}$/)
    expect(url.port).toBe(process.env.DELIVERY_CREDIT_TEST_PORT)
    const [actual] = await db.$queryRaw<{ name: string; port: number; schema: string }[]>`
      SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`
    expect(actual).toEqual({ name: process.env.DELIVERY_CREDIT_TEST_DATABASE, port: Number(url.port), schema: "public" })
  })

  beforeEach(() => {
    process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED = "true"
    process.env.STOQUIFY_DELIVERY_BULK_DRAFTS_ENABLED = "true"
  })

  afterAll(async () => {
    if (previewFlag === undefined) delete process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED
    else process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED = previewFlag
    if (draftsFlag === undefined) delete process.env.STOQUIFY_DELIVERY_BULK_DRAFTS_ENABLED
    else process.env.STOQUIFY_DELIVERY_BULK_DRAFTS_ENABLED = draftsFlag
    await db.$disconnect()
  })

  it("claims each customer reference once across manual, bulk and parallel draft creation", async () => {
    const f = await fixture()
    const manual = f.manual("PO-manual")
    const native = await createDeliveryOrder(manual)
    expect((await createDeliveryOrder(manual)).order.id).toBe(native.order.id)
    await expect(createReviewedDeliveryBulkDraft(await f.prepare("PO-manual"), f.sales)).rejects.toThrow(/already uses/i)
    const bulk = await createReviewedDeliveryBulkDraft(await f.prepare("PO-bulk"), f.sales)
    await expect(createDeliveryOrder(f.manual("PO-bulk"))).rejects.toThrow(/already uses/i)

    const competing = await f.prepare("PO-parallel")
    const raced = await Promise.allSettled([createReviewedDeliveryBulkDraft(competing, f.sales), createDeliveryOrder(f.manual("PO-parallel"))])
    expect(raced.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(raced.find(result => result.status === "rejected")).toMatchObject({ reason: { message: expect.stringMatching(/already uses/i) } })
    expect(await db.salesOrder.count({ where: { organizationId: f.organizationId, channel: "DELIVERY" } })).toBe(3)
    const claims = await db.businessEvent.findMany({ where: { organizationId: f.organizationId, eventType: "delivery.order.external-reference.claimed" } })
    expect(claims).toHaveLength(3)
    expect(claims.every(claim => claim.status === "APPLIED")).toBe(true)
    expect(claims.map(claim => claim.sourceId)).toEqual(expect.arrayContaining([native.order.id, bulk.orderId]))
  })

  it("retains exclusion evidence, rejects stale prices, and recovers after pausing with no stock or credit effects", async () => {
    const f = await fixture()
    const where = { organizationId: f.organizationId }
    const beforeMovement = await db.inventoryTransaction.count({ where })
    const beforeJournals = await db.journalEntry.count({ where })
    const stale = await f.prepare("PO-stale")
    await db.item.update({ where: { id: f.itemId }, data: { sellingPrice: 95 } })
    await expect(createReviewedDeliveryBulkDraft(stale, f.sales)).rejects.toThrow(/details or catalog terms changed/i)

    const command = await f.prepare("PO-reviewed", [{ line: 3, reason: "Unrecognized product in customer order" }])
    const result = await createReviewedDeliveryBulkDraft(command, f.sales)
    const order = await db.salesOrder.findUniqueOrThrow({ where: { id: result.orderId }, include: { lines: true } })
    expect(order.status).toBe("DRAFT")
    expect(order.lines).toHaveLength(1)
    expect(order.lines[0].unitPrice.toFixed(2)).toBe("95.00")
    const receipt = await db.businessEvent.findFirstOrThrow({ where: { ...where, idempotencyKey: command.commandId } })
    expect(receipt.actorId).toBe(f.sales.actorId)
    expect(receipt.payload).toMatchObject({ bulkReview: {
      includedRows: [{ line: 2, itemId: f.itemId, unitPrice: "95.00" }],
      excludedRows: [{ line: 3, reason: "Unrecognized product in customer order", issues: ["ITEM"] }],
    } })
    expect(await db.inventoryTransaction.count({ where })).toBe(beforeMovement)
    expect(await db.journalEntry.count({ where })).toBe(beforeJournals)
    expect(await db.deliveryReservation.count({ where })).toBe(0)
    expect(await db.deliveryCreditExposure.count({ where })).toBe(0)

    await db.item.update({ where: { id: f.itemId }, data: { sellingPrice: 110 } })
    process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED = "false"
    process.env.STOQUIFY_DELIVERY_BULK_DRAFTS_ENABLED = "false"
    expect(await createReviewedDeliveryBulkDraft(command, f.sales)).toEqual({ ...result, replayed: true })
    expect(await recoverReviewedDeliveryBulkDraft({ commandId: command.commandId, locationId: command.locationId }, f.sales))
      .toEqual({ ...result, replayed: true })
    await expect(createReviewedDeliveryBulkDraft({ ...command, text: `${command.text}\n` }, f.sales)).rejects.toThrow(/does not match/i)
    await expect(createReviewedDeliveryBulkDraft({ ...command, commandId: randomUUID() }, f.sales)).rejects.toThrow(/paused/i)
  })
})
