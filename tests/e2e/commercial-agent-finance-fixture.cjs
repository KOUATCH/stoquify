// Creates separate preparer/reviewer logins and two authentic sales in a disposable finance tenant.
// Invoke in its own process so that the historical business clock never reaches the browser server.
const { strict: assert } = require("node:assert")
const { mock } = require("node:test")
const { target, loadFixtureDatabase, seedOpening } = require("./commercial-agent-fixture.cjs")

const slug = "commercial-agent-finance-browser-fixture"
const email = role => "commercial-agent-" + role + "@example.invalid"

async function accountsForBrowser(db, organizationId, passwords) {
  const argon2 = require("argon2")
  const permissions = [
    "COMMERCIAL_AGENTS_READ", "commercial-agents.finance.read", "commercial-agents.finance.post",
    "commercial-agents.finance.reconcile", "commercial-agents.finance.commission",
    "accounting.journal.read", "accounting.journal.post", "accounting.journal.reverse",
  ]
  for (const [alias, password] of Object.entries(passwords)) {
    const hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 })
    const title = alias === "cashier" ? "Pilot Finance Preparer" : "Pilot Finance Reviewer"
    const user = await db.user.create({ data: {
      organizationId, email: email(alias), name: title, password: hash, emailVerified: true, isVerified: true, mfaBackupCodes: [],
      roles: { create: { organizationId, code: alias === "cashier" ? "PROPOSER" : "CONTROLLER", nameEn: title, permissions } },
    } })
    await db.account.create({ data: {
      accountId: user.id, userId: user.id, providerId: "credential", password: hash,
    } })
  }
}

async function setup(db, today, previous, siteDay = false) {
  target()
  const { agentTestActor } = require("../../services/commercial-agents/__tests__/commercial-agent-actor.fixture")
  const { createAgent } = require("../../services/commercial-agents/commercial-agent.service")
  const org = await db.organization.create({ data: {
    slug, name: "Synthetic Agent Finance Pilot", countryCode: "CM", currency: "XAF", timezone: siteDay ? "Africa/Douala" : "UTC",
    requestedModules: ["commercial_agents", "inventory", "sales", "pos", "accounting", "finance",
      ...(siteDay ? ["close_assurance", "purchasing"] : [])],
    onboardingCompletedAt: previous,
  } })
  const organizationId = org.id
  const [dispatcher, cashier, reviewer, salePoster, preparer, poster, verifier] = await Promise.all(
    ["dispatcher", "cashier", "reviewer", "sale-poster", "receipt-preparer", "receipt-poster", "verifier"]
      .map(role => agentTestActor(organizationId, role)))
  const source = await db.location.create({ data: { organizationId, name: "Factory", code: "FAC", type: "MANUFACTURING" } })
  const site = await db.location.create({ data: { organizationId, name: "Pilot Sales Point", code: "POS", type: "STORE", isDefault: true } })
  const item = await db.item.create({ data: {
    organizationId, nameEn: "Pilot Finished Goods", sku: "PILOT-01", slug: "pilot-goods", imageUrls: [],
    unitId: siteDay ? (await db.unit.create({ data: { organizationId, symbol: "EA", nameEn: "Each" } })).id : undefined,
    trackInventory: true, sellingPrice: 500, costPrice: 20,
  } })
  for (const year of new Set([previous.getUTCFullYear(), today.getUTCFullYear()])) {
    const dates = { startDate: new Date(Date.UTC(year, 0, 1)), endDate: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)) }
    const fiscal = await db.fiscalYear.create({ data: { organizationId, name: "Pilot FY " + year, ...dates } })
    await db.accountingPeriod.create({ data: { organizationId, fiscalYearId: fiscal.id, periodNumber: 1, name: "Open " + year, ...dates } })
  }
  await db.organizationAccountingSettings.create({ data: {
    organizationId, accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2, roundingMode: "HALF_UP",
  } })
  if (!siteDay) await db.$transaction(tx => seedOpening(tx, {
    organizationId, itemId: item.id, locationId: source.id, createdById: dispatcher.userId,
    quantity: 200, occurredAt: new Date(previous.getTime() - 60000),
  }), { timeout: 30000 })
  await db.journal.createMany({ data: ["SALES", "ADJUSTMENT", "CASH"].map(type => ({
    organizationId, code: type, nameEn: type, type, isDefault: true,
  })) })
  const journal = await db.journal.findFirstOrThrow({ where: { organizationId, type: "CASH" } })
  const account = async (code, nameEn, type, mappingKey) => (await db.chartOfAccount.create({ data: {
    organizationId, code, nameEn, type, mappingKey, currency: "XAF", allowManualPost: true,
    normalBalance: ["EXPENSE", "ASSET"].includes(type) ? "DEBIT" : "CREDIT",
  } })).id
  const [agentReceivableAccountId, depositClearingAccountId, salesRevenueAccountId, outputTaxAccountId,
    costOfGoodsSoldAccountId, inventoryAssetAccountId, cashId] = await Promise.all([
    account("411", "Agent receivable", "ASSET"), account("471", "Deposit clearing", "LIABILITY"),
    account("701", "Net sales", "REVENUE"), account("443", "Output tax", "LIABILITY"),
    account("603", "Cost of goods sold", "EXPENSE"), account("311", "Inventory", "ASSET"),
    account("571", "Cash on hand", "ASSET", "CASH_ON_HAND"), account("632", "Agent commission expense", "EXPENSE"),
    account("467", "Agent commission payable", "LIABILITY"),
  ])
  const accounts = { agentReceivableAccountId, depositClearingAccountId, salesRevenueAccountId, outputTaxAccountId,
    costOfGoodsSoldAccountId, inventoryAssetAccountId }
  const opening = siteDay ? await require("./commercial-agent-site-opening.cjs")
    .openSiteStock(db, { organizationId, source, item, accounts }, today) : undefined
  const terminal = await db.pOSStation.create({ data: {
    organizationId, locationId: site.id, terminalNumber: "PILOT-01", name: "Pilot Till",
  } })
  if (siteDay) {
    const { openPOSShift } = require("../../services/pos/pos.service")
    await openPOSShift({ organizationId, locationId: site.id, terminalId: terminal.id, userId: cashier.userId, openingBalance: "100" })
    const session = await db.pOSSession.findFirstOrThrow({ where: {
      organizationId, terminalId: terminal.id, userId: cashier.userId, status: "ACTIVE",
    } })
    const created = await createAgent(dispatcher, { name: "Pilot Agent", code: "PILOT-AGENT" })
    const agent = await db.commercialAgent.findFirstOrThrow({ where: { organizationId, id: created.id } })
    return { organizationId, dispatcher, cashier, reviewer, salePoster, preparer, poster, verifier, agent, source, item,
      site, session, accounts, journal, cashId, opening }
  }
  const session = await db.pOSSession.create({ data: {
    organizationId, locationId: site.id, terminalId: terminal.id, userId: cashier.userId,
    sessionNumber: "SHIFT-01", status: "ACTIVE", openingBalance: 100, expectedBalance: 100,
  } })
  await db.pOSStation.update({ where: { id: terminal.id }, data: { currentSessionId: session.id } })
  const drawer = await db.cashDrawer.create({ data: {
    terminalId: terminal.id, locationId: site.id, drawerNumber: "DRAWER-01", name: "Pilot Drawer",
    currentBalance: 100, expectedBalance: 100, isOpen: true,
  } })
  await db.cashDrawerTransaction.create({ data: {
    cashDrawerId: drawer.id, sessionId: session.id, userId: cashier.userId, type: "OPENING_BALANCE",
    amount: 100, balanceBefore: 0, balanceAfter: 100,
  } })
  const agent = await createAgent(dispatcher, { name: "Pilot Agent", code: "PILOT-AGENT" })
  return { organizationId, dispatcher, cashier, reviewer, salePoster, preparer, poster, verifier, agent, source, item,
    site, session, accounts, journal, cashId, opening }
}

async function approveSettlement(db, f, prefix, countedCash) {
  const { dispatchAgentStock, reviewAgentSettlement, submitAgentSettlement } = require("../../services/commercial-agents/commercial-agent.service")
  const { commercialDispatchSchema, commercialSettlementSchema } = require("../../services/commercial-agents/commercial-agent.schemas")
  const { organizationId } = f
  const shared = { agentId: f.agent.id, businessDate: new Date().toISOString().slice(0, 10) }
  const dispatch = await dispatchAgentStock(f.dispatcher, commercialDispatchSchema.parse({
    ...shared, sourceLocationId: f.source.id, acknowledgement: prefix + "-SIGNED", reference: prefix + "-DISPATCH",
    lines: [{ itemId: f.item.id, quantity: "100" }],
  }))
  const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId, dispatchId: dispatch.id } })
  const reference = prefix + "-SETTLEMENT", cashReceiptReference = prefix + "-RECEIPT"
  const { id: settlementId } = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
    ...shared, reference, cashReceiptReference, posSessionId: f.session.id, inspected: true,
    declaredCash: countedCash, countedCash,
    exceptionNote: countedCash === "37500" ? undefined : "Counted below the sales summary, retained for review",
    lines: [{
      dispatchLineId: line.id, soldQuantity: "75", saleableQuantity: "25", damagedQuantity: "0", missingQuantity: "0", lineAmount: "37500",
    }],
  }))
  await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED", note: "Checked stock and signed cash count" })
  return { settlementId, cashReceiptReference, businessDate: shared.businessDate, countedCash }
}

async function recordReceipt(db, f, sale) {
  const { createManualJournalEntry } = require("../../services/accounting/journals.service")
  const { postJournalEntry } = require("../../services/accounting/posting.service")
  const { organizationId } = f
  const common = { locationId: f.site.id, currency: "XAF" }
  const draft = await createManualJournalEntry(organizationId, {
    journalId: f.journal.id, reference: sale.cashReceiptReference, entryDate: new Date(sale.businessDate),
    lines: [
      { ...common, accountId: f.cashId, debit: sale.countedCash },
      { ...common, accountId: f.accounts.depositClearingAccountId, credit: sale.countedCash },
    ],
  }, f.preparer.userId)
  const posted = await postJournalEntry(organizationId, draft.id, f.poster.userId, {
    actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date(),
  })
  const credit = await db.journalEntryLine.findFirstOrThrow({
    where: { organizationId, journalEntryId: posted.id, accountId: f.accounts.depositClearingAccountId },
  })
  return credit.id
}

let stage = "disposable target validation"
async function main() {
  const url = new URL(target())
  assert(url.host === "127.0.0.1:55485" && url.href === process.env.DATABASE_URL && process.env.DIRECT_URL === url.href)
  assert(!url.hash && !url.href.includes("$"))
  const passwords = {
    cashier: process.env.COMMERCIAL_AGENT_BROWSER_CASHIER_PASSWORD,
    reviewer: process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD,
  }
  assert(passwords.cashier !== passwords.reviewer && Object.values(passwords).every(p => p && p.length >= 12 && p.length <= 128))
  stage = "service imports"
  const db = loadFixtureDatabase()
  const { postCommercialAgentSaleInTx } = require("../../services/commercial-agents/commercial-agent-posting")
  const { reconcileCommercialAgentDepositInTx } = require("../../services/commercial-agents/commercial-agent-deposit")
  try {
    stage = "fresh synthetic tenant check"
    const [targetDb] = await db.$queryRaw`SELECT current_database() AS name`
    assert.equal(targetDb.name, process.env.COMMERCIAL_AGENT_TEST_DATABASE)
    assert.equal(await db.organization.count({ where: { slug } }), 0)
    assert.equal(await db.user.count({ where: { email: { in: Object.keys(passwords).map(email) } } }), 0)
    const today = new Date()
    const previous = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 12, 11))
    stage = "historical sales point setup"
    let f
    // Shift Date only, preserving Prisma's real connection and transaction timers.
    mock.timers.enable({ apis: ["Date"], now: previous.getTime() })
    try {
      f = await setup(db, today, previous)
      stage = "prior-month sale"
      const earned = await approveSettlement(db, f, "PRIOR", "37500")
      const { organizationId, accounts } = f
      const { settlementId } = earned
      await db.$transaction(tx => postCommercialAgentSaleInTx(tx, {
        organizationId, settlementId, actorId: f.salePoster.userId, taxAmount: "2500", taxEvidenceReference: "PRIOR-TAX", accounts,
      }))
      stage = "prior-month collection"
      const evidenceJournalLineId = await recordReceipt(db, f, earned)
      await db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, {
        organizationId, settlementId, evidenceJournalLineId, actorId: f.verifier.userId,
        requestKey: "PRIOR-MONTH-VERIFIED", reason: "Independently verified the pilot receipt",
      }))
    } finally {
      mock.timers.reset()
    }
    // The browser posts and corrects this sale, reconciles its receipt and calculates the prior month.
    stage = "current settlement and independent receipt"
    const current = await approveSettlement(db, f, "PILOT", "36000")
    await recordReceipt(db, f, current)
    stage = "reviewer and preparer credentials"
    await accountsForBrowser(db, f.organizationId, passwords)
    console.log("Finance pilot fixture ready for " + previous.toISOString().slice(0, 7))
  } finally {
    await db.$disconnect()
  }
}
if (require.main === module) main().catch(error => {
  console.error("Synthetic agent finance fixture failed during " + stage + " (" + (error.code || error.name) + ")")
  process.exitCode = 1
})

module.exports = { setup }
