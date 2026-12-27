/** @jest-environment node */
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { requireFreshAuth } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { db } from "@/prisma/db"
import { evaluateModuleAccessInTx, observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { readAgentControl, requestAgentControl, reviewAgentControl } from "@/services/commercial-agents/commercial-agent-control"
import { postCommercialAgentSaleInTx } from "@/services/commercial-agents/commercial-agent-posting"
import { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } from "@/services/commercial-agents/commercial-agent-deposit"
import { calculateCommercialAgentMonthlyCommission, findCommercialAgentReceiptEvidence,
  loadCommercialAgentFinanceWorkspace, postCommercialAgentSale, prepareCommercialAgentReceipt, reconcileCommercialAgentDeposit } from "../commercial-agent-finance.actions"

jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/security/auth-session", () => ({
  FreshAuthRequiredError: class FreshAuthRequiredError extends Error {}, requireFreshAuth: jest.fn(),
}))
jest.mock("@/lib/security/rbac", () => ({
  isRbacError: () => false, requirePermission: jest.fn(), assertCanUseOrganization: jest.fn(),
  canUsePermission: (ctx: { permissions: string[] }, permission: string) => ctx.permissions.includes(permission),
}))
jest.mock("@/prisma/db", () => ({ db: {
  $transaction: jest.fn(), organization: { findUniqueOrThrow: jest.fn() }, commercialAgentSettlement: { findMany: jest.fn(), findFirst: jest.fn() },
  commercialAgentCommissionStatement: { findMany: jest.fn(), findFirst: jest.fn() }, location: { findMany: jest.fn() }, commercialAgentSalePosting: { findUnique: jest.fn() },
  journalEntryLine: { findMany: jest.fn() },
} }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn(), evaluateModuleAccessInTx: jest.fn() }))
jest.mock("@/services/commercial-agents/commercial-agent-deposit", () => ({ prepareCommercialAgentReceiptInTx: jest.fn(), reconcileCommercialAgentDepositInTx: jest.fn() }))
jest.mock("@/services/commercial-agents/commercial-agent.service", () => ({ organizationBusinessDate: () => "2026-02-01" }))
jest.mock("@/services/commercial-agents/commercial-agent-posting", () => ({
  postCommercialAgentSaleInTx: jest.fn(), isCommercialAgentSaleAccount: jest.fn(),
}))

const permission = requirePermission as jest.Mock
const authorize = evaluateModuleAccessInTx as jest.Mock
const fresh = requireFreshAuth as jest.Mock
const tx = { $queryRaw: jest.fn(), user: { findFirst: jest.fn() }, commercialAgentSettlement: { findFirst: jest.fn() },
  commercialAgentFinanceControl: { findFirst: jest.fn() }, commercialAgentCommissionStatement: { findFirst: jest.fn() } }
const input = { settlementId: "daily", entryDate: "2026-01-02", amount: "50", journalId: "cash", requestKey: randomUUID() }
const context = { orgId: "org", userId: "preparer", roles: [], isSuperUser: false, permissions: [
  "commercial-agents.finance.read", "accounting.journal.create", "accounting.journal.read", "accounting.accounts.read",
] }

const actor = { orgId: context.orgId, userId: context.userId, sessionToken: randomUUID(), sessionId: randomUUID() }
const account = { isActive: true, emailVerified: true, isLocked: false, sessions: [{ assuranceVerifiedAt: new Date() }],
  roles: [{ code: "preparer", permissions: context.permissions }] }

beforeEach(() => {
  jest.resetAllMocks()
  permission.mockResolvedValue(context)
  fresh.mockResolvedValue({ claims: { ...actor, tenantId: context.orgId, lastAuthAt: Date.now() } })
  tx.user.findFirst.mockResolvedValue(account)
  jest.mocked(observeModuleAccess).mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof observeModuleAccess>>)
  authorize.mockResolvedValue({ allowed: true })
  const transaction = db.$transaction as jest.Mock
  transaction.mockImplementation((work: (client: typeof tx) => unknown) => work(tx))
})

it("binds receipt preparation to the authenticated staff member and authorized company", async () => {
  jest.mocked(prepareCommercialAgentReceiptInTx).mockResolvedValue({ entryNumber: "JE-1", replayed: false })
  expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: true, data: { entryNumber: "JE-1" } })
  expect(permission).toHaveBeenCalledWith("accounting.journal.create", expect.anything())
  expect(fresh).toHaveBeenCalledWith(300)
  expect(authorize).toHaveBeenCalledWith(tx, expect.objectContaining({ moduleSlug: "accounting", accessIntent: "write", organizationId: "org" }))
  expect(prepareCommercialAgentReceiptInTx).toHaveBeenCalledWith(tx, { ...input, organizationId: "org", actorId: "preparer" })
})

it("rejects a forged sales point or staff identity and a stale sign-in", async () => {
  expect(await prepareCommercialAgentReceipt({ ...input, locationId: "other", actorId: "other" })).toMatchObject({ success: false })
  fresh.mockResolvedValue({ claims: { tenantId: "another", userId: context.userId, lastAuthAt: Date.now() } })
  expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: false })
  expect(db.$transaction).not.toHaveBeenCalled()
})

it.each(context.permissions.filter(p => p !== "accounting.journal.create"))("prevents preparation without %s", async missing => {
  permission.mockResolvedValue({ ...context, permissions: context.permissions.filter(p => p !== missing) })
  expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: false, status: 403 })
  expect(prepareCommercialAgentReceiptInTx).not.toHaveBeenCalled()
})

it("checks revoked Accounting access inside receipt and commission transactions before writing", async () => {
  authorize.mockImplementation((_tx, scope) => ({ allowed: scope.moduleSlug !== "accounting" }))
  expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: false, status: 403 })
  permission.mockResolvedValue({ ...context, permissions: ["commercial-agents.finance.read", "commercial-agents.finance.commission"] })
  expect(await calculateCommercialAgentMonthlyCommission({ agentId: "agent", month: "2026-01", ratePercent: "7.25" }))
    .toMatchObject({ success: false, status: 403 })
  expect(authorize).toHaveBeenCalledTimes(4)
  expect(prepareCommercialAgentReceiptInTx).not.toHaveBeenCalled()
  expect(tx.commercialAgentCommissionStatement.findFirst).not.toHaveBeenCalled()
})

it("checks live session, identity assurance and role grants under lock", async () => {
  for (const user of [null, { ...account, sessions: [] },
    { ...account, sessions: [{ assuranceVerifiedAt: new Date(Date.now() - 301000) }] },
    { ...account, roles: [{ code: "preparer", permissions: ["commercial-agents.finance.read"] }] }]) {
    tx.user.findFirst.mockResolvedValueOnce(user)
    expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: false, status: 403 })
  }
  expect(tx.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: actor.userId, organizationId: actor.orgId, organization: { isActive: true, deletedAt: null } },
    select: expect.objectContaining({ sessions: expect.objectContaining({ where: expect.objectContaining({
      id: actor.sessionId, token: actor.sessionToken, expiresAt: { gt: expect.any(Date) },
    }) }) }),
  }))
  expect(prepareCommercialAgentReceiptInTx).not.toHaveBeenCalled()
})

describe("managed-site finance", () => {
  const site = { in: ["shop"] }
  const scope = { organizationId: "org", status: "APPROVED", isCancelled: false, locationId: site,
    lines: expect.objectContaining({ every: { dispatchLine: { dispatch: { sourceLocationId: site } } } }) }
  const role = { code: "BRANCH_MANAGER", permissions: [...context.permissions, "commercial-agents.finance.post",
    "commercial-agents.finance.reconcile", "commercial-agents.finance.commission", "accounting.journal.post"] }
  const evidence = { reason: "Check records", evidenceReference: "contract" }
  beforeEach(() => {
    permission.mockResolvedValue({ ...context, roles: [role], permissions: role.permissions })
    tx.user.findFirst.mockResolvedValue({ ...account, roles: [role] })
    tx.$queryRaw.mockResolvedValue([{ id: "shop" }])
    ;(db.location.findMany as jest.Mock).mockResolvedValue([{ id: "shop" }])
  })

  it("restricts cursors, single records and receipt evidence to receiving and dispatch sites", async () => {
    ;(db.organization.findUniqueOrThrow as jest.Mock).mockResolvedValue({ timezone: "UTC", currency: "XAF" })
    ;(db.commercialAgentSettlement.findMany as jest.Mock).mockResolvedValue([])
    expect(await loadCommercialAgentFinanceWorkspace("en", { kind: "settlement", id: "daily" })).toMatchObject({
      success: true, data: { capabilities: { commission: false }, agents: [], statements: [], settlements: [] },
    })
    const where = expect.objectContaining({ ...scope, id: "daily" })
    expect(db.commercialAgentSettlement.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }))
    expect(await loadCommercialAgentFinanceWorkspace("fr", { kind: "settlements", id: "daily" })).toMatchObject({ success: false, status: 404 })
    expect(db.commercialAgentSettlement.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where }))
    expect(await findCommercialAgentReceiptEvidence({ settlementId: "daily" })).toMatchObject({ success: false, status: 404 })
    expect(db.commercialAgentSalePosting.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId_settlementId: { organizationId: "org", settlementId: "daily" }, settlement: scope },
    }))
    expect(db.journalEntryLine.findMany).not.toHaveBeenCalled()
  })

  it("checks the complete settlement before posting, preparing or matching a receipt", async () => {
    expect(await postCommercialAgentSale({ settlementId: "daily", taxAmount: "0", taxEvidenceReference: "EXEMPT",
      accounts: { agentReceivableAccountId: "ar", salesRevenueAccountId: "sales", costOfGoodsSoldAccountId: "cost",
        inventoryAssetAccountId: "stock", depositClearingAccountId: "clearing" } })).toMatchObject({ success: false, status: 403 })
    expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: false, status: 403 })
    expect(await reconcileCommercialAgentDeposit({ settlementId: "daily", requestKey: "match", reason: "Verified receipt",
      evidenceJournalLineId: "proof" })).toMatchObject({ success: false, status: 403 })
    expect(tx.commercialAgentSettlement.findFirst).toHaveBeenCalledTimes(3)
    expect(tx.commercialAgentSettlement.findFirst).toHaveBeenCalledWith({ where: { ...scope, id: "daily" }, select: { id: true } })
    expect(postCommercialAgentSaleInTx).not.toHaveBeenCalled()
    expect(prepareCommercialAgentReceiptInTx).not.toHaveBeenCalled()
    expect(reconcileCommercialAgentDepositInTx).not.toHaveBeenCalled()
    tx.commercialAgentSettlement.findFirst.mockResolvedValue({ id: "daily" })
    jest.mocked(prepareCommercialAgentReceiptInTx).mockResolvedValue({ entryNumber: "JE-2", replayed: false })
    expect(await prepareCommercialAgentReceipt(input)).toMatchObject({ success: true, data: { entryNumber: "JE-2" } })
  })

  it("keeps statement details and whole-month calculations out of partial-site views", async () => {
    for (const kind of ["statement", "statements"] as const) {
      expect(await loadCommercialAgentFinanceWorkspace("en", { kind, id: "month" })).toMatchObject({ success: false, status: 403 })
    }
    expect(db.commercialAgentCommissionStatement.findFirst).not.toHaveBeenCalled()
    expect(db.commercialAgentCommissionStatement.findMany).not.toHaveBeenCalled()
    expect(await calculateCommercialAgentMonthlyCommission({ agentId: "agent", month: "2026-01", ratePercent: "2" }))
      .toMatchObject({ success: false, status: 403 })
    await expect(readAgentControl(actor, { statementId: "month" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(requestAgentControl(actor, { ...evidence, reference: "PAY-1", operation: "PAY", version: "0".repeat(64),
      statementId: "month", amount: "5", cashAccountId: "cash", paymentReference: "PAY-2" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(tx.commercialAgentCommissionStatement.findFirst).not.toHaveBeenCalled()
  })

  it("refuses to review an outside-site correction even when given its ID", async () => {
    tx.commercialAgentFinanceControl.findFirst.mockResolvedValue({ salePosting: { settlementId: "other" } })
    await expect(reviewAgentControl(actor, { ...evidence, controlId: "other-control", decision: "APPROVED" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(tx.commercialAgentSettlement.findFirst).toHaveBeenCalledWith({ where: { ...scope, id: "other" }, select: { id: true } })
  })
})

describe("current finance evidence", () => {
  const D = Prisma.Decimal
  const posted = { status: "POSTED", entryNumber: "JE" }
  const allocation = (id: string, amount: number) => ({
    id, amount: new D(amount), verifiedAt: new Date("2026-01-02"), journalEntry: posted, postingBatch: posted,
    evidenceJournalLine: { journalEntry: posted },
  })
  const record = { id: "daily", reference: "DAILY", businessDate: new Date("2026-01-02"), currency: "XAF",
    countedCash: new D(100), salesTotal: new D(100), declaredCash: new D(100), changes: [],
    agent: { name: "Agent" }, location: { name: "Shop" }, locationId: "shop", cashReceiptReference: "RECEIPT" }
  const sale = {
    id: "sale", settlement: record, journalEntryId: "journal", journalEntry: posted, postingBatch: posted, currency: "XAF",
    grossAmount: new D(100), taxAmount: new D(10), costAmount: new D(20), depositClearingAccountId: "clearing",
    depositClearingAccount: { code: "471" }, allocations: [allocation("old", 70), allocation("active", 30)],
    controls: [
      { status: "APPROVED", revision: 2, operation: "CORRECT_SALE", gross: new D(80), tax: new D(5) },
      { status: "APPROVED", revision: 1, operation: "REVERSE_DEPOSIT", allocationId: "old" },
    ],
  }
  beforeEach(() => {
    permission.mockResolvedValue({ ...context, permissions: ["commercial-agents.finance.read", "commercial-agents.finance.reconcile"] })
    ;(db.organization.findUniqueOrThrow as jest.Mock).mockResolvedValue({ timezone: "UTC", currency: "XAF" })
  })

  it("displays corrected gross, retained cost, pending reference and active receipts only", async () => {
    const pending = { status: "PENDING", revision: 3, operation: "REVERSE_DEPOSIT", reference: "CHECK-3", allocationId: "active" }
    ;(db.commercialAgentSettlement.findMany as jest.Mock).mockResolvedValue([{ ...record,
      salePosting: { ...sale, controls: [pending, ...sale.controls] } }])
    const result = await loadCommercialAgentFinanceWorkspace("en", { kind: "settlement", id: record.id })
    expect(result).toMatchObject({ success: true, data: { statements: [], settlements: [{
      gross: "80.00", countedCash: "100.00", posting: { revised: true, pendingControl: "CHECK-3",
        net: "75.00", tax: "5.00", cost: "20.00", verified: "30.00", outstanding: "50.00", allocations: [{ id: "active" }] },
    }] } })
    expect(db.commercialAgentCommissionStatement.findMany).not.toHaveBeenCalled()
  })

  it("preserves a posted zero after cancellation and offers no further matching receipts", async () => {
    const cancelled = { ...sale, allocations: [], controls: [
      { status: "APPROVED", revision: 3, operation: "REVERSE_SALE", gross: new D(0), tax: new D(0) }, ...sale.controls,
    ] }
    ;(db.commercialAgentSettlement.findMany as jest.Mock).mockResolvedValue([{ ...record, salePosting: cancelled }])
    ;(db.commercialAgentSalePosting.findUnique as jest.Mock).mockResolvedValue(cancelled)
    expect(await loadCommercialAgentFinanceWorkspace("fr", { kind: "settlement", id: record.id }))
      .toMatchObject({ success: true, data: { settlements: [{ gross: "0.00", posting: { outstanding: "0.00", cost: "20.00" } }] } })
    expect(await findCommercialAgentReceiptEvidence({ settlementId: record.id })).toMatchObject({ success: true, data: [] })
    expect(db.journalEntryLine.findMany).not.toHaveBeenCalled()
  })

  it("limits receipt suggestions to the adjusted open balance and unused native credits", async () => {
    ;(db.commercialAgentSalePosting.findUnique as jest.Mock).mockResolvedValue(sale)
    ;(db.journalEntryLine.findMany as jest.Mock).mockResolvedValue([])
    expect(await findCommercialAgentReceiptEvidence({ settlementId: record.id })).toMatchObject({ success: true, data: [] })
    expect(db.journalEntryLine.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      organizationId: "org", accountId: "clearing", locationId: "shop", credit: { gt: 0, lte: new D(50) },
      commercialAgentDepositProof: null, commercialAgentRepaymentProof: null,
      journalEntry: expect.objectContaining({ reversedByEntries: { none: {} }, reversalOfEntryId: null }),
    }) }))
  })

  it("reloads one scoped statement using approved revisions and only unreversed payments", async () => {
    ;(db.commercialAgentCommissionStatement.findMany as jest.Mock).mockResolvedValue([{
      id: "march", month: new Date("2025-03-01"), agent: record.agent, currency: "XAF", commissionAmount: new D(100),
      netSales: new D(1000), ratePercent: new D(10), sourceEvidence: { lines: [{}, {}] },
      controls: [
        { status: "PENDING", revision: 6, operation: "PAY", reference: "REQUEST-6" },
        { status: "APPROVED", revision: 5, operation: "REVERSE_PAYMENT", previousId: "recalled" },
        { status: "APPROVED", revision: 4, operation: "PAY", id: "recalled", amount: new D(20) },
        { status: "APPROVED", revision: 3, operation: "PAY", id: "first", amount: new D(10) },
        { status: "APPROVED", revision: 2, operation: "ACCRUE", id: "due", amount: new D(60) },
        { status: "APPROVED", revision: 1, operation: "REVISE", fields: { ratePercent: "8", netSales: "750" },
          amount: new D(60), proof: { lines: [{}] } },
      ],
    }])
    expect(await loadCommercialAgentFinanceWorkspace("fr", { kind: "statement", id: "march" })).toMatchObject({
      success: true, data: { settlements: [], statements: [{ id: "march", ratePercent: "8", netSales: "750.00", commissionAmount: "60.00",
        eligibleSettlementCount: 1, accrued: true, paid: "10.00", outstanding: "50.00", pendingControl: "REQUEST-6" }] },
    })
    expect(db.commercialAgentCommissionStatement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "org", id: "march" }, include: expect.objectContaining({ controls: { orderBy: { revision: "desc" } } }),
    }))
    expect(db.commercialAgentSettlement.findMany).not.toHaveBeenCalled()
  })
})
