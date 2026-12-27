import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { serialGroup } from "@/services/inventory/__tests__/tracked-stock-transfer.fixture"
import type { DeliveryActor } from "../delivery-authority"
import { prepareDeliveryChargePlan, approveDeliveryChargePlan } from "../delivery-charge-plan.service"
import { confirmDeliveryOrder, postDeliveryGoodsIssue } from "../delivery-order.service"
import { billAcceptedDeliveryProof } from "../delivery-shipment-billing.service"
import {
  dispatchDeliveryShipment,
  readDeliveryShipmentWorkbench,
  recordDeliveryProof,
  cancelDeliveryBackorder,
} from "../delivery-shipment.service"
import { deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"
import { receivedAtB } from "./delivery-tracked.fixture"
import { certifyAndCloseShipmentPeriod } from "./delivery-shipment.fixture"

export async function assertCustomerReturnFixture() {
  const url = new URL(process.env.DATABASE_URL!)
  expect([
    process.env.NODE_ENV,
    url.hostname,
    url.port,
    url.pathname,
    url.searchParams.get("schema") ?? "public",
  ]).toEqual(["test", "127.0.0.1", "62417", "/stoquify_billed_return_test_m10c_49fa326b", "public"])
  expect(
    await db.$queryRaw`SELECT current_database() db,inet_server_port() port,current_schema() s,
    to_regclass('delivery_receivable_credit_evidence_v1') IS NOT NULL ready`,
  ).toEqual([{ db: "stoquify_billed_return_test_m10c_49fa326b", port: 62417, s: "public", ready: true }])
  expect(jest.isMockFunction(db.$transaction)).toBe(false)
}
const authority = ({ organizationId, actorId, sessionId, sessionToken }: DeliveryActor) => ({
  organizationId,
  actorId,
  sessionId,
  sessionToken,
})
async function command(a: DeliveryActor, salesOrderId: string) {
  const { version } = await db.salesOrder.findUniqueOrThrow({
    where: { id: salesOrderId },
    select: { version: true },
  })
  return { ...authority(a), salesOrderId, commandId: randomUUID(), expectedVersion: version }
}

async function invoiceSerials(
  f: DeliveryFixture,
  salesOrderId: string,
  salesOrderLineId: string,
  serials: string[],
) {
  const viewInput = { ...authority(f.warehouse), salesOrderId }
  const view = await readDeliveryShipmentWorkbench(viewInput)
  const picks = serials.map((sn) => ({
    pickId: view!.reservedPicks.find((p) => p.serialNumber === sn)!.id,
    quantity: "1",
  }))
  const shipped = await dispatchDeliveryShipment({
    ...(await command(f.warehouse, salesOrderId)),
    lines: [{ salesOrderLineId, quantity: String(serials.length), picks }],
  })
  const rows = (await readDeliveryShipmentWorkbench(viewInput))!.shipments.filter(
    (s) => s.shipmentId === shipped.resultId,
  )
  expect(rows).toHaveLength(serials.length)
  const proof = await recordDeliveryProof({
    ...(await command(f.sales, salesOrderId)),
    shipmentId: shipped.resultId,
    recipientName: "Original customer",
    proofReference: "Original receipt " + randomUUID(),
    lines: rows.map((s) => ({ shipmentLineId: s.id, acceptedQuantity: "1", refusedQuantity: "0" })),
  })
  const invoice = await billAcceptedDeliveryProof({
    ...(await command(f.billing, salesOrderId)),
    proofId: proof.resultId,
  })
  return { ...invoice, shipmentLineId: rows[0].id }
}

async function historicalInvoice(at: Date, correctionStart: Date, final: "CANCEL" | "INVOICE") {
  jest.useFakeTimers({
    now: at,
    doNotFake: [
      "nextTick",
      "performance",
      "hrtime",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  })
  try {
    const { trade: f } = await receivedAtB("serial", 66.3)
    const { organizationId } = f
    await db.role.update({
      where: { id: f.warehouse.roleId },
      data: { permissions: { push: "inventory.adjust.approve" } },
    })
    await db.role.update({
      where: { id: f.sales.roleId },
      data: { permissions: { push: "sales.orders.cancel" } },
    })
    const [item, period] = await Promise.all([
      db.item.findUniqueOrThrow({ where: { id: f.itemId }, select: { sku: true, taxRateId: true } }),
      db.accountingPeriod.findFirstOrThrow({ where: { organizationId } }),
    ])
    await db.taxRate.update({ where: { id: item.taxRateId! }, data: { rate: 19.25 } })
    await db.item.update({ where: { id: f.itemId }, data: { sellingPrice: 66.66 } })
    await db.chartOfAccount.createMany({
      data: [
        {
          organizationId,
          code: "TEST_FREIGHT_SALE",
          mappingKey: "FREIGHT_REVENUE",
          nameEn: "Approved test freight",
          type: "REVENUE",
          normalBalance: "CREDIT",
          currency: "XAF",
        },
        {
          organizationId,
          code: "TEST_FREIGHT_TAX",
          mappingKey: "OUTPUT_FREIGHT_VAT",
          nameEn: "Approved test freight tax",
          type: "LIABILITY",
          normalBalance: "CREDIT",
          currency: "XAF",
        },
      ],
    })
    await db.accountingPeriod.update({
      where: { id: period.id },
      data: { endDate: new Date(+correctionStart - 1), name: "Signed original invoice period" },
    })
    let fiscalYearId = period.fiscalYearId
    if (at.getUTCFullYear() !== correctionStart.getUTCFullYear()) {
      const fiscal = await db.fiscalYear.create({
        data: {
          organizationId,
          name: "Correction fiscal year",
          startDate: correctionStart,
          endDate: new Date(Date.UTC(correctionStart.getUTCFullYear(), 11, 31)),
        },
      })
      fiscalYearId = fiscal.id
    }
    const open = await db.accountingPeriod.create({
      data: {
        organizationId,
        fiscalYearId,
        periodNumber: 2,
        name: "Open correction month",
        startDate: correctionStart,
        endDate: new Date(
          Date.UTC(correctionStart.getUTCFullYear(), correctionStart.getUTCMonth() + 1, 0, 23, 59, 59, 999),
        ),
      },
    })
    const order = await deliveryDraft(f, "3"),
      lineId = order.lines[0].id
    const cmd = await prepareDeliveryChargePlan(f.sales, {
      commandId: randomUUID(),
      salesOrderId: order.id,
      reference: "Customer-approved carriage",
      currency: "XAF",
      agreedTotal: order.total.plus("11.96").toFixed(2),
      lines: [
        {
          salesOrderLineId: lineId,
          freight: "10.03",
          freightTax: "1.93",
          taxReference: "Explicit fixture carriage tax",
        },
      ],
    })
    await approveDeliveryChargePlan(f.billing, {
      commandId: randomUUID(),
      salesOrderId: order.id,
      planId: cmd.planId,
    })
    const confirm = {
      ...(await command(f.sales, order.id)),
      approvedChargePlanId: cmd.planId,
      picks: [{ lineId, quantity: 3, allocations: serialGroup("S1", "S2", "S3") }],
    }
    expect((await confirmDeliveryOrder(confirm)).order.status).toBe("CONFIRMED")
    expect((await confirmDeliveryOrder(confirm)).replayed).toBe(true)
    await expect(postDeliveryGoodsIssue(await command(f.warehouse, order.id))).rejects.toThrow(/shipment/i)
    const original = await invoiceSerials(f, order.id, lineId, ["S2"])
    expect(original.totalAmount).toBe("83.47")
    if (final === "INVOICE") {
      const tail = await invoiceSerials(f, order.id, lineId, ["S1", "S3"])
      expect(tail.totalAmount).toBe(order.total.plus("11.96").minus(original.totalAmount).toFixed(2))
    } else {
      const pending = (await readDeliveryShipmentWorkbench({
        ...authority(f.warehouse),
        salesOrderId: order.id,
      }))!.reservedPicks
      await cancelDeliveryBackorder({
        ...(await command(f.sales, order.id)),
        reason: "Customer cancelled outstanding two serials",
        lines: [
          {
            salesOrderLineId: lineId,
            quantity: "2",
            picks: pending
              .filter((p) => p.serialNumber === "S1" || p.serialNumber === "S3")
              .map((p) => ({ pickId: p.id, quantity: "1" })),
          },
        ],
      })
    }
    const allocations = await db.$queryRaw<
      { freight: string; tax: string; qty: string }[]
    >`SELECT sum(freight)::text AS freight,sum("freightTax")::text AS tax,sum(quantity)::text AS qty FROM delivery_charge_allocations WHERE "salesOrderId"=${order.id}`
    expect(allocations).toEqual([{ freight: "10.03", tax: "1.93", qty: "3.000" }])
    return {
      f,
      ...original,
      serialNumber: "S2",
      itemSku: item.sku,
      closedPeriodId: period.id,
      openPeriodId: open.id,
    }
  } finally {
    jest.useRealTimers()
  }
}

/** Each call creates one independent organization and posts the original invoice before closing its period. */
export async function customerReturnFixture(
  final: "CANCEL" | "INVOICE" = "CANCEL",
  prepareBrowserDraft = false,
) {
  await assertCustomerReturnFixture()
  const now = new Date(),
    correctionStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 12))
  const x = await historicalInvoice(at, correctionStart, final)
  for (const a of [x.f.sales, x.f.warehouse, x.f.billing, x.f.denied, x.f.otherSiteManager]) {
    const session = await db.session.create({
      data: {
        userId: a.actorId,
        token: randomUUID(),
        expiresAt: new Date(+new Date() + 3600000),
        assuranceOrganizationId: a.organizationId,
        assuranceLevel: 1,
        assuranceMethod: "password",
        assuranceVerifiedAt: new Date(),
      },
    })
    a.sessionId = session.id
    a.sessionToken = session.token
  }
  const separate = prepareBrowserDraft ? await deliveryDraft(x.f, "1") : null
  await certifyAndCloseShipmentPeriod(x.f, { id: x.closedPeriodId })
  const period = await db.accountingPeriod.findUniqueOrThrow({ where: { id: x.closedPeriodId } })
  expect(period.status).toBe("CLOSED")
  return { ...x, separate, postingDate: now.toISOString().slice(0, 10) }
}
