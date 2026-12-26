"use strict"

const assert = require("node:assert/strict")
const { loadDatabaseUrl } = require("./prisma-local-fresh-bootstrap.js")
const { assertDisposableDatabaseIdentity, assertDisposableDatabaseTarget } = require("./disposable-fixture-guard.js")

const database = "stoquify_replay_next_20260830"
const organizationId = "rds_org_001"
const operation = "rds-purchasing-accounting-local"

const accounts = {
  shortage: { code: "699100", nameEn: "Local demo cash shortage", nameFr: "Manquant de caisse de démonstration", type: "EXPENSE", normalBalance: "DEBIT", mappingKey: "CASH_SHORTAGE_EXPENSE" },
  overage: { code: "799100", nameEn: "Local demo cash overage", nameFr: "Excédent de caisse de démonstration", type: "REVENUE", normalBalance: "CREDIT", mappingKey: "CASH_OVERAGE_INCOME" },
  expense: { code: "699200", nameEn: "Local demo operating expense", nameFr: "Charge d’exploitation de démonstration", type: "EXPENSE", normalBalance: "DEBIT", mappingKey: "RDS_DEMO_OPERATING_EXPENSE" },
  accrued: { code: "499100", nameEn: "Local demo accrued expenses", nameFr: "Charges à payer de démonstration", type: "LIABILITY", normalBalance: "CREDIT", mappingKey: "EXPENSE_ACCRUAL" },
}

function accountPayload(account) {
  return {
    ...account,
    id: `${organizationId}_purchasing_account_${account.code}`,
    organizationId,
    syscohadaClass: account.code[0],
    syscohadaReference: "SYNTHETIC-LOCAL-DEMO",
    isActive: true,
    isControlAccount: false,
    deletedAt: null,
  }
}

function operationalRuleInputs() {
  const shortage = { drawerVarianceDirection: "SHORTAGE" }
  const overage = { drawerVarianceDirection: "OVERAGE" }
  const sourceLine = (side, account, condition) => ({ side, ...account, condition, amountSource: "SOURCE_AMOUNT" })
  return [
    {
      code: "CASH-DRAWER-VARIANCE", sourceType: "CASH_DRAWER_CLOSE", postingPurpose: "CASH_DRAWER_CLOSE",
      nameEn: "Cash drawer variance", nameFr: "Écart de caisse", priority: 10,
      lines: [
        sourceLine("DEBIT", { accountId: accountPayload(accounts.shortage).id }, shortage),
        sourceLine("CREDIT", { mappingKey: "CASH_ON_HAND" }, shortage),
        sourceLine("DEBIT", { mappingKey: "CASH_ON_HAND" }, overage),
        sourceLine("CREDIT", { accountId: accountPayload(accounts.overage).id }, overage),
      ],
    },
    {
      code: "UNPAID-EXPENSE-APPROVAL", sourceType: "EXPENSE", postingPurpose: "EXPENSE_APPROVAL",
      nameEn: "Unpaid expense approval", nameFr: "Approbation de charge impayée", priority: 10,
      lines: [
        sourceLine("DEBIT", { accountId: accountPayload(accounts.expense).id }),
        sourceLine("CREDIT", { accountId: accountPayload(accounts.accrued).id }),
      ],
    },
  ]
}

async function main() {
  const [mode] = process.argv.slice(2)
  assert.ok(process.argv.length === 3 && ["--dry-run", "--apply"].includes(mode), "Use --dry-run or --apply")
  const target = assertDisposableDatabaseTarget(loadDatabaseUrl(), [database])
  process.env.DATABASE_URL = target.url
  process.env.DIRECT_URL = target.url
  process.env.NODE_ENV = "test"
  require("./server-only-node-shim.js")
  require("ts-node").register({ transpileOnly: true, compilerOptions: { module: "CommonJS", moduleResolution: "node", incremental: false } })
  require("tsconfig-paths/register")

  const { db } = require("../prisma/db.ts")
  const { getAccountingSetupReadiness } = require("../services/accounting/accounting-settings.service.ts")
  const { DEFAULT_POSTING_RULES } = require("../services/accounting/default-posting-rules.ts")
  const { createPostingRule } = require("../services/accounting/posting-rules.service.ts")
  const defaultRules = DEFAULT_POSTING_RULES.filter(rule => ["AP-GOODS-RECEIPT", "INVENTORY-ADJUSTMENT"].includes(rule.code))
  assert.deepEqual(defaultRules.map(rule => rule.postingPurpose).sort(), ["GOODS_RECEIPT", "INVENTORY_ADJUSTMENT"], "The canonical mappings changed")
  const ruleInputs = [...defaultRules, ...operationalRuleInputs()]
  const apply = mode === "--apply"

  try {
    const result = await db.$transaction(async tx => {
      if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`
      await assertDisposableDatabaseIdentity(tx, database)
      if (apply) await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId} FOR UPDATE`

      const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true, onboardingSource: true, currency: true, isActive: true, deletedAt: true } })
      assert.equal(organization.name, "Wilkinson - Feeney 001")
      assert.equal(organization.onboardingSource, "comprehensive-seed-register-workflow")
      assert.equal(organization.currency, "XAF")
      assert.ok(organization.isActive && !organization.deletedAt, "The local fixture workspace is unavailable")
      const grant = await tx.tenantModuleGrant.findUnique({ where: { id: "rds_org_001_purchasing_local_audit_20261013" }, select: { organizationId: true, moduleSlug: true, status: true, readOnly: true, metadata: true } })
      assert.ok(grant && grant.organizationId === organizationId && grant.moduleSlug === "purchasing" && grant.status === "active" && !grant.readOnly && grant.metadata?.synthetic === true, "The existing local fixture grant must be active")

      const settings = await tx.organizationAccountingSettings.findUniqueOrThrow({ where: { organizationId }, select: { setupStatus: true, accountingEnabled: true, baseCurrency: true, countryPack: true } })
      assert.ok(settings.accountingEnabled && settings.baseCurrency === "XAF" && settings.countryPack === "SYSCOHADA_CM", "The accounting fixture differs from the reviewed setup")
      const now = new Date()
      const readiness = await getAccountingSetupReadiness(organizationId, tx, now)
      const missingRules = ruleInputs.filter(input => readiness.postingRules.some(rule => rule.postingPurpose === input.postingPurpose && !rule.rule))
      const expectedIssues = new Set(missingRules.map(rule => `Missing active balanced posting rule scaffold for ${rule.postingPurpose}`))
      assert.ok(readiness.issues.every(issue => expectedIssues.has(issue)), `Accounting readiness has other issues: ${readiness.issues.filter(issue => !expectedIssues.has(issue)).join(", ")}`)
      if (missingRules.length) assert.equal(settings.setupStatus, "IN_PROGRESS", "Posting rules can be prepared only during fixture setup")

      for (const { code, sourceType, postingPurpose } of missingRules) {
        const existing = await tx.postingRule.findFirst({ where: { organizationId, OR: [{ code }, { sourceType, postingPurpose, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] }] }, select: { code: true } })
        assert.ok(!existing, `An existing rule requires review for ${postingPurpose}`)
      }

      const neededIds = new Set(missingRules.flatMap(rule => rule.lines.map(line => line.accountId).filter(Boolean)))
      const newAccounts = []
      for (const definition of Object.values(accounts)) {
        const data = accountPayload(definition)
        if (!neededIds.has(data.id)) continue
        const matches = await tx.chartOfAccount.findMany({ where: { organizationId, OR: [{ id: data.id }, { code: data.code }, { mappingKey: data.mappingKey }] }, include: { _count: { select: { children: true } } } })
        if (matches.length === 0) newAccounts.push(data)
        else {
          assert.equal(matches.length, 1, `Ambiguous chart account ${data.code}`)
          const [existing] = matches
          assert.ok(existing._count.children === 0 && Object.entries(data).every(([key, value]) => existing[key] === value), `Chart account ${data.code} differs from the fixture`)
        }
      }

      if (apply && missingRules.length) {
        for (const data of newAccounts) await tx.chartOfAccount.create({ data })
        for (const rule of missingRules) await createPostingRule(organizationId, { ...rule, effectiveFrom: now }, null, tx)
        const after = await getAccountingSetupReadiness(organizationId, tx, now)
        assert.deepEqual(after.issues, [], "Canonical Accounting readiness must pass before committing the fixture additions")
        await tx.ledgerAuditEvent.create({ data: {
          organizationId, action: "LOCAL_TEST_ACCOUNTING_SETUP_PREPARED", resourceType: "OrganizationAccountingSettings", resourceId: organizationId,
          message: "Synthetic local Purchasing prerequisites prepared by the local operator",
          metadata: { synthetic: true, productionEvidence: false, operation, accountingSetupLocked: false, addedAccounts: newAccounts.map(account => account.code), addedRules: missingRules.map(rule => rule.code) },
        } })
      }

      return { database, organizationId, mode, synthetic: true, setupStatus: settings.setupStatus, accounts: newAccounts.map(({ code, mappingKey }) => ({ code, mappingKey })), rules: missingRules.map(rule => rule.code), readyToLock: apply || readiness.issues.length === 0 }
    }, { isolationLevel: "Serializable", timeout: 30000 })
    console.log(JSON.stringify(result))
  } finally { await db.$disconnect() }
}

main().catch(error => {
  console.error(error.code === "ERR_ASSERTION" ? error.message : error.code || error.message)
  process.exitCode = 1
})
