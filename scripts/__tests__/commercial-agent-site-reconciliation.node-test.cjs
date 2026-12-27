const test = require("node:test")
const assert = require("node:assert/strict")
const { blankReconciliation, checkReconciliation } = require("../commercial-agent-site-reconciliation.cjs")
const { validReconciliation } = require("./commercial-agent-site-reconciliation.fixture.cjs")
const { scope, rehearsal } = require("../../docs/operations/commercial-agent-phase6-local-packet.json")

function check(record, limits = {}, amounts = {}) {
  return checkReconciliation(record, { ...scope, ...limits }, { ...rehearsal, ...amounts })
}

function topUp() {
  const a = validReconciliation()
  const first = a.dispatches[0].lines[0]
  Object.assign(first, { issued: "60", sold: "45", saleable: "13", quarantined: "2" })
  a.dispatches.push({ reference: "DISPATCH-02", issuedAtUtc: "2025-03-12T11:00:00Z",
    lines: [{ ...first, issued: "40", sold: "30", saleable: "9", quarantined: "1" }] })
  return a
}

test("the recorded bakery route and a second issue of the same lot both tie to the clean rehearsal", () => {
  const a = validReconciliation()
  const original = structuredClone(a)
  assert.deepEqual(check(a), [])
  assert.deepEqual(a, original)
  const b = topUp()
  Object.assign(b.counts[0], { warehouseOpen: "150", warehouseClose: "50", saleableOpen: "8",
    saleableClose: "30", quarantineOpen: "2", quarantineClose: "5" })
  Object.assign(b, { drawerOpen: "10000", drawerClose: "47500" })
  assert.deepEqual(check(b), [])
})

test("invalid or extra fields, placeholders and malformed amounts block without echoing input", () => {
  const a = validReconciliation()
  for (const input of [undefined, null, 15, "", [], {}, blankReconciliation, { ...a, private: "not-for-output" },
    { ...a, baseUnit: "" }, { ...a, receiptRef: "pending" }, { ...a, drawerOpen: "000" }, { ...a, missing: "-2" },
    { ...a, custodyClose: "0.0001" }, { ...a, drawerClose: "37500.001" }, { ...a, registerGross: 37500 },
    { ...a, dispatches: [] }, { ...a, counts: [{ ...a.counts[0], extra: "private" }] },
    { ...a, handoverAtUtc: "2025-03-12T16:00:00.0001Z" }]) assert.deepEqual(check(input), ["reconciliationInput"])
  assert.deepEqual(check(a, { timeZone: "not-a-zone" }), ["reconciliationInput"])
  assert.deepEqual(check(a, { extra: "hidden" }), ["reconciliationInput"])
  assert.deepEqual(check(a, {}, { paid: null }), ["reconciliationInput"])
})

test("top-ups cannot evade the shift cap or round fractional exposure down", () => {
  assert.deepEqual(check(topUp(), { maxGross: "49999.99" }), ["cumulativeExposure"])
  assert.deepEqual(check(topUp(), { maxQuantity: "99.999" }), ["cumulativeExposure"])
  const a = validReconciliation()
  Object.assign(a.counts[0], { warehouseOpen: "1.001", saleableClose: "0.001", quarantineClose: "0" })
  Object.assign(a.dispatches[0].lines[0], { issued: "1.001", sold: "1", saleable: "0.001", quarantined: "0" })
  Object.assign(a, { registerGross: "1", signedReceipt: "1", drawerClose: "1", voucherPaid: "0.1" })
  const totals = { issued: "1.001", sold: "1", saleable: "0.001", quarantined: "0", gross: "1",
    counted: "1", verified: "1", declared: "1", paid: "0.1", accrued: "0.1" }
  assert.deepEqual(check(a, { unitPrice: "1", maxGross: "1" }, totals), ["cumulativeExposure"])
  assert.deepEqual(check(a, { unitPrice: "1", maxGross: "1.01" }, totals), [])
})

test("dispatches must be ordered inside the window with handover before the exclusive stop", () => {
  const a = topUp()
  a.dispatches[0].issuedAtUtc = scope.opensAtUtc
  assert.deepEqual(check(a), [])
  for (const time of ["2025-03-12T07:59:59Z", scope.opensAtUtc, a.handoverAtUtc]) {
    a.dispatches[1].issuedAtUtc = time
    assert.ok(check(a).includes("dispatchSequence"))
  }
  assert.deepEqual(check({ ...validReconciliation(), handoverAtUtc: scope.stopsAtUtc }), ["handoverWindow"])
  assert.deepEqual(check(validReconciliation(), { stopsAtUtc: "2025-03-13T08:00:00.001Z" }), ["handoverWindow"])
})

test("a clean rehearsal must also match the register when fractional dispatch prices round by line", () => {
  const a = topUp()
  Object.assign(a.dispatches[0].lines[0], { issued: "60.5", sold: "45.5" })
  Object.assign(a.dispatches[1].lines[0], { issued: "39.5", sold: "29.5" })
  Object.assign(a, { registerGross: "75.75", signedReceipt: "75.75", drawerClose: "75.75", voucherPaid: "7.5" })
  const amounts = { gross: "75.75", counted: "75.75", verified: "75.75", declared: "75.75",
    tax: "0.75", eligibleNet: "75", accrued: "7.5", paid: "7.5" }
  // 45.955 and 29.795 are each rounded up, giving 75.76 on the two lines.
  assert.ok(check(a, { unitPrice: "1.01" }, amounts).includes("registerGross"))
})

test("receipt, count, drawer, voucher and issue records cannot reuse an evidence reference", () => {
  const a = topUp()
  for (const key of ["receiptRef", "openingCountRef", "closingCountRef", "settlementRef", "drawerRef", "voucherRef"]) {
    assert.deepEqual(check({ ...a, [key]: "dispatch-01" }), ["duplicateEvidence"])
  }
  a.dispatches[1].reference = "DISPATCH-01"
  assert.deepEqual(check(a), ["duplicateEvidence"])
})

test("the same stock cannot appear twice on a dispatch or a count sheet", () => {
  const a = topUp()
  a.dispatches[0].lines.push(a.dispatches.pop().lines[0])
  assert.deepEqual(check(a), ["duplicateDispatchLine"])
  a.counts.push(a.counts[0])
  assert.ok(check(a).includes("countIdentity"))
  a.dispatches[0].lines = Array(500).fill(a.dispatches[0].lines[0])
  a.dispatches.push(topUp().dispatches[1])
  assert.ok(check(a).includes("settlementLineLimit"))
})

test("per-line and per-lot discrepancies cannot cancel across the shift", () => {
  const a = topUp()
  a.dispatches[1].lines[0].batch = "BAKE-0312-B"
  Object.assign(a.counts[0], { warehouseOpen: "60", saleableClose: "13", quarantineClose: "2" })
  a.counts.push({ ...a.counts[0], batch: "BAKE-0312-B", warehouseOpen: "40", saleableClose: "9", quarantineClose: "1" })
  assert.deepEqual(check(a), [])
  a.counts[0].saleableClose = "12"
  a.counts[1].saleableClose = "10"
  assert.deepEqual(check(a), ["saleableCount"])
  a.dispatches[0].lines[0].saleable = "12"
  a.dispatches[1].lines[0].saleable = "10"
  assert.deepEqual(check(a), ["lineBalance"])
  a.counts[1].expiry = "2025-03-18"
  assert.ok(check(a).includes("countIdentity"))
})

test("untracked stock is supported, and explicit trace policy never silently drops or guesses a lot", () => {
  const a = validReconciliation()
  a.tracking.batch = a.tracking.expiry = false
  assert.deepEqual(check(a), ["tracePolicy"])
  for (const row of [a.counts[0], a.dispatches[0].lines[0]]) Object.assign(row, { batch: "", expiry: "" })
  assert.deepEqual(check(a), [])
  a.tracking.serial = true
  assert.deepEqual(check(a), ["tracePolicy"])
})

test("expired goods use the business date at issue and handover, including across local midnight", () => {
  const a = validReconciliation()
  for (const row of [a.counts[0], a.dispatches[0].lines[0]]) row.expiry = "2025-03-12"
  const window = { stopsAtUtc: "2025-03-13T06:00:00Z" }
  a.handoverAtUtc = "2025-03-12T22:59:59Z"
  assert.deepEqual(check(a, window), [])
  a.handoverAtUtc = "2025-03-12T23:00:00Z"
  assert.deepEqual(check(a, window), ["expiredStock"])
  a.dispatches[0].issuedAtUtc = "2025-03-12T23:10:00Z"
  a.handoverAtUtc = "2025-03-12T23:30:00Z"
  assert.ok(check(a, window).includes("expiredStock"))
})

test("a lot expiring in custody may only return in quarantine", () => {
  const a = validReconciliation()
  Object.assign(a.counts[0], { warehouseOpen: "97", quarantineClose: "0" })
  a.counts.push({ ...a.counts[0], batch: "LAST-DAY", expiry: "2025-03-12", warehouseOpen: "3",
    saleableClose: "0", quarantineClose: "3" })
  const first = a.dispatches[0].lines[0]
  Object.assign(first, { issued: "97", quarantined: "0" })
  a.dispatches[0].lines.push({ ...first, batch: "LAST-DAY", expiry: "2025-03-12",
    issued: "3", sold: "0", saleable: "0", quarantined: "3" })
  const window = { stopsAtUtc: "2025-03-13T06:00:00Z" }
  a.handoverAtUtc = "2025-03-12T23:45:00Z"
  assert.deepEqual(check(a, window), [])
  a.dispatches[0].issuedAtUtc = "2025-03-12T23:15:00Z"
  assert.deepEqual(check(a, window), ["expiredStock"])
})

test("serialized units must be issued once and have a single disposition and opening location", () => {
  const a = validReconciliation()
  a.tracking.serial = true
  const line = a.dispatches[0].lines[0], count = a.counts[0]
  a.dispatches[0].lines = []
  a.counts = []
  for (let i = 0; i < 100; i++) {
    const serial = "S-" + i, sold = i < 75 ? "1" : "0", saleable = i >= 75 && i < 97 ? "1" : "0"
    const quarantined = i >= 97 ? "1" : "0"
    a.dispatches[0].lines.push({ ...line, serial, issued: "1", sold, saleable, quarantined })
    a.counts.push({ ...count, serial, warehouseOpen: "1", saleableClose: saleable, quarantineClose: quarantined })
  }
  assert.deepEqual(check(a), [])
  a.counts[0].saleableOpen = a.counts[0].saleableClose = "1"
  assert.deepEqual(check(a), ["serialCustody"])
  a.counts[0].saleableOpen = a.counts[0].saleableClose = "0"
  a.dispatches[0].lines[1].serial = a.counts[1].serial = "s-0"
  assert.deepEqual(check(a), ["serialCustody"])
  Object.assign(a.dispatches[0].lines[1], { serial: "S-1", sold: "0.5", saleable: "0.5" })
  assert.ok(check(a).includes("serialCustody"))
})

test("stock, custody, collection, clearing, drawer and voucher are separately checked", () => {
  const a = validReconciliation()
  for (const [field, expected] of Object.entries({
    custodyOpen: "unresolvedCustody", custodyClose: "unresolvedCustody", missing: "unresolvedCustody",
    registerGross: "registerGross", signedReceipt: "receiptBalance", drawerClose: "drawerBalance",
    receivableDue: "collectionOutstanding", clearingDue: "collectionOutstanding", voucherPaid: "voucherBalance",
  })) assert.deepEqual(check({ ...a, [field]: "1" }), [expected])
  for (const [field, expected] of [["warehouseClose", "warehouseCount"], ["quarantineClose", "quarantineCount"]]) {
    assert.deepEqual(check({ ...a, counts: [{ ...a.counts[0], [field]: "1" }] }), [expected])
  }
  assert.deepEqual(check(a, {}, { sold: "74" }), ["rehearsalQuantities"])
  assert.deepEqual(check(a, {}, { verified: "37501" }), ["receiptBalance"])
  assert.deepEqual(check(a, {}, { outstanding: "1" }), ["voucherBalance"])
})

test("a separately held signed receipt leaves the opening drawer float untouched", () => {
  const a = { ...validReconciliation(), drawerOpen: "10000", drawerClose: "10000", separateCash: "37500.00" }
  assert.deepEqual(check(a), [])
  for (const separateCash of [undefined, "", -1, "1.001", "37500.00 "]) {
    assert.deepEqual(check({ ...a, separateCash }), ["reconciliationInput"])
  }
  assert.deepEqual(check({ ...a, separateCash: "0" }), ["drawerBalance"])
})

test("the cashier cannot record all or part of a separate receipt twice or split the receipt", () => {
  const a = validReconciliation()
  assert.deepEqual(check({ ...a, separateCash: "37500" }), ["drawerBalance"])
  assert.deepEqual(check({ ...a, separateCash: "37500", drawerClose: "0.01" }), ["drawerBalance"])
  assert.deepEqual(check({ ...a, separateCash: "0.01" }), ["drawerBalance"])
  assert.deepEqual(check({ ...a, separateCash: "500", drawerClose: "37000" }), ["drawerBalance"])
})
