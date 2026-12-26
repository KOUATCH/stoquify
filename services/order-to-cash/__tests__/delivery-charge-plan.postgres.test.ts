import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { prepareDeliveryChargePlan, approveDeliveryChargePlan } from "../delivery-charge-plan.service"
import { deliveryCreditFixture, deliveryDraft } from "./delivery-credit.fixture"
import { cancelDeliveryOrder, confirmDeliveryOrder } from "../delivery-order.service"

const suite = process.env.RUN_M10C_CHARGE_POSTGRES === "1" ? describe : describe.skip
suite("immutable freight review on isolated PostgreSQL", () => {
  jest.setTimeout(180000)
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect([
      process.env.NODE_ENV,
      url.hostname,
      url.port,
      url.pathname,
      url.searchParams.get("schema") ?? "public",
    ]).toEqual(["test", "127.0.0.1", "62386", "/stoquify_transfer_damage_test_3c8f7ab2", "public"])
    expect(
      await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema,
      to_regprocedure('check_delivery_charge_approval()') IS NOT NULL AS ready`,
    ).toEqual([
      { name: "stoquify_transfer_damage_test_3c8f7ab2", port: 62386, schema: "public", ready: true },
    ])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(() => db.$disconnect())
  it("freezes the original terms and accepts one independently reviewed freight plan without a financial posting", async () => {
    const f = await deliveryCreditFixture(),
      order = await deliveryDraft(f)
    const request = {
      salesOrderId: order.id,
      commandId: randomUUID(),
      reference: "Agreed customer carriage 004",
      currency: "XAF",
      agreedTotal: "83.96",
      lines: [
        {
          salesOrderLineId: order.lines[0].id,
          freight: "10.03",
          freightTax: "1.93",
          taxReference: "Fixture signed VAT allocation",
        },
      ],
    }
    const [a, b] = await Promise.all([
      prepareDeliveryChargePlan(f.sales, request),
      prepareDeliveryChargePlan(f.sales, request),
    ])
    expect(a.planId).toBe(b.planId)
    expect([a.replayed, b.replayed].sort()).toEqual([false, true])
    await expect(
      prepareDeliveryChargePlan(f.sales, { ...request, reference: "Different quote" }),
    ).rejects.toThrow(/different/)
    await expect(
      prepareDeliveryChargePlan(f.sales, { ...request, commandId: randomUUID(), agreedTotal: "80.00" }),
    ).rejects.toThrow(/reconcile/)
    await expect(
      prepareDeliveryChargePlan(f.sales, {
        ...request,
        commandId: randomUUID(),
        lines: [{ ...request.lines[0], salesOrderLineId: "foreign-line" }],
      }),
    ).rejects.toThrow(/review|reconcile/i)
    const decision = { salesOrderId: order.id, planId: a.planId, commandId: randomUUID() }
    await db.role.update({
      where: { id: f.sales.roleId },
      data: { permissions: { push: "accounting.journal.post" } },
    })
    await expect(approveDeliveryChargePlan(f.sales, decision)).rejects.toThrow(/different Finance/)
    await expect(approveDeliveryChargePlan(f.denied, decision)).rejects.toThrow()
    const [c, d] = await Promise.all([
      approveDeliveryChargePlan(f.billing, decision),
      approveDeliveryChargePlan(f.billing, decision),
    ])
    expect([c.replayed, d.replayed].sort()).toEqual([false, true])
    const paused = process.env.TRADE_CHARGE_PLAN_REVIEW_ENABLED
    process.env.TRADE_CHARGE_PLAN_REVIEW_ENABLED = "false"
    try {
      await expect(approveDeliveryChargePlan(f.billing, decision)).resolves.toMatchObject({
        planId: a.planId,
        replayed: true,
      })
      await expect(
        prepareDeliveryChargePlan(f.sales, { ...request, commandId: randomUUID() }),
      ).rejects.toThrow(/paused/)
    } finally {
      process.env.TRADE_CHARGE_PLAN_REVIEW_ENABLED = paused
    }
    const [proof] = await db.$queryRaw<
      {
        freight: string
        freightTax: string
        agreedTotal: string
        originalTotal: string
        originalTax: string
        preparedById: string
        approvedById: string
        qty: string
      }[]
    >`
      SELECT p.freight::text,p."freightTax"::text,p."agreedTotal"::text,p."originalBasis"->>'total' AS "originalTotal",
        p."originalBasis"->>'merchandiseTax' AS "originalTax",p."originalBasis"->'lines'->0->>'quantity' AS qty,p."preparedById",a."approvedById"
      FROM delivery_order_charge_plans p JOIN delivery_order_charge_approvals a ON a."planId"=p.id WHERE p.id=${a.planId}`
    expect(proof).toEqual({
      freight: "10.03",
      freightTax: "1.93",
      agreedTotal: "83.96",
      originalTotal: "72.00",
      originalTax: "12.00",
      qty: "1.000",
      preparedById: f.sales.actorId,
      approvedById: f.billing.actorId,
    })
    await expect(
      db.$executeRaw`UPDATE delivery_order_charge_plans SET freight=0 WHERE id=${a.planId}`,
    ).rejects.toThrow(/immutable/i)
    const original = { salesOrderId: order.id, expectedVersion: order.version, commandId: randomUUID() }
    await expect(confirmDeliveryOrder({ ...f.sales, ...original })).rejects.toThrow(/freight|charge/i)
    expect(
      await db.deliveryReservation.count({
        where: { organizationId: f.organizationId, salesOrderId: order.id },
      }),
    ).toBe(0)
    expect(
      await db.deliveryBillingOutcome.count({
        where: { organizationId: f.organizationId, salesOrderId: order.id },
      }),
    ).toBe(0)
    await cancelDeliveryOrder({
      ...f.sales,
      ...original,
      commandId: randomUUID(),
      reason: "Recreate the pilot order",
    })
    expect((await db.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("CANCELLED")
  })
  it("holds changed currency or merchandise for review and leaves an uncharged sibling order usable", async () => {
    const f = await deliveryCreditFixture(),
      order = await deliveryDraft(f),
      sibling = await deliveryDraft(f)
    const request = {
      salesOrderId: order.id,
      commandId: randomUUID(),
      reference: "Fixture exemption",
      currency: "XAF",
      agreedTotal: "76.00",
      lines: [
        {
          salesOrderLineId: order.lines[0].id,
          freight: "4.00",
          freightTax: "0.00",
          taxReference: "Signed exempt freight",
        },
      ],
    }
    const charge = await prepareDeliveryChargePlan(f.sales, request)
    await db.salesOrderLine.update({ where: { id: order.lines[0].id }, data: { unitPrice: 61 } })
    await expect(
      approveDeliveryChargePlan(f.billing, {
        salesOrderId: order.id,
        commandId: randomUUID(),
        planId: charge.planId,
      }),
    ).rejects.toThrow(/changed/)
    const accepted = await confirmDeliveryOrder({
      ...f.sales,
      salesOrderId: sibling.id,
      commandId: randomUUID(),
      expectedVersion: sibling.version,
    })
    expect(accepted.order.status).toBe("CONFIRMED")
    const approvals = await db.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM delivery_order_charge_approvals WHERE "salesOrderId"=${order.id}`
    expect(approvals).toEqual([{ n: 0 }])
  })
})
