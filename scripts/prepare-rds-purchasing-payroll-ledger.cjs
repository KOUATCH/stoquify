"use strict"

const assert = require("node:assert/strict")
const { loadDatabaseUrl } = require("./prisma-local-fresh-bootstrap.js")
const { assertDisposableDatabaseIdentity, assertDisposableDatabaseTarget } = require("./disposable-fixture-guard.js")

const database = "stoquify_replay_next_20260830"
const organizationId = "rds_org_001"

// Account codes and classifications follow the repository's disposable business dataset.
const mappings = [
  { code: "661100", mappingKey: "PAYROLL_GROSS_EXPENSE", type: "EXPENSE", normalBalance: "DEBIT", nameEn: "Local demo gross wages", nameFr: "Salaires bruts de démonstration" },
  { code: "664100", mappingKey: "PAYROLL_EMPLOYER_CHARGE_EXPENSE", type: "EXPENSE", normalBalance: "DEBIT", nameEn: "Local demo employer charges", nameFr: "Charges patronales de démonstration" },
  { code: "422200", mappingKey: "EMPLOYEE_PAYABLES", type: "LIABILITY", normalBalance: "CREDIT", nameEn: "Local demo employee payables", nameFr: "Dettes envers le personnel de démonstration" },
  { code: "421100", mappingKey: "EMPLOYEE_RECEIVABLES", type: "ASSET", normalBalance: "DEBIT", nameEn: "Local demo employee receivables", nameFr: "Créances sur le personnel de démonstration" },
  { code: "447100", mappingKey: "PAYROLL_WITHHOLDING_PAYABLE", type: "LIABILITY", normalBalance: "CREDIT", nameEn: "Local demo payroll deductions payable", nameFr: "Retenues salariales de démonstration" },
  { code: "431100", mappingKey: "SOCIAL_CONTRIBUTIONS_PAYABLE", type: "LIABILITY", normalBalance: "CREDIT", nameEn: "Local demo social contributions payable", nameFr: "Cotisations sociales à payer de démonstration" },
]

const journalCode = "PAY"

function lineShape(line) {
  const { lineNumber, side, mappingKey, amountSource, condition } = line
  return { lineNumber, side, mappingKey, amountSource, condition: condition ?? null }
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
  const { DEFAULT_PAYROLL_POSTING_RULES } = require("../services/accounting/default-posting-rules.ts")
  const { validatePostingRuleLines } = require("../services/accounting/posting-rules.service.ts")
  const { REQUIRED_PAYROLL_ACCOUNT_MAPPING_KEYS } = require("../services/payroll/payroll-setup-readiness.service.ts")
  const mappingKeys = mappings.map(({ mappingKey }) => mappingKey)
  assert.deepEqual([...mappingKeys].sort(), [...REQUIRED_PAYROLL_ACCOUNT_MAPPING_KEYS].sort(), "Canonical payroll account mappings changed")
  const ruleCodes = DEFAULT_PAYROLL_POSTING_RULES.map(({ code }) => code)
  const railKeys = [...new Set(DEFAULT_PAYROLL_POSTING_RULES.flatMap(rule => rule.lines.map(line => line.mappingKey)))].filter(key => !mappingKeys.includes(key))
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

      const existingRules = await tx.postingRule.findMany({ where: { organizationId, code: { in: ruleCodes } }, include: { lines: { orderBy: { lineNumber: "asc" } } } })
      assert.equal(existingRules.length, ruleCodes.length, "The fixture must have all canonical payroll posting rules")
      for (const template of DEFAULT_PAYROLL_POSTING_RULES) {
        const rule = existingRules.find(({ code }) => code === template.code)
        assert.ok(rule && rule.isActive && !rule.effectiveFrom && !rule.effectiveTo && rule.sourceType === template.sourceType && rule.postingPurpose === template.postingPurpose, `Existing payroll posting rule ${template.code} needs review`)
        assert.ok(rule.lines.every(line => !line.accountId && line.organizationId === organizationId), `Existing payroll posting rule ${template.code} uses a direct or unscoped account`)
        assert.deepEqual(rule.lines.map(lineShape), template.lines.map(lineShape), `Existing payroll posting rule ${template.code} differs from the canonical lines`)
      }

      const chart = await tx.chartOfAccount.findMany({ where: { organizationId, OR: [{ mappingKey: { in: [...mappingKeys, ...railKeys] } }, { code: { in: mappings.map(({ code }) => code) } }] }, include: { _count: { select: { children: true } } } })
      for (const key of railKeys) {
        const account = chart.find(({ mappingKey }) => mappingKey === key)
        assert.ok(account && account.isActive && !account.deletedAt && !account._count.children, `Existing payroll rail ${key} is not postable`)
      }

      const newAccounts = []
      for (const definition of mappings) {
        const account = chart.find(({ mappingKey }) => mappingKey === definition.mappingKey)
        if (account) {
          assert.ok(account.isActive && !account.deletedAt && !account._count.children && account.type === definition.type && account.normalBalance === definition.normalBalance, `Existing payroll mapping ${definition.mappingKey} needs review`)
        } else {
          assert.ok(!chart.some(({ code }) => code === definition.code), `The fixture account code ${definition.code} is in use`)
          newAccounts.push({ ...definition, id: `${organizationId}_purchasing_payroll_account_${definition.code}`, organizationId, syscohadaClass: definition.code[0], syscohadaReference: "SYNTHETIC-LOCAL-DEMO", currency: "XAF", isActive: true, allowManualPost: false })
        }
      }

      const journals = await tx.journal.findMany({ where: { organizationId, OR: [{ type: "PAYROLL" }, { code: journalCode }] } })
      const defaults = journals.filter(journal => journal.type === "PAYROLL" && journal.isActive && journal.isDefault)
      assert.ok(defaults.length <= 1, "Multiple active default payroll journals need review")
      const addJournal = defaults.length === 0
      if (addJournal) assert.ok(!journals.some(({ code }) => code === journalCode), `The fixture journal code ${journalCode} is in use`)

      if (apply && (newAccounts.length || addJournal)) {
        for (const data of newAccounts) await tx.chartOfAccount.create({ data })
        if (addJournal) await tx.journal.create({ data: { id: `${organizationId}_purchasing_payroll_journal`, organizationId, code: journalCode, type: "PAYROLL", nameEn: "Local demo payroll", nameFr: "Paie de démonstration", isDefault: true, isActive: true, allowManualEntries: false } })
        for (const rule of existingRules) await validatePostingRuleLines(organizationId, rule.lines, tx)
        await tx.ledgerAuditEvent.create({ data: {
          organizationId, action: "LOCAL_TEST_PAYROLL_LEDGER_PREPARED", resourceType: "OrganizationAccountingSettings", resourceId: organizationId,
          message: "Synthetic local payroll ledger prerequisites prepared by the local operator",
          metadata: { synthetic: true, productionEvidence: false, addedMappings: newAccounts.map(({ mappingKey }) => mappingKey), addedJournal: addJournal ? journalCode : null, verifiedExistingPostingRules: ruleCodes },
        } })
      }

      return { database, organizationId, mode, synthetic: true, accounts: newAccounts.map(({ code, mappingKey }) => ({ code, mappingKey })), journal: addJournal ? journalCode : null, existingRules: ruleCodes, existingRailMappings: railKeys }
    }, { isolationLevel: "Serializable", timeout: 30000 })
    console.log(JSON.stringify(result))
  } finally { await db.$disconnect() }
}

main().catch(error => {
  console.error(error.code === "ERR_ASSERTION" ? error.message : error.code || error.message)
  process.exitCode = 1
})
