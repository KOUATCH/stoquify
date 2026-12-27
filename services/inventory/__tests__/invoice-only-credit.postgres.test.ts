import { createHash, randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { hash } from "argon2"
import { db } from "@/prisma/db"
import { readClosePayableBalances } from "@/services/accounting/close-payable-balances.service"
import { DEFAULT_AP_POSTING_RULES } from "@/services/accounting/default-posting-rules"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "@/services/purchasing/invoice-approval.service"
import { confirmInvoicePreparation, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import {
  approveInvoiceOnlyCredit, loadInvoiceOnlyCreditLines, previewInvoiceOnlyCredit, previewInvoiceOnlyCreditApproval, requestInvoiceOnlyCredit,
} from "@/services/purchasing/invoice-only-credit.service"
import { readSupplierPaymentBalances } from "@/services/purchasing/supplier-payment-balance"
import { approvedOrder, fixture, invoiceDraft, ledgerBalances, receiptCommand, today } from "./purchase-commercial-basis.fixture"

const describePostgres = process.env.RUN_POSTED_PURCHASE_CORRECTIONS_POSTGRES === "1" ? describe : describe.skip

async function prepareInvoice() {
  const f = await fixture()
  await db.role.update({
    where: { organizationId_code: { organizationId: f.organizationId, code: "PURCHASE_FIXTURE" } },
    data: { permissions: { push: "purchasing.ap.credit.post" } },
  })
  await db.chartOfAccount.create({ data: {
    organizationId: f.organizationId, code: "INVENTORY_VARIANCE", nameEn: "Fixture purchase price variance",
    mappingKey: "INVENTORY_VARIANCE", type: "EXPENSE", normalBalance: "DEBIT", currency: "XAF",
  } })
  const template = DEFAULT_AP_POSTING_RULES.find(rule => rule.sourceType === "SUPPLIER_INVOICE_CREDIT")
  if (!template) throw new Error("Invoice-only supplier credit posting template is missing")
  await db.postingRule.create({
    data: {
      organizationId: f.organizationId, code: template.code, nameEn: template.nameEn,
      sourceType: template.sourceType, postingPurpose: template.postingPurpose,
      lines: { create: template.lines.map(({ lineNumber, mappingKey, side, amountSource }) => ({
        organizationId: f.organizationId, lineNumber, mappingKey, side, amountSource,
      })) },
    },
  })
  const order = await approvedOrder(f)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
  const source = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
  const draft = invoiceDraft(f, [source])
  const preview = await previewInvoicePreparation(draft, f.buyer)
  const invoice = await confirmInvoicePreparation({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer)
  const approval = await previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.reviewer)
  expect(approval.blockers).toEqual([])
  await confirmInvoiceApproval({ invoiceId: invoice.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.reviewer)
  return { f, invoice, draft, receipt }
}

describePostgres("Invoice-only supplier credit on PostgreSQL", () => {
  beforeAll(async () => {
    const name = process.env.POSTED_PURCHASE_CORRECTIONS_TEST_DATABASE ?? ""
    const target = new URL(process.env.DATABASE_URL ?? "")
    if (!/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(name) || process.env.NODE_ENV !== "test" ||
      !["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== `/${name}` || target.searchParams.get("schema") !== "public") {
      throw new Error("An explicitly named disposable purchase correction database is required")
    }
    const [identity] = await db.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`
    expect(identity.database).toBe(name)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(async () => db.$disconnect())

  it("independently credits exact price and tax without changing stock or receipt capacity, and safely replays", async () => {
    const { f, invoice, draft: invoiceInput, receipt } = await prepareInvoice()
    const source = await loadInvoiceOnlyCreditLines(f.buyer, invoice.invoiceId)
    expect(source.lines).toHaveLength(1)
    expect(source.lines[0]).toMatchObject({ remainingNet: "380.00", remainingTax: "40.00" })
    const draft = {
      invoiceId: invoice.invoiceId, creditNumber: `CN-${randomUUID()}`, creditDate: today(),
      reason: "Supplier confirmed price and tax credit.",
      documentHash: `sha256:${createHash("sha256").update(randomUUID()).digest("hex")}`,
      lines: [{ invoiceLineId: source.lines[0].id, net: "25.00", tax: "6.00" }],
    }
    await expect(previewInvoiceOnlyCredit(f.buyer, { ...draft, lines: [{ ...draft.lines[0], tax: "40.01" }] })).rejects.toThrow(/remaining net or tax/)
    const preview = await previewInvoiceOnlyCredit(f.buyer, draft)
    expect(preview).toMatchObject({ subtotal: "25.00", taxAmount: "6.00", total: "31.00", outstanding: "420.00" })
    const requestCommand = { draft, reviewedRevision: preview.revision, requestReference: randomUUID() }
    const request = await requestInvoiceOnlyCredit(f.buyer, requestCommand)
    expect(await requestInvoiceOnlyCredit(f.buyer, requestCommand)).toMatchObject({ requestEventId: request.requestEventId, replayed: true })
    await expect(previewInvoiceOnlyCreditApproval(f.buyer, request.requestEventId)).rejects.toThrow(/independent/)
    const approval = await previewInvoiceOnlyCreditApproval(f.reviewer, request.requestEventId)
    const command = { requestEventId: request.requestEventId, reviewedRevision: approval.revision, requestReference: randomUUID() }
    await expect(approveInvoiceOnlyCredit(f.reviewer, { ...command, reviewedRevision: "0".repeat(64) })).rejects.toThrow(/changed/)
    expect(await db.supplierInvoiceCredit.count({ where: { organizationId: f.organizationId } })).toBe(0)
    expect((await db.supplier.findUniqueOrThrow({ where: { id: f.supplierId } })).currentBalance.toFixed(2)).toBe("420.00")
    const [first, second] = await Promise.all([approveInvoiceOnlyCredit(f.reviewer, command), approveInvoiceOnlyCredit(f.reviewer, command)])
    expect(first).toMatchObject({ total: "31.00", preparedById: f.buyer.actorId, postedById: f.reviewer.actorId })
    expect(second.id).toBe(first.id)
    expect([first.replayed, second.replayed].sort()).toEqual([false, true])
    await expect(approveInvoiceOnlyCredit(f.reviewer, { ...command, reviewedRevision: "1".repeat(64) })).rejects.toThrow()
    await expect(previewInvoiceOnlyCredit(f.buyer, { ...draft, documentHash: `sha256:${"e".repeat(64)}` })).rejects.toThrow(/already been credited/)
    const balance = await db.supplierInvoice.findUniqueOrThrow({ where: { id: invoice.invoiceId } })
    expect((await readSupplierPaymentBalances(db, f.organizationId, [balance], "XAF")).get(invoice.invoiceId)?.toFixed(2)).toBe("389.00")
    expect((await db.supplier.findUniqueOrThrow({ where: { id: f.supplierId } })).currentBalance.toFixed(2)).toBe("389.00")
    expect(await db.purchaseReturn.count({ where: { organizationId: f.organizationId } })).toBe(0)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId } })).toBe(1)
    expect((await db.goodsReceipt.findUniqueOrThrow({ where: { id: receipt.goodsReceiptId } })).status).toBe("RECEIVED")
    expect((await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })).totalValue.toFixed(2)).toBe("380.00")
    expect((await db.supplierInvoiceLine.aggregate({ where: { supplierInvoiceId: invoice.invoiceId }, _sum: { quantity: true } }))._sum.quantity?.toFixed(3)).toBe("4.000")
    expect(await ledgerBalances(f.organizationId)).toMatchObject({
      INVENTORY: "380.00", GRNI: "0.00", ACCOUNTS_PAYABLE: "-389.00", INPUT_VAT: "34.00", INVENTORY_VARIANCE: "-25.00",
    })
    const close = await db.$transaction(tx => readClosePayableBalances(tx, { organizationId: f.organizationId, economicThrough: new Date(), recordedThrough: new Date() }))
    expect(close.balances).toContainEqual(expect.objectContaining({ invoiceId: invoice.invoiceId, outstanding: "389.00", classification: "NORMAL_UNPAID" }))
    expect(invoiceInput.lines[0].quantity).toBe("4")
  })

  const browserFixture = process.env.POSTED_PURCHASE_CORRECTIONS_BROWSER_FIXTURE
  const seed = browserFixture ? it : it.skip
  seed("creates a separate posted invoice and actors for authenticated browser coverage", async () => {
    const { f, invoice, draft, receipt } = await prepareInvoice()
    const credentials = await Promise.all([f.buyer, f.reviewer].map(async scope => {
      const user = await db.user.findUniqueOrThrow({ where: { id: scope.actorId }, select: { email: true, id: true } })
      const password = `Synthetic-${randomUUID()}!`
      await db.account.create({ data: { userId: user.id, providerId: "credential", accountId: user.id, password: await hash(password) } })
      return { email: user.email, password }
    }))
    const target = path.join(path.dirname(browserFixture!), "invoice-only-credit-browser-fixture.json")
    writeFileSync(target, JSON.stringify({
      maker: credentials[0], approver: credentials[1], organizationId: f.organizationId, supplierId: f.supplierId,
      invoiceId: invoice.invoiceId, invoiceNumber: draft.invoiceNumber, receiptId: receipt.goodsReceiptId, itemId: f.itemId,
      locationId: f.locationId, creditNumber: `BROWSER-CN-${randomUUID()}`, creditDate: today(),
    }))
  })
})
