import { randomUUID } from "node:crypto"
import {
  exportClosePack,
  getRetainedClosePackExport,
} from "@/services/accounting/close-assurance-pack.service"
import { db } from "@/prisma/db"
import { importProviderStatement } from "@/services/payments/statement-import.service"
import { verifyReturnStatementClose } from "./delivery-return-statement-close.fixture"
import { closedShipmentFixturePeriod, shipmentTradeFixture } from "./delivery-shipment.fixture"
import { deliveryDraft, prepareTradeCustomer } from "./delivery-credit.fixture"
import { fixture as purchaseFixture } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmDeliveryOrder } from "../delivery-order.service"
import { dispatchDeliveryShipment } from "../delivery-shipment.service"
import { assertCustomerReturnFixture, customerReturnFixture } from "./delivery-customer-return.fixture"
import {
  receiveBilledDeliveryReturn,
  approveBilledDeliveryReturnCredit,
} from "../delivery-customer-return.service"
import { readDeliveryReturnWorkbench } from "../delivery-return-workbench.service"
const suite = process.env.RUN_M10C_BILLED_RETURN_POSTGRES === "1" ? describe : describe.skip
suite("invoiced customer returns at original merchandise and stock value", () => {
  jest.setTimeout(300000)
  afterAll(() => db.$disconnect())
  it("requires the current role, site and each operation's own module for return and freight controls", async () => {
    await assertCustomerReturnFixture()
    const f = await prepareTradeCustomer(await purchaseFixture())
    const order = await deliveryDraft(f)
    const scope = { salesOrderId: order.id, locationId: f.locationId }
    await db.role.update({ where: { id: f.billing.roleId }, data: { permissions: { push: "inventory.levels.adjust" } } })
    const modules = (requestedModules: string[]) => db.organization.update({ where: { id: f.organizationId }, data: { requestedModules } })
    await modules(["sales", "accounting"])
    await expect(readDeliveryReturnWorkbench(f.billing, scope)).resolves.toMatchObject({ canReceive: false, canApproveCredit: true, canApproveCharges: true, canPrepareCharges: false })
    await modules(["sales", "inventory"])
    await expect(readDeliveryReturnWorkbench(f.billing, scope)).resolves.toMatchObject({ canReceive: true, canApproveCredit: false, canApproveCharges: false })
    await modules(["sales", "inventory", "accounting"])
    await expect(readDeliveryReturnWorkbench(f.denied, scope)).resolves.toMatchObject({ canReceive: false, canApproveCredit: false, canPrepareCharges: false, chargePlans: [], eligibleLines: [], returns: [] })
    await expect(readDeliveryReturnWorkbench(f.sales, scope)).resolves.toMatchObject({ canPrepareCharges: true, canReceive: false, canApproveCharges: false })
    await expect(readDeliveryReturnWorkbench(f.otherSiteManager, scope)).rejects.toThrow(/authority/i)
    await db.session.delete({ where: { id: f.billing.sessionId } })
    await expect(readDeliveryReturnWorkbench(f.billing, scope)).rejects.toThrow(/authority/i)
    await modules(["inventory", "accounting"])
    await expect(readDeliveryReturnWorkbench(f.sales, scope)).rejects.toThrow(/authority/i)
  })
  it("rejects a confirmed legacy order with unapproved shipping at the stock-writing boundary", async () => {
    await assertCustomerReturnFixture()
    const f = await shipmentTradeFixture(),
      draft = await deliveryDraft(f, "1")
    const { order } = await confirmDeliveryOrder({
      ...f.sales,
      commandId: randomUUID(),
      salesOrderId: draft.id,
      expectedVersion: draft.version,
    })
    // Simulate the live header of a historical confirmed order whose freight never had a retained charge plan.
    await db.salesOrder.update({
      where: { id: order.id },
      data: { shippingCost: 6, total: { increment: 6 } },
    })
    const input = {
      organizationId: f.organizationId,
      actorId: f.warehouse.actorId,
      sessionId: f.warehouse.sessionId,
      sessionToken: f.warehouse.sessionToken,
      commandId: randomUUID(),
      salesOrderId: order.id,
      expectedVersion: order.version,
      lines: [{ salesOrderLineId: order.lines[0].id, quantity: "1" }],
    }
    await expect(dispatchDeliveryShipment(input)).rejects.toThrow(/approved freight/i)
    expect(await db.deliveryGoodsIssue.count({ where: { salesOrderId: order.id } })).toBe(0)
    expect(
      await db.businessEvent.count({
        where: { organizationId: f.organizationId, idempotencyKey: input.commandId },
      }),
    ).toBe(0)
    const level = await db.inventoryLevel.findUniqueOrThrow({
      where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } },
    })
    expect([level.quantityOnHand.toFixed(3), level.quantityReserved.toFixed(3)]).toEqual(["10.000", "1.000"])
  })
  it("retains the original signed bytes and flags a native backdated bank statement against that period", async () => {
    await assertCustomerReturnFixture()
    const f = await shipmentTradeFixture()
    const rail = await db.paymentRail.create({ data: {
      organizationId: f.organizationId, code: "TR_BANK", type: "BANK_TRANSFER", name: "Fixture bank", currencyCode: "XAF",
    } })
    const provider = await db.providerAccount.create({ data: {
      organizationId: f.organizationId, paymentRailId: rail.id, providerCode: "TR_BANK", displayName: "Fixture bank",
      externalAccountHash: randomUUID(), status: "ACTIVE", currencyCode: "XAF",
    } })
    const period = await closedShipmentFixturePeriod(f)
    const pack = await db.closePackExport.findFirstOrThrow({
      where: { organizationId: f.organizationId, periodId: period.id, isCertified: true },
    })
    expect(pack.metadata).toBeNull()
    const day = period.postingDate.toISOString().slice(0, 10)
    const imported = await importProviderStatement({
      organizationId: f.organizationId, providerAccountId: provider.id, importedById: f.billing.actorId,
      fileName: "late-bank-evidence.json", rawContent: JSON.stringify({
        formatVersion: "stoquify-statement-v1", providerCode: "TR_BANK", providerAccountId: provider.id, currencyCode: "XAF",
        periodStart: day + "T00:00:00.000Z", periodEnd: day + "T23:59:59.999Z", lines: [{
          direction: "CREDIT", providerTransactionId: randomUUID(), providerReference: randomUUID(),
          amount: "9.00", currencyCode: "XAF", occurredAt: period.postingDate.toISOString(),
        }],
      }),
    })
    expect(imported).toMatchObject({ status: "IMPORTED", importedLineCount: 1 })
    const line = await db.statementLine.findFirstOrThrow({
      where: { organizationId: f.organizationId, statementFileId: imported.statementFileId },
    })
    expect(line.amount.toFixed(2)).toBe("9.00")
    expect(line.occurredAt).toEqual(period.postingDate)
    const revised = await db.closePackExport.findUniqueOrThrow({ where: { id: pack.id } })
    expect(revised).toMatchObject({
      canonicalContent: pack.canonicalContent, canonicalContentSha256: pack.canonicalContentSha256,
      metadata: { staleState: { status: "EVIDENCE_STALE", sourceCode: "PAYMENT_STATEMENT_IMPORT", sourceId: imported.statementFileId } },
    })
    expect((await db.accountingPeriod.findUniqueOrThrow({ where: { id: period.id } })).status).toBe("CLOSED")
  })
  it("restores the specific invoiced serial and credits only its merchandise in the subsequent open month", async () => {
    const x = await customerReturnFixture("INVOICE"),
      { f } = x
    const scope = { salesOrderId: x.salesOrderId, locationId: f.locationId }
    const receipt = {
      ...scope,
      commandId: randomUUID(),
      proofId: x.proofId,
      shipmentLineId: x.shipmentLineId,
      billingOutcomeId: x.billingOutcomeId,
      quantity: "1",
      inspectionReference: "Received and inspected serial S2",
      disposition: "RESTOCK" as const,
    }
    const cutoff = (await db.accountingPeriod.findUniqueOrThrow({ where: { id: x.closedPeriodId } })).endDate
    const signed = async () =>
      JSON.parse(
        JSON.stringify(
          await Promise.all([
            db.accountingPeriod.findUniqueOrThrow({ where: { id: x.closedPeriodId } }),
            db.journalEntry.findMany({
              where: { periodId: x.closedPeriodId, organizationId: f.organizationId },
              include: { lines: { orderBy: { id: "asc" } } },
              orderBy: { id: "asc" },
            }),
            db.closePackExport.findMany({
              where: { periodId: x.closedPeriodId, organizationId: f.organizationId },
              orderBy: { id: "asc" },
            }),
            db.customerReceivableDocument.findUniqueOrThrow({ where: { id: x.receivableDocumentId } }),
            db.closeRun.findMany({
              where: { organizationId: f.organizationId, periodId: x.closedPeriodId },
              orderBy: { id: "asc" },
            }),
            db.deliveryBillingOutcome.findUniqueOrThrow({ where: { id: x.billingOutcomeId } }),
            db.customerReceivableDocumentState.findMany({
              where: { documentId: x.receivableDocumentId, effectiveAt: { lte: cutoff } },
              orderBy: { version: "asc" },
            }),
          ]),
        ),
      )
    const { id: openReviewId } = await db.closeRun.create({
      data: {
        organizationId: f.organizationId,
        periodId: x.openPeriodId,
        status: "READY",
        runById: f.sales.actorId,
      },
    })
    const original = await signed()
    expect(original[2]).toHaveLength(1)
    expect(original[2][0]).toMatchObject({ isCertified: true, metadata: null })
    expect(original[4][0].status).toBe("CERTIFIED")
    expect(original[6]).toHaveLength(1)
    await expect(receiveBilledDeliveryReturn(f.otherSiteManager, receipt)).rejects.toThrow()
    await expect(
      receiveBilledDeliveryReturn(f.warehouse, { ...receipt, shipmentLineId: randomUUID() }),
    ).rejects.toThrow()
    const both = await Promise.all([
      receiveBilledDeliveryReturn(f.warehouse, receipt),
      receiveBilledDeliveryReturn(f.warehouse, receipt),
    ])
    expect(both[0].returnId).toBe(both[1].returnId)
    expect(both.map((r) => r.replayed).sort()).toEqual([false, true])
    await expect(receiveBilledDeliveryReturn(f.warehouse, { ...receipt, quantity: "2" })).rejects.toThrow()
    await expect(
      receiveBilledDeliveryReturn(f.warehouse, { ...receipt, commandId: randomUUID() }),
    ).rejects.toThrow()
    const operator = (await readDeliveryReturnWorkbench(f.warehouse, scope))!
    expect(operator.returns).toHaveLength(1)
    expect(operator.returns[0]).toMatchObject({ creditId: null, creditAmount: null, merchandiseNet: null })
    const row = (await readDeliveryReturnWorkbench(f.billing, scope))!.returns[0]
    expect(row).toMatchObject({
      merchandiseNet: "66.66",
      merchandiseTax: "12.83",
      retainedFreight: "3.34",
      retainedFreightTax: "0.64",
      creditAmount: "79.49",
      canApprove: true,
    })
    const credit = {
      ...scope,
      returnId: both[0].returnId,
      commandId: randomUUID(),
      postingDate: x.postingDate,
      reason: "Merchandise and its original tax in the open month",
    }
    await expect(
      approveBilledDeliveryReturnCredit(f.billing, { ...credit, postingDate: "2020-01-01" }),
    ).rejects.toThrow()
    await db.role.update({
      where: { id: f.warehouse.roleId },
      data: { permissions: { push: "accounting.journal.post" } },
    })
    await expect(approveBilledDeliveryReturnCredit(f.warehouse, credit)).rejects.toThrow(/other than/i)
    const outcomes = await Promise.all([
      approveBilledDeliveryReturnCredit(f.billing, credit),
      approveBilledDeliveryReturnCredit(f.billing, credit),
    ])
    expect(outcomes[0].creditId).toBe(outcomes[1].creditId)
    expect(outcomes.map((r) => r.replayed).sort()).toEqual([false, true])
    await expect(
      approveBilledDeliveryReturnCredit(f.billing, { ...credit, reason: "A different credit" }),
    ).rejects.toThrow()
    const state = await db.customerReceivableDocumentState.findFirstOrThrow({
      where: { documentId: x.receivableDocumentId },
      orderBy: { version: "desc" },
    })
    expect([state.paidAmount.toFixed(2), state.unpaidAmount.toFixed(2)]).toEqual(["0.00", "3.98"])
    expect(
      await db.$queryRaw`SELECT r."stockCost"::text AS cost,r.quantity::text AS qty,c.amount::text AS credit,c.freight::text AS freight,c."freightTax"::text AS tax,j."periodId",
      m."totalCost"::text AS movement,sn.status::text AS serial FROM delivery_customer_returns r JOIN delivery_customer_return_receipts rr ON rr."returnId"=r.id
      JOIN inventory_transactions m ON m.id=rr."stockMovementId" JOIN serial_numbers sn ON sn."itemId"=m."itemId" AND sn."organizationId"=r."organizationId" AND sn."serialNumber"='S2'
      JOIN delivery_customer_return_credits c ON c."returnId"=r.id JOIN journal_entries j ON j.id=c."journalEntryId" WHERE r.id=${both[0].returnId}`,
    ).toEqual([
      {
        cost: "93.37",
        qty: "1.000",
        credit: "79.49",
        freight: "0.00",
        tax: "0.00",
        periodId: x.openPeriodId,
        movement: "93.37",
        serial: "AVAILABLE",
      },
    ])
    expect(await signed()).toEqual(original)
    const scopeRows = await db.$queryRaw<
      { kind: string; n: number }[]
    >`SELECT s.kind,count(c.*)::int n FROM delivery_return_close_scopes s
      JOIN delivery_return_close_publications p ON p."scopeId"=s.id JOIN delivery_return_close_changes c ON c."scopeId"=s.id
      JOIN delivery_return_close_revision_links l ON l."changeId"=c.id AND l."organizationId"=s."organizationId"
      WHERE s."returnId"=${both[0].returnId} AND s."organizationId"=${f.organizationId} GROUP BY s.kind ORDER BY s.kind`
    expect(scopeRows).toEqual([
      { kind: "CREDIT", n: 11 },
      { kind: "RESTOCK", n: 10 },
    ])
    const originalClose = await db.closeRun.findFirstOrThrow({
      where: { organizationId: f.organizationId, periodId: x.closedPeriodId },
    })
    expect(originalClose.status).toBe("CERTIFIED")
    await verifyReturnStatementClose(x, outcomes[0].creditId, originalClose.id, cutoff)
    expect(await signed()).toEqual(original)
    const approvedPermissions = [
      "accounting.close.certify",
      "accounting.close.export",
      "accounting.close.read",
      "accounting.dashboard.read",
    ]
    await db.role.update({
      where: { id: f.billing.roleId },
      data: { permissions: { push: approvedPermissions } },
    })
    const refreshedAt = new Date()
    await db.session.update({
      where: { id: f.billing.sessionId },
      data: { assuranceVerifiedAt: refreshedAt },
    })
    const financeControl = {
      actorId: f.billing.actorId,
      actorPermissions: approvedPermissions,
      lastAuthAt: refreshedAt,
      session: { id: f.billing.sessionId, token: f.billing.sessionToken },
    }
    const newExport = () =>
      exportClosePack(
        f.organizationId,
        {
          closeRunId: originalClose.id,
          mode: "CERTIFIED",
          correlationId: randomUUID(),
        },
        financeControl,
      )
    await expect(newExport()).rejects.toThrow(/retrieve the retained certified export/i)
    const retained = await getRetainedClosePackExport(
      f.organizationId,
      {
        exportId: original[2][0].id,
        mode: "CERTIFIED",
      },
      financeControl,
    )
    expect(retained.content).toBe(original[2][0].canonicalContent)
    expect(retained.documentDigest).toBe(original[2][0].canonicalContentSha256)
    expect(await signed()).toEqual(original)
    const openReview = await db.closeRun.findFirstOrThrow({ where: { id: openReviewId } })
    expect(openReview.status).toBe("BLOCKED")
    // A copied, already committed scope cannot narrow an unrelated stock policy edit.
    await expect(
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('stoquify.delivery_return_close_scope',${outcomes[0].creditId},true)`
        await tx.inventoryLevel.update({
          where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } },
          data: { reorderPoint: { increment: 1 } },
        })
        expect((await tx.closeRun.findUniqueOrThrow({ where: { id: originalClose.id } })).status).toBe(
          "BLOCKED",
        )
        throw new Error("rollback unrelated policy test")
      }),
    ).rejects.toThrow("rollback unrelated policy test")
    expect(await signed()).toEqual(original)
    // A committed unrelated revision reactivates the ordinary Finance evidence review.
    await db.inventoryLevel.update({
      where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } },
      data: { reorderPoint: { increment: 1 } },
    })
    await expect(newExport()).rejects.toThrow(/revision is missing or changed/i)
    const unrelated = await db.closePackExport.findUniqueOrThrow({ where: { id: retained.exportId } })
    expect(unrelated.metadata).toMatchObject({ staleState: { status: "EVIDENCE_STALE" } })
    expect(unrelated.canonicalContent).toBe(retained.content)
  })
})
