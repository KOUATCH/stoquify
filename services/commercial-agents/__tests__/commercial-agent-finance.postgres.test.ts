/** @jest-environment node */
import { randomUUID } from "node:crypto"
import { listAgentChanges, requestAgentChange, reviewAgentChange } from "../commercial-agent-changes"
import { listAgentShortages, requestAgentShortage, reviewAgentShortage } from "../commercial-agent-shortage"
import { readAgentRegister } from "../commercial-agent-register"
import { readAgentHistory } from "../commercial-agent-history"
import type { ChartAccountType } from "@prisma/client"

jest.unmock("@/prisma/db")
jest.unmock("@/lib/inventory/update-inventory-levels")

import { db } from "@/prisma/db"
import { financeControlTests } from "./agent-control.cases"
import { dispatchToPaymentTests } from "./agent-dispatch-to-payment.cases"
import { manufacturingPilotTests } from "./agent-manufacturing-pilot.cases"
import { agentTestActor } from "./commercial-agent-actor.fixture"
import { createManualJournalEntry } from "@/services/accounting/journals.service"
import { postJournalEntry, reverseJournalEntry } from "@/services/accounting/posting.service"
import { commercialAgentDepositReference } from "@/services/commercial-agents/commercial-agent-finance.contracts"
import { calculateCommercialAgentCommission } from "../commercial-agent-commission"
import { calculateAgentFinanceCommission, postAgentFinanceSale, readAgentFinanceWorkspace } from "../commercial-agent-finance-workspace"
import { readAgentControl } from "../commercial-agent-control"
import { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } from "../commercial-agent-deposit"
import { postCommercialAgentSaleInTx } from "../commercial-agent-posting"
import { listAgentExceptions, openAgentCase, reviewAgentCase } from "../commercial-agent-exceptions"
import { commercialDispatchSchema, commercialSettlementSchema } from "../commercial-agent.schemas"
import { createAgent, dispatchAgentStock, reviewAgentSettlement, submitAgentSettlement } from "../commercial-agent.service"

const suite = process.env.RUN_COMMERCIAL_AGENT_POSTGRES === "1" ? describe : describe.skip

function assertDisposableTarget() {
  const url = new URL(process.env.DATABASE_URL ?? "")
  const name = process.env.COMMERCIAL_AGENT_TEST_DATABASE ?? ""
  if (process.env.NODE_ENV !== "test" || !["postgres:", "postgresql:"].includes(url.protocol)
    || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || !/^stoquify_commercial_agent_test_[a-f0-9]{8,}$/.test(name)
    || url.pathname !== `/${name}` || url.searchParams.get("schema") !== "public") {
    throw new Error("Commercial Agent finance tests require an explicit disposable local database")
  }
}

// Shift application time only. Prisma and the test runner retain their real timers.
function fixtureClock(date: string) {
  jest.useFakeTimers({ now: new Date(date), doNotFake: [
    "clearImmediate", "clearInterval", "clearTimeout", "hrtime", "nextTick", "performance", "queueMicrotask",
    "setImmediate", "setInterval", "setTimeout",
  ] })
}

async function prepareFinanceContext() {
  const suffix = randomUUID()
  const org = await db.organization.create({ data: {
    name: "Synthetic commercial finance", slug: `commercial-finance-${suffix}`, currency: "XAF", timezone: "Africa/Douala",
  } })
  const orgId = org.id
  const actor = (role: string) => agentTestActor(orgId, role)
  const account = async (code: string, nameEn: string, type: ChartAccountType, mappingKey?: string) => (
    await db.chartOfAccount.create({ data: {
      organizationId: orgId, code, nameEn, type, normalBalance: ["ASSET", "EXPENSE"].includes(type) ? "DEBIT" : "CREDIT",
      currency: "XAF", mappingKey,
    } })
  ).id
  const [dispatcher, cashier, reviewer, salePoster, receiptPreparer, receiptPoster, verifier, calculator] = await Promise.all([
    actor("dispatcher"), actor("cashier"), actor("reviewer"), actor("sale-poster"), actor("receipt-preparer"), actor("receipt-poster"),
    actor("verifier"), actor("commission-calculator"),
  ])
  const [source, salesPoint, item, year, , , , cashJournal] = await Promise.all([
    db.location.create({ data: { organizationId: orgId, name: "Production warehouse", code: "MFG", type: "MANUFACTURING" } }),
    db.location.create({ data: { organizationId: orgId, name: "Sales point", code: "POS", type: "STORE" } }),
    db.item.create({ data: {
      organizationId: orgId, nameEn: "Finished product", sku: "FG-01", slug: "finished-product", imageUrls: [],
      trackInventory: true, sellingPrice: 500, costPrice: 20,
    } }),
    db.fiscalYear.create({ data: {
      organizationId: orgId, name: "Synthetic FY 2025", startDate: new Date("2025-01-01T00:00:00Z"), endDate: new Date("2025-12-31T23:59:59.999Z"),
    } }),
    db.organizationAccountingSettings.create({ data: {
      organizationId: orgId, accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2, roundingMode: "HALF_UP",
    } }),
    db.journal.create({ data: { organizationId: orgId, code: "SALES", nameEn: "Sales", type: "SALES", isDefault: true } }),
    db.journal.create({ data: { organizationId: orgId, code: "ADJ", nameEn: "Adjustments", type: "ADJUSTMENT", isDefault: true } }),
    db.journal.create({ data: { organizationId: orgId, code: "CASH", nameEn: "Native cash receipts", type: "CASH", isDefault: true } }),
  ])
  await db.accountingPeriod.create({ data: {
    organizationId: orgId, fiscalYearId: year.id, periodNumber: 1, name: "Open test period", startDate: year.startDate, endDate: year.endDate,
  } })
  const terminal = await db.pOSStation.create({ data: {
    organizationId: orgId, locationId: salesPoint.id, terminalNumber: "TERMINAL-1", name: "Main till",
  } })
  const session = await db.pOSSession.create({ data: {
    organizationId: orgId, locationId: salesPoint.id, terminalId: terminal.id, userId: cashier.userId,
    sessionNumber: "SHIFT-1", status: "ACTIVE", openingBalance: 100, expectedBalance: 100,
  } })
  await db.pOSStation.update({ where: { id: terminal.id }, data: { currentSessionId: session.id } })
  const drawer = await db.cashDrawer.create({ data: {
    terminalId: terminal.id, locationId: salesPoint.id, name: "Main drawer", drawerNumber: "DRAWER-1",
    currentBalance: 100, expectedBalance: 100, isOpen: true,
  } })
  await db.cashDrawerTransaction.create({ data: {
    cashDrawerId: drawer.id, sessionId: session.id, userId: cashier.userId, type: "OPENING_BALANCE",
    amount: 100, balanceBefore: 0, balanceAfter: 100,
  } })
  const [agentReceivableAccountId, depositClearingAccountId, salesRevenueAccountId, outputTaxAccountId, costOfGoodsSoldAccountId, inventoryAssetAccountId, cashAccountId] = await Promise.all([
    account("411", "Commercial agent receivable", "ASSET"), account("471", "Deposit clearing", "LIABILITY"),
    account("701", "Net sales", "REVENUE"), account("443", "Output tax", "LIABILITY"),
    account("603", "Cost of goods sold", "EXPENSE"), account("311", "Inventory", "ASSET"),
    account("571", "Cash on hand", "ASSET", "CASH_ON_HAND"),
  ])
  const agent = await createAgent(dispatcher, { name: "Synthetic agent", code: "AGENT-01" })
  const accounts = { agentReceivableAccountId, depositClearingAccountId, salesRevenueAccountId, outputTaxAccountId, costOfGoodsSoldAccountId, inventoryAssetAccountId }
  return { orgId, agent, session, drawer, salesPoint, cashAccountId, cashJournal, accounts, cashier, reviewer, salePoster,
    receiptPreparer, receiptPoster, verifier, calculator, source, item, dispatcher, account }
}

export type FinanceContext = Awaited<ReturnType<typeof prepareFinanceContext>>

async function fixture(withHandover = true, withShortage = false) {
  const f = await prepareFinanceContext()
  const { orgId, agent, source, item, dispatcher, session, cashier } = f
  await db.inventoryLevel.create({ data: {
    itemId: item.id, locationId: source.id, quantityOnHand: 100, quantityAvailable: 100, averageCost: 20, totalValue: 2000,
  } })
  const dispatch = await dispatchAgentStock(dispatcher, commercialDispatchSchema.parse({
    agentId: agent.id, sourceLocationId: source.id, reference: "DISPATCH-01", acknowledgement: "SIGNED-1", businessDate: "2025-03-12",
    lines: [{ itemId: item.id, quantity: "100" }],
  }))
  const dispatchLine = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId: orgId, dispatchId: dispatch.id } })
  const settlement = await submitAgentSettlement(cashier, commercialSettlementSchema.parse({
    agentId: agent.id, posSessionId: session.id, businessDate: "2025-03-12", reference: "DAILY-01",
    ...(withHandover ? { cashReceiptReference: "HANDOVER-01" } : { exceptionNote: "Payment will be handed over later" }),
    declaredCash: "37500", countedCash: withHandover ? "37500" : "0", inspected: true,
    ...(withShortage && { exceptionNote: "Two missing items under investigation" }),
    lines: [{ dispatchLineId: dispatchLine.id, soldQuantity: "75", saleableQuantity: withShortage ? "23" : "25", damagedQuantity: "0", missingQuantity: withShortage ? "2" : "0", lineAmount: "37500" }],
  }))
  return { ...f, settlement }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

async function postNativeCash(f: Fixture, amount: string, date: string, reference = "HANDOVER-01") {
  const locationId = f.salesPoint.id
  const draft = await createManualJournalEntry(f.orgId, {
    journalId: f.cashJournal.id, entryDate: new Date(`${date}T00:00:00Z`), reference,
    lines: [{ accountId: f.cashAccountId, currency: "XAF", debit: amount, locationId },
      { accountId: f.accounts.depositClearingAccountId, currency: "XAF", credit: amount, locationId }],
  }, f.receiptPreparer.userId)
  const posted = await postJournalEntry(f.orgId, draft.id, f.receiptPoster.userId, {
    actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date(),
  })
  if (!posted) throw new Error("The native receipt did not return its posted journal.")
  const line = await db.journalEntryLine.findFirstOrThrow({ where: {
    organizationId: f.orgId, journalEntryId: posted.id, accountId: f.accounts.depositClearingAccountId,
  } })
  return { entryId: posted.id, lineId: line.id }
}

const controlDeps = { fixture, fixtureClock, postNativeCash }
export type FinanceControlDeps = typeof controlDeps

suite("Commercial Agent finance on isolated PostgreSQL", () => {
  jest.setTimeout(90000)
  beforeAll(assertDisposableTarget)
  afterEach(() => jest.useRealTimers())
  afterAll(async () => { await db.$disconnect() })
  financeControlTests(controlDeps)
  dispatchToPaymentTests(prepareFinanceContext, fixtureClock)
  manufacturingPilotTests(prepareFinanceContext, fixtureClock)

  it("binds finance writes and control reads to the complete settlement and refuses site-only monthly commission", async () => {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture()
    const { orgId: organizationId, salePoster } = f
    const settlementId = f.settlement.id
    await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED" })
    const permissions = ["commercial-agents.finance.read", "commercial-agents.finance.post", "commercial-agents.finance.commission"]
    const role = await db.role.update({ where: { organizationId_code: { organizationId, code: "SALE-POSTER" } },
      data: { code: "BRANCH_MANAGER", permissions } })
    const roles = [{ id: role.id, code: role.code, name: role.nameEn, permissions }]
    const workspace = () => readAgentFinanceWorkspace({
      orgId: organizationId, userId: salePoster.userId, organizationName: null, permissions, roles, isSuperUser: false,
      user: { id: salePoster.userId, firstName: "Site", lastName: "Manager", phone: "", organizationId, organizationName: null, roles, permissions },
      source: "better-auth", fetchedAt: Date.now(),
    }, { locale: "en" })
    await db.session.update({ where: { id: salePoster.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    await db.location.update({ where: { id: f.salesPoint.id }, data: { managerId: salePoster.userId } })
    const post = () => postAgentFinanceSale(salePoster, { settlementId, taxAmount: "2500", taxEvidenceReference: "REVIEW", accounts: f.accounts })
    await expect(post()).rejects.toMatchObject({ code: "FORBIDDEN" })
    const restricted = await workspace()
    expect(restricted.settlements).toEqual([])
    expect(restricted.capabilities.commission).toBe(false)
    expect(await db.commercialAgentSalePosting.count({ where: { organizationId } })).toBe(0)
    await db.location.update({ where: { id: f.source.id }, data: { managerId: salePoster.userId } })
    const first = await post()
    await expect(post()).resolves.toEqual(first)
    const authorized = await workspace()
    expect(authorized.settlements.map(s => s.id)).toEqual([settlementId])
    expect(authorized.history.scope).not.toEqual(restricted.history.scope)
    expect((await readAgentControl(salePoster, { settlementId })).scope).toEqual(authorized.history.scope)
    await expect(calculateAgentFinanceCommission(salePoster, { agentId: f.agent.id, month: "2025-02", ratePercent: "3" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.location.update({ where: { id: f.source.id }, data: { managerId: null } })
    expect((await workspace()).settlements).toEqual([])
    await expect(readAgentControl(salePoster, { settlementId })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(post()).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await db.commercialAgentSalePosting.count({ where: { organizationId } })).toBe(1)
    expect(await db.commercialAgentCommissionStatement.count({ where: { organizationId } })).toBe(0)
  })

  it.each(["CASH", "BANK"] as const)("durably prepares a %s draft and serializes independent posting, verification and commission retries", async type => {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture()
    const scope = { organizationId: f.orgId, settlementId: f.settlement.id }
    await reviewAgentSettlement(f.reviewer, { settlementId: f.settlement.id, decision: "APPROVED" })
    const post = () => db.$transaction(tx => postCommercialAgentSaleInTx(tx, {
      ...scope, actorId: f.salePoster.userId, taxAmount: "2500", taxEvidenceReference: "REVIEW", accounts: f.accounts,
    }))
    const [sale, matching] = await Promise.all([post(), post()])
    expect(matching.id).toBe(sale.id)
    const journal = type === "CASH" ? f.cashJournal : await db.journal.create({
      data: { organizationId: f.orgId, type, code: "BQ", nameEn: "Bank", isDefault: true },
    })
    const liquidityId = type === "CASH" ? f.cashAccountId : (await db.chartOfAccount.create({ data: {
      organizationId: f.orgId, code: "521", nameEn: "Bank", type: "ASSET", normalBalance: "DEBIT", currency: "XAF", mappingKey: "BANK",
    } })).id
    const command = { ...scope, journalId: journal.id, amount: "37500", actorId: f.receiptPreparer.userId, requestKey: randomUUID(), entryDate: "2025-03-12" }
    const prepare = (changes = {}) => db.$transaction(tx => prepareCommercialAgentReceiptInTx(tx, { ...command, ...changes }))
    await expect(prepare({ actorId: f.cashier.userId })).rejects.toThrow(/cashier/i)
    await expect(prepare({ organizationId: "other" })).rejects.toThrow(/not found/i)
    await expect(prepare({ amount: "37501" })).rejects.toThrow(/outstanding/i)
    await expect(prepare({ entryDate: "2025-03-11" })).rejects.toThrow(/date/i)
    await expect(db.$transaction(async tx => {
      await prepareCommercialAgentReceiptInTx(tx, command)
      throw new Error("Simulate interrupted draft")
    })).rejects.toThrow("Simulate interrupted draft")
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId, status: "DRAFT" } })).toBe(0)
    const drafts = await Promise.all([prepare(), prepare()])
    expect(drafts[0].entryNumber).toEqual(drafts[1].entryNumber)
    expect(drafts.filter(draft => draft.replayed)).toHaveLength(1)
    await expect(prepare({ amount: "30000" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(prepare({ requestKey: randomUUID() })).rejects.toThrow(/existing deposit/i)
    const draft = await db.journalEntry.findFirstOrThrow({ where: { organizationId: f.orgId, entryNumber: drafts[0].entryNumber },
      include: { lines: { orderBy: { lineNumber: "asc" } } } })
    expect(draft).toMatchObject({ status: "DRAFT", reference: "HANDOVER-01", createdById: f.receiptPreparer.userId })
    expect(draft.lines.map(line => [line.accountId, line.locationId, line.debit.toFixed(2), line.credit.toFixed(2)])).toEqual([
      [liquidityId, f.salesPoint.id, "37500.00", "0.00"], [f.accounts.depositClearingAccountId, f.salesPoint.id, "0.00", "37500.00"],
    ])
    const reconcile = (changes = {}) => db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, {
      ...scope, actorId: f.verifier.userId, requestKey: "MATCH-1", evidenceJournalLineId: draft.lines[1].id,
      reason: "Verified independently", ...changes,
    }))
    await expect(reconcile()).rejects.toThrow(/posted native/i)
    const postReceipt = (actorId: string) => postJournalEntry(f.orgId, draft.id, actorId, {
      actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date(),
    })
    await expect(postReceipt(f.cashier.userId)).rejects.toThrow(/independent/i)
    await expect(postReceipt(f.receiptPreparer.userId)).rejects.toThrow(/independent/i)
    await postReceipt(f.receiptPoster.userId)
    await expect(reconcile({ actorId: f.receiptPoster.userId })).rejects.toThrow(/independent/i)
    const [a, b] = await Promise.all([reconcile(), reconcile()])
    expect(a.id).toEqual(b.id)
    expect(a.replayed).not.toBe(b.replayed)
    await expect(reconcile({ requestKey: "MATCH-2" })).rejects.toThrow(/already/i)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(3)
    fixtureClock("2025-04-01T11:00:00Z")
    const calculate = () => calculateCommercialAgentCommission({ organizationId: f.orgId, actorId: f.calculator.userId,
      agentId: f.agent.id, month: "2025-03", ratePercent: "7.25" })
    const [one, two] = await Promise.all([calculate(), calculate()])
    expect(two.id).toBe(one.id)
    expect(one).toMatchObject({ eligibleSettlementCount: 1, netSales: "35000.00", commissionAmount: "2537.50" })
  })

  it("applies only approved corrections across the register, exceptions, sale, verified receipt and monthly commission", async () => {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture()
    const organizationId = f.orgId, settlementId = f.settlement.id
    await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED" })
    const access = { organizationId, userId: f.reviewer.userId, siteIds: null, review: true, readAllSettlements: true, readSettlements: true }
    const read = async () => (await listAgentChanges(access, ["AGENT_TRANSACTIONS_RECONCILE"], { page: 0 })).rows[0]
    const source = await read()
    const proposal = { settlementId, operation: "CORRECT", dispatchLineId: source.lines[0].dispatchLineId, version: source.version,
      reference: "AMEND-1", lineAmount: "37000", declaredCash: "37000", reason: "Incorrect price transcription", evidenceReference: "SLIP-90" }
    const approve = (changeId: string, decision = "APPROVED") => reviewAgentChange(f.reviewer, {
      changeId, decision, reason: "Compared signed price and cash count", evidenceReference: "REVIEW-5",
    })
    const movements = () => db.inventoryTransaction.count({ where: { organizationId } })
    const before = await movements()
    await db.session.update({ where: { id: f.reviewer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    await expect(requestAgentChange(f.cashier, { ...proposal, countedCash: "37000" })).rejects.toThrow()
    await expect(requestAgentChange(f.cashier, { ...proposal, lineAmount: "37500", declaredCash: "37500" })).rejects.toThrow()
    const rejected = await requestAgentChange(f.cashier, proposal)
    await approve(rejected.id, "REJECTED")
    expect(await read()).toMatchObject({ salesTotal: "37500", declaredCash: "37500", approvedCorrections: 0 })
    const revised = { ...proposal, reference: "AMEND-2", version: (await read()).version }
    const change = await requestAgentChange(f.cashier, revised)
    const post = (expectedCorrectionCount = 0) => db.$transaction(tx => postCommercialAgentSaleInTx(tx, { organizationId, settlementId, expectedCorrectionCount, actorId: f.salePoster.userId,
      taxAmount: "2500", taxEvidenceReference: "TAX-REVIEW-01", accounts: f.accounts }))
    await expect(post()).rejects.toThrow(/outstanding settlement correction/)
    const [first, second] = await Promise.all([approve(change.id), approve(change.id)])
    expect(first).toEqual(second)
    expect(await read()).toMatchObject({ salesTotal: "37000", declaredCash: "37000", countedCash: "37500", approvedCorrections: 1 })
    expect(await readAgentRegister(access, source.businessDate, source.businessDate)).toMatchObject([
      { status: "ACCOUNTED", cash: [{ reported: "37000", declared: "37000", counted: "37500" }] },
    ])
    const archive = await readAgentHistory(access, { page: 0, businessDate: source.businessDate })
    expect(archive.totals).toMatchObject([{ salesTotal: "37000", declaredCash: "37000", countedCash: "37500" }])
    expect(archive.settlements[0].lines[0].lineAmount).toBe("37000")
    const variance = async () => (await listAgentExceptions(access, { page: 0, category: "CASH_OVER" })).rows
    expect(await variance()).toMatchObject([{ revision: 1, amount: "500.00" }])
    const decision = { settlementId, category: "CASH_OVER" as const, reason: "Checked against count", evidenceReference: "EV-11" }
    await reviewAgentCase(f.reviewer, { ...decision, revision: 1 })
    expect(await variance()).toHaveLength(0)
    const next = await requestAgentChange(f.cashier, { ...proposal, version: (await read()).version,
      reference: "AMEND-3", lineAmount: "36000", declaredCash: "36000" })
    await approve(next.id)
    await expect(reviewAgentCase(f.reviewer, { ...decision, revision: 1 })).rejects.toThrow(/revised settlement/)
    expect(await variance()).toMatchObject([{ revision: 2, amount: "1500.00" }])
    const original = await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: settlementId }, include: { lines: true } })
    expect([original.salesTotal, original.declaredCash, original.countedCash, original.lines[0].lineAmount].map(x => x.toNumber()))
      .toEqual([37500, 37500, 37500, 37500])
    expect(await db.journalEntry.count({ where: { organizationId } })).toBe(0)
    await expect(post()).rejects.toThrow(/was corrected/)
    const sale = await post(2)
    expect((await post(2)).id).toBe(sale.id)
    expect([sale.grossAmount, sale.netAmount, sale.costAmount].map(v => v.toNumber())).toEqual([36000, 33500, 1500])
    expect(await read()).toMatchObject({ canCorrect: false, hasFinancialLock: true })
    await expect(requestAgentChange(f.cashier, { ...proposal, reference: "BLOCK", version: (await read()).version })).rejects.toThrow(/posted/)
    const cash = await postNativeCash(f, "36000", source.businessDate)
    await db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, { organizationId, settlementId, actorId: f.verifier.userId,
      evidenceJournalLineId: cash.lineId, requestKey: "REV-DEP-1", reason: "Verified receipt on amended handover" }))
    fixtureClock("2025-04-07T11:00:00Z")
    const earned = await calculateCommercialAgentCommission({ organizationId, actorId: f.calculator.userId, agentId: f.agent.id,
      month: "2025-03", ratePercent: "10" })
    expect(earned).toMatchObject({ netSales: "33500.00", commissionAmount: "3350.00", eligibleSettlementCount: 1 })
    expect(await movements()).toBe(before)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
  })

  it("posts approved stock and sales once, reconciles posted cash, and earns on fully collected net sales", async () => {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture()
    const saleInput = { organizationId: f.orgId, actorId: f.salePoster.userId, settlementId: f.settlement.id,
      taxAmount: "2500", taxEvidenceReference: "TAX-REVIEW-01", accounts: f.accounts }
    const postSale = () => db.$transaction(tx => postCommercialAgentSaleInTx(tx, saleInput))
    await expect(postSale()).rejects.toThrow(/approve/i)
    await reviewAgentSettlement(f.reviewer, { settlementId: f.settlement.id, decision: "APPROVED" })
    const approved = await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: f.settlement.id } })
    expect([approved.salesTotal, approved.referenceTotal, approved.declaredCash, approved.countedCash].map(v => v.toNumber())).toEqual([37500,37500,37500,37500])
    expect(approved.exceptionNote).toBeNull()
    expect(await db.commercialAgentDispatchLine.count({ where: { organizationId: f.orgId, remainingQuantity: { gt: 0 } } })).toBe(0)
    const stock = await db.inventoryLevel.findFirstOrThrow({ where: { locationId: f.salesPoint.id } })
    expect(stock.quantityAvailable.toNumber()).toBe(25)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
    const movementsBeforeFinance = await db.inventoryTransaction.count({ where: { organizationId: f.orgId } })
    const sale = await postSale()
    expect((await postSale()).id).toBe(sale.id)
    const escalation = await openAgentCase(f.cashier, {
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: "2025-03-12", reference: "CORRECTION-001",
      settlementId: f.settlement.id, category: "CORRECTION_REQUEST", evidenceReference: "COUNTERFOIL-4", description: "Recheck previously posted amount.",
    })
    expect(await db.commercialAgentCase.findUnique({ where: { id: escalation.id } })).toMatchObject({ category: "FINANCE_REVIEW" })
    await expect(reviewAgentCase(f.reviewer, { caseId: escalation.id, reason: "Check", evidenceReference: "NOTE" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(reviewAgentSettlement(f.reviewer, { settlementId: f.settlement.id, decision: "REJECTED", note: "Undo posted sale" })).rejects.toThrow()
    await expect(db.commercialAgentSettlement.update({ where: { id: f.settlement.id }, data: { salesTotal: "0" } })).rejects.toThrow()
    await reviewAgentCase(f.reviewer, { caseId: escalation.id, financeReview: true, reason: "Original amount verified.", evidenceReference: "CONTROL-01" })
    expect((await postSale()).id).toBe(sale.id)
    await expect(db.$transaction(tx => postCommercialAgentSaleInTx(tx, { ...saleInput, taxAmount: "2000" }))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    expect([sale.grossAmount.toFixed(2), sale.netAmount.toFixed(2), sale.taxAmount.toFixed(2), sale.costAmount.toFixed(2)]).toEqual([
      "37500.00", "35000.00", "2500.00", "1500.00",
    ])
    const saleLines = await db.journalEntryLine.findMany({ where: { organizationId: f.orgId, journalEntryId: sale.journalEntryId } })
    expect(Object.fromEntries(saleLines.map(line => [line.accountId, [line.debit.toFixed(2), line.credit.toFixed(2)]]))).toEqual({
      [f.accounts.agentReceivableAccountId]: ["37500.00", "0.00"],
      [f.accounts.salesRevenueAccountId]: ["0.00", "35000.00"],
      [f.accounts.outputTaxAccountId]: ["0.00", "2500.00"],
      [f.accounts.costOfGoodsSoldAccountId]: ["1500.00", "0.00"],
      [f.accounts.inventoryAssetAccountId]: ["0.00", "1500.00"],
    })

    const firstReceipt = await postNativeCash(f, "20000", "2025-03-12")
    const depositInput = { organizationId: f.orgId, actorId: f.verifier.userId, settlementId: f.settlement.id,
      evidenceJournalLineId: firstReceipt.lineId, requestKey: "DEPOSIT-01", reason: "Independent handover verification" }
    const first = await db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, depositInput))
    const firstReplay = await db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, depositInput))
    expect(firstReplay).toMatchObject({ id: first.id, replayed: true })
    const firstReclass = await db.journalEntryLine.findMany({ where: { organizationId: f.orgId, journalEntryId: first.journalEntryId } })
    expect(Object.fromEntries(firstReclass.map(line => [line.accountId, [line.debit.toFixed(2), line.credit.toFixed(2)]]))).toEqual({
      [f.accounts.depositClearingAccountId]: ["20000.00", "0.00"], [f.accounts.agentReceivableAccountId]: ["0.00", "20000.00"],
    })

    fixtureClock("2025-04-07T11:00:00Z")
    const commissionInput = { organizationId: f.orgId, actorId: f.calculator.userId, agentId: f.agent.id, month: "2025-03", ratePercent: "7.25" }
    const partial = await calculateCommercialAgentCommission(commissionInput)
    expect(partial).toMatchObject({ netSales: "0.00", commissionAmount: "0.00", eligibleSettlementCount: 0 })
    const secondReceipt = await postNativeCash(f, "17500", "2025-04-07")
    const secondInput = { ...depositInput, requestKey: "DEPOSIT-02", evidenceJournalLineId: secondReceipt.lineId }
    const second = await db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, secondInput))
    expect(second.id).not.toBe(first.id)
    await expect(calculateCommercialAgentCommission({ ...commissionInput, month: "2025-04" })).rejects.toThrow(/ended/i)

    fixtureClock("2025-05-01T00:00:00Z")
    const earnedInput = { ...commissionInput, month: "2025-04" }
    const earned = await calculateCommercialAgentCommission(earnedInput)
    expect(earned).toMatchObject({ month: "2025-04", currency: "XAF", netSales: "35000.00", commissionAmount: "2537.50", eligibleSettlementCount: 1 })
    expect((await calculateCommercialAgentCommission(earnedInput)).id).toBe(earned.id)
    expect((await calculateCommercialAgentCommission(commissionInput)).id).toBe(partial.id)
    await expect(calculateCommercialAgentCommission({ ...earnedInput, ratePercent: "10" })).rejects.toMatchObject({ code: "CONFLICT" })
    const retained = await db.commercialAgentCommissionStatement.findUniqueOrThrow({ where: { id: earned.id } })
    expect(retained.sourceEvidence).toMatchObject({ lines: [{ salePostingId: sale.id, allocations: [{ id: first.id }, { id: second.id }] }] })
    expect(await db.commercialAgentDepositAllocation.count({ where: { organizationId: f.orgId, salePostingId: sale.id } })).toBe(2)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(5)
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.orgId } })).toBe(movementsBeforeFinance)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
    expect((await db.cashDrawer.findUniqueOrThrow({ where: { id: f.drawer.id } })).currentBalance.toFixed(2)).toBe("100.00")

    // A linked source cannot be reversed through the generic manual journal command.
    await expect(reverseJournalEntry(f.orgId, firstReceipt.entryId, f.verifier.userId, "Finance integration test", new Date(), {
      actorPermissions: ["accounting.journal.reverse"], lastAuthAt: new Date(),
    })).rejects.toThrow(/commercial agent|agent deposit|receipt evidence/i)
  })

  it("uses a distinct late sale and requires verified collection without a second custody deduction or duplicate commission", async () => {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture(true, true)
    const organizationId = f.orgId, settlementId = f.settlement.id
    const access = { organizationId, userId: f.reviewer.userId, siteIds: null, review: true, readAllSettlements: true, readSettlements: true }
    const read = async () => (await listAgentShortages(access, ["AGENT_TRANSACTIONS_RECONCILE"], { page: 0 })).rows
    await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED", note: "Two missing at handover" })
    const original = await db.$transaction(tx => postCommercialAgentSaleInTx(tx, { organizationId, settlementId, actorId: f.salePoster.userId,
      taxAmount: "2500", taxEvidenceReference: "ORIGINAL-TAX", accounts: f.accounts }))
    const before = await read()
    expect(before).toHaveLength(1)
    const dispatchLineId = before[0].lines[0].dispatchLineId
    fixtureClock("2025-03-14T11:00:00Z")
    const proposal = { operation: "SALE", settlementId, dispatchLineId, quantity: "2", amount: "1000", reference: "LATE-SALE",
      reason: "Omitted from original handover", evidenceReference: "ORIGINAL-ORDER-1", version: before[0].version, posSessionId: f.session.id }
    await expect(requestAgentShortage(f.cashier, { ...proposal, countedCash: "1000" })).rejects.toThrow()
    const request = await requestAgentShortage(f.cashier, proposal)
    await db.session.update({ where: { id: f.reviewer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    const approve = () => reviewAgentShortage(f.reviewer, { shortageId: request.id, decision: "APPROVED",
      reason: "Confirmed original customer order", evidenceReference: "SIGNED-24" })
    await Promise.all([approve(), approve()])
    const [supplement] = await read()
    expect(supplement.id).not.toBe(settlementId)
    expect(supplement).toMatchObject({ businessDate: "2025-03-14", cashShort: "1000.00", countedCash: "0", posted: false })
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: dispatchLineId } })).remainingQuantity.toNumber()).toBe(0)
    expect(await db.commercialAgentSalePosting.findUniqueOrThrow({ where: { settlementId } })).toMatchObject({ id: original.id })
    expect(await readAgentRegister(access, "2025-03-14", "2025-03-14")).toMatchObject([{
      lines: [{ opening: "0", issued: "0", sold: "2", fromMissing: "2", closing: "0" }],
    }])
    expect((await listAgentExceptions(access, { page: 0, category: "LATE", businessDate: supplement.businessDate })).rows).toHaveLength(0)
    const extra = await db.$transaction(tx => postCommercialAgentSaleInTx(tx, { organizationId, settlementId: supplement.id,
      actorId: f.salePoster.userId, taxAmount: "100", taxEvidenceReference: "LATE-TAX", accounts: f.accounts }))
    expect(extra.costAmount.toNumber()).toBe(40)
    const verify = async (amount: string, key: string) => {
      const cash = await postNativeCash(f, amount, supplement.businessDate, commercialAgentDepositReference(supplement))
      return db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, { organizationId, settlementId: supplement.id,
        actorId: f.verifier.userId, evidenceJournalLineId: cash.lineId, requestKey: key, reason: "Verified late sale payment" }))
    }
    await verify("300", "PARTIAL-1")
    expect(await read()).toMatchObject([{ posted: true, cashShort: "1000.00", verified: "300.00", outstanding: "700.00" }])
    await verify("700", "REMAINDER-1")
    expect(await read()).toHaveLength(0)
    fixtureClock("2025-04-07T11:00:00Z")
    expect(await calculateCommercialAgentCommission({ organizationId, actorId: f.calculator.userId, agentId: f.agent.id,
      month: "2025-03", ratePercent: "10" })).toMatchObject({ netSales: "900.00", commissionAmount: "90.00", eligibleSettlementCount: 1 })
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
  })

  it("matches a later posted receipt against the assigned settlement reference", async () => {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture(false)
    await reviewAgentSettlement(f.reviewer, { settlementId: f.settlement.id, decision: "APPROVED", note: "Approved sale with later handover" })
    const sale = await db.$transaction(tx => postCommercialAgentSaleInTx(tx, { organizationId: f.orgId, actorId: f.salePoster.userId,
      settlementId: f.settlement.id, taxAmount: "2500", taxEvidenceReference: "LATE-TAX-REVIEW", accounts: f.accounts }))
    fixtureClock("2025-04-07T11:00:00Z")
    const command = { organizationId: f.orgId, actorId: f.verifier.userId, settlementId: f.settlement.id,
      requestKey: "LATE-DEPOSIT", reason: "Verified independently against the posted receipt" }
    const unrelated = await postNativeCash(f, "37500", "2025-04-07", "UNRELATED")
    await expect(db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, { ...command, evidenceJournalLineId: unrelated.lineId })))
      .rejects.toThrow(/deposit reference/i)
    const receipt = await postNativeCash(f, "37500", "2025-04-07", commercialAgentDepositReference({ id: f.settlement.id, cashReceiptReference: null }))
    const reconciled = await db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, { ...command, evidenceJournalLineId: receipt.lineId }))
    expect(await db.commercialAgentDepositAllocation.findUniqueOrThrow({ where: { id: reconciled.id } })).toMatchObject({ salePostingId: sale.id, evidenceJournalLineId: receipt.lineId })
  })
})
