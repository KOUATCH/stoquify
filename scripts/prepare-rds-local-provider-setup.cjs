// Prepares one offline fixture for the real provider setup proposal and approval.
// Default execution inspects the exact local target in a read-only transaction.
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const { Client } = require("pg")
const { loadDatabaseUrl } = require("./prisma-local-fresh-bootstrap.js")

const database = "stoquify_replay_next_20260830"
const organizationId = "rds_org_001"
const providerCode = "RDS_LOCAL_RECON_FIXTURE"
const fixtureId = `${organizationId}_local_recon_fixture`
const bankId = "rds_org_001_chart_account_002"
const suspenseId = `${fixtureId}_suspense`
const railId = `${fixtureId}_rail`
const providerId = `${fixtureId}_provider`
const settlementId = `${fixtureId}_settlement`
const auditId = `${fixtureId}_prepared`
const requesterId = "rds_org_001_user_002"
const reviewerId = "rds_org_001_user_001"
const effectiveFrom = "2026-11-26"
const maskedReference = "****0001"
const metadata = {
  synthetic: true,
  fixture: providerCode,
  purpose: "Local module readiness exercise using an offline reconciliation provider",
  productionEvidence: false,
}
const evidence = {
  ...metadata, organizationId, providerId, providerCode, railId, railType: "BANK_TRANSFER", currency: "XAF",
  settlementId, settlementLedgerId: bankId, suspenseLedgerId: suspenseId, maskedReference, effectiveFrom,
  requesterId, reviewerId, reference: "Non-routable synthetic settlement account 0001",
}
const sha256 = value => createHash("sha256").update(value).digest("hex")
const evidenceHash = sha256(JSON.stringify(evidence))
const externalAccountHash = sha256(`${fixtureId}:non-routable-offline-account`)

async function readOne(db, query, params, label) {
  const { rows } = await db.query(query, params)
  assert.ok(rows.length <= 1, `${label} conflicts with a separate record`)
  return rows[0]
}

async function inspect(db) {
  const bank = await readOne(db, `SELECT id, code, "mappingKey", type, "normalBalance", currency,
    NOT EXISTS(SELECT 1 FROM chart_of_accounts child WHERE child."parentId"=account.id) AS leaf
    FROM chart_of_accounts account WHERE "organizationId"=$1 AND id=$2 AND "isActive" AND "deletedAt" IS NULL`, [organizationId, bankId], "Bank mapping")
  assert.ok(bank && bank.code === "521" && bank.mappingKey === "BANK" && bank.type === "ASSET" && bank.normalBalance === "DEBIT" && bank.leaf && [null, "XAF"].includes(bank.currency), "Expected active postable Bank 521 mapping")

  const suspense = await readOne(db, `SELECT id, code, "mappingKey", type, "normalBalance", currency, "syscohadaClass", "isActive", "deletedAt",
    NOT EXISTS(SELECT 1 FROM chart_of_accounts child WHERE child."parentId"=account.id) AS leaf
    FROM chart_of_accounts account WHERE "organizationId"=$1 AND (id=$2 OR code='471900' OR "mappingKey"=$3)`, [organizationId, suspenseId, providerCode], "Suspense mapping")
  const rail = await readOne(db, `SELECT id, code, type, "currencyCode", "countryCode", "isActive", "adapterKey", metadata
    FROM payment_rails WHERE "organizationId"=$1 AND (id=$2 OR code=$3)`, [organizationId, railId, providerCode], "Payment rail")
  const provider = await readOne(db, `SELECT id, "paymentRailId", "providerCode", status, "currencyCode", "externalAccountHash", "settlementLedgerAccountId", "suspenseLedgerAccountId", "archivedAt", metadata
    FROM provider_accounts WHERE "organizationId"=$1 AND (id=$2 OR "providerCode"=$3)`, [organizationId, providerId, providerCode], "Provider account")
  const settlement = await readOne(db, `SELECT id, "providerAccountId", "ledgerAccountId", "approvalStatus", "requestedById", "approvedById", "approvedAt",
    to_char("effectiveFrom", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "effectiveFrom", "effectiveTo", "accountReferenceMasked", "accountReferenceHash", metadata
    FROM settlement_accounts WHERE "organizationId"=$1 AND (id=$2 OR "providerAccountId"=$3)`, [organizationId, settlementId, providerId], "Settlement account")
  const audit = await readOne(db, `SELECT "entityId", action, changes FROM audit_logs
    WHERE "organizationId"=$1 AND id=$2`, [organizationId, auditId], "Fixture audit")

  const retained = [suspense, rail, provider, settlement, audit].filter(Boolean).length
  if (!retained) return "absent"
  assert.equal(retained, 5, "Partial local provider fixture requires review")
  assert.ok(suspense.id === suspenseId && suspense.code === "471900" && suspense.mappingKey === providerCode && suspense.type === "ASSET" && suspense.normalBalance === "DEBIT" && suspense.currency === "XAF" && suspense.syscohadaClass === "4" && suspense.isActive && !suspense.deletedAt && suspense.leaf, "Retained suspense mapping changed")
  assert.ok(rail.id === railId && rail.code === providerCode && rail.type === "BANK_TRANSFER" && rail.currencyCode === "XAF" && rail.countryCode === "CM" && rail.isActive && !rail.adapterKey, "Retained offline rail changed")
  assert.ok(provider.id === providerId && provider.paymentRailId === railId && provider.providerCode === providerCode && provider.currencyCode === "XAF" && provider.externalAccountHash === externalAccountHash && !provider.archivedAt, "Retained provider changed")
  assert.ok(settlement.id === settlementId && settlement.providerAccountId === providerId && settlement.effectiveFrom === `${effectiveFrom}T00:00:00.000Z` && !settlement.effectiveTo && !settlement.accountReferenceHash, "Retained settlement changed")
  for (const row of [rail, provider, settlement]) assert.equal(row.metadata?.fixture, providerCode, "Retained fixture provenance changed")
  assert.equal(audit.action, "LOCAL_TEST_PROVIDER_FIXTURE_PREPARED", "Retained fixture audit changed")
  assert.equal(audit.entityId, providerId, "Retained fixture audit targets a different provider")
  assert.equal(audit.changes?.evidenceHash, evidenceHash, "Retained evidence hash changed")
  assert.deepEqual(audit.changes?.evidence, evidence, "Retained synthetic evidence changed")

  const proposal = settlement.metadata.providerSetupProposal
  if (settlement.requestedById) {
    assert.equal(settlement.requestedById, requesterId, "Unexpected provider setup maker")
    for (const [key, value] of Object.entries({ settlementLedgerId: bankId, suspenseLedgerId: suspenseId, maskedReference, evidenceHash, effectiveFrom })) {
      assert.equal(proposal?.[key], value, `Retained provider proposal changed: ${key}`)
    }
  } else {
    assert.ok(!proposal, "Unexpected proposal on an unrequested settlement")
  }
  if (provider.status === "DRAFT" && settlement.approvalStatus === "PENDING") {
    assert.ok(!provider.settlementLedgerAccountId && !provider.suspenseLedgerAccountId && !settlement.ledgerAccountId && !settlement.approvedById && !settlement.approvedAt && !settlement.accountReferenceMasked, "Draft unexpectedly contains approved configuration")
    return settlement.requestedById ? "proposed" : "prepared"
  }
  assert.ok(provider.status === "ACTIVE" && provider.settlementLedgerAccountId === bankId && provider.suspenseLedgerAccountId === suspenseId && settlement.ledgerAccountId === bankId && settlement.approvalStatus === "APPROVED" && settlement.requestedById === requesterId && settlement.approvedById === reviewerId && settlement.approvedAt && settlement.accountReferenceMasked === maskedReference, "Retained provider approval differs from fixture")
  return "approved"
}

async function prepare(db) {
  await db.query(`INSERT INTO chart_of_accounts (id,"organizationId",code,"nameEn","nameFr",type,"normalBalance","mappingKey","syscohadaClass","syscohadaReference",currency,"isActive","allowManualPost","updatedAt")
    VALUES ($1,$2,'471900','Synthetic bank suspense','Compte transitoire bancaire synthétique','ASSET','DEBIT',$3,'4','SYNTHETIC-TEST-471900','XAF',true,false,now())`, [suspenseId, organizationId, providerCode])
  const marker = JSON.stringify({ ...metadata, evidenceHash })
  await db.query(`INSERT INTO payment_rails (id,"organizationId",type,code,name,"countryCode","currencyCode","isActive",metadata,"updatedAt")
    VALUES ($1,$2,'BANK_TRANSFER',$3,'Synthetic offline bank rail','CM','XAF',true,$4::jsonb,now())`, [railId, organizationId, providerCode, marker])
  await db.query(`INSERT INTO provider_accounts (id,"organizationId","paymentRailId","providerCode","displayName",status,"countryCode","currencyCode","externalAccountHash",metadata,"updatedAt")
    VALUES ($1,$2,$3,$4,'Synthetic offline bank fixture','DRAFT','CM','XAF',$5,$6::jsonb,now())`, [providerId, organizationId, railId, providerCode, externalAccountHash, marker])
  await db.query(`INSERT INTO settlement_accounts (id,"organizationId","providerAccountId","approvalStatus","effectiveFrom",metadata,"updatedAt")
    VALUES ($1,$2,$3,'PENDING',$4::timestamp,$5::jsonb,now())`, [settlementId, organizationId, providerId, `${effectiveFrom}T00:00:00.000Z`, marker])
  await db.query(`INSERT INTO audit_logs (id,"organizationId","entityType","entityId",action,changes,"createdAt")
    VALUES ($1,$2,'ProviderAccount',$3,'LOCAL_TEST_PROVIDER_FIXTURE_PREPARED',$4::jsonb,now())`, [auditId, organizationId, providerId, JSON.stringify({
    evidence, evidenceHash, createdIds: [suspenseId, railId, providerId, settlementId], approvalRecorded: false,
  })])
}

async function main() {
  const args = process.argv.slice(2)
  const apply = args.length === 1 && args[0] === "--apply-local-provider-fixture"
  assert.ok(!args.length || apply, "Usage: node scripts/prepare-rds-local-provider-setup.cjs [--apply-local-provider-fixture]")
  assert.ok(!["NODE_ENV", "AQSTOQFLOW_ENV", "VERCEL_ENV"].some(key => process.env[key]?.toLowerCase() === "production"), "Production marker refused")
  const url = new URL(loadDatabaseUrl())
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && (url.port || "5432") === "5432" && url.pathname === `/${database}` && [null, "public"].includes(url.searchParams.get("schema")), "Wrong local database target")
  const db = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 })
  await db.connect()
  try {
    await db.query(apply ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    await db.query("SET LOCAL lock_timeout = '5s'")
    await db.query("SET LOCAL search_path = public")
    assert.equal((await db.query("SELECT current_database() AS name")).rows[0]?.name, database, "Connected database differs from reviewed target")
    const org = await readOne(db, `SELECT name, currency, "countryCode", "onboardingSource" FROM organizations
      WHERE id=$1 AND "isActive" AND "deletedAt" IS NULL${apply ? " FOR UPDATE" : ""}`, [organizationId], "Synthetic organization")
    assert.ok(org?.name === "Wilkinson - Feeney 001" && org.currency === "XAF" && org.countryCode === "CM" && org.onboardingSource === "comprehensive-seed-register-workflow", "Expected retained synthetic workspace provenance")
    let state = await inspect(db)
    const created = apply && state === "absent"
    if (created) {
      await prepare(db)
      state = await inspect(db)
      assert.equal(state, "prepared", "Fixture writes did not produce the reviewed initial state")
    }
    await db.query(apply ? "COMMIT" : "ROLLBACK")
    console.log(JSON.stringify({ database, organizationId, state, created, auditId, evidence, evidenceHash }))
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    await db.end()
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof assert.AssertionError ? error.message : error.code || error.message)
    process.exitCode = 1
  })
}

module.exports = { database, organizationId, evidence, evidenceHash }
