import { seedPaymentSettlement } from "./payment-method-eligibility.fixture"
import { randomUUID } from "node:crypto"
import { writeFileSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { Prisma } from "@prisma/client"
import { hashPassword } from "@/lib/password"
import { db } from "@/prisma/db"
import {
  approvedOrder, fixture, invoiceDraft, ledgerBalances, receiptCommand, today,
} from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmInvoiceApproval, previewInvoiceApproval } from "../invoice-approval.service"
import { confirmInvoicePreparation, previewInvoicePreparation } from "../invoice-preparation.service"
import { previewPaymentRelease } from "../payment-release.service"
import { paymentRequestAuthority } from "../payment-request-authority"
import {
  confirmPaymentRequestApproval, previewPaymentRequest, readPaymentTermsInTx, reviewPaymentRequestApproval, submitPaymentRequest,
} from "../payment-request.service"
import { decideSupplierBankChange, loadSupplierBankWorkbench, submitSupplierBankChange } from "../supplier-bank-workbench.service"

const describePostgres = process.env.RUN_SUPPLIER_BANK_WORKBENCH_POSTGRES === "1" ? describe : describe.skip
const bankRequestPermission = "purchasing.supplier.bank.request"
const bankApprovePermission = "purchasing.supplier.bank.approve"
const supplierReadPermission = "purchases.suppliers.read"
const invoiceViewPermission = "purchasing.ap.invoice.view"
const newAccountNumber = "9999901234567788"

async function createActor(organizationId: string, label: string, permissions: string[]) {
  const role = await db.role.create({ data: { organizationId, code: `BANK_${randomUUID()}`, nameEn: label, permissions } })
  const user = await db.user.create({ data: {
    organizationId, email: `supplier-bank-${randomUUID()}@example.invalid`, firstName: label, lastName: "Fixture",
    isActive: true, isVerified: true, emailVerified: true, mfaBackupCodes: [], roles: { connect: { id: role.id } },
  } })
  const session = await db.session.create({ data: {
    userId: user.id, token: randomUUID(), expiresAt: new Date(Date.now() + 3600000),
    assuranceOrganizationId: organizationId, assuranceMethod: "password", assuranceLevel: 1, assuranceVerifiedAt: new Date(),
  } })
  return { user, role, scope: { organizationId, actorId: user.id, sessionId: session.id, sessionToken: session.token } }
}

async function setup() {
  const f = await fixture()
  const maker = await createActor(f.organizationId, "Bank maker", [bankRequestPermission, supplierReadPermission, invoiceViewPermission, "purchasing.ap.payment.request"])
  const checker = await createActor(f.organizationId, "Bank checker", [bankApprovePermission, supplierReadPermission, invoiceViewPermission, "purchasing.ap.payment.approve"])
  const reader = await createActor(f.organizationId, "Bank reader", [supplierReadPermission, invoiceViewPermission])
  const supplier = await db.supplier.findUniqueOrThrow({ where: { id: f.supplierId }, select: { name: true } })
  const bank = await db.supplierBankAccount.create({ data: {
    organizationId: f.organizationId, supplierId: f.supplierId, status: "APPROVED", isPrimary: true,
    bankName: "Existing synthetic bank", accountName: "Existing fixture destination", accountNumberMasked: "****9012",
    requestedById: maker.user.id, approvedById: checker.user.id, approvedAt: new Date(),
  } })
  return { ...f, bank, maker, checker, reader, supplierName: supplier.name }
}

type BankFixture = Awaited<ReturnType<typeof setup>>

async function postInvoice(f: BankFixture) {
  await seedPaymentSettlement(f.organizationId, f.maker.user.id, f.checker.user.id)
  const role = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "PURCHASE_FIXTURE" } })
  await db.role.update({ where: { id: role.id }, data: { permissions: { set: [...role.permissions, "purchasing.ap.invoice.prepare", "purchasing.ap.invoice.approve"] } } })
  const order = await approvedOrder(f)
  const receipt = await confirmPurchaseReceiving(await receiptCommand(f, order, 4), f.reviewer)
  const line = await db.goodsReceiptLine.findFirstOrThrow({ where: { goodsReceiptId: receipt.goodsReceiptId } })
  const draft = invoiceDraft(f, [line])
  const review = await previewInvoicePreparation(draft, f.buyer)
  const { invoiceId } = await confirmInvoicePreparation({ draft, expectedRevision: review.revision, idempotencyKey: randomUUID() }, f.buyer)
  const approval = await previewInvoiceApproval({ invoiceId }, f.reviewer)
  const posted = await confirmInvoiceApproval({ invoiceId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.reviewer)
  expect(posted.ledgerStatus).toBe("POSTED")
  return { invoiceId, invoiceNumber: draft.invoiceNumber }
}

function changeDraft(f: BankFixture) {
  return {
    supplierId: f.supplierId, bankAccountId: f.bank.id,
    bankName: "Replacement synthetic bank", accountName: "Replacement fixture destination", accountNumber: newAccountNumber,
    reason: "The supplier supplied updated payment instructions", documentHash: `sha256:${"e".repeat(64)}`,
  }
}

async function requestChange(f: BankFixture) {
  const outcome = await submitSupplierBankChange(changeDraft(f), f.maker.scope)
  const change = await db.supplierBankChangeRequest.findFirstOrThrow({ where: {
    organizationId: f.organizationId, supplierId: f.supplierId, status: "PENDING",
  } })
  return { outcome, change }
}

function paymentDraft(f: BankFixture, invoiceId: string, bankAccountId = f.bank.id) {
  return {
    supplierId: f.supplierId, bankAccountId, method: "BANK_TRANSFER" as const, paymentDate: today(),
    documentReference: "https://example.invalid/supplier-bank-fixture", documentSha256: "b".repeat(64),
    allocations: [{ supplierInvoiceId: invoiceId, amount: "40.00" }],
  }
}

async function requestPayment(f: BankFixture, invoiceId: string) {
  const draft = paymentDraft(f, invoiceId)
  const preview = await previewPaymentRequest(draft, f.maker.scope)
  return submitPaymentRequest({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.maker.scope)
}

async function financialState(f: BankFixture, invoiceId: string) {
  const [supplier, invoice, payments, ledger] = await Promise.all([
    db.supplier.findUniqueOrThrow({ where: { id: f.supplierId }, select: { currentBalance: true } }),
    db.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { amountPaid: true, status: true } }),
    db.supplierPayment.findMany({ where: { organizationId: f.organizationId }, orderBy: { id: "asc" }, select: { id: true, status: true, bankAccountId: true } }),
    ledgerBalances(f.organizationId),
  ])
  return { balance: supplier.currentBalance.toFixed(2), amountPaid: invoice.amountPaid.toFixed(2), invoiceStatus: invoice.status, payments, ledger }
}

async function browserCredentials(actor: BankFixture["maker"]) {
  const password = `Synthetic-${randomUUID()}!`
  const hash = await hashPassword(password)
  await db.user.update({ where: { id: actor.user.id }, data: { password: hash } })
  await db.account.create({ data: { userId: actor.user.id, accountId: actor.user.id, providerId: "credential", password: hash } })
  return { id: actor.user.id, email: actor.user.email, password }
}

describePostgres("supplier bank change governance on PostgreSQL", () => {
  beforeAll(async () => {
    const database = process.env.SUPPLIER_BANK_WORKBENCH_TEST_DATABASE ?? ""
    const target = new URL(process.env.DATABASE_URL ?? "")
    if (!/^stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(database) || process.env.NODE_ENV !== "test" ||
      !["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== "/" + database || target.searchParams.get("schema") !== "public") {
      throw new Error("An explicitly named disposable PostgreSQL supplier bank database is required")
    }
    const [current] = await db.$queryRaw<Array<{ database: string }>>`SELECT current_database() AS database`
    expect(current.database).toBe(database)
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })

  afterAll(async () => { await db.$disconnect() })

  it("checks live grants, tenant and session and returns only masked destination evidence", async () => {
    const f = await setup()
    const another = await setup()
    await expect(loadSupplierBankWorkbench(f.supplierId, f.reader.scope)).rejects.toThrow()
    await expect(submitSupplierBankChange(changeDraft(f), f.reader.scope)).rejects.toThrow()
    await expect(submitSupplierBankChange(changeDraft(f), f.checker.scope)).rejects.toThrow()
    await expect(loadSupplierBankWorkbench(f.supplierId, another.maker.scope)).rejects.toThrow()
    await expect(submitSupplierBankChange({ ...changeDraft(f), bankAccountId: another.bank.id }, f.maker.scope)).rejects.toThrow()
    expect(await db.supplierBankChangeRequest.count({ where: { organizationId: f.organizationId } })).toBe(0)

    const { outcome, change } = await requestChange(f)
    const reviewed = await loadSupplierBankWorkbench(f.supplierId, f.checker.scope)
    const visible = JSON.stringify({ outcome, reviewed })
    expect(visible).toContain("7788")
    expect(visible).not.toContain(newAccountNumber)
    expect(visible).not.toMatch(/newAccountNumberHash|accountNumberHash|mobileMoneyPhoneHash|changeHash|metadata|sessionToken/)
    expect(change.newAccountNumberHash).toMatch(/^[a-f0-9]{64}$/)
    expect(visible).not.toContain(change.newAccountNumberHash!)
    await expect(decideSupplierBankChange(change.id, "approve", f.maker.scope)).rejects.toThrow()
    await expect(decideSupplierBankChange(change.id, "approve", another.checker.scope)).rejects.toThrow()

    await db.role.update({ where: { id: f.maker.role.id }, data: { permissions: { push: bankApprovePermission } } })
    await expect(decideSupplierBankChange(change.id, "approve", f.maker.scope)).rejects.toThrow(/independent|separate|another|own/i)
    await db.session.update({ where: { id: f.checker.scope.sessionId }, data: { assuranceVerifiedAt: new Date(Date.now() - 600000) } })
    await expect(decideSupplierBankChange(change.id, "approve", f.checker.scope)).rejects.toThrow(/verify|fresh|password/i)
    await db.session.update({ where: { id: f.checker.scope.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    await db.role.update({ where: { id: f.checker.role.id }, data: { permissions: { set: [supplierReadPermission] } } })
    await expect(decideSupplierBankChange(change.id, "approve", f.checker.scope)).rejects.toThrow()
    expect(await db.supplierBankChangeRequest.findUniqueOrThrow({ where: { id: change.id } })).toMatchObject({ status: "PENDING", approvedById: null })
    expect(await db.supplierBankAccount.findMany({ where: { organizationId: f.organizationId } })).toMatchObject([{ id: f.bank.id, status: "APPROVED", isPrimary: true }])
  })

  it("refuses raw routing numbers as document evidence and redacts malformed historical evidence", async () => {
    const f = await setup()
    await expect(submitSupplierBankChange({ ...changeDraft(f), documentHash: newAccountNumber }, f.maker.scope)).rejects.toThrow()
    expect(await db.supplierBankChangeRequest.count({ where: { organizationId: f.organizationId } })).toBe(0)

    const { change, outcome } = await requestChange(f)
    expect(outcome.supportingDocumentHash).toBe(changeDraft(f).documentHash)
    await db.supplierBankChangeRequest.update({ where: { id: change.id }, data: { documentHash: newAccountNumber } })
    const legacy = await loadSupplierBankWorkbench(f.supplierId, f.checker.scope)
    expect(legacy.requests).toContainEqual(expect.objectContaining({ id: change.id, supportingDocumentHash: null,
      accountNumberMasked: expect.stringMatching(/\*+7788$/) }))
    expect(JSON.stringify(legacy)).not.toContain(newAccountNumber)
  })

  it("forces a payment with a pre-change Serializable snapshot to retry at the supplier lock", async () => {
    const f = await setup()
    const { invoiceId } = await postInvoice(f)
    const draft = paymentDraft(f, invoiceId)
    let signalAuthorized!: () => void
    let resumePayment!: () => void
    const authorized = new Promise<void>(done => { signalAuthorized = done })
    const beforeSupplierLock = new Promise<void>(done => { resumePayment = done })

    const stalePayment = db.$transaction(async tx => {
      const authority = await paymentRequestAuthority(tx, f.maker.scope, "request", true)
      signalAuthorized()
      await beforeSupplierLock
      return readPaymentTermsInTx(tx, draft, f.maker.scope, authority.fresh)
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 })
    const observation = stalePayment.then(value => ({ value }), error => ({ error }))

    try {
      await Promise.race([authorized, observation.then(result => {
        if ("error" in result) throw result.error
      })])
      await requestChange(f)
    } finally {
      resumePayment()
    }

    expect(await observation).toMatchObject({ error: { code: "P2010", meta: { code: "40001" } } })
    await expect(previewPaymentRequest(draft, f.maker.scope)).rejects.toThrow(/pending/i)
    expect(await db.supplierPayment.count({ where: { organizationId: f.organizationId } })).toBe(0)
  })

  it("blocks pending payment operations and replaces the destination without reusing old payment approval", async () => {
    const f = await setup()
    const { invoiceId } = await postInvoice(f)
    const recorder = await createActor(f.organizationId, "Payment recorder", ["purchasing.ap.payment.release"])
    const approvedPayment = await requestPayment(f, invoiceId)
    const approval = await reviewPaymentRequestApproval(approvedPayment.paymentRequestId, f.checker.scope)
    await confirmPaymentRequestApproval({ paymentRequestId: approvedPayment.paymentRequestId, expectedRevision: approval.revision, idempotencyKey: randomUUID() }, f.checker.scope)
    const draftPayment = await requestPayment(f, invoiceId)
    const execution = {
      paymentRequestId: approvedPayment.paymentRequestId, executionReference: `FIXTURE-${randomUUID()}`,
      executedAt: new Date().toISOString(), evidenceUri: "https://example.invalid/supplier-payment-execution", evidenceSha256: "a".repeat(64),
    }
    const bankDraft = paymentDraft(f, invoiceId)
    const before = await financialState(f, invoiceId)
    const { change } = await requestChange(f)
    await expect(previewPaymentRequest(bankDraft, f.maker.scope)).rejects.toThrow(/pending/i)
    await expect(reviewPaymentRequestApproval(draftPayment.paymentRequestId, f.checker.scope)).rejects.toThrow(/pending/i)
    await expect(previewPaymentRelease(execution, recorder.scope)).rejects.toThrow(/pending/i)
    await expect(decideSupplierBankChange(change.id, "approve", f.maker.scope)).rejects.toThrow()
    expect(await financialState(f, invoiceId)).toEqual(before)

    const decisions = await Promise.allSettled([
      decideSupplierBankChange(change.id, "approve", f.checker.scope),
      decideSupplierBankChange(change.id, "approve", f.checker.scope),
    ])
    expect(decisions.some(result => result.status === "fulfilled")).toBe(true)
    const decided = await db.supplierBankChangeRequest.findUniqueOrThrow({ where: { id: change.id } })
    expect(decided).toMatchObject({ status: "APPROVED", approvedById: f.checker.user.id })
    expect(decided.bankAccountId).not.toBe(f.bank.id)
    const accounts = await db.supplierBankAccount.findMany({ where: { organizationId: f.organizationId, supplierId: f.supplierId } })
    expect(accounts).toHaveLength(2)
    expect(accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: f.bank.id, status: "SUSPENDED", isPrimary: false, accountNumberMasked: "****9012" }),
      expect.objectContaining({ id: decided.bankAccountId, status: "APPROVED", isPrimary: true, accountNumberMasked: expect.stringMatching(/\*+7788$/) }),
    ]))
    expect(await db.businessEvent.count({ where: { organizationId: f.organizationId, eventType: "supplier.bank_change.approved" } })).toBe(1)
    await expect(previewPaymentRelease(execution, recorder.scope)).rejects.toThrow(/destination|account|review/i)
    await expect(previewPaymentRequest(paymentDraft(f, invoiceId, decided.bankAccountId!), f.maker.scope)).resolves.toMatchObject({ total: "40.00" })
    expect(await financialState(f, invoiceId)).toEqual(before)
  })

  it("rejects an unresolved proposal without changing the existing destination or payable", async () => {
    const f = await setup()
    const { invoiceId } = await postInvoice(f)
    const before = await financialState(f, invoiceId)
    const submissions = await Promise.allSettled([
      submitSupplierBankChange(changeDraft(f), f.maker.scope),
      submitSupplierBankChange(changeDraft(f), f.maker.scope),
    ])
    expect(submissions.some(result => result.status === "fulfilled")).toBe(true)
    const requests = await db.supplierBankChangeRequest.findMany({ where: { organizationId: f.organizationId } })
    expect(requests).toHaveLength(1)
    const [change] = requests
    expect(change.status).toBe("PENDING")
    expect(await db.businessEvent.count({ where: { organizationId: f.organizationId, eventType: "supplier.bank_change.requested" } })).toBe(1)
    await expect(previewPaymentRequest(paymentDraft(f, invoiceId), f.maker.scope)).rejects.toThrow(/pending/i)
    await decideSupplierBankChange(change.id, "reject", f.checker.scope)
    await expect(decideSupplierBankChange(change.id, "approve", f.checker.scope)).rejects.toThrow()

    const decided = await db.supplierBankChangeRequest.findUniqueOrThrow({ where: { id: change.id } })
    expect(decided).toMatchObject({ status: "REJECTED", rejectedAt: expect.any(Date) })
    expect(await db.supplierBankAccount.findMany({ where: { organizationId: f.organizationId } })).toEqual([f.bank])
    expect(await db.businessEvent.count({ where: { organizationId: f.organizationId, eventType: "supplier.bank_change.approved" } })).toBe(0)
    await expect(previewPaymentRequest(paymentDraft(f, invoiceId), f.maker.scope)).resolves.toMatchObject({ total: "40.00" })
    expect(await financialState(f, invoiceId)).toEqual(before)
  })

  it("approves a first mobile-money destination within the selected supplier only", async () => {
    const f = await setup()
    const supplier = await db.supplier.create({ data: {
      organizationId: f.organizationId, name: "Synthetic supplier without a payment destination", code: randomUUID(),
    } })
    const phone = "+237699990044"
    const change = await submitSupplierBankChange({
      supplierId: supplier.id, mobileMoneyProvider: "Fixture Mobile", mobileMoneyPhone: phone,
      reason: "First verified supplier payment destination",
    }, f.maker.scope)
    expect(change).toMatchObject({ status: "PENDING", bankAccountId: null, mobileMoneyPhoneMasked: expect.stringMatching(/\*+0044$/) })
    const decision = await decideSupplierBankChange(change.id, "approve", f.checker.scope)
    expect(decision).toMatchObject({ status: "APPROVED", bankAccountId: expect.any(String) })
    expect(JSON.stringify(decision)).not.toContain(phone)
    const accounts = await db.supplierBankAccount.findMany({ where: { organizationId: f.organizationId, supplierId: supplier.id } })
    expect(accounts).toMatchObject([{ id: decision.bankAccountId, status: "APPROVED", isPrimary: true,
      mobileMoneyProvider: "Fixture Mobile", mobileMoneyPhoneMasked: expect.stringMatching(/\*+0044$/) }])
    expect(await db.supplierBankAccount.findUniqueOrThrow({ where: { id: f.bank.id } })).toEqual(f.bank)
  })

  const browserFixture = process.env.SUPPLIER_BANK_WORKBENCH_BROWSER_FIXTURE
  if (browserFixture) it("seeds separate Better Auth actors and a posted payable for the browser journey", async () => {
    const output = resolve(browserFixture)
    const privatePath = relative(resolve(".codex-tmp"), output)
    if (!privatePath || privatePath.startsWith(`..${sep}`) || isAbsolute(privatePath) || !output.endsWith(".private.json")) {
      throw new Error("Browser credentials require a private output path in .codex-tmp")
    }
    const f = await setup()
    const { invoiceId, invoiceNumber } = await postInvoice(f)
    const [maker, checker, reader] = await Promise.all([browserCredentials(f.maker), browserCredentials(f.checker), browserCredentials(f.reader)])
    writeFileSync(output, JSON.stringify({
      organizationId: f.organizationId, supplierId: f.supplierId, supplierName: f.supplierName, bankAccountId: f.bank.id,
      invoiceId, invoiceNumber, maker, checker, reader,
    }), { encoding: "utf8", mode: 0o600 })
  })
})
