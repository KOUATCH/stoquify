const { test } = require("node:test")
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const { spawnSync } = require("node:child_process")
const { checkPilot } = require("../commercial-agent-pilot.cjs")
const template = require("../../docs/operations/commercial-agent-pilot.template.json")

const digest = createHash("sha256").update("synthetic candidate").digest("hex")
const now = Date.parse("2026-03-12T08:00:00Z")
function example() {
  return {
    version: 1, artifactSha256: digest, unresolvedBlockers: 0,
    scope: {
      organization: "ORG", warehouse: "WH", salesPoint: "SP", agent: "AG", sku: "SKU",
      timeZone: "Africa/Douala", currency: "XAF", maxQuantity: "100", maxGross: "50000", unitPrice: "500",
      opensAtUtc: "2026-03-12T08:00:00Z", stopsAtUtc: "2026-03-12T17:00:00Z",
    },
    staff: Object.fromEntries(Object.keys(template.staff).map(key => [key, "ID-" + key])),
    checks: Object.fromEntries(Object.keys(template.checks).map(key => [key, { result: "PASS", reference: "DOC-" + key }])),
    rehearsal: {
      issued: "100", sold: "75", saleable: "22", quarantined: "3",
      issuedValue: "2000", costOfSales: "1500", saleableValue: "440", quarantinedValue: "60",
      gross: "37500", declared: "37500", counted: "37500", verified: "37500",
      tax: "2500", eligibleNet: "35000", ratePercent: "10", accrued: "3500", paid: "3500", outstanding: "0",
    },
  }
}

test("the supplied template cannot authorize a pilot and invalid CLI input never echoes values", () => {
  assert.equal(checkPilot(template, digest, now).status, "HOLD")
  for (const [args, status] of [[[], 1], [["private-value-that-must-not-be-logged.invalid"], 2]]) {
    const run = spawnSync(process.execPath, [require.resolve("../commercial-agent-pilot.cjs"), ...args], { encoding: "utf8" })
    assert.equal(run.status, status)
    const output = run.stdout + run.stderr
    assert.equal(JSON.parse(output).status, "HOLD")
    assert.doesNotMatch(output, /private-value/)
  }
})

test("a reconciled rehearsal can only request human review", () => {
  assert.deepEqual(checkPilot(example(), digest, now), { status: "READY_FOR_REVIEW", blockers: [] })
})

test("the gross limit covers all entrusted goods even when some come back", () => {
  const p = example()
  for (const cap of ["37500", "49999.99"]) {
    p.scope.maxGross = cap
    assert.deepEqual(checkPilot(p, digest, now).blockers, ["scopeLimits"])
  }
  p.scope.maxGross = "50000"
  p.scope.unitPrice = "499"
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["saleAtApprovedPrice"])
})

test("missing or mismatched digest and an expired or future window block review", () => {
  for (const key of [undefined, "a".repeat(64)]) assert.deepEqual(checkPilot(example(), key, now).blockers, ["trustedArtifact"])
  for (const time of [now - 1, now + 9 * 3600000]) assert.deepEqual(checkPilot(example(), digest, time).blockers, ["pilotWindow"])
})

test("one overnight pilot shift can last 24 hours, with an exclusive stop time", () => {
  const p = example()
  p.scope.stopsAtUtc = "2026-03-13T08:00:00.000Z"
  assert.equal(checkPilot(p, digest, now + 86400000 - 1).status, "READY_FOR_REVIEW")
  assert.deepEqual(checkPilot(p, digest, now + 86400000).blockers, ["pilotWindow"])
  p.scope.stopsAtUtc = "2026-03-13T08:00:00.001Z"
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["pilotWindow"])
})

test("the UTC window cannot silently open before the configured instant", () => {
  const p = example()
  p.scope.opensAtUtc = "2026-03-12T08:00:00.0001Z"
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["scope.opensAtUtc"])
})

test("the clean rehearsal cannot move carrying value between dispositions even when the total balances", () => {
  for (const changes of [{ costOfSales: "1400", saleableValue: "540" }, { saleableValue: "460", quarantinedValue: "40" }]) {
    const p = example()
    Object.assign(p.rehearsal, changes)
    assert.deepEqual(checkPilot(p, digest, now).blockers, ["stockValue"])
  }
})

test("the pilot rounds fractional returns half-up from the remaining pool and leaves the residual in quarantine", () => {
  const p = example()
  Object.assign(p.rehearsal, { issuedValue: "2000.03", costOfSales: "1500.02", saleable: "12.5",
    saleableValue: "250.01", quarantined: "12.5", quarantinedValue: "250" })
  assert.equal(checkPilot(p, digest, now).status, "READY_FOR_REVIEW")
  Object.assign(p.rehearsal, { saleableValue: "250", quarantinedValue: "250.01" })
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["stockValue"])
})

test("an all-sold issue carries its full value without allocating to empty return buckets", () => {
  const p = example()
  Object.assign(p.rehearsal, { issued: "75", issuedValue: "1500", saleable: "0", quarantined: "0",
    saleableValue: "0", quarantinedValue: "0" })
  assert.equal(checkPilot(p, digest, now).status, "READY_FOR_REVIEW")
})

test("quantity limits fit the dispatch line and inventory balance precision", () => {
  const p = example()
  p.scope.maxQuantity = "999999999.999"
  assert.equal(checkPilot(p, digest, now).status, "READY_FOR_REVIEW")
  p.scope.maxQuantity = "1000000000"
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["scope.maxQuantity"])
})

test("each required record must be present, passed and referenced", () => {
  for (const key of Object.keys(template.checks)) {
    const p = example()
    for (const proof of [undefined, { result: "FAILED", reference: "DOC" }, { result: "PASS", reference: "TBD" }]) {
      p.checks[key] = proof
      assert.equal(checkPilot(p, digest, now).status, "HOLD", key)
    }
  }
})

test("all six pairs in the receipt chain are independent", () => {
  const roles = ["cashier", "receiptPreparer", "receiptPoster", "depositVerifier"]
  for (const [index, role] of roles.entries()) {
    for (const other of roles.slice(index + 1)) {
      const p = example()
      p.staff[other] = p.staff[role].toUpperCase()
      assert.ok(checkPilot(p, digest, now).blockers.includes("receiptIndependence"))
    }
  }
})

test("the same person cannot represent both signoffs under different references", () => {
  const p = example()
  p.staff.operationsLead = p.staff.financeLead
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["separateSignoffs"])
})

test("case changes cannot mask a shared settlement reviewer, commission approver or signoff", () => {
  const p = example()
  p.staff.settlementReviewer = p.staff.cashier.toUpperCase()
  p.staff.commissionApprover = p.staff.commissionPreparer.toUpperCase()
  p.checks.financeSignoff.reference = p.checks.operationsSignoff.reference.toUpperCase()
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["settlementIndependence", "commissionIndependence", "separateSignoffs"])
})

test("conflicts, scope breaches, quantity, value, cash and commission differences block review", () => {
  const p = example()
  p.staff.settlementReviewer = p.staff.cashier
  p.staff.commissionApprover = p.staff.commissionPreparer
  p.checks.financeSignoff = p.checks.operationsSignoff
  p.scope.maxQuantity = "99.999"
  Object.assign(p.rehearsal, { sold: "74", saleableValue: "420", verified: "37499.99", tax: "2501", accrued: "3501" })
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["settlementIndependence", "commissionIndependence",
    "separateSignoffs", "scopeLimits", "saleAtApprovedPrice", "stockQuantity", "stockValue", "collection", "eligibleNet", "accrual", "payment"])
})

test("one half-cent rounds up and any outstanding payment blocks the clean rehearsal", () => {
  const p = example()
  Object.assign(p.rehearsal, { tax: "2499.95", eligibleNet: "35000.05", accrued: "3500.01", paid: "3500.01" })
  assert.equal(checkPilot(p, digest, now).status, "READY_FOR_REVIEW")
  Object.assign(p.rehearsal, { paid: "3500", outstanding: "0.01" })
  assert.deepEqual(checkPilot(p, digest, now).blockers, ["payment"])
})

test("invalid precision, rates, unknown fields and unresolved blockers fail closed", () => {
  for (const patch of [{ sold: "75.0001" }, { counted: "37500.001" }, { gross: -1 }, { gross: "1e5" }, { ratePercent: "100.01" }]) {
    const p = example()
    Object.assign(p.rehearsal, patch)
    assert.equal(checkPilot(p, digest, now).status, "HOLD")
  }
  for (const patch of [{ unresolvedBlockers: 1 }, { bypass: true }, { scope: null }, { version: 2 }]) {
    assert.equal(checkPilot({ ...example(), ...patch }, digest, now).status, "HOLD")
  }
})
