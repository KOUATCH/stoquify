import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "@/services/purchasing/invoice-approval.service"
import { confirmInvoicePreparation, loadInvoicePreparationSources, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import type { InvoicePreparationDraft } from "@/services/purchasing/invoice-preparation-contracts"
import { postPurchaseReturn, postSupplierCreditNote } from "@/services/purchasing/purchase-return-credit.service"
import { loadSupplierCreditWorkbench } from "@/services/purchasing/supplier-credit-workbench.service"

import { approvedOrder, fixture, invoiceDraft, ledgerBalances, receiptCommand, today } from "./purchase-commercial-basis.fixture"

const describePostgres = process.env.RUN_PURCHASE_COMMERCIAL_POSTGRES === "1" ? describe : describe.skip

describePostgres("purchase commercial basis on PostgreSQL", () => {
  beforeAll(async () => {
    const database = process.env.PURCHASE_COMMERCIAL_TEST_DATABASE ?? ""
    const target = new URL(process.env.DATABASE_URL ?? "")
    if (!/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(database) || process.env.NODE_ENV !== "test"
      || !["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== `/${database}` || target.searchParams.get("schema") !== "public") {
      throw new Error("An explicitly named disposable purchase database is required")
    }
    const [current] = await db.$queryRaw<Array<{ database: string }>>`select current_database() as database`
    expect(current.database).toBe(database)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(async () => { await db.$disconnect() })

  it("ties two discounted and freight-bearing receipts to inventory, accrual, tax and the posted supplier liability exactly once", async () => {
    const f = await fixture()
    const order = await approvedOrder(f)
    expect(order.total.toFixed(2)).toBe("1050.00")
    const firstCommand = await receiptCommand(f, order, 4)
    const first = await confirmPurchaseReceiving(firstCommand, f.reviewer)
    expect((await db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PARTIALLY_RECEIVED")
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "380.00", GRNI: "-380.00" })
    expect(await confirmPurchaseReceiving(firstCommand, f.reviewer)).toMatchObject({ goodsReceiptId: first.goodsReceiptId, replayed: true })
    const second = await confirmPurchaseReceiving(await receiptCommand(f, order, 6), f.reviewer)
    const receipts = await Promise.all([first, second].map(receipt => db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })))
    expect(receipts.map(line => line.lineTotal.toFixed(2))).toEqual(["380.00", "570.00"])
    expect(receipts.map(line => line.commercialBasis)).toEqual([
      { version: 1, gross: "400.00", discount: "40.00", freight: "20.00", tax: "40.00", taxRate: "10.000", net: "380.00" },
      { version: 1, gross: "600.00", discount: "60.00", freight: "30.00", tax: "60.00", taxRate: "10.000", net: "570.00" },
    ])
    const stock = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })
    expect(stock.quantityOnHand.toFixed(3)).toBe("10.000")
    expect(stock.quantityAvailable.toFixed(3)).toBe("10.000")
    expect(stock.totalValue.toFixed(2)).toBe("950.00")
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, type: "PURCHASE_RECEIPT" } })).toBe(2)
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "950.00", GRNI: "-950.00" })

    const sources = await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)
    expect(sources.receipts).toHaveLength(2)
    expect(sources.receipts.every(row => row.taxRate === "10.000")).toBe(true)
    const draft = invoiceDraft(f, receipts)
    const preview = await previewInvoicePreparation(draft, f.buyer)
    expect(preview).toMatchObject({ subtotal: "950.00", tax: "100.00", total: "1050.00", variance: "0.00" })
    const prepared = await confirmInvoicePreparation({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer)
    expect(prepared.preparationStatus).toBe("MATCHED")
    const approval = await previewInvoiceApproval({ invoiceId: prepared.invoiceId }, f.reviewer)
    expect(approval.blockers).toEqual([])
    const approvalCommand = { invoiceId: prepared.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }
    const posted = await confirmInvoiceApproval(approvalCommand, f.reviewer)
    expect(posted).toMatchObject({ ledgerStatus: "POSTED", total: "1050.00" })
    expect(await confirmInvoiceApproval(approvalCommand, f.reviewer)).toMatchObject({ supplierLiabilityId: posted.supplierLiabilityId, replayed: true })
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "950.00", GRNI: "0.00", INPUT_VAT: "100.00", ACCOUNTS_PAYABLE: "-1050.00" })
  })

  it("retains rounded invoice shares when partial invoices approve in reverse preparation order", async () => {
    const f = await fixture()
    const order = await approvedOrder(f, 100.03, 50.02)
    const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
    const receiptLine = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
    expect(receiptLine.commercialBasis).toMatchObject({ gross: "400.00", discount: "40.01", freight: "20.01", tax: "40.00", net: "380.00" })

    async function prepareInvoice(quantity: number, discount: string, freight: string) {
      const draft = invoiceDraft(f, [{ ...receiptLine, receivedQuantity: new Prisma.Decimal(quantity) }])
      draft.lines[0] = { ...draft.lines[0], discount, freight }
      const preview = await previewInvoicePreparation(draft, f.buyer)
      expect(preview.variance).toBe("0.00")
      return confirmInvoicePreparation({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer)
    }
    const first = await prepareInvoice(1, "10.00", "5.00")
    const second = await prepareInvoice(3, "30.01", "15.01")
    expect([first.total, second.total]).toEqual(["105.00", "315.00"])
    expect([first.preparationStatus, second.preparationStatus]).toEqual(["MATCHED", "MATCHED"])
    const sources = await loadInvoicePreparationSources({ supplierId: f.supplierId }, f.buyer)
    expect(sources.receipts[0].available).toBe("0")

    async function approveInvoice(invoiceId: string) {
      const preview = await previewInvoiceApproval({ invoiceId }, f.reviewer)
      expect(preview.blockers).toEqual([])
      return confirmInvoiceApproval({ invoiceId, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.reviewer)
    }
    expect((await approveInvoice(second.invoiceId)).ledgerStatus).toBe("POSTED")
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "380.00", GRNI: "-95.00", INPUT_VAT: "30.00", ACCOUNTS_PAYABLE: "-315.00" })
    expect((await approveInvoice(first.invoiceId)).ledgerStatus).toBe("POSTED")
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "380.00", GRNI: "0.00", INPUT_VAT: "40.00", ACCOUNTS_PAYABLE: "-420.00" })
  })

  it("holds a tax-only deviation before an independent approver can create a liability", async () => {
    const f = await fixture()
    const order = await approvedOrder(f)
    const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 10), f.reviewer)
    const receiptLine = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
    const draft = invoiceDraft(f, [receiptLine], false)
    const preview = await previewInvoicePreparation(draft, f.buyer)
    expect(preview).toMatchObject({ subtotal: "950.00", tax: "0.00", total: "950.00", variance: "100.00" })
    const prepared = await confirmInvoicePreparation({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer)
    expect(prepared.preparationStatus).toBe("DISPUTED")
    const approval = await previewInvoiceApproval({ invoiceId: prepared.invoiceId }, f.reviewer)
    expect(approval.blockers).toContain("MATCH_EXCEPTION")
    await expect(confirmInvoiceApproval({ invoiceId: prepared.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.reviewer)).rejects.toThrow()
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "950.00", GRNI: "-950.00" })
  })

  it("offers only a fully mapped charged return and records its supplier credit without another stock movement", async () => {
    const f = await fixture()
    await db.postingRule.create({ data: {
      organizationId: f.organizationId, code: "FIXTURE_RETURN", nameEn: "Fixture return rule", sourceType: "PURCHASE_RETURN", postingPurpose: "PURCHASE_RETURN",
      lines: { create: [
        { organizationId: f.organizationId, lineNumber: 1, mappingKey: "GRNI", side: "DEBIT", amountSource: "VARIANCE_AMOUNT" },
        { organizationId: f.organizationId, lineNumber: 2, mappingKey: "SUPPLIER_RETURN_CLAIM", side: "DEBIT", amountSource: "NET_AMOUNT" },
        { organizationId: f.organizationId, lineNumber: 3, mappingKey: "INVENTORY", side: "CREDIT", amountSource: "COST_AMOUNT" },
      ] },
    } })
    await db.postingRule.create({ data: {
      organizationId: f.organizationId, code: "FIXTURE_CREDIT", nameEn: "Fixture credit rule", sourceType: "SUPPLIER_CREDIT_NOTE", postingPurpose: "SUPPLIER_CREDIT_NOTE",
      lines: { create: [
        { organizationId: f.organizationId, lineNumber: 1, mappingKey: "ACCOUNTS_PAYABLE", side: "DEBIT", amountSource: "GROSS_AMOUNT" },
        { organizationId: f.organizationId, lineNumber: 2, mappingKey: "SUPPLIER_RETURN_CLAIM", side: "CREDIT", amountSource: "COST_AMOUNT" },
        { organizationId: f.organizationId, lineNumber: 3, mappingKey: "INPUT_VAT", side: "CREDIT", amountSource: "TAX_AMOUNT" },
      ] },
    } })
    const order = await approvedOrder(f)
    const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
    const line = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
    const draft = invoiceDraft(f, [line])
    const preparation = await previewInvoicePreparation(draft, f.buyer)
    const invoice = await confirmInvoicePreparation({ draft, expectedRevision: preparation.revision, idempotencyKey: randomUUID() }, f.buyer)
    const approval = await previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.reviewer)
    expect((await confirmInvoiceApproval({ invoiceId: invoice.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.reviewer)).ledgerStatus).toBe("POSTED")

    const returned = await postPurchaseReturn({
      organizationId: f.organizationId, purchaseOrderId: order.id, goodsReceiptId: receipt.goodsReceiptId, postedById: f.reviewer.actorId,
      idempotencyKey: randomUUID(), reason: "Supplier accepted a defective unit", lines: [{ sourceGoodsReceiptLineId: line.id, quantity: 1 }],
    })
    expect(returned.ledgerStatus).toBe("POSTED")
    const workbench = await loadSupplierCreditWorkbench(f.organizationId, returned.purchaseReturn.returnNumber)
    expect(workbench.candidates).toHaveLength(1)
    const candidate = workbench.candidates[0]
    const invoiceLine = await db.supplierInvoiceLine.findFirstOrThrow({ where: { supplierInvoiceId: invoice.invoiceId } })
    expect(candidate).toMatchObject({ purchaseReturnId: returned.purchaseReturn.id, supplierInvoiceId: invoice.invoiceId, total: "105.00",
      lines: [{ sourcePurchaseReturnLineId: returned.purchaseReturn.lines[0].id, sourceSupplierInvoiceLineId: invoiceLine.id, quantity: "1" }],
    })
    expect((await loadSupplierCreditWorkbench(randomUUID(), returned.purchaseReturn.returnNumber)).candidates).toEqual([])

    const command = {
      organizationId: f.organizationId, purchaseReturnId: candidate.purchaseReturnId, supplierInvoiceId: candidate.supplierInvoiceId,
      postedById: f.buyer.actorId, idempotencyKey: randomUUID(), creditNoteNumber: "FIXTURE-CREDIT", creditDate: new Date(),
      expectedTotal: candidate.total, documentHash: "sha256:" + "d".repeat(64), reason: "Supplier documented the return credit",
      lines: candidate.lines.map(({ sourcePurchaseReturnLineId, sourceSupplierInvoiceLineId }) => ({ sourcePurchaseReturnLineId, sourceSupplierInvoiceLineId })),
    }
    await expect(postSupplierCreditNote({ ...command, expectedTotal: "105.01" })).rejects.toThrow("expected supplier credit amount changed")
    expect(await db.supplierCreditNote.count({ where: { organizationId: f.organizationId } })).toBe(0)
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "285.00", GRNI: "0.00", INPUT_VAT: "40.00", ACCOUNTS_PAYABLE: "-420.00", SUPPLIER_RETURN_CLAIM: "95.00" })
    const credit = await postSupplierCreditNote(command)
    expect(credit.ledgerStatus).toBe("POSTED")
    expect(credit.supplierCreditNote.total.toFixed(2)).toBe("105.00")
    expect((await postSupplierCreditNote(command)).supplierCreditNote.id).toBe(credit.supplierCreditNote.id)
    expect((await loadSupplierCreditWorkbench(f.organizationId, returned.purchaseReturn.returnNumber)).candidates).toEqual([])
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId } })).toBe(2)
    await expect(ledgerBalances(f.organizationId)).resolves.toEqual({ INVENTORY: "285.00", GRNI: "0.00", INPUT_VAT: "30.00", ACCOUNTS_PAYABLE: "-315.00", SUPPLIER_RETURN_CLAIM: "0.00" })
  })
})
