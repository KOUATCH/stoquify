import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "@/services/purchasing/invoice-approval.service"
import { confirmInvoicePreparation, previewInvoicePreparation } from "@/services/purchasing/invoice-preparation.service"
import { approvedOrder, fixture, invoiceDraft, receiptCommand } from "./purchase-commercial-basis.fixture"

const prepareGrant = "purchasing.ap.invoice.prepare"
const approveGrant = "purchasing.ap.invoice.approve"
const describePostgres = process.env.RUN_PURCHASE_COMMERCIAL_POSTGRES === "1" ? describe : describe.skip

async function assignInvoiceRole(organizationId: string, actorId: string, code: string, permission: string) {
  const { id } = await db.role.create({ data: { organizationId, code, nameEn: code, permissions: ["purchasing.ap.invoice.view", permission] } })
  await db.user.update({ where: { id: actorId }, data: { roles: { set: [{ id }] } } })
  return id
}

async function source() {
  const f = await fixture()
  const order = await approvedOrder(f)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
  const line = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
  await assignInvoiceRole(f.organizationId, f.buyer.actorId, "INVOICE_PREPARER", prepareGrant)
  const approverRoleId = await assignInvoiceRole(f.organizationId, f.reviewer.actorId, "INVOICE_APPROVER", approveGrant)
  const draft = invoiceDraft(f, [line])
  const preview = await previewInvoicePreparation(draft, f.buyer)
  return { f, approverRoleId, command: { draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() } }
}

describePostgres("supplier invoice grants on PostgreSQL", () => {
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

  it("checks each role again on confirmation and posts exactly once for the independent approver", async () => {
    const { f, approverRoleId, command: prepare } = await source()
    await expect(previewInvoicePreparation(prepare.draft, f.reviewer)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(confirmInvoicePreparation(prepare, f.reviewer)).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await db.supplierInvoice.count({ where: { organizationId: f.organizationId } })).toBe(0)
    const invoice = await confirmInvoicePreparation(prepare, f.buyer)

    await expect(previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.buyer)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const approval = await previewInvoiceApproval({ invoiceId: invoice.invoiceId }, f.reviewer)
    expect(approval.blockers).toEqual([])
    const confirm = { invoiceId: invoice.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }
    await expect(confirmInvoiceApproval(confirm, f.buyer)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.role.update({ where: { id: approverRoleId }, data: { permissions: ["purchasing.ap.invoice.view", prepareGrant] } })
    await expect(confirmInvoiceApproval(confirm, f.reviewer)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const obligations = { organizationId: f.organizationId, referenceId: invoice.invoiceId }
    expect(await db.supplierLedgerEntry.count({ where: obligations })).toBe(0)
    expect(await db.supplierInvoice.findUniqueOrThrow({ where: { id: invoice.invoiceId } })).toMatchObject({ status: "MATCHED", approvedById: null })

    await db.role.update({ where: { id: approverRoleId }, data: { permissions: ["purchasing.ap.invoice.view", approveGrant] } })
    const posted = await confirmInvoiceApproval(confirm, f.reviewer)
    expect(posted).toMatchObject({ ledgerStatus: "POSTED", actorId: f.reviewer.actorId })
    expect(await confirmInvoiceApproval(confirm, f.reviewer)).toMatchObject({ supplierLiabilityId: posted.supplierLiabilityId, replayed: true })
    expect(await db.supplierLedgerEntry.count({ where: obligations })).toBe(1)
  })

  const browserFixture = process.env.POSTED_PURCHASE_CORRECTIONS_BROWSER_FIXTURE
  if (browserFixture) it("seeds an independent matched invoice for authenticated browser verification", async () => {
    const { f, command } = await source()
    const invoice = await confirmInvoicePreparation(command, f.buyer)
    const [maker, approver] = await Promise.all([f.buyer, f.reviewer].map(async scope => {
      const password = `Synthetic-${randomUUID()}!`
      const hash = await hashPassword(password)
      const user = await db.user.update({ where: { id: scope.actorId }, data: { password: hash }, select: { email: true } })
      await db.account.create({ data: { userId: scope.actorId, accountId: scope.actorId, providerId: "credential", password: hash } })
      return { email: user.email, password, actorId: scope.actorId }
    }))
    writeFileSync(path.join(path.dirname(browserFixture), "invoice-permissions-fixture.private.json"), JSON.stringify({
      maker, approver, organizationId: f.organizationId, invoiceId: invoice.invoiceId, invoiceNumber: command.draft.invoiceNumber,
    }), "utf8")
  })
})
