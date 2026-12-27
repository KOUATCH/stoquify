const test = require("node:test")
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const { verifyShiftProof } = require("../commercial-agent-site-readback.cjs")

const digest = value => createHash("sha256").update(JSON.stringify(value, (_, v) =>
  v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v
)).digest("hex")

function shift() {
  const s = { session: "session", shift: "SHIFT-01", operator: "cashier", point: "site", terminalId: "till",
    openedAt: "2026-12-18T08:00:00.000Z", closedAt: "2026-12-18T17:00:00.000Z", notes: null, currency: "XAF",
    drawerOpen: "100.00", drawerClose: "100.00", expected: "100.00", variance: "0.00",
    totals: { sales: "0.00", tax: "0.00", discount: "0.00", transactionCount: 0, cash: "0.00", card: "0.00",
      mobileMoney: "0.00", bankTransfer: "0.00", credit: "0.00" } }
  const close = { id: "count", drawer: "drawer", valid: true }
  const command = { actorId: "cashier", sessionId: "session", evidenceVersion: 1, organizationId: "org",
    countedBalance: "100.00", explanation: null }
  const count = { variance: "0.00", varianceDirection: "BALANCED", cashDrawerId: "drawer",
    closingTransactionId: "count", closedAt: s.closedAt, countedBalance: "100.00", explanation: null }
  const payload = { ...count, ...command, totals: { ...s.totals }, openingBalance: "100.00", expectedBalance: "100.00",
    openedAt: s.openedAt, terminalId: "till", currency: "XAF", locationId: "site", sessionNumber: "SHIFT-01", authorityMode: "SELF" }
  const event = { id: "event", actorId: "cashier", auditor: "cashier", locationId: "site", registerId: "till",
    valid: true, occurredAt: s.closedAt, payload, documentHash: digest(command), payloadHash: digest(payload),
    auditId: "audit", changes: { before: { status: "ACTIVE", expectedBalance: "100.00" },
      after: { ...count, status: "CLOSED", businessEventId: "event", evidenceHash: digest(payload) } } }
  return { s, close, event }
}

test("one balanced native close and its matching audit are required", () => {
  const { s, close, event } = shift()
  assert.equal(verifyShiftProof("org",s,close,[event]),true)
  for (const rows of [[], [event,event], [{ ...event, changes: null }], [{ ...event, valid: false }]]) {
    assert.equal(verifyShiftProof("org",s,close,rows),false)
  }
  assert.equal(verifyShiftProof("org",s,undefined,[event]),false)
  assert.equal(verifyShiftProof("another-org",s,close,[event]),false)
})

test("replacing a drawer count, event, actor, site, register or time invalidates the close", () => {
  for (const change of [
    x => x.close.id = "second-count", x => x.close.drawer = "other", x => x.close.valid = false,
    x => x.event.id = "other", x => x.event.actorId = "other", x => x.event.auditor = "other",
    x => x.event.locationId = "other", x => x.event.registerId = "other", x => x.event.occurredAt = x.s.openedAt,
    x => x.s.session = "other", x => x.s.notes = "changed", x => x.s.totals.cash = "1.00",
  ]) {
    const row = shift()
    change(row)
    assert.equal(verifyShiftProof("org",row.s,row.close,[row.event]),false)
  }
})

test("changed payload, audit and command evidence fail even if the event and audit hashes agree", () => {
  for (const change of [
    e => e.documentHash = "0".repeat(64), e => e.changes.after.evidenceHash = "0".repeat(64),
    e => e.payloadHash = e.changes.after.evidenceHash = "0".repeat(64),
    e => e.changes.after.closingTransactionId = "other", e => e.changes.before.expectedBalance = "200.00",
    e => { e.payload.totals.sales = "1.00"; e.payloadHash = e.changes.after.evidenceHash = digest(e.payload) },
  ]) {
    const { s, close, event } = shift()
    change(event)
    assert.equal(verifyShiftProof("org",s,close,[event]),false)
  }
})
