import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { createCustomerLedgerEntry } from "@/services/accounting/customer-ledger.service"
import { deliveryCreditFixture, deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"
import {
  confirmDeliveryOrder,
  cancelDeliveryOrder,
  postDeliveryGoodsIssue,
  createDeliveryBillingOutcome,
  createDeliveryOrder,
} from "../delivery-order.service"
import type { DeliveryActor } from "../delivery-authority"

const suite = process.env.RUN_DELIVERY_CREDIT_POSTGRES === "1" ? describe : describe.skip
const command = (actor: DeliveryActor, order: { id: string; version: number }) => ({
  ...actor,
  salesOrderId: order.id,
  expectedVersion: order.version,
  commandId: randomUUID(),
})

async function stock(f: DeliveryFixture) {
  const row = await db.inventoryLevel.findUniqueOrThrow({
    where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } },
  })
  return [row.quantityOnHand, row.quantityReserved, row.quantityAvailable, row.totalValue].map((n) => n.toNumber())
}
async function exposure(order: { id: string }) {
  return db.deliveryCreditExposure.findUniqueOrThrow({ where: { salesOrderId: order.id } })
}
const changeLimit = (f: DeliveryFixture, creditLimit: number | null) =>
  db.customer.update({ where: { id: f.customerId }, data: { creditLimit } })

suite("PostgreSQL trade delivery credit control", () => {
  jest.setTimeout(120000)
  beforeAll(async () => {
    const fixtureUrl = new URL(process.env.DATABASE_URL!)
    expect(fixtureUrl.hostname).toBe("127.0.0.1")
    expect(fixtureUrl.pathname.slice(1)).toMatch(/^stoquify_delivery_test_m08a_[a-f0-9]{8}$/)
    expect(fixtureUrl.port).toBe(process.env.DELIVERY_CREDIT_TEST_PORT)
    const [actual] = await db.$queryRaw<
      { name: string; port: number; schema: string }[]
    >`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`
    expect(actual).toEqual({
      name: process.env.DELIVERY_CREDIT_TEST_DATABASE,
      port: Number(fixtureUrl.port),
      schema: "public",
    })
  })
  afterAll(async () => db.$disconnect())

  it("serializes competing taxable orders, replays the held decision and releases stock and credit once on cancellation", async () => {
    const f = await deliveryCreditFixture()
    const drafts = [await deliveryDraft(f), await deliveryDraft(f)]
    const commands = drafts.map((order) => command(f.sales, order))
    const results = await Promise.all(commands.map(confirmDeliveryOrder))
    expect(results.map((row) => row.order.status).sort()).toEqual(["CONFIRMED", "DRAFT"])
    const held = results.findIndex((row) => row.order.status === "DRAFT")
    const accepted = results[1 - held].order
    expect(results[held].creditHold).toMatchObject({ reason: "CREDIT_LIMIT", amount: "72.00", otherExposure: "72.00" })
    expect((await exposure(accepted)).state).toBe("RESERVED")
    expect((await exposure(drafts[held])).state).toBe("HELD")
    expect(await stock(f)).toEqual([5, 1, 4, 500])
    const cancellation = { ...command(f.sales, accepted), reason: "Customer cancelled before dispatch" }
    expect((await cancelDeliveryOrder(cancellation)).order.status).toBe("CANCELLED")
    expect((await cancelDeliveryOrder(cancellation)).replayed).toBe(true)
    await expect(cancelDeliveryOrder({ ...cancellation, reason: "Different reason" })).rejects.toThrow()
    expect(await stock(f)).toEqual([5, 0, 5, 500])
    expect((await exposure(accepted)).state).toBe("RELEASED")
    const release = await db.inventoryTransaction.findMany({
      where: { organizationId: f.organizationId, type: "RESERVATION_RELEASE" },
    })
    expect(release).toHaveLength(1)
    expect(release[0].quantity.toNumber()).toBe(0)
    expect(release[0].totalCost.toNumber()).toBe(0)
    const replay = await confirmDeliveryOrder(commands[held])
    expect(replay).toMatchObject({ replayed: true, creditHold: results[held].creditHold })
    expect((await confirmDeliveryOrder(command(f.sales, drafts[held]))).order.status).toBe("CONFIRMED")
    expect(await stock(f)).toEqual([5, 1, 4, 500])
  })

  it("holds issue after reduced credit, preserves issued exposure and converts exactly once into posted AR after credit is withdrawn", async () => {
    const f = await deliveryCreditFixture()
    const order = (await confirmDeliveryOrder(command(f.sales, await deliveryDraft(f)))).order
    await changeLimit(f, 71)
    const issueHoldCommand = command(f.warehouse, order)
    const held = await postDeliveryGoodsIssue(issueHoldCommand)
    expect(held).toMatchObject({
      order: { status: "CONFIRMED" },
      creditHold: { reason: "CREDIT_LIMIT", amount: "72.00" },
    })
    expect((await exposure(order)).state).toBe("RESERVED")
    expect(await stock(f)).toEqual([5, 1, 4, 500])
    expect(await db.deliveryGoodsIssue.count({ where: { salesOrderId: order.id } })).toBe(0)
    await changeLimit(f, 72)
    const issueCommand = command(f.warehouse, order)
    const issued = await postDeliveryGoodsIssue(issueCommand)
    expect(issued.order.status).toBe("DELIVERED")
    expect((await postDeliveryGoodsIssue(issueCommand)).replayed).toBe(true)
    expect((await postDeliveryGoodsIssue(issueHoldCommand)).creditHold).toEqual(held.creditHold)
    expect((await exposure(order)).state).toBe("ISSUED")
    expect(await stock(f)).toEqual([4, 0, 4, 400])
    await changeLimit(f, 0)
    await expect(
      cancelDeliveryOrder({ ...command(f.sales, issued.order), reason: "Goods already left" }),
    ).rejects.toThrow()
    const billing = command(f.billing, issued.order)
    await db.chartOfAccount.updateMany({
      where: { organizationId: f.organizationId, mappingKey: "SALES_REVENUE" },
      data: { isActive: false },
    })
    await expect(createDeliveryBillingOutcome(billing)).rejects.toThrow()
    expect((await exposure(order)).state).toBe("ISSUED")
    expect(await db.customerReceivableDocument.count({ where: { organizationId: f.organizationId } })).toBe(0)
    await db.chartOfAccount.updateMany({
      where: { organizationId: f.organizationId, mappingKey: "SALES_REVENUE" },
      data: { isActive: true },
    })
    expect((await createDeliveryBillingOutcome(billing)).order.status).toBe("COMPLETED")
    expect((await createDeliveryBillingOutcome(billing)).replayed).toBe(true)
    expect((await exposure(order)).state).toBe("CONVERTED")
    const customer = await db.customer.findUniqueOrThrow({ where: { id: f.customerId } })
    expect(customer.currentBalance.toNumber()).toBe(72)
    expect(
      await db.customerReceivableDocument.count({
        where: { organizationId: f.organizationId, customerId: f.customerId },
      }),
    ).toBe(1)
    const ledger = await db.customerLedgerEntry.findMany({
      where: { organizationId: f.organizationId, customerId: f.customerId },
    })
    expect(ledger).toHaveLength(1)
    expect(ledger[0].debit.toNumber()).toBe(72)
    const entries = await db.journalEntry.findMany({
      where: { organizationId: f.organizationId, sourceType: { in: ["DELIVERY_GOODS_ISSUE", "DELIVERY_INVOICE"] } },
      include: { lines: { include: { account: true } } },
    })
    expect(entries).toHaveLength(2)
    const movements = entries
      .flatMap((entry) =>
        entry.lines.map((line) => [line.account.mappingKey, line.debit.toNumber(), line.credit.toNumber()]),
      )
      .sort()
    expect(movements).toEqual([
      ["ACCOUNTS_RECEIVABLE", 72, 0],
      ["COGS", 100, 0],
      ["INVENTORY", 0, 100],
      ["OUTPUT_VAT", 0, 12],
      ["SALES_REVENUE", 0, 60],
    ])
  })

  it("orders a credit-checked customer ledger debit against a delivery reservation on the same customer row", async () => {
    const f = await deliveryCreditFixture()
    const order = await deliveryDraft(f)
    const debit = (amount: number) =>
      db.$transaction((tx) =>
        createCustomerLedgerEntry(tx, {
          organizationId: f.organizationId,
          customerId: f.customerId,
          type: "SALE",
          description: "Credit sale at the POS ledger boundary",
          debit: amount,
          enforceCreditLimit: true,
        }),
      )
    const [admission, sale] = await Promise.allSettled([confirmDeliveryOrder(command(f.sales, order)), debit(40)])
    if (admission.status !== "fulfilled") throw admission.reason
    if (admission.value.order.status === "CONFIRMED") {
      expect(sale.status).toBe("rejected")
      expect(await stock(f)).toEqual([5, 1, 4, 500])
      await expect(debit(28)).resolves.toBeDefined()
      await expect(debit(0.01)).rejects.toThrow()
    } else {
      expect(sale.status).toBe("fulfilled")
      expect(admission.value.creditHold).toMatchObject({ reason: "CREDIT_LIMIT", currentBalance: "40.00" })
      expect(await stock(f)).toEqual([5, 0, 5, 500])
    }
    const account = await db.customer.findUniqueOrThrow({ where: { id: f.customerId } })
    const outstanding = await exposure(order)
    expect(
      account.currentBalance.toNumber() + (outstanding.state === "RESERVED" ? outstanding.amount.toNumber() : 0),
    ).toBeLessThanOrEqual(100)
  })

  it("orders issue and cancellation, denies foreign sites, missing roles and revoked sessions, and blocks an inactive customer", async () => {
    const f = await deliveryCreditFixture()
    const draft = await deliveryDraft(f)
    await db.customer.update({ where: { id: f.customerId }, data: { isActive: false } })
    expect((await confirmDeliveryOrder(command(f.sales, draft))).creditHold?.reason).toBe("CUSTOMER_INACTIVE")
    await db.customer.update({ where: { id: f.customerId }, data: { isActive: true } })
    const order = (await confirmDeliveryOrder(command(f.sales, draft))).order
    for (const actor of [f.denied, f.otherSiteManager]) {
      await expect(postDeliveryGoodsIssue(command(actor, order))).rejects.toThrow()
    }
    await expect(
      postDeliveryGoodsIssue({ ...command(f.warehouse, order), organizationId: randomUUID() }),
    ).rejects.toThrow()
    expect(await stock(f)).toEqual([5, 1, 4, 500])
    const issued = command(f.warehouse, order)
    const cancellation = { ...command(f.sales, order), reason: "Cancel before truck departs" }
    const race = await Promise.allSettled([postDeliveryGoodsIssue(issued), cancelDeliveryOrder(cancellation)])
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    const state = (await exposure(order)).state
    expect(["ISSUED", "RELEASED"]).toContain(state)
    expect(await stock(f)).toEqual(state === "ISSUED" ? [4, 0, 4, 400] : [5, 0, 5, 500])
    await db.session.delete({ where: { id: f.sales.sessionId } })
    await expect(cancelDeliveryOrder(cancellation)).rejects.toThrow()
  })

  it("rejects a legacy stock release without credit, enforces current grants on replay and requires fresh finance assurance", async () => {
    const f = await deliveryCreditFixture()
    const order = await deliveryDraft(f)
    await expect(db.salesOrder.update({ where: { id: order.id }, data: { status: "CONFIRMED" } })).rejects.toThrow(
      "Delivery order and credit exposure must advance together",
    )
    expect((await db.salesOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("DRAFT")
    const siteDraft = { ...f.otherSiteManager, commandId: randomUUID(), customerId: f.customerId, locationId: f.otherLocationId, lines: [{ itemId: f.itemId, quantity: "1" }] }
    await expect(createDeliveryOrder(siteDraft)).rejects.toThrow("Customer not found at this delivery site")
    await db.customerLocation.create({ data: { organizationId: f.organizationId, customerId: f.customerId, locationId: f.otherLocationId } })
    expect((await createDeliveryOrder(siteDraft)).order.locationId).toBe(f.otherLocationId)
    await changeLimit(f, 0)
    expect((await confirmDeliveryOrder(command(f.sales, order))).creditHold?.reason).toBe("CREDIT_LIMIT")
    await db.organization.update({ where: {id: f.organizationId}, data: {currency: "XOF"} })
    expect((await confirmDeliveryOrder(command(f.sales, order))).creditHold).toMatchObject({reason: "CURRENCY_CHANGED", currency: "XAF"})
    expect((await exposure(order)).currency).toBe("XAF")
    await db.organization.update({ where: {id: f.organizationId}, data: {currency: "XAF"} })
    await changeLimit(f, 100)
    await db.item.update({where:{id:f.itemId},data:{sellingPrice:0}})
    const freeDraft=await deliveryDraft(f)
    const noCharge=await confirmDeliveryOrder(command(f.sales,freeDraft))
    expect(noCharge.creditHold).toMatchObject({reason:"NO_CHARGE_ORDER",amount:"0.00"})
    expect(noCharge.order.status).toBe("DRAFT")
    expect(await stock(f)).toEqual([5,0,5,500])
    await db.item.update({where:{id:f.itemId},data:{sellingPrice:60}})
    const approved = (await confirmDeliveryOrder(command(f.sales, order))).order
    await db.organization.update({ where: {id: f.organizationId}, data: {currency: "XOF"} })
    await changeLimit(f, null)
    await expect(db.$transaction(tx => createCustomerLedgerEntry(tx, {organizationId:f.organizationId,customerId:f.customerId,type:"SALE",debit:1,description:"Different currency",enforceCreditLimit:true}))).rejects.toThrow("different currency")
    await db.organization.update({ where: {id: f.organizationId}, data: {currency: "XAF"} })

    await changeLimit(f, 70)
    const blocked = command(f.warehouse, approved)
    expect((await postDeliveryGoodsIssue(blocked)).mayViewCreditDetails).toBe(false)
    await db.role.update({ where: { id: f.warehouse.roleId }, data: { permissions: ["sales.orders.read"] } })
    await expect(postDeliveryGoodsIssue(blocked)).rejects.toThrow()
    expect(await stock(f)).toEqual([5, 1, 4, 500])
    await db.role.update({
      where: { id: f.warehouse.roleId },
      data: { permissions: ["sales.orders.read", "inventory.levels.adjust"] },
    })
    await changeLimit(f, null)
    const issue = (await postDeliveryGoodsIssue(command(f.warehouse, approved))).order
    await db.session.update({
      where: { id: f.billing.sessionId },
      data: { assuranceVerifiedAt: new Date(Date.now() - 3600000) },
    })
    const bill = command(f.billing, issue)
    await expect(createDeliveryBillingOutcome(bill)).rejects.toThrow("Verify your password")
    expect((await exposure(order)).state).toBe("ISSUED")
    await db.session.update({ where: { id: f.billing.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    const [invoice, cancel] = await Promise.allSettled([
      createDeliveryBillingOutcome(bill),
      cancelDeliveryOrder({ ...command(f.sales, issue), reason: "Attempt cancellation while billing" }),
    ])
    expect(invoice.status).toBe("fulfilled")
    expect(cancel.status).toBe("rejected")
    expect((await exposure(order)).state).toBe("CONVERTED")
    expect((await db.customer.findUniqueOrThrow({ where: { id: f.customerId } })).currentBalance.toNumber()).toBe(72)
  })

  it("pauses new commitments and dispatches, preserves exact retries, cancellation and issued billing", async () => {
    const f = await deliveryCreditFixture()
    await changeLimit(f, null)
    const original = { ...f.sales, commandId: randomUUID(), customerId: f.customerId, locationId: f.locationId, lines: [{itemId:f.itemId,quantity:"1"}] }
    const one = (await createDeliveryOrder(original)).order
    const firstConfirm = command(f.sales,one)
    const confirmed = (await confirmDeliveryOrder(firstConfirm)).order
    const firstIssue = command(f.warehouse,confirmed)
    const issued = (await postDeliveryGoodsIssue(firstIssue)).order
    const second = (await confirmDeliveryOrder(command(f.sales,await deliveryDraft(f)))).order
    const third = await deliveryDraft(f)
    const previous = process.env.TRADE_DELIVERY_NEW_RELEASES_PAUSED
    process.env.TRADE_DELIVERY_NEW_RELEASES_PAUSED = "true"
    try {
      expect((await createDeliveryOrder(original)).replayed).toBe(true)
      expect((await confirmDeliveryOrder(firstConfirm)).replayed).toBe(true)
      expect((await postDeliveryGoodsIssue(firstIssue)).replayed).toBe(true)
      await expect(createDeliveryOrder({ ...original,commandId:randomUUID() })).rejects.toThrow("paused")
      await expect(confirmDeliveryOrder(command(f.sales,third))).rejects.toThrow("paused")
      await expect(postDeliveryGoodsIssue(command(f.warehouse,second))).rejects.toThrow("paused")
      const cancel = {...command(f.sales,second),reason:"Release the unissued commitment while paused"}
      expect((await cancelDeliveryOrder(cancel)).order.status).toBe("CANCELLED")
      expect((await cancelDeliveryOrder(cancel)).replayed).toBe(true)
      const bill=command(f.billing,issued)
      expect((await createDeliveryBillingOutcome(bill)).order.status).toBe("COMPLETED")
      expect((await createDeliveryBillingOutcome(bill)).replayed).toBe(true)
      expect(await stock(f)).toEqual([4,0,4,400])
      expect((await exposure(one)).state).toBe("CONVERTED")
      expect((await exposure(second)).state).toBe("RELEASED")
      expect(await db.deliveryCreditExposure.count({where:{salesOrderId:third.id}})).toBe(0)
    } finally {
      if(previous===undefined) delete process.env.TRADE_DELIVERY_NEW_RELEASES_PAUSED
      else process.env.TRADE_DELIVERY_NEW_RELEASES_PAUSED=previous
    }
    expect((await confirmDeliveryOrder(command(f.sales,third))).order.status).toBe("CONFIRMED")
  })
})
