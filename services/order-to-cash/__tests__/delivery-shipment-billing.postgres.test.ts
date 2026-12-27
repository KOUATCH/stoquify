import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import type { DeliveryActor } from "../delivery-authority"
import { activeDeliveryCreditInTx } from "../delivery-credit.service"
import {
  confirmDeliveryOrder,
  createDeliveryBillingOutcome,
  postDeliveryGoodsIssue,
} from "../delivery-order.service"
import { billAcceptedDeliveryProof } from "../delivery-shipment-billing.service"
import {
  cancelDeliveryBackorder,
  dispatchDeliveryShipment,
  readDeliveryShipmentWorkbench,
  receiveRefusedDelivery,
  recordDeliveryProof,
} from "../delivery-shipment.service"
import { deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"
import { closedShipmentFixturePeriod, shipmentTradeFixture } from "./delivery-shipment.fixture"

const suite = process.env.RUN_M10B_SHIPMENT_BILLING_POSTGRES === "1" ? describe : describe.skip
const actor = ({ actorId, organizationId, sessionId, sessionToken }: DeliveryActor) => ({
  actorId,
  organizationId,
  sessionId,
  sessionToken,
})
const command = (a: DeliveryActor, o: { id: string; version: number }) => ({
  ...actor(a),
  salesOrderId: o.id,
  expectedVersion: o.version,
  commandId: randomUUID(),
})
const current = (id: string) =>
  db.salesOrder.findUniqueOrThrow({
    where: { id },
    select: { id: true, version: true, status: true },
  })
async function start(quantity = "10") {
  const f = await shipmentTradeFixture()
  const draft = await deliveryDraft(f, quantity)
  const { order } = await confirmDeliveryOrder(command(f.sales, draft))
  return { f, id: order.id, line: order.lines[0].id }
}
async function accept(f: DeliveryFixture, id: string, line: string, accepted: number, refused = 0) {
  const shipped = await dispatchDeliveryShipment({
    ...command(f.warehouse, await current(id)),
    lines: [{ salesOrderLineId: line, quantity: String(accepted + refused) }],
  })
  const view = await readDeliveryShipmentWorkbench({
    ...actor(f.sales),
    salesOrderId: id,
  })
  const row = view!.shipments.find((r) => r.shipmentId === shipped.resultId)!
  const proof = await recordDeliveryProof({
    ...command(f.sales, await current(id)),
    shipmentId: row.shipmentId,
    recipientName: "Test customer",
    proofReference: "Signed receipt " + randomUUID(),
    lines: [
      {
        shipmentLineId: row.id,
        acceptedQuantity: String(accepted),
        refusedQuantity: String(refused),
        ...(refused ? { refusalReason: "Damaged package" } : {}),
      },
    ],
  })
  return { proofId: proof.resultId, shipmentLineId: row.id }
}
async function credit(f: DeliveryFixture) {
  return db.$transaction(async (tx) => {
    const outstanding = await activeDeliveryCreditInTx(tx, f.organizationId, f.customerId)
    const customer = await tx.customer.findUniqueOrThrow({
      where: { id: f.customerId },
    })
    return [customer.currentBalance.toFixed(2), outstanding.exposure.toFixed(2)]
  })
}
async function validateInvoice(
  result: Awaited<ReturnType<typeof billAcceptedDeliveryProof>>,
  qty: number,
  gross: number,
  tax: number,
  cost: number,
) {
  const doc = await db.customerReceivableDocument.findUniqueOrThrow({
    where: { id: result.receivableDocumentId },
  })
  expect(doc.documentNumber).toBe(result.invoiceNumber)
  expect(doc.deliveryBillingOutcomeId).toBe(result.billingOutcomeId)
  expect(doc.sourceSalesOrderId).toBe(result.salesOrderId)
  expect([doc.totalAmount, doc.initialUnpaidAmount, doc.taxAmount].map((x) => x.toNumber())).toEqual([
    gross,
    gross,
    tax,
  ])
  const journal = await db.journalEntry.findUniqueOrThrow({
    where: { id: result.journalEntryId },
    include: { lines: true },
  })
  expect([journal.status, journal.sourceType, journal.sourceId]).toEqual([
    "POSTED",
    "DELIVERY_INVOICE",
    result.billingOutcomeId,
  ])
  expect(journal.lines.reduce((n, l) => n.plus(l.debit), new Prisma.Decimal(0)).toFixed(2)).toBe(gross.toFixed(2))
  expect(journal.lines.reduce((n, l) => n.plus(l.credit), new Prisma.Decimal(0)).toFixed(2)).toBe(gross.toFixed(2))
  const links = await db.$queryRaw<
    { qty: string; cost: string; proofId: string }[]
  >`SELECT x."acceptedQuantity"::text qty,x."acceptedCost"::text cost,p."proofId"
    FROM delivery_shipment_invoice_lines x JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=x."shipmentLineId"
    JOIN delivery_billing_lines l ON l.id=x."billingLineId" WHERE l."billingOutcomeId"=${result.billingOutcomeId}`
  expect(links).toEqual([{ qty: qty.toFixed(3), cost: cost.toFixed(2), proofId: result.proofId }])
}
suite("proof-specific delivery billing on PostgreSQL", () => {
  jest.setTimeout(180000)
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
      await db.$queryRaw`SELECT current_database() db,inet_server_port() port,current_schema() schema,to_regclass('delivery_shipment_invoice_lines') IS NOT NULL ready`,
    ).toEqual([
      {
        db: "stoquify_shipment_test_m10b_4f9d837a",
        port: 62386,
        schema: "public",
        ready: true,
      },
    ])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(async () => {
    await db.$disconnect()
  })
  it("posts six and four to distinct AR and journals, serializes competing finance commands, and retains the original credit", async () => {
    const { f, id, line } = await start()
    const six = await accept(f, id, line, 6)
    const first = {
      ...command(f.billing, await current(id)),
      proofId: six.proofId,
    }
    await expect(billAcceptedDeliveryProof({ ...first, ...actor(f.sales) })).rejects.toThrow()
    await expect(billAcceptedDeliveryProof({ ...first, organizationId: randomUUID() })).rejects.toThrow()
    await db.role.update({
      where: { id: f.otherSiteManager.roleId },
      data: { permissions: { push: "accounting.journal.post" } },
    })
    await expect(billAcceptedDeliveryProof({ ...first, ...actor(f.otherSiteManager) })).rejects.toThrow()
    await db.session.update({
      where: { id: f.billing.sessionId },
      data: { assuranceVerifiedAt: new Date(Date.now() - 360000) },
    })
    await expect(billAcceptedDeliveryProof(first)).rejects.toThrow(/password/i)
    await db.session.update({
      where: { id: f.billing.sessionId },
      data: { assuranceVerifiedAt: new Date() },
    })
    const alternate = { ...first, commandId: randomUUID() }
    const both = await Promise.all([billAcceptedDeliveryProof(first), billAcceptedDeliveryProof(alternate)])
    expect(both[0].billingOutcomeId).toBe(both[1].billingOutcomeId)
    expect(both.map((x) => x.replayed).sort()).toEqual([false, true])
    await validateInvoice(both[0], 6, 432, 72, 600)
    expect(await credit(f)).toEqual(["432.00", "288.00"])
    expect((await current(id)).status).toBe("PROCESSING")
    expect((await billAcceptedDeliveryProof(first)).replayed).toBe(true)
    const four = await accept(f, id, line, 4)
    await expect(billAcceptedDeliveryProof({ ...first, proofId: four.proofId })).rejects.toThrow()
    await expect(billAcceptedDeliveryProof({ ...alternate, proofId: four.proofId })).rejects.toThrow()
    await expect(
      billAcceptedDeliveryProof({
        ...first,
        commandId: randomUUID(),
        proofId: four.proofId,
      }),
    ).rejects.toThrow(/reload/i)
    const second = await billAcceptedDeliveryProof({
      ...command(f.billing, await current(id)),
      proofId: four.proofId,
    })
    await validateInvoice(second, 4, 288, 48, 400)
    expect(second.receivableDocumentId).not.toBe(both[0].receivableDocumentId)
    expect(second.journalEntryId).not.toBe(both[0].journalEntryId)
    expect(await credit(f)).toEqual(["720.00", "0.00"])
    expect(
      await db.$queryRaw`SELECT amount::text,state::text FROM delivery_credit_exposures WHERE "salesOrderId"=${id}`,
    ).toEqual([{ amount: "720.00", state: "CONVERTED" }])
    expect((await current(id)).status).toBe("COMPLETED")
    expect(await db.deliveryGoodsIssue.count({ where: { salesOrderId: id } })).toBe(2)
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(2)
    const stock = await db.inventoryLevel.findUniqueOrThrow({
      where: {
        itemId_locationId: { itemId: f.itemId, locationId: f.locationId },
      },
    })
    expect([stock.quantityOnHand.toNumber(), stock.totalValue.toNumber()]).toEqual([0, 0])
  })
  it("bills five accepted units, preserves a refusal and restores the original movement value before cancellation", async () => {
    const { f, id, line } = await start()
    const mixed = await accept(f, id, line, 5, 1)
    const cmd = {
      ...command(f.billing, await current(id)),
      proofId: mixed.proofId,
    }
    // A failure in native posting must roll back the newly claimed proof, invoice, event and stock-neutral financial effects.
    const mapping = await db.chartOfAccount.findFirstOrThrow({
      where: { organizationId: f.organizationId, mappingKey: "SALES_REVENUE" },
    })
    await db.chartOfAccount.update({
      where: { id: mapping.id },
      data: { isActive: false },
    })
    await expect(billAcceptedDeliveryProof(cmd)).rejects.toThrow()
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(0)
    expect(
      await db.businessEvent.count({
        where: {
          organizationId: f.organizationId,
          idempotencyKey: cmd.commandId,
        },
      }),
    ).toBe(0)
    expect(await credit(f)).toEqual(["0.00", "720.00"])
    await db.chartOfAccount.update({
      where: { id: mapping.id },
      data: { isActive: true },
    })
    const billed = await billAcceptedDeliveryProof(cmd)
    await validateInvoice(billed, 5, 360, 60, 500)
    expect(await credit(f)).toEqual(["360.00", "360.00"])
    const view = await readDeliveryShipmentWorkbench({
      ...actor(f.billing),
      salesOrderId: id,
    })
    expect(view!.lines[0]).toMatchObject({
      unshipped: "4.000",
      billed: "5.000",
      returnDue: "1.000",
      replacementDue: "1.000",
    })
    await expect(
      db.$executeRaw`UPDATE delivery_shipment_invoice_lines SET "acceptedCost"=600 WHERE "shipmentLineId"=${mixed.shipmentLineId}`,
    ).rejects.toThrow()
    await receiveRefusedDelivery({
      ...command(f.billing, await current(id)),
      shipmentLineId: mixed.shipmentLineId,
      quantity: "1",
      inspectionReference: "Inspected returned parcel",
    })
    await cancelDeliveryBackorder({
      ...command(f.sales, await current(id)),
      reason: "Customer declines a replacement",
      lines: [
        {
          salesOrderLineId: line,
          quantity: "1",
          replacementForLineId: mixed.shipmentLineId,
        },
      ],
    })
    await cancelDeliveryBackorder({
      ...command(f.sales, await current(id)),
      reason: "Customer cancels four unshipped units",
      lines: [{ salesOrderLineId: line, quantity: "4" }],
    })
    expect((await current(id)).status).toBe("COMPLETED")
    expect(await credit(f)).toEqual(["360.00", "0.00"])
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(1)
    const stock = await db.inventoryLevel.findUniqueOrThrow({
      where: {
        itemId_locationId: { itemId: f.itemId, locationId: f.locationId },
      },
    })
    expect(
      [stock.quantityOnHand, stock.quantityAvailable, stock.totalValue].map((x) => x.toNumber()),
    ).toEqual([5, 5, 500])
  })
  it("refuses a wholly rejected proof and preserves native whole-order invoicing", async () => {
    const { f, id, line } = await start("2")
    const all = await accept(f, id, line, 0, 2)
    await expect(
      billAcceptedDeliveryProof({
        ...command(f.billing, await current(id)),
        proofId: all.proofId,
      }),
    ).rejects.toThrow(/accepted/i)
    expect(await db.deliveryBillingOutcome.count({ where: { salesOrderId: id } })).toBe(0)
    const other = await deliveryDraft(f, "1"),
      confirmed = (await confirmDeliveryOrder(command(f.sales, other))).order
    const issued = (await postDeliveryGoodsIssue(command(f.warehouse, confirmed))).order
    const posted = (await createDeliveryBillingOutcome(command(f.billing, issued))).order
    expect(posted.deliveryBillingOutcomes).toHaveLength(1)
    const invoice = posted.deliveryBillingOutcomes[0]
    expect(invoice.invoiceSourceKey).toBeNull()
    expect([invoice.totalAmount.toNumber(), invoice.taxAmount.toNumber()]).toEqual([72, 12])
    expect(
      await db.deliveryInvoiceOrigin.count({
        where: {
          organizationId: f.organizationId,
          billingOutcomeId: invoice.id,
        },
      }),
    ).toBe(1)
  })
  it("recovers from a closed posting period and conserves rounded VAT across two fiscal invoices", async () => {
    const f = await shipmentTradeFixture()
    await db.organization.update({ where: { id: f.organizationId }, data: { countryCode: "CM" } })
    await db.item.update({ where: { id: f.itemId }, data: { sellingPrice: "0.03" } })
    const draft = await deliveryDraft(f, "3")
    const { order } = await confirmDeliveryOrder(command(f.sales, draft))
    const id = order.id, line = order.lines[0].id
    const first = await accept(f, id, line, 1)
    const cmd = { ...command(f.billing, await current(id)), proofId: first.proofId }
    const closed = await closedShipmentFixturePeriod(f)
    await db.session.update({where:{id:f.billing.sessionId},data:{assuranceVerifiedAt:closed.postingDate}})
    jest.useFakeTimers({
      now:closed.postingDate,
      doNotFake:["hrtime","performance","nextTick","setImmediate","clearImmediate","setTimeout","clearTimeout","setInterval","clearInterval","queueMicrotask"],
    })
    try {
      await expect(billAcceptedDeliveryProof(cmd)).rejects.toThrow(/period|closed/i)
    } finally {
      jest.useRealTimers()
      await db.session.update({where:{id:f.billing.sessionId},data:{assuranceVerifiedAt:new Date()}})
    }
    expect(await db.deliveryBillingOutcome.count({where:{salesOrderId:id}})).toBe(0)
    expect(await db.businessEvent.count({where:{organizationId:f.organizationId,idempotencyKey:cmd.commandId}})).toBe(0)
    const firstBill = await billAcceptedDeliveryProof(cmd)
    const next = await accept(f, id, line, 2)
    const secondBill = await billAcceptedDeliveryProof({...command(f.billing,await current(id)),proofId:next.proofId})
    for (const [bill,quantity,net,tax,gross] of [[firstBill,1,0.03,0.01,0.04],[secondBill,2,0.06,0.01,0.07]] as const) {
      await validateInvoice(bill,quantity,gross,tax,quantity*100)
      const fiscal = await db.fiscalDocument.findFirstOrThrow({
        where:{organizationId:f.organizationId,sourceId:bill.billingOutcomeId,documentType:"SALES_INVOICE"},
        include:{lines:true},
      })
      expect(fiscal.journalEntryId).toBe(bill.journalEntryId)
      expect([fiscal.subtotal,fiscal.taxAmount,fiscal.totalAmount].map(x=>x.toNumber())).toEqual([net,tax,gross])
      expect(fiscal.lines).toHaveLength(1)
      expect([fiscal.lines[0].quantity,fiscal.lines[0].lineSubtotal,fiscal.lines[0].taxAmount,fiscal.lines[0].lineTotal].map(x=>x.toNumber()))
        .toEqual([quantity,net,tax,gross])
    }
    expect((await db.accountingPeriod.findUniqueOrThrow({where:{id:closed.id}})).status).toBe("CLOSED")
    expect(await credit(f)).toEqual(["0.11","0.00"])
  })
})
