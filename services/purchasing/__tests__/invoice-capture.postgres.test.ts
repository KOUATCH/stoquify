import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { approvedOrder, fixture, invoiceDraft, receiptCommand } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmInvoiceApproval, previewInvoiceApproval } from "../invoice-approval.service"
import { confirmInvoiceCorrection, previewInvoiceCorrection } from "../invoice-correction.service"
import { INVOICE_CAPTURE_PATH } from "../invoice-capture-config"
import { captureDigest } from "../invoice-capture-storage"
import { confirmInvoicePreparation, previewInvoicePreparation } from "../invoice-preparation.service"

const describePostgres = process.env.RUN_AP_INVOICE_CAPTURE_POSTGRES === "1" ? describe : describe.skip
const fixtureOrigin = "https://capture-fixture.example.invalid"

async function purchase(withSelfApproval: boolean) {
  const f = await fixture()
  const order = await approvedOrder(f, 0, 0)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
  const receiptLine = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
  const supplier = await db.supplier.findUniqueOrThrow({ where: { id: f.supplierId }, select: { code: true } })
  const make = ["purchasing.ap.invoice.view", "purchasing.ap.invoice.prepare"]
  if (withSelfApproval) make.push("purchasing.ap.invoice.approve")
  for (const [actor, code, permissions] of [
    [f.buyer, "AP_CAPTURE_MAKER", make],
    [f.reviewer, "AP_CAPTURE_APPROVER", ["purchasing.ap.invoice.view", "purchasing.ap.invoice.approve"]],
  ] as const) {
    const role = await db.role.create({ data: { organizationId: f.organizationId, code, nameEn: code, permissions: [...permissions] } })
    await db.user.update({ where: { id: actor.actorId }, data: { roles: { set: [{ id: role.id }] } } })
  }

  const draft = invoiceDraft(f, [receiptLine])
  draft.lines = draft.lines.map(line => ({ ...line, discount: "0", freight: "0" }))
  const preview = await previewInvoicePreparation(draft, f.buyer)
  return { f, order, receipt, receiptLine, supplierReference: supplier.code, draft, preview }
}

// Stage trusted synthetic scan/parser metadata. This suite exercises PostgreSQL and AP,
// while the separate upload and browser lanes exercise the capture gateway and PDF parser.
async function capturedPurchase() {
  const input = await purchase(true)
  const { f, supplierReference, preview, draft } = input
  process.env.STOQUIFY_AP_INVOICE_CAPTURE_ENABLED = "true"
  process.env.NEXT_PUBLIC_BASE_URL = fixtureOrigin
  process.env.STOQUIFY_AP_INVOICE_CAPTURE_PILOTS = JSON.stringify([{
    organizationId: f.organizationId, supplierId: f.supplierId, supplierReference, layout: "layout-a",
  }])
  const id = randomUUID()
  const documentSha256 = captureDigest("synthetic-capture-" + id)
  const documentReference = fixtureOrigin + INVOICE_CAPTURE_PATH + "/" + id + "/document"
  const capture = { id, revision: 1 }
  await db.supplierInvoiceCapture.create({ data: {
    ...capture, organizationId: f.organizationId, supplierId: f.supplierId, makerId: f.buyer.actorId,
    documentReference, documentSha256, byteLength: 64, objectKey: "synthetic-invoices/" + id,
    storageProvider: "synthetic-fixture", layout: "layout-a", templateVersion: 1, status: "READY",
    scanProof: { sha256: documentSha256, referenceHash: captureDigest("scan-" + id), verdict: "CLEAN" },
    proposal: { header: { subtotal: preview.subtotal, tax: preview.tax, total: preview.total } },
  } })
  const assisted = { ...draft, capture, documentReference, documentSha256 }
  const reviewed = await previewInvoicePreparation(assisted, f.buyer)
  const command = { draft: assisted, expectedRevision: reviewed.revision, idempotencyKey: randomUUID() }
  return { ...input, capture, command }
}

describePostgres("invoice capture and independent approval on PostgreSQL", () => {
  const previousEnv = { enabled: process.env.STOQUIFY_AP_INVOICE_CAPTURE_ENABLED, pilots: process.env.STOQUIFY_AP_INVOICE_CAPTURE_PILOTS, origin: process.env.NEXT_PUBLIC_BASE_URL }
  beforeAll(async () => {
    const database = process.env.PURCHASE_COMMERCIAL_TEST_DATABASE ?? ""
    const url = new URL(process.env.DATABASE_URL ?? "")
    if (process.env.NODE_ENV !== "test" || !/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(database)
      || !["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1"].includes(url.hostname)
      || url.pathname !== "/" + database || url.searchParams.get("schema") !== "public"
      || [...url.searchParams.keys()].some(key => !["schema", "connection_limit", "connect_timeout"].includes(key))) {
      throw new Error("An explicitly named disposable loopback purchase database is required")
    }
    const [identity] = await db.$queryRaw<Array<{ database: string; server: string }>>`SELECT current_database() AS database, host(inet_server_addr()) AS server`
    expect(identity.database).toBe(database)
    expect(["127.0.0.1", "::1"]).toContain(identity.server)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })

  afterEach(() => {
    for (const [name, value] of [
      ["STOQUIFY_AP_INVOICE_CAPTURE_ENABLED", previousEnv.enabled],
      ["STOQUIFY_AP_INVOICE_CAPTURE_PILOTS", previousEnv.pilots],
      ["NEXT_PUBLIC_BASE_URL", previousEnv.origin],
    ] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  afterAll(() => db.$disconnect())

  it("commits one preparation on a capture race and posts one payable through its independent approver", async () => {
    const { f, capture, command } = await capturedPurchase()
    const manualCopy = { ...command.draft, capture: undefined }
    await expect(previewInvoicePreparation(manualCopy, f.buyer)).rejects.toMatchObject({ code: "INVOICE_EVIDENCE_REQUIRED" })
    await expect(previewInvoicePreparation({ ...command.draft, capture: { ...capture, revision: capture.revision + 1 } }, f.buyer))
      .rejects.toMatchObject({ code: "INVOICE_EVIDENCE_REQUIRED" })

    const contender = { ...command, idempotencyKey: randomUUID() }
    const results = await Promise.allSettled([command, contender].map(request => confirmInvoicePreparation(request, f.buyer)))
    const successes = results.flatMap(result => result.status === "fulfilled" ? [result.value] : [])
    expect(successes).toHaveLength(1)
    const rejected = results.find(result => result.status === "rejected")
    expect(rejected && rejected.status === "rejected" && rejected.reason).toMatchObject({ code: "CONFLICT" })
    const [prepared] = successes
    expect(prepared).toMatchObject({ preparationStatus: "MATCHED", currentPreparationState: "CURRENT", replayed: false })
    expect(await db.supplierInvoice.count({ where: { organizationId: f.organizationId } })).toBe(1)
    expect(await db.supplierInvoiceCaptureBinding.findMany({ where: { captureId: capture.id } })).toEqual([
      expect.objectContaining({ organizationId: f.organizationId, invoiceId: prepared.invoiceId, preparationEventId: prepared.sourceEventId, captureRevision: capture.revision }),
    ])

    process.env.STOQUIFY_AP_INVOICE_CAPTURE_ENABLED = "false"
    const winningRequest = prepared.requestReference === command.idempotencyKey ? command : contender
    await expect(confirmInvoicePreparation(winningRequest, f.buyer)).resolves.toMatchObject({ invoiceId: prepared.invoiceId, replayed: true, currentPreparationState: "CURRENT" })

    const paymentScope = { organizationId: f.organizationId, referenceId: prepared.invoiceId }
    expect(await db.supplierLedgerEntry.count({ where: paymentScope })).toBe(0)
    await expect(previewInvoiceApproval({ invoiceId: prepared.invoiceId }, f.buyer)).rejects.toMatchObject({ code: "SOD_VIOLATION" })
    const approval = await previewInvoiceApproval({ invoiceId: prepared.invoiceId }, f.reviewer)
    expect(approval.blockers).toEqual([])
    expect(approval.documentReference).toBe(command.draft.documentReference)
    const decision = { invoiceId: prepared.invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }
    const posted = await confirmInvoiceApproval(decision, f.reviewer)
    expect(posted).toMatchObject({ ledgerStatus: "POSTED", actorId: f.reviewer.actorId })
    await expect(confirmInvoiceApproval(decision, f.reviewer)).resolves.toMatchObject({ supplierLiabilityId: posted.supplierLiabilityId, replayed: true })
    expect(await db.supplierLedgerEntry.count({ where: paymentScope })).toBe(1)
  })

  it("retains both correction event bindings and blocks approval if the captured attestation is revoked", async () => {
    const { f, capture, command } = await capturedPurchase()
    const original = await confirmInvoicePreparation(command, f.buyer)
    const correction = {
      invoiceId: original.invoiceId, reason: "Correct the reviewed invoice annotation",
      preparation: { ...command.draft, notes: "Checked against the original", capture: undefined },
    }
    const preview = await previewInvoiceCorrection(correction, f.buyer)
    const corrected = await confirmInvoiceCorrection({ draft: correction, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.buyer)
    const bindings = await db.supplierInvoiceCaptureBinding.findMany({ where: { captureId: capture.id }, select: { preparationEventId: true } })
    expect(bindings.map(row => row.preparationEventId).sort()).toEqual([original.sourceEventId, corrected.sourceEventId].sort())
    const approvedPreview = await previewInvoiceApproval({ invoiceId: original.invoiceId }, f.reviewer)
    expect(approvedPreview.blockers).toEqual([])

    await db.supplierInvoiceCapture.update({ where: { id: capture.id }, data: { scanProof: {
      sha256: command.draft.documentSha256, verdict: "REJECTED", referenceHash: captureDigest("rejected-" + capture.id),
    } } })
    const blocked = await previewInvoiceApproval({ invoiceId: original.invoiceId }, f.reviewer)
    expect(blocked.blockers).toContain("PREPARATION_REVIEW")
    expect(blocked.documentReference).toBeNull()
    await expect(confirmInvoiceApproval({ invoiceId: original.invoiceId, expectedRevision: blocked.revision, idempotencyKey: randomUUID() }, f.reviewer)).rejects.toThrow()
    expect(await db.supplierLedgerEntry.count({ where: { organizationId: f.organizationId, referenceId: original.invoiceId } })).toBe(0)
  })

  const browserFixture = process.env.AP_INVOICE_CAPTURE_BROWSER_FIXTURE
  if (browserFixture) it("seeds separate synthetic capture and approval browser actors", async () => {
    const { f, order, receipt, receiptLine, supplierReference, draft, preview } = await purchase(false)
    const [maker, approver] = await Promise.all([f.buyer, f.reviewer].map(async actor => {
      const password = "Synthetic-" + randomUUID() + "!"
      const hash = await hashPassword(password)
      const user = await db.user.update({ where: { id: actor.actorId }, data: { password: hash }, select: { email: true } })
      await db.account.create({ data: { userId: actor.actorId, accountId: actor.actorId, providerId: "credential", password: hash } })
      return { actorId: actor.actorId, email: user.email, password }
    }))
    writeFileSync(browserFixture, JSON.stringify({
      organizationId: f.organizationId, supplierId: f.supplierId, receiptId: receipt.goodsReceiptId, receiptLineId: receiptLine.id,
      poReference: order.orderNumber, supplierReference, invoiceNumber: draft.invoiceNumber, invoiceDate: draft.invoiceDate,
      currency: draft.currency, quantity: draft.lines[0].quantity, unitCost: draft.lines[0].unitCost, taxRate: draft.lines[0].taxRate,
      subtotal: preview.subtotal, tax: preview.tax, total: preview.total, maker, approver,
    }), { flag: "wx", encoding: "utf8", mode: 0o600 })
  })
})
