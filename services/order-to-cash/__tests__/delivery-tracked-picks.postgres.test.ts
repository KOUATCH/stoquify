import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { transitionStockTransfer } from "@/services/inventory/inventory-transfer-lifecycle.service"
import { createStockTransfer } from "@/services/inventory/inventory-transfer.service"
import { postPOSStockIssue } from "@/services/inventory/inventory-stock-event.service"
import { recordTransferDamage } from "@/services/inventory/transfer-damage.service"
import { transferDamageFixture } from "@/services/inventory/__tests__/transfer-damage.fixture"
import {
  command as transferCommand,
  expiry,
  lot,
  serialGroup,
} from "@/services/inventory/__tests__/tracked-stock-transfer.fixture"
import {
  confirmDeliveryOrder,
  postDeliveryGoodsIssue,
  cancelDeliveryOrder,
  createDeliveryBillingOutcome,
} from "../delivery-order.service"
import { readDeliveryPicks } from "../delivery-tracked-picks"
import { deliveryDraft, prepareTradeCustomer, deliveryCreditFixture } from "./delivery-credit.fixture"
import type { DeliveryActor } from "../delivery-authority"
import { assertTrackedTradeFixture, receivedAtB } from "./delivery-tracked.fixture"

const suite = process.env.RUN_TRACKED_TRADE_POSTGRES === "1" ? describe : describe.skip
const command = (actor: DeliveryActor, order: { id: string; version: number }) => ({
  ...actor,
  salesOrderId: order.id,
  expectedVersion: order.version,
  commandId: randomUUID(),
})
const selection = (order: { lines: { id: string }[] }, groups: ReturnType<typeof serialGroup>) => [
  {
    lineId: order.lines[0].id,
    quantity: groups.reduce((n, g) => n + g.quantity, 0),
    allocations: groups,
  },
]

suite("tracked trade custody on isolated PostgreSQL", () => {
  jest.setTimeout(150000)
  beforeAll(assertTrackedTradeFixture)
  const initial = process.env.TRACKED_TRADE_DELIVERIES_ENABLED
  beforeEach(() => {
    process.env.TRACKED_TRADE_DELIVERIES_ENABLED = "true"
  })
  afterAll(async () => {
    if (initial === undefined) delete process.env.TRACKED_TRADE_DELIVERIES_ENABLED
    else process.env.TRACKED_TRADE_DELIVERIES_ENABLED = initial
    await db.$disconnect()
  })

  it("issues received serials exactly once with their lot, expiry and residual carrying value", async () => {
    const { f, trade, received } = await receivedAtB("serial", 0.04)
    const order = await deliveryDraft(trade, "3")
    const picks = selection(order, serialGroup("S1", "S2", "S3"))
    await expect(confirmDeliveryOrder(command(trade.sales, order))).rejects.toThrow(/scan/i)
    const reserve = { ...command(trade.sales, order), picks }
    const reserved = (await confirmDeliveryOrder(reserve)).order
    expect((await confirmDeliveryOrder(reserve)).replayed).toBe(true)
    expect((await f.registry()).map((r) => r[1])).toEqual(["RESERVED", "RESERVED", "RESERVED"])
    const before = () => db.$transaction((tx) => readDeliveryPicks(tx, order))
    expect((await before()).map((p) => [p.state,p.issuedCurrency])).toEqual([["RESERVED",null],["RESERVED",null],["RESERVED",null]])
    await db.location.update({ where: { id: f.to }, data: { allowNegativeStock: true } })
    const saleId = randomUUID()
    await expect(
      postPOSStockIssue({
        organizationId: f.organizationId,
        saleId,
        locationId: f.to,
        orderNumber: saleId,
        actorId: trade.warehouse.actorId,
        lines: [{ itemId: f.itemId, quantity: 1, unitCost: 100 }],
      }),
    ).rejects.toThrow(/reserved|reservation/i)
    const recordedAt = new Date()
    await expect(
      db.inventoryTransaction.create({
        data: {
          organizationId: f.organizationId,
          itemId: f.itemId,
          locationId: f.to,
          createdById: trade.warehouse.actorId,
          type: "SALE",
          quantity: -1,
          unitCost: 100,
          totalCost: 100,
          balanceAfter: 2,
          referenceType: "SALES_ORDER",
          referenceId: saleId,
          serialNumbers: [],
          effectiveAt: recordedAt,
          recordedAt,
          timeProvenance: "EXPLICIT_SOURCE_TIME",
        },
      }),
    ).rejects.toThrow(/unreserved identities/i)
    expect(
      await db.inventoryTransaction.count({
        where: { organizationId: f.organizationId, referenceId: saleId },
      }),
    ).toBe(0)
    const attempt = { ...command(trade.warehouse, reserved), picks }
    await expect(postDeliveryGoodsIssue({ ...attempt, ...trade.otherSiteManager })).rejects.toThrow()
    await expect(
      postDeliveryGoodsIssue({ ...attempt, picks: selection(order, serialGroup("S1", "S2", "WRONG")) }),
    ).rejects.toThrow()
    await expect(
      postDeliveryGoodsIssue({
        ...attempt,
        picks: selection(order, [{ ...serialGroup("S1", "S2", "S3")[0], expiryDate: "2000-01-01" }]),
      }),
    ).rejects.toThrow(/expired/i)
    expect(await db.deliveryGoodsIssue.count({ where: { salesOrderId: order.id } })).toBe(0)
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: order.id } })).toBe(0)
    process.env.TRACKED_TRADE_DELIVERIES_ENABLED = "false"
    const posted = (await postDeliveryGoodsIssue(attempt)).order
    expect((await postDeliveryGoodsIssue(attempt)).replayed).toBe(true)
    await expect(
      postDeliveryGoodsIssue({ ...attempt, picks: selection(order, serialGroup("S1")) }),
    ).rejects.toThrow()
    const physical = await before()
    expect(physical.map(p => p.issuedCurrency)).toEqual(["XAF","XAF","XAF"])
    const values = physical.map((p) => p.issuedValue!.toNumber())
    expect(values).toEqual([100, 99.99, 100])
    const receiptLevel = await db.stockTransferAllocationReceipt.findMany({
      where: { organizationId: f.organizationId },
    })
    const receivedCents = receiptLevel.reduce((n, r) => n + Number(r.value.times(100)), 0)
    expect(physical.reduce((n, p) => n + Number(p.issuedValue!.times(100)), 0)).toBe(receivedCents)
    expect(new Set(physical.map((p) => p.issueMovementId)).size).toBe(3)
    const outgoing = await db.inventoryTransaction.findMany({
      where: { organizationId: f.organizationId, referenceId: order.lines[0].id, type: "SALE" },
    })
    expect(outgoing).toHaveLength(3)
    for (const pick of physical) {
      const movement = outgoing.find((m) => m.id === pick.issueMovementId)!
      expect(movement).toMatchObject({
        locationId: f.to,
        serialNumbers: [pick.serialNumber],
        batchNumber: lot,
        expiryDate: new Date(expiry),
      })
      expect(movement.totalCost.eq(pick.issuedValue!)).toBe(true)
    }
    expect((await f.registry()).map((r) => r[1])).toEqual(["SOLD", "SOLD", "SOLD"])
    expect(await f.position(received)).toEqual({ source: [0, 0], destination: [0, 0], transit: [0, 0] })
    const issue = posted.deliveryGoodsIssues[0]
    expect(Number(issue.totalCost.times(100))).toBe(receivedCents)
    const journal = await db.journalEntry.findUniqueOrThrow({
      where: { id: issue.journalEntryId! },
      include: { lines: true },
    })
    expect(journal.lines.map((l) => [l.debit.toNumber(), l.credit.toNumber()]).sort()).toEqual(
      [
        [0, receivedCents / 100],
        [receivedCents / 100, 0],
      ].sort(),
    )
  })

  it("links the received serial, sale movement and separate Finance invoice line durably", async () => {
    const { f, trade } = await receivedAtB()
    const sourceOrder = await deliveryDraft({ ...trade, locationId: f.locationId })
    await expect(
      confirmDeliveryOrder({
        ...command(trade.sales, sourceOrder),
        picks: selection(sourceOrder, serialGroup("S2")),
      }),
    ).rejects.toThrow()
    const order = await deliveryDraft(trade),
      picks = selection(order, serialGroup("S2"))
    const reserved = (await confirmDeliveryOrder({ ...command(trade.sales, order), picks })).order
    const posted = (await postDeliveryGoodsIssue({ ...command(trade.warehouse, reserved), picks })).order
    const bill = command(trade.billing, posted)
    await expect(createDeliveryBillingOutcome({ ...bill, ...trade.warehouse })).rejects.toThrow()
    await createDeliveryBillingOutcome(bill)
    expect((await createDeliveryBillingOutcome(bill)).replayed).toBe(true)
    const [pick] = await db.$transaction((tx) => readDeliveryPicks(tx, order))
    expect(pick).toMatchObject({ serialNumber: "S2", batchNumber: lot, expiry, state: "ISSUED" })
    const line = await db.deliveryBillingLine.findUniqueOrThrow({
      where: { id: pick.billingLineId! },
      include: { billingOutcome: true },
    })
    expect(line.salesOrderLineId).toBe(order.lines[0].id)
    expect(line.lineTotal.toNumber()).toBe(72)
    expect(line.billingOutcome.salesOrderId).toBe(order.id)
    expect(line.billingOutcome.postedById).toBe(trade.billing.actorId)
    expect((await f.registry()).map((r) => r[1])).toEqual(["AVAILABLE", "SOLD", "AVAILABLE"])
    const other = await deliveryDraft(trade)
    await expect(
      confirmDeliveryOrder({ ...command(trade.sales, other), picks: selection(other, serialGroup("S2")) }),
    ).rejects.toThrow(/unavailable/i)
    await expect(
      db.$executeRaw`UPDATE delivery_tracked_picks SET quantity=2 WHERE id=${pick.id} AND "organizationId"=${f.organizationId}`,
    ).rejects.toThrow()
    const [original] = await db.$transaction((tx) => readDeliveryPicks(tx, order))
    expect(original).toMatchObject({ id: pick.id, quantity: "1.000", billingLineId: line.id })
    await db.organization.update({ where: { id: trade.organizationId }, data: { currency: "EUR" } })
    const [historic] = await db.$transaction(tx => readDeliveryPicks(tx, order))
    expect(historic.issuedCurrency).toBe("XAF")
  })

  it("allows exactly one claimant when a transfer and sale compete for one received serial", async () => {
    const { f, trade } = await receivedAtB()
    const returnDraft = (
      await createStockTransfer({
        organizationId: f.organizationId,
        createdById: f.buyer.actorId,
        fromLocationId: f.to,
        toLocationId: f.locationId,
        lines: [{ itemId: f.itemId, requestedQuantity: 1 }],
      })
    ).transfer
    const returnSubmission = (
      await transitionStockTransfer(
        transferCommand(returnDraft, "SUBMIT", f.buyer.actorId, serialGroup("S1")),
      )
    ).transfer
    const approved = (
      await transitionStockTransfer(transferCommand(returnSubmission, "APPROVE", f.reviewer.actorId))
    ).transfer
    const order = await deliveryDraft(trade),
      reserve = { ...command(trade.sales, order), picks: selection(order, serialGroup("S1")) }
    const results = await Promise.allSettled([
      confirmDeliveryOrder(reserve).then(({ order: reserved }) =>
        postDeliveryGoodsIssue({ ...command(trade.warehouse, reserved), picks: reserve.picks }),
      ),
      transitionStockTransfer(transferCommand(approved, "DISPATCH", f.buyer.actorId)),
    ])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    const picked = await db.$transaction((tx) => readDeliveryPicks(tx, order))
    const [serial] = await f.registry()
    expect([picked.length, serial[1]]).toEqual(
      results[0].status === "fulfilled" ? [1, "SOLD"] : [0, "IN_TRANSIT"],
    )
    const winningMovements = await db.inventoryTransaction.findMany({ where: {
      organizationId:f.organizationId, itemId:f.itemId, locationId:f.to, serialNumbers:{has:"S1"},
      type:{in:["SALE","TRANSFER_OUT"]},
    } })
    expect(winningMovements).toHaveLength(1)
    expect(winningMovements[0].quantity.toNumber()).toBe(-1)
    expect(winningMovements[0].totalCost.toNumber()).toBe(100)
    expect(winningMovements[0].type).toBe(results[0].status==="fulfilled"?"SALE":"TRANSFER_OUT")
  })

  it("can sell the sound serial alongside two quarantined units at the same destination", async () => {
    const f = await transferDamageFixture()
    await transitionStockTransfer(
      transferCommand(f.transfer, "RECEIVE", f.receiverId, serialGroup(f.sound.serial)),
    )
    for (const unit of [f.releasable, f.discardable]) {
      const t = await db.stockTransfer.findUniqueOrThrow({
        where: { id: f.transfer.id },
        select: { updatedAt: true },
      })
      await recordTransferDamage(
        {
          operation: "INTAKE",
          organizationId: f.organizationId,
          transferId: f.transfer.id,
          allocationId: unit.allocationId,
          expectedUpdatedAt: t.updatedAt.toISOString(),
          requestId: randomUUID(),
          reason: "Damaged on arrival; isolated from saleable stock.",
          quantity: "1",
        },
        f.receiver,
      )
    }
    const trade = await prepareTradeCustomer({ ...f, locationId: f.destination }),
      order = await deliveryDraft(trade)
    await expect(
      confirmDeliveryOrder({
        ...command(trade.sales, order),
        picks: selection(order, serialGroup(f.releasable.serial)),
      }),
    ).rejects.toThrow(/unavailable/i)
    const picks = selection(order, serialGroup(f.sound.serial)),
      reserved = (await confirmDeliveryOrder({ ...command(trade.sales, order), picks })).order
    const posted = (await postDeliveryGoodsIssue({ ...command(trade.warehouse, reserved), picks })).order
    expect(posted.deliveryGoodsIssues[0].totalCost.toNumber()).toBe(100)
    const level = await db.inventoryLevel.findUniqueOrThrow({
      where: { itemId_locationId: { itemId: f.itemId, locationId: f.destination } },
    })
    expect(
      [level.quantityOnHand, level.totalValue, level.quantityQuarantined, level.quarantinedValue].map((n) =>
        n.toNumber(),
      ),
    ).toEqual([0, 0, 2, 200])
  })

  it("keeps a lot reservation out of competing trade and transfer dispatch, then releases it once when paused", async () => {
    const { f, trade } = await receivedAtB("lot")
    const group = [{ quantity: 2, batchNumber: lot, expiryDate: expiry }]
    const transfer = (
      await createStockTransfer({
        organizationId: f.organizationId,
        createdById: f.buyer.actorId,
        fromLocationId: f.to,
        toLocationId: f.locationId,
        lines: [{ itemId: f.itemId, requestedQuantity: 2 }],
      })
    ).transfer
    const sub = (await transitionStockTransfer(transferCommand(transfer, "SUBMIT", f.buyer.actorId, group)))
      .transfer
    const approved = (await transitionStockTransfer(transferCommand(sub, "APPROVE", f.reviewer.actorId)))
      .transfer
    const order = await deliveryDraft(trade, "2"),
      reserved = (
        await confirmDeliveryOrder({ ...command(trade.sales, order), picks: selection(order, group) })
      ).order
    const competing = await deliveryDraft(trade, "2")
    await expect(
      confirmDeliveryOrder({ ...command(trade.sales, competing), picks: selection(competing, group) }),
    ).rejects.toThrow(/insufficient/i)
    await expect(
      transitionStockTransfer(transferCommand(approved, "DISPATCH", f.buyer.actorId)),
    ).rejects.toThrow()
    process.env.TRACKED_TRADE_DELIVERIES_ENABLED = "false"
    await expect(
      confirmDeliveryOrder({ ...command(trade.sales, competing), picks: selection(competing, group) }),
    ).rejects.toThrow(/paused/i)
    const cancel = { ...command(trade.sales, reserved), reason: "Customer declined before dispatch" }
    await cancelDeliveryOrder(cancel)
    expect((await cancelDeliveryOrder(cancel)).replayed).toBe(true)
    expect((await db.$transaction((tx) => readDeliveryPicks(tx, order))).map((p) => p.state)).toEqual([
      "RELEASED",
    ])
    expect(
      (await transitionStockTransfer(transferCommand(approved, "DISPATCH", f.buyer.actorId))).transfer.status,
    ).toBe("IN_TRANSIT")
  })

  it("keeps the ordinary quantity-only sale working with tracked admission disabled", async () => {
    process.env.TRACKED_TRADE_DELIVERIES_ENABLED = "false"
    const f = await deliveryCreditFixture(),
      order = await deliveryDraft(f),
      reserved = (await confirmDeliveryOrder(command(f.sales, order))).order
    const issued = (await postDeliveryGoodsIssue(command(f.warehouse, reserved))).order
    expect(issued.deliveryGoodsIssues[0].totalCost.toNumber()).toBe(100)
    expect(await db.$transaction((tx) => readDeliveryPicks(tx, order))).toEqual([])
  })
})
