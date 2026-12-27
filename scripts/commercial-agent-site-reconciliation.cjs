// One finished SKU, one isolated shift, one signed handover. Cash movements
// unrelated to that handover must be investigated outside the clean exercise.
const { z } = require("./commercial-agent-site-dependencies.cjs")
const { scope, rehearsal, ref, quantity, money, instant, distinct } = require("./commercial-agent-pilot.cjs")

const blankReconciliation = {
  baseUnit: "", tracking: { batch: null, expiry: null, serial: null },
  openingCountRef: "", closingCountRef: "",
  counts: [{ batch: "", expiry: "", serial: "", warehouseOpen: "", warehouseClose: "",
    saleableOpen: "", saleableClose: "", quarantineOpen: "", quarantineClose: "" }],
  dispatches: [{ reference: "", issuedAtUtc: "", lines: [
    { batch: "", expiry: "", serial: "", issued: "", sold: "", saleable: "", quarantined: "" },
  ] }],
  handoverAtUtc: "", settlementRef: "", receiptRef: "", drawerRef: "", voucherRef: "",
  custodyOpen: "", custodyClose: "", missing: "",
  registerGross: "", signedReceipt: "", drawerOpen: "", drawerClose: "", separateCash: "",
  receivableDue: "", clearingDue: "", voucherPaid: "",
}

const trace = {
  batch: ref.or(z.literal("")), expiry: z.string().date().or(z.literal("")), serial: ref.or(z.literal("")),
}
const count = z.object({
  ...trace, warehouseOpen: quantity, warehouseClose: quantity, saleableOpen: quantity,
  saleableClose: quantity, quarantineOpen: quantity, quarantineClose: quantity,
}).strict()
const line = z.object({
  ...trace, issued: quantity.refine(value => value > 0n), sold: quantity, saleable: quantity, quarantined: quantity,
}).strict()
const dispatch = z.object({
  reference: ref, issuedAtUtc: instant, lines: z.array(line).min(1).max(500),
}).strict()
const record = z.object({
  baseUnit: ref, tracking: z.object({ batch: z.boolean(), expiry: z.boolean(), serial: z.boolean() }).strict(),
  openingCountRef: ref, closingCountRef: ref, counts: z.array(count).min(1).max(500),
  dispatches: z.array(dispatch).min(1).max(500), handoverAtUtc: instant,
  settlementRef: ref, receiptRef: ref, drawerRef: ref, voucherRef: ref,
  custodyOpen: quantity, custodyClose: quantity, missing: quantity,
  registerGross: money, signedReceipt: money, drawerOpen: money, drawerClose: money, separateCash: money,
  receivableDue: money, clearingDue: money, voucherPaid: money,
}).strict()

function traceKey(row) {
  return JSON.stringify([row.batch, row.expiry, row.serial])
}

function reconciliationRefs(a) {
  return [a.openingCountRef, a.closingCountRef, a.settlementRef, a.receiptRef, a.drawerRef, a.voucherRef,
    ...a.dispatches.map(d => d.reference)]
}

function checkReconciliation(input, rawScope, rawRehearsal) {
  const site = scope.safeParse(rawScope)
  const run = rehearsal.safeParse(rawRehearsal)
  const data = record.safeParse(input)
  if (!site.success || !run.success || !data.success) return ["reconciliationInput"]
  const s = site.data, r = run.data, a = data.data
  const blockers = new Set()
  if (!distinct(...reconciliationRefs(a))) blockers.add("duplicateEvidence")
  if (a.dispatches.reduce((total, d) => total + d.lines.length, 0) > 500) blockers.add("settlementLineLimit")
  const start = Date.parse(s.opensAtUtc), stop = Date.parse(s.stopsAtUtc), handover = Date.parse(a.handoverAtUtc)
  if (handover < start || handover >= stop || stop - start > 86400000) blockers.add("handoverWindow")
  // Compare the organization's calendar day independently of host locale and UTC midnight.
  const local = new Intl.DateTimeFormat("en", { timeZone: s.timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
  function businessDay(time) {
    const parts = Object.fromEntries(local.formatToParts(time).map(({ type, value }) => [type, value]))
    return [parts.year.padStart(4, "0"), parts.month, parts.day].join("-")
  }
  const receivedOn = businessDay(handover)
  let previous = start - 1
  let issued = 0n, sold = 0n, saleable = 0n, quarantined = 0n, gross = 0n
  const totals = new Map()
  const serials = new Set()
  for (const d of a.dispatches) {
    const time = Date.parse(d.issuedAtUtc)
    if (time <= previous || time >= handover) blockers.add("dispatchSequence")
    previous = time
    const issuedOn = businessDay(time)
    const identities = new Set()
    for (const row of d.lines) {
      const key = traceKey(row)
      if (identities.has(key)) blockers.add("duplicateDispatchLine")
      identities.add(key)
      if (Object.keys(a.tracking).some(field => a.tracking[field] !== Boolean(row[field]))) blockers.add("tracePolicy")
      if (row.expiry && (row.expiry < issuedOn || (row.expiry < receivedOn && (row.sold || row.saleable)))) {
        blockers.add("expiredStock")
      }
      if (row.serial) {
        const serial = row.serial.toUpperCase()
        if (serials.has(serial) || row.issued !== 1000n || ![row.sold, row.saleable, row.quarantined].includes(1000n)) {
          blockers.add("serialCustody")
        }
        serials.add(serial)
      }
      if (row.issued !== row.sold + row.saleable + row.quarantined) blockers.add("lineBalance")
      const total = totals.get(key) ?? { issued: 0n, saleable: 0n, quarantined: 0n }
      total.issued += row.issued
      total.saleable += row.saleable
      total.quarantined += row.quarantined
      totals.set(key, total)
      issued += row.issued
      sold += row.sold
      saleable += row.saleable
      quarantined += row.quarantined
      // Stoquify rounds the dispatch-price amount per settlement line.
      const lineGross = (row.sold * s.unitPrice + 500n) / 1000n
      if (row.sold && !lineGross) blockers.add("registerGross")
      gross += lineGross
    }
    if (issued > s.maxQuantity || issued * s.unitPrice > s.maxGross * 1000n) blockers.add("cumulativeExposure")
  }

  // Consume each counted identity exactly once, including repeated lot top-ups.
  for (const c of a.counts) {
    const key = traceKey(c)
    const t = totals.get(key)
    if (!t) {
      blockers.add("countIdentity")
      continue
    }
    totals.delete(key)
    if (c.serial && (c.warehouseOpen !== 1000n || c.saleableOpen || c.quarantineOpen)) blockers.add("serialCustody")
    if (c.warehouseOpen - c.warehouseClose !== t.issued) blockers.add("warehouseCount")
    if (c.saleableClose - c.saleableOpen !== t.saleable) blockers.add("saleableCount")
    if (c.quarantineClose - c.quarantineOpen !== t.quarantined) blockers.add("quarantineCount")
  }
  if (totals.size) blockers.add("countIdentity")
  if (a.custodyOpen || a.custodyClose || a.missing) blockers.add("unresolvedCustody")
  if (issued !== r.issued || sold !== r.sold || saleable !== r.saleable || quarantined !== r.quarantined) {
    blockers.add("rehearsalQuantities")
  }
  if (gross !== r.gross || a.registerGross !== gross) blockers.add("registerGross")
  if ([a.signedReceipt, r.counted, r.declared, r.verified].some(amount => amount !== gross)) blockers.add("receiptBalance")
  // One signed receipt goes entirely to the drawer or stays entirely separate.
  if ((a.separateCash !== 0n && a.separateCash !== r.counted) ||
    a.drawerClose - a.drawerOpen + a.separateCash !== r.counted) blockers.add("drawerBalance")
  if (a.receivableDue || a.clearingDue) blockers.add("collectionOutstanding")
  if (a.voucherPaid !== r.paid || a.voucherPaid !== r.accrued || r.outstanding) blockers.add("voucherBalance")
  return [...blockers]
}

module.exports = { blankReconciliation, checkReconciliation, reconciliationRefs }
