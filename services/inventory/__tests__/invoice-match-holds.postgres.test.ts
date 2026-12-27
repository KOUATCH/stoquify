import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "@/services/purchasing/invoice-approval.service"
import type { InvoiceMatchExceptionDraft } from "@/services/purchasing/invoice-match-exception-contracts"
import { confirmInvoiceMatchException, loadInvoiceMatchExceptionSources, previewInvoiceMatchException } from "@/services/purchasing/invoice-match-exception.service"
import { confirmInvoicePreparation, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import { approvedOrder, fixture, invoiceDraft, receiptCommand } from "./purchase-commercial-basis.fixture"

const describePostgres = process.env.RUN_PURCHASE_COMMERCIAL_POSTGRES === "1" ? describe : describe.skip

async function disputedInvoice(taxOnly: boolean) {
  const f = await fixture()
  const order = await approvedOrder(f)
  const receiptLines = []
  for (const quantity of [4, 6]) {
    const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, quantity), f.reviewer)
    receiptLines.push(await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } }))
  }
  const reviewerRole = await db.role.create({ data: {
    organizationId: f.organizationId, code: "INVOICE_MATCH_REVIEWER", nameEn: "Invoice match reviewer",
    permissions: ["purchasing.ap.invoice.view", "purchasing.ap.match.review", "purchasing.ap.invoice.approve"],
  } })
  await db.user.update({ where: { id: f.reviewer.actorId }, data: { roles: { set: [{ id: reviewerRole.id }] } } })
  const draft = invoiceDraft(f, receiptLines)
  const first = draft.lines[0]
  Object.assign(first, { taxRate: "0", taxAmount: "0", ...(!taxOnly ? { discount: "45.00", freight: "25.00" } : {}) })
  const preview = await previewInvoicePreparation(draft, f.buyer)
  const invoice = await confirmInvoicePreparation({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer)
  expect(invoice.preparationStatus).toBe("DISPUTED")
  const exceptionDraft = {
    kind: "request", invoiceId: invoice.invoiceId, reason: "Synthetic supplier invoice differs from the reviewed purchase terms.",
    evidenceReference: "https://example.invalid/match-hold-fixture", expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  } satisfies InvoiceMatchExceptionDraft
  const requestedPreview = await previewInvoiceMatchException(exceptionDraft, f.buyer)
  const requested = await confirmInvoiceMatchException({ draft: exceptionDraft, expectedRevision: requestedPreview.revision, idempotencyKey: randomUUID() }, f.buyer)
  const reviewDraft = { kind: "review", invoiceId: invoice.invoiceId, exceptionId: requested.exceptionId, decision: "APPROVE" } satisfies InvoiceMatchExceptionDraft
  return { f, invoice, requestedPreview, reviewDraft, receiptLines, invoiceNumber: draft.invoiceNumber }
}

describePostgres("verified purchase invoice matching holds on PostgreSQL", () => {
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

  it("shows separate named holds on the request, independent review and approval without changing exact-match behavior", async () => {
    const { f, invoice, requestedPreview, reviewDraft, receiptLines } = await disputedInvoice(false)
    const expected = [
      { kind: "PRICE", expected: "400.00", invoiced: "400.00", difference: "0.00" },
      { kind: "DISCOUNT", expected: "40.00", invoiced: "45.00", difference: "5.00" },
      { kind: "FREIGHT", expected: "20.00", invoiced: "25.00", difference: "5.00" },
      { kind: "TAX", expected: "40.00", invoiced: "0.00", difference: "-40.00" },
    ]
    const firstLine = await db.supplierInvoiceLine.findFirstOrThrow({ where: { supplierInvoiceId: invoice.invoiceId, goodsReceiptLineId: receiptLines[0].id } })
    const independent = await previewInvoiceMatchException(reviewDraft, f.reviewer)
    const approval = await previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.reviewer)
    for (const preview of [requestedPreview, independent, approval]) {
      expect(preview.variance).toBe("50.00")
      expect(preview.lines.find(line => line.id === firstLine.id)?.matchComparison).toEqual(expected)
      expect(preview.lines.find(line => line.id !== firstLine.id)?.matchComparison?.map(row => row.difference)).toEqual(["0.00", "0.00", "0.00", "0.00"])
    }
    expect(approval.blockers).toContain("MATCH_EXCEPTION")
    await expect(confirmInvoiceApproval({ invoiceId: invoice.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.reviewer)).rejects.toThrow()
    const confirmation = { draft: reviewDraft, expectedRevision: independent.revision, idempotencyKey: randomUUID() }
    expect(await confirmInvoiceMatchException(confirmation, f.reviewer)).toMatchObject({ status: "APPROVED", replayed: false })
    expect(await confirmInvoiceMatchException(confirmation, f.reviewer)).toMatchObject({ status: "APPROVED", replayed: true })
    const cleared = await previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.reviewer)
    expect(cleared.blockers).not.toContain("MATCH_EXCEPTION")
    expect(await db.supplierLedgerEntry.count({ where: { organizationId: f.organizationId, referenceId: invoice.invoiceId } })).toBe(0)
  })

  it("shows a tax-only hold, filters the authorized exception queue and withholds changed evidence", async () => {
    const { f, invoice, invoiceNumber, requestedPreview, reviewDraft, receiptLines } = await disputedInvoice(true)
    const active = await loadInvoiceMatchExceptionSources({ kind: "review", invoiceId: invoice.invoiceId }, f.reviewer)
    expect(active.invoices.map(row => row.invoiceNumber)).toEqual([invoiceNumber])
    const missing = await loadInvoiceMatchExceptionSources({ kind: "review", invoiceId: randomUUID() }, f.reviewer)
    expect(missing.invoices).toEqual([])
    const line = await db.supplierInvoiceLine.findFirstOrThrow({ where: { supplierInvoiceId: invoice.invoiceId, goodsReceiptLineId: receiptLines[0].id } })
    expect(requestedPreview.lines.find(row => row.id === line.id)?.matchComparison?.filter(row => row.difference !== "0.00")).toEqual([
      { kind: "TAX", expected: "40.00", invoiced: "0.00", difference: "-40.00" },
    ])
    await db.supplierInvoiceLine.update({ where: { id: line.id }, data: { taxAmount: "1.00" } })
    const changed = await previewInvoiceMatchException(reviewDraft, f.reviewer)
    expect(changed.blockers).toContain("SOURCE_REVIEW")
    expect(changed.lines.every(row => row.matchComparison === null)).toBe(true)
    await expect(confirmInvoiceMatchException({ draft: reviewDraft, expectedRevision: changed.revision, idempotencyKey: randomUUID() }, f.reviewer)).rejects.toThrow()
    const changedApproval = await previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.reviewer)
    expect(changedApproval.blockers).toContain("PREPARATION_REVIEW")
    expect(changedApproval.lines.every(row => row.matchComparison === null)).toBe(true)
    expect(await db.supplierLedgerEntry.count({ where: { organizationId: f.organizationId, referenceId: invoice.invoiceId } })).toBe(0)
  })

  const browserFixture = process.env.POSTED_PURCHASE_CORRECTIONS_BROWSER_FIXTURE
  if (browserFixture) it("seeds a separate authorized reviewer and open exception for browser verification", async () => {
    const { f, invoice, invoiceNumber, reviewDraft } = await disputedInvoice(false)
    const password = `Synthetic-${randomUUID()}!`
    const hash = await hashPassword(password)
    const { email } = await db.user.update({ where: { id: f.reviewer.actorId }, data: { password: hash }, select: { email: true } })
    await db.account.create({ data: { userId: f.reviewer.actorId, accountId: f.reviewer.actorId, providerId: "credential", password: hash } })
    writeFileSync(path.join(path.dirname(browserFixture), "invoice-match-holds-fixture.private.json"), JSON.stringify({
      actor: { email, password }, organizationId: f.organizationId, invoiceId: invoice.invoiceId, invoiceNumber, exceptionId: reviewDraft.exceptionId,
    }), "utf8")
  })
})
