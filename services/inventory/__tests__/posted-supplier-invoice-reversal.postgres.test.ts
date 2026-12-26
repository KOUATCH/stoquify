import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "@/services/purchasing/invoice-approval.service"
import { confirmInvoicePreparation, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import { previewPaymentRequest, submitPaymentRequest } from "@/services/purchasing/payment-request.service"
import {
  approveSupplierInvoiceReversal, loadSupplierInvoiceReversal, requestSupplierInvoiceReversal,
  reviewRequestedSupplierInvoiceReversal, reviewSupplierInvoiceReversal,
} from "@/services/purchasing/supplier-invoice-reversal.service"
import { readSupplierInvoiceReversalEvidence } from "@/services/purchasing/supplier-invoice-reversal-evidence"
import { approvedOrder, fixture, invoiceDraft, ledgerBalances, receiptCommand, today, type Fixture } from "./purchase-commercial-basis.fixture"
import type { InvoicePreparationDraft } from "@/services/purchasing/invoice-preparation-contracts"

const describePostgres = process.env.RUN_POSTED_PURCHASE_CORRECTIONS_POSTGRES === "1" ? describe : describe.skip

async function postInvoice(f: Fixture, draft: InvoicePreparationDraft) {
  const review = await previewInvoicePreparation(draft, f.buyer)
  const prepared = await confirmInvoicePreparation({ draft, expectedRevision: review.revision, idempotencyKey: randomUUID() }, f.buyer)
  const invoiceId = prepared.invoiceId
  const reviewed = await previewInvoiceApproval({ invoiceId }, f.reviewer)
  const posted = await confirmInvoiceApproval({ invoiceId, expectedRevision: reviewed.revision, idempotencyKey: randomUUID() }, f.reviewer)
  expect(posted.ledgerStatus).toBe("POSTED")
  return invoiceId
}

async function preparePostedFixture() {
  const f = await fixture()
  const order = await approvedOrder(f)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
  const source = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
  const draft = invoiceDraft(f, [source])
  const invoiceId = await postInvoice(f, draft)
  return { f, receipt, draft, invoiceId }
}

async function requestReversal(f: Awaited<ReturnType<typeof fixture>>, invoiceId: string) {
  const draft = { invoiceId, postingDate: today(), reason: "Duplicate supplier invoice was recorded" }
  const review = await reviewSupplierInvoiceReversal(draft, f.buyer)
  const command = { ...draft, expectedRevision: review.revision, idempotencyKey: randomUUID() }
  const request = await requestSupplierInvoiceReversal(command, f.buyer)
  expect(await requestSupplierInvoiceReversal(command, f.buyer)).toMatchObject({ correctionId: request.correctionId, replayed: true })
  await expect(requestSupplierInvoiceReversal({ ...command, reason: "Another reason cannot use this request" }, f.buyer)).rejects.toThrow()
  return { invoiceId, correctionId: request.correctionId, expectedRevision: review.revision, idempotencyKey: randomUUID() }
}

describePostgres("posted supplier invoice reversals on PostgreSQL", () => {
  beforeAll(async () => {
    const database = process.env.POSTED_PURCHASE_CORRECTIONS_TEST_DATABASE ?? ""
    const target = new URL(process.env.DATABASE_URL ?? "")
    if (!/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(database) || process.env.NODE_ENV !== "test" ||
      !["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== "/" + database || target.searchParams.get("schema") !== "public") {
      throw new Error("An explicitly named disposable PostgreSQL corrections database is required")
    }
    const [current] = await db.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`
    expect(current.database).toBe(database)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(async () => { await db.$disconnect() })

  it("reverses exactly once with two operators, preserves original evidence and allows same-number reposting", async () => {
    const { f, invoiceId, draft, receipt } = await preparePostedFixture()
    const original = await db.supplierInvoice.findFirstOrThrow({ where: { id: invoiceId, organizationId: f.organizationId } })
    const originalStock = await db.inventoryLevel.findFirstOrThrow({ where: { itemId: f.itemId, locationId: f.locationId } })
    expect(original.total.toFixed(2)).toBe("420.00")
    const command = await requestReversal(f, invoiceId)
    const visible = await loadSupplierInvoiceReversal(draft.invoiceNumber, f.reviewer)
    expect(visible.rows).toEqual([expect.objectContaining({ id: invoiceId, request: { correctionId: command.correctionId, ownRequest: false } })])
    const reviewed = await reviewRequestedSupplierInvoiceReversal({ invoiceId, correctionId: command.correctionId }, f.reviewer)
    expect(reviewed).toMatchObject({ amount: "420.00", stale: false, ownRequest: false })
    expect(reviewed.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ account: "ACCOUNTS_PAYABLE", debit: "420.00", credit: "0.00" }),
      expect.objectContaining({ account: "GRNI", debit: "0.00", credit: "380.00" }),
      expect.objectContaining({ account: "INPUT_VAT", debit: "0.00", credit: "40.00" }),
    ]))
    await expect(approveSupplierInvoiceReversal(command, f.buyer)).rejects.toThrow(/another authorised/i)
    await expect(approveSupplierInvoiceReversal({ ...command, expectedRevision: "0".repeat(64) }, f.reviewer)).rejects.toThrow(/stale/i)
    expect(await db.supplierLedgerEntry.count({ where: { organizationId: f.organizationId, referenceType: "SUPPLIER_INVOICE_REVERSAL" } })).toBe(0)

    const outcomes = await Promise.all([
      approveSupplierInvoiceReversal(command, f.reviewer),
      approveSupplierInvoiceReversal(command, f.reviewer),
    ])
    expect(outcomes.map(row => row.replayed).sort()).toEqual([false, true])
    expect(outcomes[0].journalEntryId).toBe(outcomes[1].journalEntryId)
    const reversed = await db.supplierInvoice.findFirstOrThrow({ where: { id: invoiceId, organizationId: f.organizationId } })
    expect(reversed).toMatchObject({ status: "CANCELLED", invoiceNumber: original.invoiceNumber,
      duplicateFingerprint: original.duplicateFingerprint, documentHash: original.documentHash,
      postedBusinessEventId: original.postedBusinessEventId, ledgerPostingBatchId: original.ledgerPostingBatchId })
    expect(await readSupplierInvoiceReversalEvidence(db, reversed)).toMatchObject({ invoiceId, journalEntryId: outcomes[0].journalEntryId })
    expect(await ledgerBalances(f.organizationId)).toEqual({ INVENTORY: "380.00", GRNI: "-380.00", INPUT_VAT: "0.00", ACCOUNTS_PAYABLE: "0.00" })
    const supplier = await db.supplier.findUniqueOrThrow({ where: { id: f.supplierId } })
    expect(supplier.currentBalance.toFixed(2)).toBe("0.00")
    const afterStock = await db.inventoryLevel.findUniqueOrThrow({ where: { id: originalStock.id } })
    expect(afterStock.quantityAvailable.eq(originalStock.quantityAvailable) && afterStock.totalValue.eq(originalStock.totalValue)).toBe(true)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId } })).toBe(1)

    const correctedReview = await previewInvoicePreparation(draft, f.buyer)
    const corrected = await confirmInvoicePreparation({ draft, expectedRevision: correctedReview.revision, idempotencyKey: randomUUID() }, f.buyer)
    expect(corrected.invoiceId).not.toBe(invoiceId)
    const correctedApproval = await previewInvoiceApproval({ invoiceId: corrected.invoiceId }, f.reviewer)
    const posted = await confirmInvoiceApproval({ invoiceId: corrected.invoiceId, expectedRevision: correctedApproval.revision, idempotencyKey: randomUUID() }, f.reviewer)
    expect(posted.ledgerStatus).toBe("POSTED")
    expect(await db.supplierInvoice.count({ where: { organizationId: f.organizationId, supplierId: f.supplierId, invoiceNumber: draft.invoiceNumber } })).toBe(2)
    expect(await ledgerBalances(f.organizationId)).toEqual({ INVENTORY: "380.00", GRNI: "0.00", INPUT_VAT: "40.00", ACCOUNTS_PAYABLE: "-420.00" })
    expect(await db.goodsReceipt.count({ where: { organizationId: f.organizationId, id: receipt.goodsReceiptId } })).toBe(1)
  })

  it("serializes a competing supplier payment request without releasing a claimed liability", async () => {
    const { f, invoiceId } = await preparePostedFixture()
    const role = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "PURCHASE_FIXTURE" } })
    await db.role.update({ where: { id: role.id }, data: { permissions: [...role.permissions, "purchasing.ap.payment.request"] } })
    const command = await requestReversal(f, invoiceId)
    const bank = await db.supplierBankAccount.create({ data: {
      organizationId: f.organizationId, supplierId: f.supplierId, status: "APPROVED", bankName: "Synthetic bank",
      accountNumberMasked: "****1234", requestedById: f.buyer.actorId, approvedById: f.reviewer.actorId, approvedAt: new Date(),
    } })
    const draft = { supplierId: f.supplierId, bankAccountId: bank.id, method: "CASH" as const, paymentDate: today(),
      documentReference: "https://example.invalid/correction-payment", documentSha256: "b".repeat(64),
      allocations: [{ supplierInvoiceId: invoiceId, amount: "420.00" }] }
    const preview = await previewPaymentRequest(draft, f.buyer)
    const results = await Promise.allSettled([
      approveSupplierInvoiceReversal(command, f.reviewer),
      submitPaymentRequest({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer),
    ])
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    const payments = await db.supplierPaymentAllocation.count({ where: { organizationId: f.organizationId, supplierInvoiceId: invoiceId } })
    const reversals = await db.supplierLedgerEntry.count({ where: { organizationId: f.organizationId, referenceType: "SUPPLIER_INVOICE_REVERSAL" } })
    const invoice = await db.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } })
    expect(payments + reversals).toBe(1)
    expect(invoice.status === "CANCELLED").toBe(reversals === 1)
    expect((await db.supplier.findUniqueOrThrow({ where: { id: f.supplierId } })).currentBalance.toFixed(2)).toBe(reversals === 1 ? "0.00" : "420.00")
  })

  it("blocks release of a receipt allocation earlier than a surviving posted invoice", async () => {
    const f = await fixture()
    const order = await approvedOrder(f)
    const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
    const source = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
    const original = await postInvoice(f, invoiceDraft(f, [{ ...source, receivedQuantity: source.receivedQuantity.div(4) }]))
    const earlierCommand = await requestReversal(f, original)
    const newest = await postInvoice(f, invoiceDraft(f, [{ ...source, receivedQuantity: source.receivedQuantity.mul(3).div(4) }]))
    await expect(approveSupplierInvoiceReversal(earlierCommand, f.reviewer)).rejects.toThrow(/depends on this receipt allocation/i)
    expect(await db.supplierLedgerEntry.count({ where: { organizationId: f.organizationId, referenceType: "SUPPLIER_INVOICE_REVERSAL" } })).toBe(0)
    expect((await db.supplierInvoice.findFirstOrThrow({ where: { id: original, organizationId: f.organizationId } })).status).toBe("POSTED")
    await approveSupplierInvoiceReversal(await requestReversal(f, newest), f.reviewer)
    const rereview = await reviewRequestedSupplierInvoiceReversal({ invoiceId: original, correctionId: earlierCommand.correctionId }, f.reviewer)
    expect(rereview.stale).toBe(false)
    await approveSupplierInvoiceReversal(earlierCommand, f.reviewer)
    expect(await ledgerBalances(f.organizationId)).toEqual({ INVENTORY: "380.00", GRNI: "-380.00", INPUT_VAT: "0.00", ACCOUNTS_PAYABLE: "0.00" })
  })
})
