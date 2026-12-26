// Seeds only the explicitly named, already prepared disposable Commercial Agent database.
const { strict: assert } = require("node:assert")

function target() {
  const name = process.env.COMMERCIAL_AGENT_TEST_DATABASE || ""
  let url
  try { url = new URL(process.env.DATABASE_URL) } catch { throw new Error("Invalid disposable PostgreSQL URL") }
  if (process.env.NODE_ENV !== "test" || process.env.RUN_COMMERCIAL_AGENT_POSTGRES !== "1" || !["postgres:", "postgresql:"].includes(url.protocol)
    || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || !/^stoquify_commercial_agent_test_[a-f0-9]{8,}$/.test(name)
    || url.search !== "?schema=public" || url.pathname !== "/" + name
    || url.hash || url.href.includes("$") || url.href !== process.env.DATABASE_URL || url.href !== process.env.DIRECT_URL) {
    throw new Error("Refusing to seed a database outside the Commercial Agent disposable target")
  }
  return url.href
}

function loadFixtureDatabase() {
  target()
  require("ts-node").register({ transpileOnly: true, compilerOptions: { module: "CommonJS", moduleResolution: "node", jsx: "react-jsx" } })
  require("../../scripts/register-server-only-shim.js")
  require("tsconfig-paths/register")
  return require("../../prisma/db").db
}

async function seedOpening(tx, input) {
  target()
  const { postOpeningStock } = require("../../services/inventory/inventory-stock-event.service")
  const { organizationId, itemId, locationId, quantity } = input
  const [identity] = await tx.$queryRaw`SELECT current_database() AS name, current_schema() AS schema`
  assert.equal(identity.name, process.env.COMMERCIAL_AGENT_TEST_DATABASE)
  assert.equal(identity.schema, "public")
  await tx.organization.findFirstOrThrow({ where: {
    id: organizationId, slug: { in: ["commercial-agent-browser-fixture", "commercial-agent-finance-browser-fixture"] },
  } })
  const source = { ...input, referenceNumber: "PILOT-OPENING", unitCost: 20 }
  const opening = await postOpeningStock(source, tx)
  assert(!opening.replayed && opening.eventId && opening.postingBatchId)
  assert.equal(opening.movementTransactionIds.length, 1)
  assert(opening.totalCost.eq(quantity * source.unitCost))
  const retry = await postOpeningStock(source, tx)
  assert(retry.replayed && retry.totalCost.eq(0))
  assert.equal(retry.eventId, opening.eventId)
  assert.equal(retry.postingBatchId, opening.postingBatchId)
  assert.deepEqual(retry.movementTransactionIds, [])
  await tx.inventoryLevel.findFirstOrThrow({ where: {
    itemId, locationId, quantityOnHand: quantity, quantityAvailable: quantity,
    averageCost: source.unitCost, totalValue: opening.totalCost,
  } })
  await tx.inventoryTransaction.findFirstOrThrow({ where: {
    id: opening.movementTransactionIds[0], organizationId, itemId, locationId, createdById: source.createdById,
    type: "INITIAL_STOCK", quantity, unitCost: source.unitCost, totalCost: opening.totalCost, balanceAfter: quantity,
    batchNumber: source.batchNumber ?? null, expiryDate: source.expiryDate ?? null, effectiveAt: source.occurredAt,
    timeProvenance: "EXPLICIT_SOURCE_TIME",
  } })
  const batch = await tx.ledgerPostingBatch.findFirstOrThrow({ where: {
    id: opening.postingBatchId, organizationId, sourceType: "OPENING_BALANCE", status: "FAILED",
  } })
  assert.equal(batch.metadata.blockerCode, "OPENING_STOCK_LEDGER_REVIEW")
}

async function main() {
  target()
  const cashierPassword = process.env.COMMERCIAL_AGENT_BROWSER_CASHIER_PASSWORD
  const reviewerPassword = process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD
  const passwords = [cashierPassword, reviewerPassword, process.env.COMMERCIAL_AGENT_BROWSER_CONTROLLER_PASSWORD]
  if (new Set(passwords).size !== 3 || passwords.some(value => !value || value.length < 12 || value.length > 128)) {
    throw new Error("Set three distinct synthetic browser passwords, each 12 to 128 characters")
  }
  const argon2 = require("argon2")
  const options = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 }
  const [cashierHash, reviewerHash, controllerHash] = await Promise.all(passwords.map(value => argon2.hash(value, options)))
  const db = loadFixtureDatabase()
  try {
    const fixture = await db.$transaction(async tx => {
      const existingFixture = await tx.organization.findUnique({ where: { slug: "commercial-agent-browser-fixture" } })
      if (existingFixture) throw new Error("Refusing to seed an existing fixture. Use a fresh disposable database.")
      const org = await tx.organization.create({ data: {
        name: "Synthetic Agent Sales Pilot", slug: "commercial-agent-browser-fixture", currency: "XAF",
        countryCode: "CM", timezone: "UTC", requestedModules: ["commercial_agents", "inventory", "sales", "pos", "accounting", "finance"],
        onboardingCompletedAt: new Date(),
      } })
      const actor = async ({ code, name, passwordHash, permissions }) => {
        const email = "commercial-agent-" + code + "@example.invalid"
        const role = await tx.role.create({ data: {
          organizationId: org.id, code: { reviewer: "ADMIN", cashier: "CASHIER", controller: "LOCATION_MANAGER" }[code], nameEn: name, permissions,
        } })
        const user = await tx.user.create({ data: {
          organizationId: org.id, email, name, password: passwordHash, emailVerified: true, isVerified: true,
          roles: { connect: { id: role.id } }, mfaBackupCodes: [],
        } })
        await tx.account.create({ data: {
          accountId: user.id, userId: user.id, providerId: "credential", password: passwordHash,
        } })
        return { id: user.id, email }
      }
      const cashier = await actor({ code: "cashier", name: "Synthetic Warehouse Cashier", passwordHash: cashierHash, permissions: [
        "COMMERCIAL_AGENTS_READ", "COMMERCIAL_AGENTS_CREATE", "AGENT_TRANSACTIONS_CREATE", "AGENT_SETTLEMENTS_CREATE", "pos.use",
      ] })
      const reviewPermissions = [
        "COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_RECONCILE", "inventory.transfer.approve",
        "accounting.journal.read", "accounting.journal.post", "accounting.journal.reverse",
      ]
      const reviewer = await actor({ code: "reviewer", name: "Synthetic Independent Reviewer", passwordHash: reviewerHash,
        permissions: process.env.AGENT_TEST_MEDIA === "1" ? [...reviewPermissions, "DASHBOARD_READ"] : reviewPermissions })
      const controller = await actor({ code: "controller", name: "Synthetic Reversal Controller", passwordHash: controllerHash, permissions: reviewPermissions })
      const source = await tx.location.create({ data: {
        organizationId: org.id, name: "Pilot Factory Warehouse", code: "PILOT-FACTORY", type: "MANUFACTURING", managerId: controller.id,
      } })
      const salesPoint = await tx.location.create({ data: {
        organizationId: org.id, name: "Pilot Sales Point", code: "PILOT-SALES", type: "STORE", isDefault: true, managerId: controller.id,
      } })
      const item = await tx.item.create({ data: {
        organizationId: org.id, nameEn: "Pilot Finished Goods", nameFr: "Produits finis pilote", slug: "pilot-finished-goods",
        sku: "PILOT-001", imageUrls: [], trackInventory: true, trackBatches: true, trackExpiry: true, sellingPrice: 500, costPrice: 20,
      } })
      const year = new Date().getUTCFullYear()
      const startDate = new Date(Date.UTC(year, 0, 1))
      const endDate = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999))
      const fiscal = await tx.fiscalYear.create({ data: { organizationId: org.id, name: "Synthetic pilot fiscal year", startDate, endDate } })
      await tx.accountingPeriod.create({ data: {
        organizationId: org.id, fiscalYearId: fiscal.id, periodNumber: 1, name: "Synthetic pilot open period", startDate, endDate,
      } })
      const organizationId = org.id
      await tx.organizationAccountingSettings.create({ data: {
        organizationId, accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2, roundingMode: "HALF_UP",
      } })
      await seedOpening(tx, {
        organizationId, itemId: item.id, locationId: source.id, createdById: cashier.id, quantity: 120,
        occurredAt: new Date(), batchNumber: "BL-071", expiryDate: new Date(Date.UTC(year + 2, 2, 14)),
      })
      await tx.chartOfAccount.createMany({ data: [
        { organizationId, code: "AGENT-STOCK", nameEn: "Stock", mappingKey: "INVENTORY", type: "ASSET", normalBalance: "DEBIT", currency: "XAF" },
        { organizationId, code: "AGENT-LOSS", nameEn: "Loss", mappingKey: "INVENTORY_VARIANCE", type: "EXPENSE", normalBalance: "DEBIT", currency: "XAF" },
      ] })
      await tx.journal.create({ data: { organizationId, code: "INV", nameEn: "Inventory", type: "INVENTORY", isDefault: true } })
      await tx.journal.create({ data: { organizationId, code: "ADJ", nameEn: "Adjustments", type: "ADJUSTMENT", isDefault: true } })
      await tx.postingRule.create({ data: {
        organizationId, code: "AGENT-LOSS", nameEn: "Inventory loss", sourceType: "STOCK_ADJUSTMENT",
        postingPurpose: "INVENTORY_ADJUSTMENT", priority: 10, lines: { create: [
          { organizationId, lineNumber: 1, side: "DEBIT", mappingKey: "INVENTORY_VARIANCE", amountSource: "SOURCE_AMOUNT", condition: { adjustmentDirection: "DECREASE" } },
          { organizationId, lineNumber: 2, side: "CREDIT", mappingKey: "INVENTORY", amountSource: "SOURCE_AMOUNT", condition: { adjustmentDirection: "DECREASE" } },
        ] },
      } })
      const terminal = await tx.pOSStation.create({ data: {
        organizationId: org.id, locationId: salesPoint.id, terminalNumber: "PILOT-TILL", name: "Pilot Till",
      } })
      const shift = await tx.pOSSession.create({ data: {
        organizationId: org.id, terminalId: terminal.id, locationId: salesPoint.id, userId: cashier.id,
        sessionNumber: "PILOT-SHIFT", status: "ACTIVE", openingBalance: 100, expectedBalance: 100,
      } })
      await tx.pOSStation.update({ where: { id: terminal.id }, data: { currentSessionId: shift.id } })
      const drawer = await tx.cashDrawer.create({ data: {
        terminalId: terminal.id, locationId: salesPoint.id, drawerNumber: "PILOT-DRAWER", name: "Pilot Cash Drawer",
        currentBalance: 100, expectedBalance: 100, isOpen: true,
      } })
      await tx.cashDrawerTransaction.create({ data: {
        cashDrawerId: drawer.id, sessionId: shift.id, userId: cashier.id, type: "OPENING_BALANCE",
        amount: 100, balanceBefore: 0, balanceAfter: 100,
      } })
      return { organizationId: org.id, cashier, reviewer, controller, sourceLocationId: source.id, salesLocationId: salesPoint.id, itemId: item.id, posSessionId: shift.id }
    }, { timeout: 30000 })
    process.stdout.write(JSON.stringify(fixture) + "\n")
  } finally {
    await db.$disconnect()
  }
}
module.exports = { target, loadFixtureDatabase, seedOpening }
if (require.main === module) main().catch(error => {
  const failure = error instanceof Error && !error.code && error.message.startsWith("Set three distinct")
    ? error.message
    : error instanceof Error && !error.code && /^(Invalid disposable|Refusing to seed)/.test(error.message)
      ? error.message
      : "Synthetic fixture creation failed (" + (error?.code ?? error?.name ?? "unknown") + ")"
  process.stderr.write(failure + "\n")
  process.exitCode = 1
})
