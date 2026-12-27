// Run only against a fresh restoration of the Phase 6 synthetic bakery dump.
// The incomplete shift and unresolved opening are deliberate negative controls.
const test = require("node:test")
const assert = require("node:assert/strict")
const { inTestSnapshot, readSite, issueCapacity } = require("../commercial-agent-site-readback.cjs")
const { validReconciliation } = require("./commercial-agent-site-reconciliation.fixture.cjs")
const prior = require("../../docs/operations/commercial-agent-phase6-local-packet.json")

test("Phase 6 restore provides five journals but cannot certify a site", {
  skip: process.env.RUN_COMMERCIAL_AGENT_POSTGRES !== "1",
}, async () => {
  await inTestSnapshot(process.env.COMMERCIAL_AGENT_TEST_DATABASE, async client => {
    const { scope, staff, rehearsal } = structuredClone(prior)
    const orgs = await client.query(`SELECT s."organizationId" AS id FROM commercial_agent_settlements s
      JOIN organizations o ON o.id=s."organizationId" WHERE s.reference='DAILY-01' AND o.name='Synthetic commercial finance'`)
    assert.equal(orgs.rowCount, 1)
    scope.organization = orgs.rows[0].id
    const users = await client.query(`SELECT code,"B" id FROM roles r JOIN "_UserRoles" u ON r.id=u."A"
      WHERE r."organizationId"=$1`, [scope.organization])
    for (const [key, code] of Object.entries(staff)) {
      if (code) staff[key] = users.rows.find(row => row.code === code.toUpperCase()).id
    }
    const reconciliation = { ...validReconciliation(), drawerRef: "SHIFT-1", drawerOpen: "100",
      drawerClose: "100", separateCash: "37500" }
    const plan = { scope, staff, taxRef: "TAX-0312", commissionMonth: "2025-03",
      workstation: "TERMINAL-1", tracking: reconciliation.tracking }
    const input = { plan, reconciliation, rehearsal }
    const result = await readSite(client, input)
    assert.equal(result.journalCount, 5)
    assert.match(result.snapshotSha256, /^[a-f0-9]{64}$/)
    assert.ok(Date.parse(result.paidAt) > Date.parse(result.verifiedAt))
    // This historical fixture mixed the real database clock for statement creation
    // with a simulated application clock for approval. Never certify that ordering.
    const timing = await client.query(`SELECT cs."createdAt" > ac."createdAt" AS inconsistent
      FROM commercial_agent_commission_statements cs JOIN commercial_agent_finance_controls ac
      ON ac."statementId"=cs.id AND ac."organizationId"=cs."organizationId"
      WHERE cs."organizationId"=$1 AND cs.month='2025-03-01' AND ac.operation='ACCRUE' AND ac.status='APPROVED'`,
    [scope.organization])
    assert.deepEqual(timing.rows, [{ inconsistent: true }])
    assert.deepEqual(result.blockers.slice().sort(), ["cashLog","dispatchWindow","finance.commissionChronology","openingLedger","shiftClose"])
    assert.deepEqual(await readSite(client, input), result)
    const issue = await issueCapacity(client, plan, { reference: "DISPATCH-01", quantity: "1" })
    assert.deepEqual(issue.sort(), ["availableStock","cumulativeExposure","lookupOriginalDispatch","openingLedger","outsideIssueWindow","unresolvedActivity"])
    for (const [key, value] of [["organization","another-org"],["salesPoint","MFG"],["agent","different-agent"]]) {
      const other = { ...plan, scope: { ...scope, [key]: value } }
      assert.deepEqual(await readSite(client, { ...input, plan: other }), { blockers: ["settlementScope"] })
    }
    for (const [change, code] of [
      [p => { p.reconciliation.voucherRef = "VOUCHER-OTHER" }, "finance.voucher"],
      [p => { p.reconciliation.receiptRef = "RECEIPT-OTHER" }, "finance.receipt"],
      [p => { p.plan.staff.depositVerifier = staff.cashier }, "financeStaff"],
      [p => { p.plan.staff.issuer = staff.cashier }, "dispatchTrace"],
      [p => { p.plan.taxRef = "TAX-OTHER" }, "financialTotals"],
      [p => { p.rehearsal.costOfSales = "1501" }, "stockCost"],
      [p => { p.reconciliation.counts[0].saleableClose = "23" }, "stockBalance"],
      [p => { p.reconciliation.dispatches[0].lines[0].batch = "LOT-OTHER" }, "dispatchTrace"],
    ]) {
      const edited = structuredClone(input)
      change(edited)
      const actual = await readSite(client, edited)
      assert.ok(actual.blockers.includes(code), code + " missing from " + actual.blockers.join(", "))
    }
    const flags = await client.query("SELECT current_setting('transaction_read_only') ro, current_setting('transaction_isolation') isolation")
    assert.deepEqual(flags.rows, [{ ro: "on", isolation: "repeatable read" }])
  })
})
