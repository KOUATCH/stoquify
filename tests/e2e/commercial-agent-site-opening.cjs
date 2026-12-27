// Synthetic only. Use the reviewed cutover so the stock and its opening journal share one source.
const { strict: assert } = require("node:assert")
const { randomUUID } = require("node:crypto")
const { target } = require("./commercial-agent-fixture.cjs")

async function openingActor(db, organizationId, role, grants) {
  const permissions = ["accounting.close.read", ...grants]
  const now = new Date()
  const actor = await db.user.create({
    data: {
      organizationId, name: "Synthetic opening " + role, email: randomUUID() + "@example.invalid", emailVerified: true,
      roles: { create: { organizationId, code: "OPENING_" + role, nameEn: role, permissions } },
      sessions: { create: {
        token: randomUUID(), expiresAt: new Date(now.getTime() + 3600000), assuranceVerifiedAt: now,
        assuranceMethod: "password", assuranceOrganizationId: organizationId, assuranceLevel: 1,
      } },
    },
    select: { id: true, sessions: { select: { id: true, token: true } } },
  })
  return { homeOrganizationId: organizationId, actorId: actor.id, actorPermissions: permissions,
    session: actor.sessions[0], lastAuthAt: now }
}

async function openSiteStock(db, f, at) {
  const url = new URL(target())
  const name = process.env.COMMERCIAL_AGENT_TEST_DATABASE
  assert(url.host === "127.0.0.1:55485" && /^stoquify_commercial_agent_test_f00[89][0-9a-f]{4}$/.test(name))
  assert(db === require("../../prisma/db").db)
  const [identity] = await db.$queryRaw`SELECT current_database() AS name, current_schema() AS schema,
    host(inet_server_addr()) AS host, inet_server_port() AS port`
  assert(identity.name === name && identity.schema === "public" && identity.host === url.hostname && identity.port === 55485)
  const { organizationId } = f
  await db.organization.findFirstOrThrow({ where: { id: organizationId, slug: "commercial-agent-finance-browser-fixture",
    countryCode: "CM", currency: "XAF", timezone: "Africa/Douala" } })
  assert(f.item.sku === "PILOT-01" && f.source.code === "FAC")
  // The opening-position-v1 contract fixes the cutover at local midnight on 1 October.
  assert(at >= new Date("2026-09-30T23:00:00Z"), "Site trial must follow the approved opening")
  const { stageOpeningPosition, getOpeningPositionWorkspace, reviewOpeningPosition } = require("../../services/onboarding/opening-position.service")
  const { approveOpeningCutover, applyOpeningCutover } = require("../../services/onboarding/opening-cutover.service")
  await db.journal.create({ data: { organizationId, code: "AN", nameEn: "Opening", type: "OPENING" } })
  const equity = await db.chartOfAccount.create({ data: { organizationId, code: "101", nameEn: "Opening equity",
    type: "EQUITY", normalBalance: "CREDIT", currency: "XAF" } })
  const preparer = await openingActor(db, organizationId, "PREPARER", ["accounting.close.finding.comment"])
  const reviewer = await openingActor(db, organizationId, "REVIEWER", ["accounting.close.accountant.review"])
  const operator = await openingActor(db, organizationId, "OPERATOR", ["accounting.journal.post",
    "accounting.close.accountant.review", "inventory.stock.adjust", "inventory.adjust.approve", "purchasing.ap.invoice.post", "customers.update"])

  const source = {
    version: "opening-position-v1", country: "CM", currency: "XAF", cutoverDate: "2026-10-01", timezone: "Africa/Douala",
    evidenceReference: "synthetic-site-opening-stock-card",
    stock: [{ sourceId: "stock-1", item: "PILOT-01", location: "FAC", unit: "EA", account: "STOCK",
      quantity: "200.000", unitCost: "20.00", value: "4000.00" }],
    openItems: [],
    ledger: [
      { sourceId: "ledger-stock", account: "STOCK", domain: "STOCK", side: "DEBIT", amount: "4000.00", currency: "XAF", covers: ["stock-1"] },
      { sourceId: "ledger-equity", account: "EQUITY", domain: "EQUITY", side: "CREDIT", amount: "4000.00", currency: "XAF", covers: [] },
    ],
  }
  const controls = {
    version: "opening-controls-v1", evidenceReference: "synthetic-site-independent-count",
    country: "CM", currency: "XAF", cutoverDate: "2026-10-01",
    stock: "4000.00", ar: "0.00", ap: "0.00", debit: "4000.00", credit: "4000.00",
    quantities: [{ unit: "EA", quantity: "200.000" }],
  }
  const mappings = {
    accounts: [{ source: "STOCK", targetId: f.accounts.inventoryAssetAccountId }, { source: "EQUITY", targetId: equity.id }],
    items: [{ source: "PILOT-01", targetId: f.item.id }], locations: [{ source: "FAC", targetId: f.source.id }],
    customers: [], suppliers: [],
  }
  const scope = { clientOrganizationId: organizationId }
  const receipt = await stageOpeningPosition(preparer, { ...scope, sourceFilename: "source.json", sourceContent: JSON.stringify(source),
    controlsFilename: "controls.json", controlsContent: JSON.stringify(controls), mappings, expectedRevision: 0, idempotencyKey: "site-opening-stage" })
  const { current } = await getOpeningPositionWorkspace(reviewer, scope)
  assert.equal(current.id, receipt.id)
  assert.deepEqual(current.preview.issues, [])
  const revision = { ...scope, revisionId: receipt.id, expectedDigest: current.preview.digest }
  await reviewOpeningPosition(reviewer, { ...revision, decision: "REVIEWED",
    conclusion: "Synthetic independent stock count and ledger agree.", idempotencyKey: "site-opening-review" })
  const approval = await approveOpeningCutover(operator, { ...revision,
    conclusion: "Synthetic client approval of reviewed stock opening.", idempotencyKey: "site-opening-approve" })
  const input = { ...scope, executionId: approval.id, confirmFinancialApply: true, idempotencyKey: "site-opening-apply" }
  const result = await applyOpeningCutover(operator, input)
  assert(result.status === "ACTIVE" && !result.replayed && result.reconciliation.reconciled)
  assert.equal(result.reconciliation.debit, "4000.00")
  assert.equal(result.reconciliation.credit, "4000.00")
  const retry = await applyOpeningCutover(operator, input)
  assert(retry.replayed && retry.id === result.id)
  assert.deepEqual(retry.reconciliation, result.reconciliation)
  const movements = await db.inventoryTransaction.findMany({ where: { organizationId, type: "INITIAL_STOCK" },
    select: { id: true, itemId: true, locationId: true, referenceId: true, quantity: true, unitCost: true, totalCost: true } })
  assert.equal(movements.length, 1)
  const [movement] = movements
  assert(movement.itemId === f.item.id && movement.locationId === f.source.id && movement.referenceId === approval.id + ":stock-1")
  assert(movement.quantity.eq(200) && movement.unitCost.eq(20) && movement.totalCost.eq(4000))
  const journal = await db.journalEntry.findFirstOrThrow({ where: {
    organizationId, id: result.reconciliation.journalEntryId, sourceType: "OPENING_BALANCE", sourceId: approval.id,
    status: "POSTED", postingBatch: { status: "POSTED" },
  }, select: { id: true, postingBatchId: true } })
  return { executionId: result.id, postingBatchId: journal.postingBatchId, journalEntryId: journal.id,
    movementId: movement.id, quantity: movement.quantity.toFixed(3), value: movement.totalCost.toFixed(2) }
}

module.exports = { openSiteStock }
