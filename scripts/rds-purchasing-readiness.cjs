const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const { loadDatabaseUrl } = require('./prisma-local-fresh-bootstrap.js')

const database = 'stoquify_replay_next_20260830'
const organizationId = 'rds_org_001'
const workspaceName = 'Wilkinson - Feeney 001'

async function main() {
  const args = process.argv.slice(2)
  assert.ok(!args.length || (args.length === 1 && ['--prepare-local', '--lock-accounting', '--prepare-compliance'].includes(args[0])),
    'Usage: node scripts/rds-purchasing-readiness.cjs [--prepare-local | --lock-accounting | --prepare-compliance]')
  const [mode] = args
  const prepareLocal = mode === '--prepare-local'
  const lockAccounting = prepareLocal || mode === '--lock-accounting'
  const prepareCompliance = prepareLocal || mode === '--prepare-compliance'
  assert.ok(!['NODE_ENV', 'AQSTOQFLOW_ENV', 'VERCEL_ENV'].some((key) => process.env[key]?.toLowerCase() === 'production'))
  const target = new URL(loadDatabaseUrl())
  assert.ok(['postgres:', 'postgresql:'].includes(target.protocol))
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
  assert.equal(target.pathname, `/${database}`, 'Expected the local replay workspace')
  process.env.DATABASE_URL = target.toString()
  process.env.DIRECT_URL = target.toString()
  process.env.NODE_ENV = 'test'

  require('ts-node').register({ transpileOnly: true, compilerOptions: { module: 'CommonJS', moduleResolution: 'node' } })
  require('tsconfig-paths/register')
  require('./register-server-only-shim.js')
  const { db } = require('../prisma/db')
  const { observeModulePreparationInTx } = require('../services/modules/module-lifecycle-readiness.service')
  const { getPayrollSetupReadiness } = require('../services/payroll/payroll-setup-readiness.service')
  const { CAMEROON_DGI_SANDBOX_ADAPTER_CODE } = require('../services/regulatory/country-packs/cameroon.constants')

  try {
    const readReport = () => db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const [identity] = await tx.$queryRaw`SELECT current_database() AS name`
      assert.equal(identity.name, database)
      const workspace = await tx.organization.findFirstOrThrow({
        where: { id: organizationId, isActive: true, deletedAt: null },
        select: { name: true, onboardingSource: true },
      })
      assert.equal(workspace.name, workspaceName)
      assert.equal(workspace.onboardingSource, 'comprehensive-seed-register-workflow')
      const configuration = await tx.tenantModuleConfiguration.findUniqueOrThrow({ where: { organizationId } })
      const operation = await tx.tenantModuleLifecycleOperation.findFirstOrThrow({
        where: { organizationId, desiredRevision: configuration.revision },
        select: { id: true, state: true, actorId: true, desiredModules: true, stopNewWorkModules: true, setupInputs: true },
      })
      assert.ok(operation.desiredModules.includes('purchasing'), 'Current reviewed request does not include Purchasing')
      const actor = await tx.user.findFirstOrThrow({
        where: { id: operation.actorId, organizationId, isActive: true },
        select: { id: true, roles: { where: { organizationId }, select: { permissions: true } } },
      })
      const actorScope = {
        organizationId,
        actorId: actor.id,
        actorPermissions: actor.roles.flatMap(({ permissions }) => permissions),
      }
      const inputs = {
        ...actorScope,
        modules: operation.desiredModules,
        stoppedModules: operation.stopNewWorkModules,
        setupInputs: operation.setupInputs,
      }
      const now = new Date()
      const checks = await observeModulePreparationInTx(tx, inputs, now)
      const periods = await tx.payrollPeriod.findMany({
        where: { organizationId, status: { not: 'CLOSED' } },
        select: { id: true, countryCode: true, periodStart: true, periodEnd: true, payDate: true },
        orderBy: [{ periodEnd: 'desc' }, { id: 'asc' }],
      })
      const payrollPeriods = []
      for (const { id, ...period } of periods) {
        const readiness = await getPayrollSetupReadiness({ ...actorScope, ...period, maxRows: 1000 }, tx)
        payrollPeriods.push({
          id,
          payDate: period.payDate.toISOString().slice(0, 10),
          status: readiness.status,
          blockers: [...new Set(readiness.blockers.map(({ code }) => code))],
          missingAccountMappings: [...new Set(readiness.blockers.flatMap(({ evidence }) =>
            typeof evidence?.mappingKey === 'string' ? [evidence.mappingKey] : []
          ))],
        })
      }
      const adapters = await tx.complianceAdapterConfig.findMany({
        where: { organizationId, countryCode: 'CM', environment: 'SANDBOX', adapterKey: CAMEROON_DGI_SANDBOX_ADAPTER_CODE },
        select: { id: true },
        orderBy: { id: 'asc' },
      })
      const complianceAdapters = []
      for (const adapter of adapters) {
        const [observation] = await observeModulePreparationInTx(tx, {
          ...inputs,
          modules: ['compliance'],
          setupInputs: { complianceAdapterId: adapter.id },
        }, now)
        complianceAdapters.push({ id: adapter.id, status: observation.status, code: observation.code })
      }
      const readyToReview = checks.every(({ moduleSlug, status }) => {
        if (moduleSlug === 'payroll') return payrollPeriods.some((period) => period.status === 'READY')
        if (moduleSlug === 'compliance') return complianceAdapters.some((adapter) => adapter.status === 'SUCCEEDED')
        return status === 'SUCCEEDED'
      })
      return {
        workspace: workspaceName,
        purchasingActive: configuration.activeModules.includes('purchasing'),
        activation: { id: operation.id, state: operation.state },
        readyToReview,
        checks: checks.map(({ moduleSlug, status, code, evidence }) => ({
          module: moduleSlug, status, code,
          ...(moduleSlug === 'accounting' && { issues: evidence.issues }),
          ...(moduleSlug === 'payment_reconciliation' && { providers: evidence.providerCount, readyProviders: evidence.readyProviderCount }),
        })),
        payrollPeriods,
        complianceAdapters,
      }
    }, { isolationLevel: 'RepeatableRead', timeout: 90_000 })
    let report = await readReport()
    let operator
    const preparation = {}
    if (prepareLocal) {
      for (const [stage, script, flag] of [
        ['accounting', 'prepare-rds-purchasing-accounting.cjs', '--apply'],
        ['provider', 'prepare-rds-local-provider-setup.cjs', '--apply-local-provider-fixture'],
        ['payrollLedger', 'prepare-rds-purchasing-payroll-ledger.cjs', '--apply'],
      ]) {
        const result = spawnSync(process.execPath, [path.join(__dirname, script), flag], { encoding: 'utf8', windowsHide: true })
        assert.equal(result.status, 0, `Local ${stage} preparation failed. Run ${script} separately to inspect the blocker.`)
        preparation[stage] = JSON.parse(result.stdout)
      }
      report = await readReport()
    }
    if (lockAccounting) {
      const accounting = report.checks.find(({ module }) => module === 'accounting')
      assert.ok(accounting, 'The reviewed request does not require Accounting')
      assert.deepEqual(accounting.issues, [], 'Resolve the Accounting readiness issues before locking setup')
      if (accounting.status !== 'SUCCEEDED') {
        const { createRdsPurchasingOperatorSession } = require('./prepare-rds-compliance-sandbox')
        const { markAccountingSetupReady } = require('../services/accounting/accounting-settings.service')
        operator = await createRdsPurchasingOperatorSession()
        assert.equal(operator.organizationId, organizationId)
        await markAccountingSetupReady(organizationId, operator.actorId, {
          actorPermissions: operator.actorPermissions,
          lastAuthAt: operator.lastAuthAt,
        })
        report = await readReport()
        assert.equal(report.checks.find(({ module }) => module === 'accounting')?.status, 'SUCCEEDED')
      }
    }
    if (prepareCompliance) {
      const { createRdsPurchasingOperatorSession, prepareRdsComplianceSandbox } = require('./prepare-rds-compliance-sandbox')
      operator ??= await createRdsPurchasingOperatorSession()
      assert.equal(operator.organizationId, organizationId)
      preparation.compliance = await prepareRdsComplianceSandbox(operator, true)
      report = await readReport()
    }
    if (Object.keys(preparation).length) report.preparation = preparation
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  console.error(error instanceof assert.AssertionError ? error.message : `Purchasing readiness check failed (${error.code ?? error.name ?? 'unknown error'}).`)
  process.exitCode = 1
})
