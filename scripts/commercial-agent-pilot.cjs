// Offline review of the proposed one-agent, one-SKU pilot. No credentials, database or deployment.
const fs = require("node:fs")
const path = require("node:path")
const { z } = require("./commercial-agent-site-dependencies.cjs")

const ref = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,119}$/i)
  .refine(value => !/^(?:pending|none|null|tbd|unknown|placeholder|n-a)$/i.test(value))
const digest = z.string().regex(/^[a-f0-9]{64}$/).refine(value => !/^(.)\1+$/.test(value))
const proof = z.object({ result: z.literal("PASS"), reference: ref }).strict()
const decimal = (scale, digits = 12) => z.string().regex(new RegExp("^(0|[1-9][0-9]{0," + (digits - 1) + "})(\\.[0-9]{1," + scale + "})?$"))
  .transform(value => {
    const [whole, fraction = ""] = value.split(".")
    return BigInt(whole + fraction.padEnd(scale, "0"))
  })
const positive = value => value > 0n
const quantity = decimal(3, 9)
const money = decimal(2)
// Date.parse would silently truncate finer precision, potentially opening early.
const instant = z.string().datetime().refine(value => !/\.\d{4}/.test(value))

const packet = z.object({
  version: z.literal(1), artifactSha256: digest, unresolvedBlockers: z.literal(0),
  scope: z.object({
    organization: ref, warehouse: ref, salesPoint: ref, agent: ref, sku: ref,
    currency: z.string().regex(/^[A-Z]{3}$/),
    timeZone: z.string().refine(timeZone => {
      try { return Boolean(new Intl.DateTimeFormat("en", { timeZone })) } catch { return false }
    }),
    maxQuantity: quantity.refine(positive), maxGross: money.refine(positive), unitPrice: money.refine(positive),
    opensAtUtc: instant, stopsAtUtc: instant,
  }).strict(),
  staff: z.object({
    issuer: ref, cashier: ref, settlementReviewer: ref, receiptPreparer: ref, receiptPoster: ref,
    depositVerifier: ref, commissionPreparer: ref, commissionApprover: ref, operationsLead: ref, financeLead: ref,
  }).strict(),
  checks: z.object({
    repositoryGates: proof, releaseSecrets: proof, verifiedArtifact: proof, schemaAndRestore: proof,
    postgresAndBrowser: proof, openingBalances: proof, accountsTaxAndRate: proof, staffAccess: proof,
    exceptionDrill: proof, rehearsalRecords: proof, operationsSignoff: proof, financeSignoff: proof,
  }).strict(),
  rehearsal: z.object({
    issued: quantity.refine(positive), sold: quantity.refine(positive), saleable: quantity, quarantined: quantity,
    issuedValue: money.refine(positive), costOfSales: money.refine(positive), saleableValue: money, quarantinedValue: money,
    gross: money.refine(positive), declared: money, counted: money, verified: money, tax: money,
    eligibleNet: money.refine(positive), ratePercent: decimal(4).refine(value => positive(value) && value <= 1000000n),
    accrued: money.refine(positive), paid: money, outstanding: money,
  }).strict(),
}).strict()

// Mirror carryFromPool for one clean issue into empty custody. Allocate cents
// half-up to sales first, then saleable returns from the remaining pool.
function matchesStockValues(r) {
  const remaining = r.issued - r.sold
  if (remaining < r.saleable) return false
  const sold = (r.issuedValue * r.sold + r.issued / 2n) / r.issued
  const returned = remaining === 0n ? 0n : ((r.issuedValue - sold) * r.saleable + remaining / 2n) / remaining
  return r.costOfSales === sold && r.saleableValue === returned && r.quarantinedValue === r.issuedValue - sold - returned &&
    (r.saleable === 0n) === (returned === 0n) && (r.quarantined === 0n) === (r.quarantinedValue === 0n)
}

const distinct = (...values) => new Set(values.map(value => value.toLowerCase())).size === values.length

function checkPilot(input, trustedDigest, now = Date.now()) {
  const parsed = packet.safeParse(input)
  if (!parsed.success) return { status: "HOLD",
    blockers: parsed.error.issues.map(issue => issue.path.join(".") || "packet") }
  const { scope, staff, checks, rehearsal: r, artifactSha256 } = parsed.data
  const blockers = []
  const requireCheck = (ok, code) => { if (!ok) blockers.push(code) }
  requireCheck(artifactSha256 === trustedDigest, "trustedArtifact")
  const start = Date.parse(scope.opensAtUtc), stop = Date.parse(scope.stopsAtUtc)
  requireCheck(start <= now && now < stop && stop - start <= 24 * 60 * 60 * 1000, "pilotWindow")
  blockers.push(...checkStaff(staff, distinct(checks.operationsSignoff.reference, checks.financeSignoff.reference)))
  blockers.push(...checkTotals(scope, r))
  return { status: blockers.length ? "HOLD" : "READY_FOR_REVIEW", blockers }
}

function checkStaff(staff, separateRecords = true) {
  const blockers = []
  const requireCheck = (ok, code) => { if (!ok) blockers.push(code) }
  requireCheck(distinct(staff.cashier, staff.settlementReviewer), "settlementIndependence")
  requireCheck(distinct(staff.cashier, staff.receiptPreparer, staff.receiptPoster, staff.depositVerifier), "receiptIndependence")
  requireCheck(distinct(staff.commissionPreparer, staff.commissionApprover), "commissionIndependence")
  requireCheck(distinct(staff.operationsLead, staff.financeLead) && separateRecords, "separateSignoffs")
  return blockers
}

// These inputs have already passed the decimal transforms in the packet schema.
function checkTotals(scope, r, { pricedPerLine = false } = {}) {
  const blockers = []
  const requireCheck = (ok, code) => { if (!ok) blockers.push(code) }
  // Compare the full dispatch at selling price before rounding fractional units.
  requireCheck(r.issued <= scope.maxQuantity && r.gross <= scope.maxGross &&
    r.issued * scope.unitPrice <= scope.maxGross * 1000n, "scopeLimits")
  if (!pricedPerLine) requireCheck(r.gross === (r.sold * scope.unitPrice + 500n) / 1000n, "saleAtApprovedPrice")
  requireCheck(r.issued === r.sold + r.saleable + r.quarantined, "stockQuantity")
  requireCheck(matchesStockValues(r), "stockValue")
  requireCheck(r.gross === r.declared && r.gross === r.counted && r.gross === r.verified, "collection")
  requireCheck(r.gross === r.eligibleNet + r.tax, "eligibleNet")
  // Two-decimal half-up, once on the net of the one fully collected rehearsal sale.
  requireCheck(r.accrued === (r.eligibleNet * r.ratePercent + 500000n) / 1000000n, "accrual")
  requireCheck(r.accrued === r.paid && r.outstanding === 0n, "payment")
  return blockers
}

if (require.main === module) {
  const [file, trustedDigest, ...extra] = process.argv.slice(2)
  try {
    if (extra.length) throw new Error()
    const source = file ?? path.join(__dirname, "../docs/operations/commercial-agent-pilot.template.json")
    const report = checkPilot(JSON.parse(fs.readFileSync(source, "utf8")), trustedDigest)
    process.stdout.write(JSON.stringify(report) + "\n")
    process.exitCode = report.status === "HOLD" ? 1 : 0
  } catch {
    process.stderr.write('{"status":"HOLD","blockers":["invalidInput"]}\n')
    process.exitCode = 2
  }
}

module.exports = {
  checkPilot, scope: packet.shape.scope, staff: packet.shape.staff, rehearsal: packet.shape.rehearsal,
  ref, quantity, money, instant, digest, distinct, checkStaff, checkTotals,
}
