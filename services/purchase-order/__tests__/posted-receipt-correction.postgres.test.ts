import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"
import { postPOSStockIssue } from "@/services/inventory/inventory-stock-event.service"
import { reconcileInventoryClass3 } from "@/services/inventory/inventory-reconciliation.service"
import { approvedOrder, fixture, invoiceDraft, ledgerBalances, receiptCommand } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmInvoicePreparation, loadInvoicePreparationSources, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import { confirmPurchaseReceiving, getPurchaseReceivingWorkbench } from "../purchase-receiving-workbench.service"
import { approvePostedReceiptCorrection, getPostedReceiptCorrectionReview, requestPostedReceiptCorrection } from "../posted-receipt-correction.service"

const describePostgres = process.env.RUN_POSTED_PURCHASE_CORRECTIONS_POSTGRES === "1" ? describe : describe.skip

async function supportedReceipt() {
  const f = await fixture()
  const buyer = await db.user.findUniqueOrThrow({ where: { id: f.buyer.actorId }, select: { roles: true } })
  await db.role.updateMany({ where: { organizationId: f.organizationId, id: { in: buyer.roles.map(role => role.id) } },
    data: { permissions: { push: "purchasing.returns.post" } } })
  await db.chartOfAccount.updateMany({ where: { organizationId: f.organizationId, mappingKey: "INVENTORY" }, data: { syscohadaClass: "3" } })
  const order = await approvedOrder(f)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
  expect(receipt.stockStatus).toBe("recorded")
  expect(receipt.accountingStatus).toBe("posted")
  return { f, order, receipt, source: { orderId: order.id, receiptId: receipt.goodsReceiptId } }
}

async function credentials(actorId: string) {
  const password = `Synthetic-${randomUUID()}!`
  const hash = await hashPassword(password)
  const user = await db.user.update({ where: { id: actorId }, data: { password: hash }, select: { email: true } })
  await db.account.create({ data: { userId: actorId, accountId: actorId, providerId: "credential", password: hash } })
  return { email: user.email, password, actorId }
}

describePostgres("posted receipt correction on PostgreSQL", () => {
  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL ?? "")
    const name = process.env.POSTED_PURCHASE_CORRECTIONS_TEST_DATABASE ?? ""
    if (process.env.NODE_ENV !== "test" || !/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(name) ||
      target.hostname !== "127.0.0.1" || target.port !== "62386" || target.pathname !== `/${name}` || target.searchParams.get("schema") !== "public") {
      throw new Error("Run only on the explicitly named disposable purchase correction database.")
    }
    const [identity] = await db.$queryRaw<Array<{ name: string; port: number }>>`SELECT current_database() AS name, inet_server_port() AS port`
    expect(identity?.name).toBe(name)
    expect(Number(identity?.port)).toBe(62386)
  })
  afterAll(async () => { await db.$disconnect() })

  it("reverses posted stock and accrual exactly once, retains original history, and restores PO capacity", async () => {
    const { f, order, receipt, source } = await supportedReceipt()
    const original = await db.inventoryTransaction.findFirstOrThrow({ where: { organizationId: f.organizationId, referenceId: source.receiptId, type: "PURCHASE_RECEIPT" } })
    const journal = await db.journalEntry.findFirstOrThrow({
      where: { organizationId: f.organizationId, sourceId: source.receiptId, sourceType: "GOODS_RECEIPT" },
      include: { lines: { orderBy: { lineNumber: "asc" } } },
    })
    const review = await getPostedReceiptCorrectionReview(source, f.reviewer)
    expect(review).toMatchObject({ quantity: "4.000", value: "380.00", request: null, canApprove: false })
    const requestInput = { ...source, reason: "Count entered on the wrong posted receipt", expectedRevision: review.revision, requestReference: randomUUID() }
    const request = await requestPostedReceiptCorrection(requestInput, f.reviewer)
    await expect(requestPostedReceiptCorrection(requestInput, f.reviewer)).resolves.toEqual(request)
    await expect(requestPostedReceiptCorrection({ ...requestInput, reason: "Changed reason for the same request" }, f.reviewer)).rejects.toThrow(/another request/)
    const approval = { ...source, requestId: request.requestId, expectedRevision: review.revision }
    await expect(approvePostedReceiptCorrection(approval, f.reviewer)).rejects.toThrow(/another authorized person/i)
    const reviewer = await getPostedReceiptCorrectionReview(source, f.buyer)
    expect(reviewer).toMatchObject({ canApprove: true, request: { id: request.requestId, isCurrent: true } })
    const [first, second] = await Promise.all([approvePostedReceiptCorrection(approval, f.buyer), approvePostedReceiptCorrection(approval, f.buyer)])
    expect([first.replayed, second.replayed].sort()).toEqual([false, true])
    expect(first.journalEntryId).toBe(second.journalEntryId)
    expect(first.movementIds).toEqual(second.movementIds)
    expect(await db.inventoryTransaction.findUnique({ where: { reversalOfTransactionId: original.id } })).toMatchObject({
      id: first.movementIds[0], referenceType: "GOODS_RECEIPT_CORRECTION", referenceId: request.requestId,
      quantity: original.quantity.negated(), totalCost: original.totalCost,
    })
    const level = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })
    expect([level.quantityAvailable.toFixed(3), level.totalValue.toFixed(2)]).toEqual(["0.000", "0.00"])
    expect(await db.journalEntry.findUnique({ where: { id: journal.id } })).toMatchObject({ status: "REVERSED" })
    const reversal = await db.journalEntry.findFirstOrThrow({ where: { id: first.journalEntryId! }, include: { lines: { orderBy: { lineNumber: "asc" } } } })
    expect(reversal).toMatchObject({
      status: "POSTED", sourceType: "GOODS_RECEIPT_CORRECTION", reversalOfEntryId: journal.id,
    })
    expect(reversal.lines).toMatchObject(journal.lines.map(line => ({
      accountId: line.accountId, supplierId: line.supplierId, locationId: line.locationId, itemId: line.itemId,
      debit: line.credit, credit: line.debit, baseDebit: line.baseCredit, baseCredit: line.baseDebit,
    })))
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "0.00", GRNI: "0.00" })
    expect(await reconcileInventoryClass3({ organizationId: f.organizationId, currency: "XAF" })).toMatchObject({
      inventoryValue: "0.00", ledgerClass3Value: "0.00", failures: [],
    })
    expect(await db.purchaseReturn.count({ where: { organizationId: f.organizationId } })).toBe(0)
    expect(await db.purchaseOrder.findUnique({ where: { id: order.id } })).toMatchObject({ status: "APPROVED" })
    const workbench = await getPurchaseReceivingWorkbench(order.id, f.buyer)
    expect(workbench.lines[0]).toMatchObject({ received: "0", available: "10" })
    expect(workbench.receipts).toContainEqual(expect.objectContaining({
      id: receipt.goodsReceiptId, status: "CANCELLED",
      decision: expect.objectContaining({ disposition: "RECEIVED" }),
      correction: expect.objectContaining({ requestId: request.requestId, journalEntryId: first.journalEntryId }),
    }))
    expect((await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)).receipts).toHaveLength(0)
    const replacement = await confirmPurchaseReceiving(await receiptCommand(f, order, 10), f.reviewer)
    expect(replacement.disposition).toBe("RECEIVED")
    expect(Number(replacement.value)).toBe(950)
  })

  it("denies stale approval and leaves the accepted receipt available for independent review", async () => {
    const { f, order, source } = await supportedReceipt()
    const review = await getPostedReceiptCorrectionReview(source, f.reviewer)
    const request = await requestPostedReceiptCorrection({
      ...source, reason: "Review changed receiving capacity", expectedRevision: review.revision, requestReference: randomUUID(),
    }, f.reviewer)
    await confirmPurchaseReceiving(await receiptCommand(f, order, 2), f.reviewer)
    await expect(approvePostedReceiptCorrection({ ...source, requestId: request.requestId, expectedRevision: review.revision }, f.buyer)).rejects.toThrow(/evidence changed/i)
    expect(await db.goodsReceipt.findUnique({ where: { id: source.receiptId } })).toMatchObject({ status: "RECEIVED" })
    expect(await db.journalEntry.count({ where: { organizationId: f.organizationId, sourceType: "GOODS_RECEIPT_CORRECTION" } })).toBe(0)
  })

  it("blocks correction with a draft invoice reservation or a later stock issue before any financial effect", async () => {
    const first = await supportedReceipt()
    const lines = await db.goodsReceiptLine.findMany({ where: { goodsReceiptId: first.source.receiptId } })
    const draft = invoiceDraft(first.f, lines)
    const invoice = await previewInvoicePreparation(draft, first.f.buyer)
    await confirmInvoicePreparation({ draft, expectedRevision: invoice.revision, idempotencyKey: randomUUID() }, first.f.buyer)
    await expect(getPostedReceiptCorrectionReview(first.source, first.f.reviewer)).rejects.toThrow(/invoice still depends/)

    const { f, source, order } = await supportedReceipt()
    await postPOSStockIssue({ organizationId: f.organizationId, saleId: randomUUID(), orderNumber: randomUUID(), locationId: f.locationId,
      actorId: f.buyer.actorId, occurredAt: new Date(), lines: [{ itemId: f.itemId, quantity: 1 }] })
    await confirmPurchaseReceiving(await receiptCommand(f, order, 2), f.reviewer)
    await expect(getPostedReceiptCorrectionReview(source, f.reviewer)).rejects.toThrow(/stock moved out/i)
    expect(await db.journalEntry.count({ where: { organizationId: f.organizationId, sourceType: "GOODS_RECEIPT_CORRECTION" } })).toBe(0)
  })

  const browserOutput = process.env.POSTED_PURCHASE_CORRECTIONS_BROWSER_FIXTURE
  if (browserOutput) it("seeds a distinct two-actor authenticated receipt correction browser fixture", async () => {
    const { f, source, receipt } = await supportedReceipt()
    const [maker, checker] = await Promise.all([credentials(f.reviewer.actorId), credentials(f.buyer.actorId)])
    const target = path.join(path.dirname(browserOutput), "receipt-correction-fixture.private.json")
    writeFileSync(target, JSON.stringify({
      ...source, receiptNumber: receipt.receiptNumber, organizationId: f.organizationId, itemId: f.itemId, locationId: f.locationId,
      maker, checker, expectedQuantity: "4.000", expectedValue: "380.00",
    }), "utf8")
  })
})
