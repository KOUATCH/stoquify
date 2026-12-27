import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { serialGroup, lot, expiry } from "@/services/inventory/__tests__/tracked-stock-transfer.fixture"
import {
  confirmDeliveryOrder,
  postDeliveryGoodsIssue,
  createDeliveryBillingOutcome,
} from "../delivery-order.service"
import {
  cancelDeliveryBackorder,
  dispatchDeliveryShipment,
  readAcceptedShipmentForBillingInTx,
  readDeliveryShipmentWorkbench,
  receiveRefusedDelivery,
  recordDeliveryProof,
} from "../delivery-shipment.service"
import { readRemainingShipmentCreditInTx } from "../delivery-shipment-credit.service"
import { deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"
import {
  shipmentTradeFixture as ten,
  grantShipmentFixtureRoles as grant,
  closedShipmentFixturePeriod,
} from "./delivery-shipment.fixture"
import { receivedAtB } from "./delivery-tracked.fixture"
import type { DeliveryActor } from "../delivery-authority"

const suite = process.env.RUN_M10B_SHIPMENT_POSTGRES === "1" ? describe : describe.skip
const actor = ({ actorId, organizationId, sessionToken, sessionId }: DeliveryActor) => ({
  actorId,
  organizationId,
  sessionToken,
  sessionId,
})
const cmd = (a: DeliveryActor, order: { id: string; version: number }) => ({
  ...actor(a),
  salesOrderId: order.id,
  expectedVersion: order.version,
  commandId: randomUUID(),
})
async function view(a: DeliveryActor, id: string) {
  const result = await readDeliveryShipmentWorkbench({ ...actor(a), salesOrderId: id })
  if (!result) throw new Error("Expected shipment workbench")
  return result
}
async function stock(f: DeliveryFixture) {
  const l = await db.inventoryLevel.findUniqueOrThrow({
    where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } },
  })
  return [l.quantityOnHand, l.quantityReserved, l.quantityAvailable, l.totalValue].map((q) => q.toNumber())
}
const nowOrder = (id: string) =>
  db.salesOrder.findUniqueOrThrow({ where: { id }, select: { id: true, version: true, status: true } })
suite("partial shipment custody with retained receipt proof on PostgreSQL", () => {
  jest.setTimeout(180000)
  const original = process.env.TRADE_PARTIAL_FULFILMENT_ENABLED
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect([
      process.env.NODE_ENV,
      url.hostname,
      url.port,
      url.pathname,
      url.searchParams.get("schema") ?? "public",
    ]).toEqual(["test", "127.0.0.1", "62386", "/stoquify_shipment_test_m10b_4f9d837a", "public"])
    expect(
      await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema,to_regprocedure('check_split_bill_acceptance()') IS NOT NULL AS ready`,
    ).toEqual([{ name: "stoquify_shipment_test_m10b_4f9d837a", port: 62386, schema: "public", ready: true }])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  beforeEach(() => {
    process.env.TRADE_PARTIAL_FULFILMENT_ENABLED = "true"
  })
  afterAll(async () => {
    if (original === undefined) delete process.env.TRADE_PARTIAL_FULFILMENT_ENABLED
    else process.env.TRADE_PARTIAL_FULFILMENT_ENABLED = original
    await db.$disconnect()
  })

  it("keeps four unshipped separate from one refused, returns original value once, and releases only the selected remaining credit", async () => {
    const f = await ten(),
      draft = await deliveryDraft(f, "10"),
      confirmed = (await confirmDeliveryOrder(cmd(f.sales, draft))).order
    const line = confirmed.lines[0].id,
      id = draft.id,
      base = { salesOrderLineId: line, quantity: "6" }
    const first = { ...cmd(f.warehouse, confirmed), lines: [base] }
    expect(await stock(f)).toEqual([10, 10, 0, 1000])
    await expect(dispatchDeliveryShipment({ ...first, ...actor(f.otherSiteManager) })).rejects.toThrow()
    const [a, b] = await Promise.all([dispatchDeliveryShipment(first), dispatchDeliveryShipment(first)])
    expect(a.resultId).toBe(b.resultId)
    expect([a.replayed, b.replayed].sort()).toEqual([false, true])
    expect(await stock(f)).toEqual([4, 4, 0, 400])
    let wb = await view(f.sales, id),
      shipped = wb.shipments[0]
    expect(wb.lines[0]).toMatchObject({ unshipped: "4.000", awaitingProof: "6.000", accepted: "0.000" })
    expect(shipped.cost).toBeNull()
    expect((await view(f.billing, id)).shipments[0].cost).toBe("600.00")
    await expect(dispatchDeliveryShipment({ ...first, lines: [{ ...base, quantity: "5" }] })).rejects.toThrow(
      /retry/i,
    )
    process.env.TRADE_PARTIAL_FULFILMENT_ENABLED = "false"
    expect(await dispatchDeliveryShipment(first)).toMatchObject({
      replayed: true,
      resultId: a.resultId,
      locationId: f.locationId,
    })
    expect((await view(f.warehouse, id)).permissions.dispatch).toBe(true)
    await expect(
      dispatchDeliveryShipment({
        ...cmd(f.warehouse, await nowOrder(id)),
        lines: [{ ...base, quantity: "1" }],
      }),
    ).rejects.toThrow()
    const proof = {
      ...cmd(f.sales, await nowOrder(id)),
      shipmentId: a.resultId,
      recipientName: "Fixture customer",
      proofReference: "Signed receipt 61",
      lines: [
        {
          shipmentLineId: shipped.id,
          acceptedQuantity: "5",
          refusedQuantity: "1",
          refusalReason: "Damaged package",
        },
      ],
    }
    await expect(recordDeliveryProof({ ...proof, ...actor(f.denied) })).rejects.toThrow()
    const committed = await recordDeliveryProof(proof)
    expect((await recordDeliveryProof(proof)).resultId).toBe(committed.resultId)
    wb = await view(f.sales, id)
    expect(wb.lines[0]).toMatchObject({
      unshipped: "4.000",
      accepted: "5.000",
      replacementDue: "1.000",
      returnDue: "1.000",
      billed: "0.000",
    })
    const billable = await db.$transaction((tx) =>
      readAcceptedShipmentForBillingInTx(tx, {
        organizationId: f.organizationId,
        salesOrderId: id,
        proofId: committed.resultId,
      }),
    )
    expect(billable.invoiceSourceKey).toBe("delivery-proof:" + committed.resultId)
    expect(billable.lines.map((l) => [l.acceptedQuantity.toNumber(), l.acceptedCost.toNumber()])).toEqual([
      [5, 500],
    ])
    expect(await stock(f)).toEqual([4, 4, 0, 400])
    const inspected = {
      ...cmd(f.billing, await nowOrder(id)),
      shipmentLineId: shipped.id,
      quantity: "1",
      inspectionReference: "Bench inspection 71",
    }
    await db.role.update({
      where: { id: f.warehouse.roleId },
      data: { permissions: { push: "inventory.adjust.approve" } },
    })
    await expect(receiveRefusedDelivery({ ...inspected, ...actor(f.warehouse) })).rejects.toThrow(/another/i)
    const period = await closedShipmentFixturePeriod(f)
    jest.useFakeTimers({
      doNotFake: [
        "hrtime",
        "performance",
        "nextTick",
        "setImmediate",
        "clearImmediate",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "queueMicrotask",
      ],
      now: period.postingDate,
    })
    try {
      await expect(receiveRefusedDelivery(inspected)).rejects.toThrow(/closed|open/i)
    } finally {
      jest.useRealTimers()
    }
    expect(await stock(f)).toEqual([4, 4, 0, 400])
    expect((await db.accountingPeriod.findUniqueOrThrow({ where: { id: period.id } })).status).toBe("CLOSED")
    expect((await view(f.warehouse, id)).shipments[0].returnDueValue).toBeNull()
    expect((await view(f.billing, id)).shipments[0]).toMatchObject({
      canInspect: true,
      returnDueValue: { amount: "100.00", currency: "XAF" },
    })
    const restock = await receiveRefusedDelivery(inspected)
    expect((await receiveRefusedDelivery(inspected)).resultId).toBe(restock.resultId)
    expect(await stock(f)).toEqual([5, 4, 1, 500])
    expect((await view(f.billing, id)).shipments[0].returnDueValue).toEqual({
      amount: "0.00",
      currency: "XAF",
    })
    const returned = await db.journalEntry.findFirstOrThrow({
      where: { organizationId: f.organizationId, sourceId: restock.resultId },
      include: { lines: true },
    })
    expect(returned.lines.map((l) => [l.debit.toNumber(), l.credit.toNumber()]).sort()).toEqual(
      [
        [0, 100],
        [100, 0],
      ].sort(),
    )
    await expect(
      receiveRefusedDelivery({
        ...cmd(f.billing, await nowOrder(id)),
        shipmentLineId: shipped.id,
        quantity: "1",
        inspectionReference: "Already received",
      }),
    ).rejects.toThrow()
    const cancel = {
      ...cmd(f.sales, await nowOrder(id)),
      reason: "No replacement requested",
      lines: [{ salesOrderLineId: line, quantity: "1", replacementForLineId: shipped.id }],
    }
    await cancelDeliveryBackorder(cancel)
    expect((await cancelDeliveryBackorder(cancel)).replayed).toBe(true)
    expect((await view(f.sales, id)).lines[0]).toMatchObject({
      replacementDue: "0.000",
      returnDue: "0.000",
      unshipped: "4.000",
      cancelledReplacement: "1.000",
    })
    await cancelDeliveryBackorder({
      ...cmd(f.sales, await nowOrder(id)),
      reason: "Customer cancels remaining order",
      lines: [{ salesOrderLineId: line, quantity: "4" }],
    })
    expect(await stock(f)).toEqual([5, 0, 5, 500])
    expect((await nowOrder(id)).status).toBe("DELIVERED")
    const residual = await db.$transaction((tx) =>
      readRemainingShipmentCreditInTx(tx, {
        organizationId: f.organizationId,
        salesOrderId: id,
        customerId: f.customerId,
      }),
    )
    expect(
      [residual.originalAmount, residual.billed, residual.cancelled, residual.remaining].map((x) =>
        x.toNumber(),
      ),
    ).toEqual([720, 0, 360, 360])
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(0)
  })

  it("serializes competing dispatches and completes two physical shipments of six and four without creating an invoice", async () => {
    const f = await ten(),
      draft = await deliveryDraft(f, "10"),
      order = (await confirmDeliveryOrder(cmd(f.sales, draft))).order
    const id = order.id,
      line = order.lines[0].id,
      issue = { ...cmd(f.warehouse, order), lines: [{ salesOrderLineId: line, quantity: "6" }] }
    const both = await Promise.allSettled([
      dispatchDeliveryShipment(issue),
      dispatchDeliveryShipment({ ...issue, commandId: randomUUID() }),
    ])
    expect(both.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    for (const [i, qty] of ["6", "4"].entries()) {
      if (i)
        await dispatchDeliveryShipment({
          ...cmd(f.warehouse, await nowOrder(id)),
          lines: [{ salesOrderLineId: line, quantity: qty }],
        })
      const row = (await view(f.sales, id)).shipments.find((r) => !r.proofId)!
      await recordDeliveryProof({
        ...cmd(f.sales, await nowOrder(id)),
        shipmentId: row.shipmentId,
        recipientName: "Fixture recipient",
        proofReference: "POD " + i,
        lines: [{ shipmentLineId: row.id, acceptedQuantity: qty, refusedQuantity: "0" }],
      })
    }
    expect(await stock(f)).toEqual([0, 0, 0, 0])
    expect((await view(f.sales, id)).lines[0]).toMatchObject({
      unshipped: "0.000",
      accepted: "10.000",
      billed: "0.000",
      returnDue: "0.000",
    })
    expect((await nowOrder(id)).status).toBe("DELIVERED")
    expect(await db.deliveryGoodsIssue.count({ where: { salesOrderId: id } })).toBe(2)
    await expect(createDeliveryBillingOutcome(cmd(f.billing, await nowOrder(id)))).rejects.toThrow(
      /shipment fulfilment/i,
    )
    await expect(postDeliveryGoodsIssue(cmd(f.warehouse, await nowOrder(id)))).rejects.toThrow(
      /shipment fulfilment/i,
    )
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(0)
  })

  it("preserves serial and lot identities, rejects fractional serials and releases only inspected returns", async () => {
    const { trade: f } = await receivedAtB("serial", 0.04)
    await grant(f)
    const draft = await deliveryDraft(f, "2"),
      line = draft.lines[0].id,
      id = draft.id
    const order = (
      await confirmDeliveryOrder({
        ...cmd(f.sales, draft),
        picks: [{ lineId: line, quantity: 2, allocations: serialGroup("S1", "S2") }],
      })
    ).order
    const selected = (await view(f.warehouse, id)).reservedPicks.find((r) => r.serialNumber === "S2")!
    await dispatchDeliveryShipment({
      ...cmd(f.warehouse, order),
      lines: [{ salesOrderLineId: line, quantity: "1", picks: [{ pickId: selected.id, quantity: "1" }] }],
    })
    const row = (await view(f.sales, id)).shipments[0],
      base = {
        ...cmd(f.sales, await nowOrder(id)),
        shipmentId: row.shipmentId,
        recipientName: "Warehouse customer",
        proofReference: "POD S2",
      }
    await expect(
      recordDeliveryProof({
        ...base,
        lines: [
          {
            shipmentLineId: row.id,
            acceptedQuantity: "0.5",
            refusedQuantity: "0.5",
            refusalReason: "Split serial",
          },
        ],
      }),
    ).rejects.toThrow()
    await recordDeliveryProof({
      ...base,
      lines: [
        {
          shipmentLineId: row.id,
          acceptedQuantity: "0",
          refusedQuantity: "1",
          refusalReason: "Customer refuses S2",
        },
      ],
    })
    await receiveRefusedDelivery({
      ...cmd(f.billing, await nowOrder(id)),
      shipmentLineId: row.id,
      quantity: "1",
      inspectionReference: "Inspected sealed S2",
    })
    expect(
      (
        await db.serialNumber.findFirstOrThrow({
          where: { organizationId: f.organizationId, serialNumber: "S2" },
        })
      ).status,
    ).toBe("AVAILABLE")
    const trace = await db.inventoryTransaction.findFirstOrThrow({
      where: { organizationId: f.organizationId, type: "SALES_RETURN", referenceId: line },
    })
    expect(trace.serialNumbers).toEqual(["S2"])
    expect(trace.batchNumber).toBe(lot)
    expect(trace.expiryDate).toEqual(new Date(expiry))
    await dispatchDeliveryShipment({
      ...cmd(f.warehouse, await nowOrder(id)),
      lines: [
        {
          salesOrderLineId: line,
          quantity: "1",
          replacementForLineId: row.id,
          replacementAllocations: serialGroup("S3"),
        },
      ],
    })
    expect((await view(f.sales, id)).lines[0]).toMatchObject({
      unshipped: "1.000",
      replacementDue: "0.000",
      awaitingProof: "1.000",
    })
    expect(
      (
        await db.serialNumber.findFirstOrThrow({
          where: { organizationId: f.organizationId, serialNumber: "S1" },
        })
      ).status,
    ).toBe("RESERVED")
    expect(
      (
        await db.serialNumber.findFirstOrThrow({
          where: { organizationId: f.organizationId, serialNumber: "S3" },
        })
      ).status,
    ).toBe("SOLD")
  })

  it("releases a wholly refused order only after its physical return and commercial cancellation", async () => {
    const f = await ten(),
      draft = await deliveryDraft(f, "1"),
      order = (await confirmDeliveryOrder(cmd(f.sales, draft))).order
    const id = order.id,
      salesOrderLineId = order.lines[0].id
    await dispatchDeliveryShipment({
      ...cmd(f.warehouse, order),
      lines: [{ salesOrderLineId, quantity: "1" }],
    })
    const row = (await view(f.sales, id)).shipments[0]
    const proof = await recordDeliveryProof({
      ...cmd(f.sales, await nowOrder(id)),
      shipmentId: row.shipmentId,
      recipientName: "Fixture customer",
      proofReference: "Entire parcel refused",
      lines: [
        {
          shipmentLineId: row.id,
          acceptedQuantity: "0",
          refusedQuantity: "1",
          refusalReason: "Wrong package",
        },
      ],
    })
    await expect(
      db.$transaction((tx) =>
        readAcceptedShipmentForBillingInTx(tx, {
          organizationId: f.organizationId,
          salesOrderId: id,
          proofId: proof.resultId,
        }),
      ),
    ).rejects.toThrow(/no eligible/i)
    await cancelDeliveryBackorder({
      ...cmd(f.sales, await nowOrder(id)),
      reason: "Customer declines replacement",
      lines: [{ salesOrderLineId, replacementForLineId: row.id, quantity: "1" }],
    })
    expect((await nowOrder(id)).status).toBe("PROCESSING")
    expect(await stock(f)).toEqual([9, 0, 9, 900])
    await receiveRefusedDelivery({
      ...cmd(f.billing, await nowOrder(id)),
      shipmentLineId: row.id,
      quantity: "1",
      inspectionReference: "Sealed unit inspected",
    })
    expect((await nowOrder(id)).status).toBe("CANCELLED")
    expect(await db.deliveryCreditExposure.findUniqueOrThrow({ where: { salesOrderId: id } })).toMatchObject({
      state: "RELEASED",
    })
    expect(await stock(f)).toEqual([10, 0, 10, 1000])
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(0)
  })

  it("admits exactly one delivery mode when an existing whole-order client races the first split dispatch", async () => {
    const f = await ten(),
      d = await deliveryDraft(f, "3"),
      o = (await confirmDeliveryOrder(cmd(f.sales, d))).order
    const full = cmd(f.warehouse, o),
      partial = { ...cmd(f.warehouse, o), lines: [{ salesOrderLineId: o.lines[0].id, quantity: "2" }] }
    const [legacy, split] = await Promise.allSettled([
      postDeliveryGoodsIssue(full),
      dispatchDeliveryShipment(partial),
    ])
    expect([legacy.status, split.status].sort()).toEqual(["fulfilled", "rejected"])
    expect(await db.deliveryGoodsIssue.count({ where: { salesOrderId: o.id } })).toBe(1)
    if (legacy.status === "fulfilled") {
      expect(await stock(f)).toEqual([7, 0, 7, 700])
      expect(await readDeliveryShipmentWorkbench({ ...actor(f.sales), salesOrderId: o.id })).toBeNull()
      expect((await postDeliveryGoodsIssue(full)).replayed).toBe(true)
      await expect(
        dispatchDeliveryShipment({ ...partial, expectedVersion: (await nowOrder(o.id)).version }),
      ).rejects.toThrow()
    } else {
      expect(await stock(f)).toEqual([8, 1, 7, 800])
      expect((await view(f.sales, o.id)).lines[0]).toMatchObject({
        unshipped: "1.000",
        awaitingProof: "2.000",
        accepted: "0.000",
      })
      expect((await dispatchDeliveryShipment(partial)).replayed).toBe(true)
      await expect(postDeliveryGoodsIssue(cmd(f.warehouse, await nowOrder(o.id)))).rejects.toThrow(
        /shipment fulfilment/i,
      )
    }
  })

  it("retains a divided lot reservation, and preserves normal whole-order reading for legacy issues", async () => {
    const { trade: f } = await receivedAtB("lot")
    const draft = await deliveryDraft(f, "3"),
      line = draft.lines[0].id
    const order = (
      await confirmDeliveryOrder({
        ...cmd(f.sales, draft),
        picks: [
          { lineId: line, quantity: 3, allocations: [{ quantity: 3, batchNumber: lot, expiryDate: expiry }] },
        ],
      })
    ).order
    const before = await stock(f)
    const pick = (await view(f.warehouse, order.id)).reservedPicks[0]
    await dispatchDeliveryShipment({
      ...cmd(f.warehouse, order),
      lines: [{ salesOrderLineId: line, quantity: "1.5", picks: [{ pickId: pick.id, quantity: "1.5" }] }],
    })
    const wb = await view(f.warehouse, order.id)
    expect(wb.reservedPicks.map((p) => [p.quantity, p.batchNumber])).toEqual([["1.500", lot]])
    expect(wb.shipments[0]).toMatchObject({ quantity: "1.500", batchNumber: lot, expiryDate: expiry })
    const issued = (await view(f.billing, order.id)).shipments[0]
    expect(await stock(f)).toEqual([1.5, 1.5, 0, Number((before[3] - Number(issued.cost)).toFixed(2))])
    const legacy = await ten(),
      d = await deliveryDraft(legacy),
      o = (await confirmDeliveryOrder(cmd(legacy.sales, d))).order
    const original = cmd(legacy.warehouse, o)
    await postDeliveryGoodsIssue(original)
    expect((await postDeliveryGoodsIssue(original)).replayed).toBe(true)
    const billing = cmd(legacy.billing, await nowOrder(o.id))
    const bill = await createDeliveryBillingOutcome(billing)
    expect(bill.order.status).toBe("COMPLETED")
    expect((await createDeliveryBillingOutcome(billing)).replayed).toBe(true)
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: o.id } })).toBe(1)
    expect(await readDeliveryShipmentWorkbench({ ...actor(legacy.sales), salesOrderId: o.id })).toBeNull()
    await expect(
      readDeliveryShipmentWorkbench({ ...actor(legacy.sales), salesOrderId: order.id }),
    ).rejects.toThrow()
  })
})
