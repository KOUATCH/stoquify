const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { createHash } = require("node:crypto")
const { spawnSync } = require("node:child_process")
const { evaluate, template, proofDigest } = require("../commercial-agent-site-acceptance.cjs")
const { inTestSnapshot } = require("../commercial-agent-site-readback.cjs")
const { validReconciliation } = require("./commercial-agent-site-reconciliation.fixture.cjs")
const prior = require("../../docs/operations/commercial-agent-phase6-local-packet.json")

const sha = text => createHash("sha256").update(text).digest("hex")
const trustedArtifact = sha("test candidate")
const before = Date.parse("2025-03-11T17:00:00Z")
const during = Date.parse("2025-03-12T10:00:00Z")
const after = Date.parse("2025-04-03T17:00:00Z")
const snapshot = { blockers: [], closedAt: "2025-03-12T17:00:00Z", verifiedAt: "2025-03-12T17:05:00Z",
  lastIssue: "2025-03-12T09:01:00Z", submittedAt: "2025-03-12T16:05:00Z", approvedAt: "2025-03-12T16:10:00Z",
  paidAt: "2025-04-02T12:00:00Z", journalCount: 5, snapshotSha256: sha("test snapshot") }
const deps = { proof: (_, id) => sha(id), read: async () => snapshot, now: after }
function packet() {
  const p = template()
  const { scope, staff, rehearsal } = structuredClone(prior)
  p.reconciliation = validReconciliation()
  p.rehearsal = rehearsal
  Object.assign(p.plan, { runId: "SHIFT-TEST", artifactSha256: trustedArtifact, database: "stoquify_commercial_agent_test_a1234567",
    scope, staff: { ...staff, operationsLead: "ops-chief", financeLead: "fin-chief" },
    baseUnit: "EA", tracking: { ...p.reconciliation.tracking }, workstation: "TERMINAL-1", printer: "PR-1",
    paperSlips: "A001-A005", stopAuthority: "SUP-1", escalation: "SUP-2", taxRef: "TAX-0312",
    ratePercent: "10", commissionMonth: "2025-03", cashHandling: "POS_CASH_IN" })
  p.unresolvedBlockers = 0
  p.stopped = false
  for (const id of Object.keys(p.checks)) {
    p.checks[id] = { result: "PASS", witness: "W-" + id, reference: "REF-" + id, sha256: sha(id),
      atUtc: id <= "S04" ? "2025-03-12T07:40:00Z" : id === "S09" ? "2025-04-02T13:00:00Z" : "2025-03-12T17:50:00Z" }
  }
  return p
}

async function prepare(p = packet()) {
  const proposal = await evaluate(p, { mode: "plan", trustedArtifact }, { now: before })
  assert.equal(proposal.status, "PLAN_FOR_REVIEW")
  assert.equal(proposal.liveRelease, "HOLD")
  const trustedPlan = proposal.planSha256
  p.approval = { planSha256: trustedPlan, reference: "SITE-OK", approvedAtUtc: "2025-03-12T07:15:00Z" }
  return { p, options: { mode: "review", trustedArtifact, trustedPlan } }
}

async function sign() {
  const { p, options } = await prepare()
  const report = await evaluate(p, options, deps)
  assert.deepEqual(report.blockers, ["operationsSignoff","financeSignoff"])
  assert.equal(report.status, "HOLD")
  for (const role of ["operations","finance"]) {
    p.signoffs[role] = { decision: "SIGNED", reference: role + "-SIGN", lead: p.plan.staff[role + "Lead"],
      signedAtUtc: "2025-04-03T10:00:00Z", evidenceSha256: report.evidenceSha256 }
  }
  return { p, options }
}

function held(result, code) {
  assert.equal(result.status, "HOLD")
  assert.equal(result.liveRelease, "HOLD")
  assert.ok(result.blockers.includes(code), code + " missing from " + JSON.stringify(result))
}

test("the published empty packet and old pilot cannot create site authority", async () => {
  assert.deepEqual(template(), require("../../docs/operations/commercial-agent-site.template.json"))
  for (const input of [template(), prior, null]) held(await evaluate(input, { mode: "plan" }), "planFields")
  for (const args of [[], ["review","sensitive-path","key","plan"]]) {
    const run = spawnSync(process.execPath, [require.resolve("../commercial-agent-site-acceptance.cjs"), ...args], { encoding: "utf8" })
    assert.equal(run.status, args.length ? 2 : 1)
    const out = run.stdout + run.stderr
    assert.equal(JSON.parse(out).liveRelease, "HOLD")
    assert.doesNotMatch(out, /sensitive-path|password|postgres:/i)
  }
})

test("plan errors point to fields without echoing private entries or unexpected keys", async () => {
  const input = packet()
  input.plan.staff.cashier = "private name"
  input.plan["unexpected-personal-data"] = "untrusted value"
  const report = await evaluate(input, { mode: "plan", trustedArtifact }, { now: before })
  held(report, "planFields")
  assert(report.fields.includes("plan.staff.cashier"))
  assert.doesNotMatch(JSON.stringify(report), /private name|unexpected-personal-data|untrusted value/)
})

test("real proof file bytes, fixed paths, no empty or missing files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-proof-"))
  const sub = path.join(dir, "evidence")
  const file = path.join(sub, "S01.proof")
  fs.mkdirSync(sub)
  try {
    fs.writeFileSync(file, "test")
    assert.equal(proofDigest(dir, "S01"), sha("test"))
    assert.throws(() => proofDigest(dir, "../S01"))
    assert.throws(() => proofDigest(dir, "S02"))
    fs.writeFileSync(file, "")
    assert.throws(() => proofDigest(dir, "S01"))
  } finally {
    fs.unlinkSync(file)
    fs.rmdirSync(sub)
    fs.rmdirSync(dir)
  }
})

test("refuses a production or unbound database without connecting", async () => {
  await assert.rejects(inTestSnapshot("stoquify", assert.fail), /Unavailable/)
  await assert.rejects(inTestSnapshot("postgresql://localhost/test", assert.fail), /Unavailable/)
  await assert.rejects(inTestSnapshot("stoquify_commercial_agent_test_zzzzzzzz", assert.fail), /Unavailable/)
})

test("untrusted builds, reassigned roles, late plans and excessive windows fail", async () => {
  const plan = (p, now = before, digest = trustedArtifact) => evaluate(p, { mode: "plan", trustedArtifact: digest }, { now })
  held(await plan(packet(), during), "planTooLate")
  held(await plan(packet(), before, sha("changed")), "trustedArtifact")
  for (const [change, code] of [
    [p => p.staff.financeLead = p.staff.operationsLead.toUpperCase(), "separateSignoffs"],
    [p => p.staff.cashier = p.staff.receiptPoster, "receiptIndependence"],
    [p => p.scope.warehouse = p.scope.salesPoint, "distinctSites"],
    [p => p.scope.stopsAtUtc = "2025-03-13T08:00:01Z", "shiftWindow"],
    [p => p.environment = "LIVE", "planFields"],
  ]) {
    const p = packet()
    change(p.plan)
    held(await plan(p), code)
  }
})

test("each proposed issue considers stock already issued, remaining stock, both caps and duplicate slips", async () => {
  const { p, options } = await prepare()
  const issue = (quantity, row = {}, now = during) => evaluate(p, { ...options, mode: "issue",
    proposed: { reference: "TOPUP-2", quantity } }, { ...deps, now, read: async (database, query) => {
      assert.equal(database, p.plan.database)
      return query({ query: async () => ({ rows: [{ ...p.plan.tracking, validOpening: true, openedAt: p.plan.scope.opensAtUtc, price: "500", issued: "60",
        gross: "30000", available: "60", serverInWindow: true, ...row }] }) })
    } })
  p.checks.S15.result = "PENDING"
  assert.equal((await issue("40")).status, "WITHIN_TEST_LIMITS")
  held(await issue("40.001"), "cumulativeExposure")
  held(await issue("40", { gross: "30000.01" }), "cumulativeExposure")
  held(await issue("40", { available: "39" }), "availableStock")
  held(await issue("1", { duplicate: true }), "lookupOriginalDispatch")
  held(await issue("1", { opening: true }), "openingLedger")
  held(await issue("1", { validOpening: false }), "openingLedger")
  held(await issue("1", { conflict: true }), "unresolvedActivity")
  held(await issue("1", { openedAt: null }), "cashierShift")
  held(await issue("1", { serverInWindow: false }), "outsideIssueWindow")
  held(await issue("1", { price: "501" }), "catalogChanged")
  held(await issue("0"), "proposedIssue")
  held(await issue("1", {}, before), "outsideIssueWindow")
  held(await issue("1", {}, Date.parse(p.plan.scope.stopsAtUtc)), "outsideIssueWindow")
  p.checks.S04.result = "PENDING"
  held(await issue("1"), "S04")
})

test("only the independently approved plan can be used", async () => {
  const { p, options } = await prepare()
  held(await evaluate(p, { ...options, trustedPlan: undefined }, deps), "planApproval")
  held(await evaluate(p, options, { ...deps, now: during }), "shiftNotFinished")
  p.plan.scope.maxGross = "50001"
  held(await evaluate(p, options, deps), "planApproval")
})

test("stops, unsigned evidence, timing, identity, amount and double-count mismatches all hold", async () => {
  const { p, options } = await sign()
  for (const [change, code] of [
    [q => q.stopped = true, "packetOrOpenBlockers"],
    [q => q.unresolvedBlockers = 1, "packetOrOpenBlockers"],
    [q => q.checks.S10 = null, "S10"],
    [q => q.checks.S12.reference = "ref-s01", "reusedProof"],
    [q => q.checks.S04.reference = q.reconciliation.receiptRef.toLowerCase(), "reusedProof"],
    [q => q.signoffs.operations.reference = q.reconciliation.dispatches[0].reference, "reusedProof"],
    [q => q.checks.S11.sha256 = sha("S10"), "reusedProof"],
    [q => q.checks.S03.atUtc = "2025-03-12T08:05:00Z", "S03.time"],
    [q => q.checks.S07.atUtc = "2025-03-12T16:05:00Z", "checkChronology"],
    [q => q.checks.S09.atUtc = "2025-03-12T17:10:00Z", "checkChronology"],
    [q => q.checks.S08.atUtc = "2025-03-12T17:00:00Z", "checkChronology"],
    [q => q.rehearsal.verified = "37499.99", "collection"],
    [q => q.reconciliation.baseUnit = "PCS", "planMismatch"],
    [q => q.reconciliation.separateCash = "37500", "drawerBalance"],
    [q => q.signoffs.finance.lead = q.plan.staff.operationsLead, "financeSignoff"],
    [q => q.signoffs.finance.reference = q.signoffs.operations.reference, "reusedProof"],
    [q => q.signoffs.finance.signedAtUtc = "2025-04-01T15:00:00Z", "financeSignoff"],
    [q => q.signoffs.finance.signedAtUtc = "2025-04-03T17:00:01Z", "financeSignoff"],
  ]) {
    const edited = structuredClone(p)
    change(edited)
    held(await evaluate(edited, options, deps), code)
  }
})

test("both leads must sign the same packet and live snapshot, and the best result still holds release", async () => {
  const { p, options } = await sign()
  const ok = await evaluate(p, options, deps)
  assert.equal(ok.status, "READY_FOR_INDEPENDENT_REVIEW")
  assert.equal(ok.liveRelease, "HOLD")
  for (const [diff, code] of [
    [{ journalCount: 4 }, "databaseEvidence"], [{ closedAt: null }, "databaseEvidence"],
    [{ submittedAt: "2025-03-12T15:59:59Z" }, "databaseEvidence"],
    [{ lastIssue: "2025-03-12T16:00:01Z" }, "databaseEvidence"],
    [{ blockers: ["openingLedger"] }, "openingLedger"], [{ snapshotSha256: sha("new") }, "operationsSignoff"],
  ]) held(await evaluate(p, options, { ...deps, read: async () => ({ ...snapshot, ...diff }) }), code)
  held(await evaluate(p, options, { ...deps, proof: () => sha("tampered") }), "S01.proof")
  p.reconciliation.openingCountRef = "NEW-COUNT"
  held(await evaluate(p, options, deps), "financeSignoff")
})

test("independent decision matches only the registered bytes, the signed review and the same test run", async () => {
  const { p, options } = await sign()
  const { reviewSha256 } = await evaluate(p, options, deps)
  assert.match(reviewSha256, /^[a-f0-9]{64}$/)
  const record = { version: 1, runId: p.plan.runId, environment: "ISOLATED_SITE_TEST", reviewSha256,
    reviewer: "independent-reviewer", reference: "REVIEW-01", decidedAtUtc: "2025-04-03T11:00:00Z",
    decision: "ACCEPTED", liveRelease: "HOLD" }
  const confirm = (diff = {}, overrides = {}, read = deps.read) => {
    const decisionBytes = Buffer.from(JSON.stringify({ ...record, ...diff }))
    return evaluate(p, { ...options, mode: "confirm", decisionBytes, trustedDecision: sha(decisionBytes), ...overrides },
      { ...deps, read })
  }
  const ok = await confirm()
  assert.equal(ok.status, "SITE_DECISION_MATCHED")
  assert.equal(ok.liveRelease, "HOLD")
  assert.equal(ok.reviewSha256, reviewSha256)
  assert.doesNotMatch(JSON.stringify(ok), /independent-reviewer|REVIEW-01/)
  for (const [diff, code] of [
    [{ liveRelease: "GO" }, "decisionFields"], [{ environment: "LIVE" }, "decisionFields"],
    [{ decision: "PENDING" }, "decisionFields"], [{ decision: "REJECTED" }, "decisionFields"],
    [{ reviewSha256: sha("another") }, "decisionScope"], [{ runId: "other" }, "decisionScope"],
    [{ reviewer: p.plan.staff.cashier.toUpperCase() }, "independentReviewer"],
    [{ reviewer: p.plan.staff.financeLead }, "independentReviewer"],
    [{ reviewer: p.checks.S15.witness }, "independentReviewer"],
    [{ reference: p.signoffs.operations.reference }, "reusedProof"],
    [{ decidedAtUtc: "2025-04-03T09:59:00Z" }, "decisionTime"],
    [{ decidedAtUtc: "2025-04-04T11:00:00Z" }, "decisionTime"],
  ]) held(await confirm(diff), code)
  held(await confirm({}, { trustedDecision: undefined }), "decisionRegister")
  held(await confirm({}, { trustedDecision: sha("unregistered") }), "decisionRegister")
  held(await confirm({}, {}, async () => ({ ...snapshot, snapshotSha256: sha("new") })), "financeSignoff")
  p.signoffs.finance.reference = "DIFFERENT-LEAD-RECORD"
  held(await confirm(), "decisionScope")
  p.stopped = true
  held(await confirm(), "packetOrOpenBlockers")
})
