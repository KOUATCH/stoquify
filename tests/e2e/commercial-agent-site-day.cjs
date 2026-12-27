// Phase 8 synthetic business day, using the application clock and isolated PostgreSQL.
// No witness assertions or commission for a month that has not ended.
const assert = require("node:assert/strict")
const { randomUUID } = require("node:crypto")
const { target, loadFixtureDatabase } = require("./commercial-agent-fixture.cjs")
const { setup } = require("./commercial-agent-finance-fixture.cjs")
const { inTestSnapshot, issueCapacity, readSite, readOpening } = require("../../scripts/commercial-agent-site-readback.cjs")

async function runDay(db, database, stopDrill) {
  const [identity] = await db.$queryRaw`SELECT current_database() AS name, current_schema() AS schema,
    current_user AS role, host(inet_server_addr()) AS host, inet_server_port() AS port`
  assert.deepEqual(identity, { name: database, schema: "public", role: "stoquify_test", host: "127.0.0.1", port: 55485 })
  assert.equal(await db.organization.count(), 0, "Use a fresh, empty test schema")
  const { dispatchAgentStock, submitAgentSettlement, reviewAgentSettlement, organizationBusinessDate, setAgentActivity } =
    require("../../services/commercial-agents/commercial-agent.service")
  const { commercialDispatchSchema, commercialSettlementSchema } = require("../../services/commercial-agents/commercial-agent.schemas")
  const { postCommercialAgentSaleInTx } = require("../../services/commercial-agents/commercial-agent-posting")
  const { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } = require("../../services/commercial-agents/commercial-agent-deposit")
  const { postJournalEntry } = require("../../services/accounting/posting.service")
  const { closePOSShift } = require("../../services/pos/pos.service")
  const { calculateCommercialAgentCommission } = require("../../services/commercial-agents/commercial-agent-commission")
  const now = new Date()
  const f = await setup(db, now, new Date("2026-09-30T23:00:00Z"), true)
  const { organizationId, dispatcher, cashier, reviewer, source, site, agent, session, item } = f
  const zone = "Africa/Douala", businessDate = organizationBusinessDate(zone)
  const scope = { organization: organizationId, warehouse: source.code, salesPoint: site.code, agent: agent.code,
    sku: item.sku, currency: "XAF", timeZone: zone, maxQuantity: "100", maxGross: "50000", unitPrice: "500",
    opensAtUtc: session.startTime.toISOString(), stopsAtUtc: new Date(+session.startTime + 3600000).toISOString() }
  const staff = { issuer: dispatcher.userId, cashier: cashier.userId, settlementReviewer: reviewer.userId,
    receiptPreparer: f.preparer.userId, receiptPoster: f.poster.userId, depositVerifier: f.verifier.userId }
  const plan = { scope, staff, tracking: { batch: false, serial: false, expiry: false }, workstation: "PILOT-01",
    baseUnit: "EA", taxRef: "SYN-TAX-08", cashHandling: "SEPARATE_RECEIPT", commissionMonth: businessDate.slice(0, 7) }
  const check = (reference, quantity) => inTestSnapshot(database, client => issueCapacity(client, plan, { reference, quantity }))
  await inTestSnapshot(database, async client => {
    const opening = await readOpening(client, scope, item.id, source.id, scope.opensAtUtc)
    assert.equal(opening?.movement, f.opening.movementId)
    assert.equal(opening.execution, f.opening.executionId)
    assert.equal(opening.journal, f.opening.journalEntryId)
    assert.equal(opening.batch, f.opening.postingBatchId)
    assert.equal(await readOpening(client, scope, item.id, site.id, scope.opensAtUtc), null)
    assert.equal(await readOpening(client, scope, item.id, source.id, now.toISOString()), null)
    const premature = { ...plan, scope: { ...scope, opensAtUtc: now.toISOString() } }
    assert((await issueCapacity(client, premature, { reference: "NO-OPENING", quantity: "1" })).includes("openingLedger"))
  })
  const dispatches = [], lines = []
  for (const [reference, quantity, sold, returned, held] of [
    ["SHIFT-08-A","60","45","13","2"], ["SHIFT-08-B","40","30","9","1"],
  ]) {
    assert.deepEqual(await check(reference, quantity), [])
    const input = commercialDispatchSchema.parse({ agentId: agent.id, sourceLocationId: source.id, reference,
      businessDate, acknowledgement: "TEST-" + reference, lines: [{ itemId: item.id, quantity }] })
    const issue = await dispatchAgentStock(dispatcher, input)
    assert.deepEqual(await dispatchAgentStock(dispatcher, input), issue)
    const row = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId, dispatchId: issue.id } })
    dispatches.push({ reference, issuedAtUtc: new Date().toISOString(),
      lines: [{ issued: quantity, sold, saleable: returned, quarantined: held, batch: "", serial: "", expiry: "" }] })
    lines.push({ dispatchLineId: row.id, soldQuantity: sold, saleableQuantity: returned, damagedQuantity: held,
      missingQuantity: "0", lineAmount: String(Number(sold) * 500) })
    assert((await check(reference, "1")).includes("lookupOriginalDispatch"))
    assert((await check("SHIFT-08-EXCESS", "41")).includes("cumulativeExposure"))
  }
  const stopped = { agentId: agent.id, isActive: false, previousActivityId: null, reason: "Suspend issues for local stop drill" }
  if (stopDrill) {
    await setAgentActivity(reviewer, stopped)
    assert.deepEqual(await check("STOP-08", "1"), ["issueScope"])
    const extra = commercialDispatchSchema.parse({ agentId: agent.id, sourceLocationId: source.id, reference: "STOP-08",
      businessDate, acknowledgement: "TEST-STOP-08", lines: [{ itemId: item.id, quantity: "1" }] })
    await assert.rejects(dispatchAgentStock(dispatcher, extra), /cannot receive new stock/)
    assert.equal(await db.commercialAgentDispatch.count({ where: { organizationId } }), 2)
  }
  const handoverAtUtc = new Date().toISOString()
  const report = commercialSettlementSchema.parse({
    agentId: agent.id, posSessionId: session.id, businessDate, reference: "DAY-08", cashReceiptReference: "RECEIPT-08",
    declaredCash: "37500", countedCash: "37500", inspected: true, exceptionNote: "Three damaged units held",
    evidenceReference: "TEST-QA-08", lines,
  })
  const { id: settlementId } = await submitAgentSettlement(cashier, report)
  assert.equal((await submitAgentSettlement(cashier, report)).id, settlementId)
  await assert.rejects(submitAgentSettlement(cashier, { ...report, countedCash: "37499" }), /different submission/)
  assert.equal(await db.commercialAgentSettlement.count({ where: { organizationId } }), 1)
  if (!stopDrill) assert((await check("LATE-08", "1")).includes("unresolvedActivity"))
  const sale = () => db.$transaction(tx => postCommercialAgentSaleInTx(tx, {
    organizationId, settlementId, actorId: f.salePoster.userId, taxAmount: "2500", taxEvidenceReference: plan.taxRef, accounts: f.accounts,
  }))
  await assert.rejects(sale, /approve/i)
  await reviewAgentSettlement(reviewer, { settlementId, decision: "APPROVED", note: "Checked test handover and held goods" })
  const posted = await sale()
  assert.equal((await sale()).id, posted.id)
  assert(posted.grossAmount.eq(37500) && posted.taxAmount.eq(2500) && posted.netAmount.eq(35000) && posted.costAmount.eq(1500))
  const draft = await db.$transaction(tx => prepareCommercialAgentReceiptInTx(tx, {
    organizationId, settlementId, journalId: f.journal.id, actorId: f.preparer.userId, amount: "37500",
    entryDate: businessDate, requestKey: randomUUID(),
  }))
  const receipt = await db.journalEntry.findFirstOrThrow({ where: { organizationId, entryNumber: draft.entryNumber },
    include: { lines: { where: { accountId: f.accounts.depositClearingAccountId } } } })
  assert.equal(receipt.reference, report.cashReceiptReference)
  assert.equal(receipt.lines.length, 1)
  const verify = actorId => db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, {
    organizationId, settlementId, evidenceJournalLineId: receipt.lines[0].id, actorId,
    requestKey: "MATCH-08", reason: "Synthetic receipt and separate count agreed",
  }))
  await assert.rejects(verify(f.verifier.userId), /posted native/i)
  await postJournalEntry(organizationId, receipt.id, f.poster.userId, { actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date() })
  await assert.rejects(verify(f.poster.userId), /independent/i)
  const allocation = await verify(f.verifier.userId)
  const replay = await verify(f.verifier.userId)
  assert(replay.replayed && replay.id === allocation.id)
  const close = { sessionId: session.id, organizationId, userId: cashier.userId, actualBalance: "100.00" }
  await assert.rejects(closePOSShift({ ...close, userId: reviewer.userId }), /cashier/i)
  const closed = await closePOSShift(close)
  assert.equal(closed.variance, 0)
  const repeated = await closePOSShift(close)
  assert(repeated.replayed && repeated.eventId === closed.eventId)
  await assert.rejects(calculateCommercialAgentCommission({ organizationId, actorId: f.verifier.userId,
    agentId: agent.id, month: plan.commissionMonth, ratePercent: "10" }), /completed|ended|closed|previous|past|finished/i)
  assert.equal(await db.commercialAgentCommissionStatement.count({ where: { organizationId } }), 0)
  const entries = await db.journalEntry.findMany({ where: { organizationId }, include: { lines: true, postingBatch: true } })
  const { Decimal } = require("@prisma/client").Prisma
  const expected = new Map([[f.opening.journalEntryId,4000],[posted.journalEntryId,39000],[receipt.id,37500],[allocation.journalEntryId,37500]])
  assert.equal(entries.length, expected.size)
  for (const entry of entries) {
    assert.equal(entry.status, "POSTED")
    assert.equal(entry.postingBatch.status, "POSTED")
    for (const side of ["debit","credit"]) {
      const total = entry.lines.reduce((n, l) => n.plus(l[side]), new Decimal(0))
      assert(total.eq(expected.get(entry.id)), "Journal does not agree with the test case")
    }
    expected.delete(entry.id)
  }
  assert.equal(expected.size, 0)
  for (const id of [f.accounts.agentReceivableAccountId, f.accounts.depositClearingAccountId]) {
    const legs = entries.flatMap(e => e.lines).filter(l => l.accountId === id)
    assert(legs.length === 2 && legs.every(l => l.debit.plus(l.credit).eq(37500)))
    assert(legs.reduce((n, l) => n.plus(l.debit).minus(l.credit), new Decimal(0)).isZero())
  }
  if (stopDrill) {
    const activity = await db.commercialAgentActivity.findFirstOrThrow({ where: { organizationId, agentId: agent.id } })
    const restart = { ...stopped, isActive: true, reason: "Local cash, stock and ledger reconciled" }
    await assert.rejects(setAgentActivity(reviewer, restart), /status changed/)
    await setAgentActivity(reviewer, { ...restart, previousActivityId: activity.id })
    assert.equal(await db.commercialAgentActivity.count({ where: { organizationId, agentId: agent.id } }), 2)
  }
  assert((await check("AFTER-CLOSE-08", "1")).includes("cashierShift"))
  const rehearsal = { issuedValue: "2000", costOfSales: "1500", saleableValue: "440", quarantinedValue: "60",
    gross: "37500", counted: "37500", declared: "37500", saleable: "22", quarantined: "3", verified: "37500", tax: "2500", eligibleNet: "35000" }
  const reconciliation = { dispatches, tracking: plan.tracking, handoverAtUtc, baseUnit: "EA", drawerOpen: "100",
    drawerClose: "100", separateCash: "37500", drawerRef: session.sessionNumber, receiptRef: report.cashReceiptReference,
    settlementRef: report.reference, counts: [{ warehouseClose: "100", saleableClose: "22", quarantineClose: "3" }] }
  const result = await inTestSnapshot(database, client => readSite(client, { plan, rehearsal, reconciliation }))
  const premature = { ...plan, scope: { ...scope, opensAtUtc: now.toISOString() } }
  const invalid = await inTestSnapshot(database, client => readSite(client, { plan: premature, rehearsal, reconciliation }))
  assert(invalid.blockers.includes("openingLedger"))
  // The full review must refuse this current-month day. Its monthly chain is intentionally absent.
  assert.deepEqual(result.blockers.sort(), ["finance.chain","financeStaff","financialTotals"])
  assert.equal(result.closedAt, closed.closedAt)
  return { scope: "LOCAL_SYNTHETIC_ONLY", liveRelease: "HOLD", siteCertification: "PENDING", businessDate,
    opening: { quantity: f.opening.quantity, value: f.opening.value }, issues: ["60","40"], sold: "75", ...rehearsal,
    custody: "0", receiptHandling: plan.cashHandling, drawerOpen: "100", drawerClose: "100", variance: closed.variance,
    receivable: "0", clearing: "0", postedJournalsIncludingOpening: entries.length, currentMonthCommission: "BLOCKED",
    stopDrill, dayEvidenceSha256: result.snapshotSha256 }
}

async function main() {
  const database = process.env.COMMERCIAL_AGENT_TEST_DATABASE
  const url = new URL(target())
  assert(/^stoquify_commercial_agent_test_f00[89][0-9a-f]{4}$/.test(database) && url.host === "127.0.0.1:55485")
  const db = loadFixtureDatabase()
  try { console.log(JSON.stringify(await runDay(db, database, process.argv.includes("--stop-drill")))) } finally { await db.$disconnect() }
}

if (require.main === module) main().catch(error => {
  console.error("Synthetic site day stopped", error.code ?? error.name,
    error.message?.replace(/(postgres:|token|password|:\/\/).*/ig, "...").slice(-340),
    error.stack?.split("\n").filter(line => line.includes(" at ") && line.includes("commercial-agent")).slice(-3))
  process.exitCode = 1
})
