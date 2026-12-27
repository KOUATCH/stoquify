// Site evidence only. No deployment, release decision, posting or stock mutation.
const fs = require("node:fs")
const path = require("node:path")
const { createHash } = require("node:crypto")
const { z } = require("./commercial-agent-site-dependencies.cjs")
const pilot = require("./commercial-agent-pilot.cjs")
const { blankReconciliation, checkReconciliation, reconciliationRefs } = require("./commercial-agent-site-reconciliation.cjs")
const { databaseName, inTestSnapshot, readSite, issueCapacity } = require("./commercial-agent-site-readback.cjs")
const { ref, distinct, instant, digest } = pilot
const ids = Array.from({ length: 15 }, (_, i) => "S" + String(i + 1).padStart(2, "0"))
const roles = ["operations", "finance"]
const planSchema = z.object({
  runId: ref, environment: z.literal("ISOLATED_SITE_TEST"), database: z.string().regex(databaseName),
  artifactSha256: digest, scope: pilot.scope, staff: pilot.staff,
  baseUnit: ref, tracking: z.object({ batch: z.boolean(), expiry: z.boolean(), serial: z.boolean() }).strict(),
  workstation: ref, printer: ref, paperSlips: ref, stopAuthority: ref, escalation: ref,
  taxRef: ref, ratePercent: pilot.rehearsal.shape.ratePercent,
  commissionMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  cashHandling: z.enum(["SEPARATE_RECEIPT", "POS_CASH_IN"]),
}).strict()
const approval = z.object({ reference: ref, approvedAtUtc: instant, planSha256: digest }).strict()
const witness = z.object({ result: z.literal("PASS"), witness: ref, reference: ref, atUtc: instant, sha256: digest }).strict()
const signoff = z.object({ decision: z.literal("SIGNED"), lead: ref, reference: ref, signedAtUtc: instant, evidenceSha256: digest }).strict()
const decision = z.object({
  version: z.literal(1), environment: z.literal("ISOLATED_SITE_TEST"), runId: ref, reviewSha256: digest,
  reviewer: ref, reference: ref, decidedAtUtc: instant, decision: z.literal("ACCEPTED"), liveRelease: z.literal("HOLD"),
}).strict()
const shape = keys => z.object(Object.fromEntries(keys.map(k => [k, z.unknown()]))).strict()
const packet = z.object({
  version: z.literal(1), plan: z.unknown(), approval: z.unknown(), checks: shape(ids),
  unresolvedBlockers: z.literal(0), stopped: z.literal(false), rehearsal: z.unknown(),
  reconciliation: z.unknown(), signoffs: shape(roles),
}).strict()
const proposal = z.object({ reference: ref, quantity: pilot.quantity.refine(n => n > 0n) }).strict()

function template() {
  const prior = require("../docs/operations/commercial-agent-pilot.template.json")
  return {
    version: 1, plan: {
      runId: "", environment: "ISOLATED_SITE_TEST", database: "", artifactSha256: "",
      scope: prior.scope, staff: prior.staff, baseUnit: "", tracking: { batch: null, expiry: null, serial: null },
      workstation: "", printer: "", paperSlips: "", stopAuthority: "", escalation: "", taxRef: "",
      ratePercent: "", commissionMonth: "", cashHandling: "",
    },
    approval: { reference: "", approvedAtUtc: "", planSha256: "" },
    unresolvedBlockers: null, stopped: null,
    checks: Object.fromEntries(ids.map(id => [id, { result: "PENDING", witness: "", reference: "", atUtc: "", sha256: "" }])),
    rehearsal: prior.rehearsal, reconciliation: structuredClone(blankReconciliation),
    signoffs: Object.fromEntries(roles.map(role => [role, { decision: "PENDING", lead: "", reference: "", signedAtUtc: "", evidenceSha256: "" }])),
  }
}

function hash(value) {
  // Sort object keys only. Slip order and decimal strings are part of the record.
  const text = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  return createHash("sha256").update(text).digest("hex")
}

function readBytes(file, limit) {
  const info = fs.lstatSync(file)
  if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error("Invalid file")
  return fs.readFileSync(file)
}

// Fixed filenames only. No path supplied inside a packet is opened.
function proofDigest(folder, id) {
  const directory = path.join(folder, "evidence")
  if (!ids.includes(id) || !fs.lstatSync(directory).isDirectory()) throw new Error("Evidence unavailable")
  return createHash("sha256").update(readBytes(path.join(directory, id + ".proof"), 16 * 1024 * 1024)).digest("hex")
}

function result(status, blockers, details = {}) {
  return { status, liveRelease: "HOLD", blockers: [...new Set(blockers)], ...details }
}

async function evaluate(input, options, dependencies = {}) {
  const { mode, trustedArtifact, trustedPlan, proposed, folder } = options
  const now = dependencies.now ?? Date.now()
  const read = dependencies.read ?? inTestSnapshot
  const proof = dependencies.proof ?? proofDigest
  const hold = (...codes) => result("HOLD", codes)
  if (!["plan","issue","review","confirm"].includes(mode) || !Number.isFinite(now)) return hold("command")
  const parsed = planSchema.safeParse(input?.plan)
  if (!parsed.success || input.version !== 1) {
    // Schema paths help the operator find incomplete fields without printing
    // any submitted values, validation messages or unknown property names.
    const fields = parsed.success ? [] : parsed.error.issues.map(issue => ["plan", ...issue.path].join("."))
    if (input?.version !== 1) fields.push("version")
    return result("HOLD", ["planFields"], { fields: [...new Set(fields)] })
  }
  const plan = input.plan, { scope, staff } = parsed.data
  const start = Date.parse(scope.opensAtUtc), stop = Date.parse(scope.stopsAtUtc)
  const blockers = pilot.checkStaff(staff)
  if (!distinct(scope.warehouse,scope.salesPoint)) blockers.push("distinctSites")
  if (stop <= start || stop - start > 86400000) blockers.push("shiftWindow")
  if (plan.tracking.serial && (scope.maxQuantity < 1000n || scope.unitPrice > scope.maxGross)) blockers.push("exposureLimit")
  if (trustedArtifact !== plan.artifactSha256) blockers.push("trustedArtifact")
  if (mode === "plan" && now >= start) blockers.push("planTooLate")
  if (blockers.length) return hold(...blockers)
  const planSha256 = hash({ version: input.version, plan })
  if (mode === "plan") return result("PLAN_FOR_REVIEW", [], { planSha256 })
  if (!packet.safeParse(input).success) return hold("packetOrOpenBlockers")
  if (!approval.safeParse(input.approval).success || trustedPlan !== planSha256 ||
      input.approval.planSha256 !== planSha256 || Date.parse(input.approval.approvedAtUtc) >= start) return hold("planApproval")
  const issue = mode === "issue"
  if (issue && !(start <= now && now < stop)) return hold("outsideIssueWindow")
  if (!issue && now < stop) return hold("shiftNotFinished")
  if (issue && !proposal.safeParse(proposed).success) return hold("proposedIssue")

  const records = issue ? ids.slice(0,4) : ids
  const refs = [input.approval.reference], hashes = []
  let latest = stop
  for (const id of records) {
    const check = input.checks[id]
    if (!witness.safeParse(check).success) { blockers.push(id); continue }
    const at = Date.parse(check.atUtc)
    if (at > now || at < Date.parse(input.approval.approvedAtUtc) ||
        (id <= "S04" ? at > start : at < start)) blockers.push(id + ".time")
    latest = Math.max(latest,at)
    refs.push(check.reference)
    hashes.push(check.sha256)
    try {
      if (proof(folder,id) !== check.sha256) blockers.push(id + ".proof")
    } catch { blockers.push(id + ".proof") }
  }
  if (!distinct(...refs) || !distinct(...hashes) || (issue && !distinct(...refs, proposed.reference))) blockers.push("reusedProof")
  if (blockers.length) return hold(...blockers)
  if (issue) {
    const issues = await read(plan.database, client => issueCapacity(client,plan,proposed))
    if ((dependencies.now ?? Date.now()) >= stop) issues.push("outsideIssueWindow")
    return issues.length ? hold(...issues) : result("WITHIN_TEST_LIMITS", [], { planSha256 })
  }

  const totals = pilot.rehearsal.safeParse(input.rehearsal)
  const a = input.reconciliation
  if (!totals.success) return hold("rehearsalFields")
  // The site record checks price and rounding on every individual slip line.
  blockers.push(...pilot.checkTotals(scope,totals.data,{ pricedPerLine: true }), ...checkReconciliation(a,plan.scope,input.rehearsal))
  if (blockers.length) return hold(...blockers)
  refs.push(...reconciliationRefs(a))
  if (!distinct(...refs)) return hold("reusedProof")
  if (parsed.data.ratePercent !== totals.data.ratePercent || a.baseUnit !== plan.baseUnit ||
      hash(a.tracking) !== hash(plan.tracking) ||
      (plan.cashHandling === "SEPARATE_RECEIPT") !== (pilot.money.parse(a.separateCash) > 0n)) return hold("planMismatch")
  if (Date.parse(input.checks.S05.atUtc) < Date.parse(a.dispatches.at(-1).issuedAtUtc) ||
      ["S06","S07","S08","S09"].some(id => Date.parse(input.checks[id].atUtc) < Date.parse(a.handoverAtUtc))) return hold("checkChronology")

  const snapshot = await read(plan.database, client => readSite(client,input))
  if (snapshot.blockers.length) return hold(...snapshot.blockers)
  if (snapshot.journalCount !== 5 || !digest.safeParse(snapshot.snapshotSha256).success ||
      ![snapshot.lastIssue,snapshot.submittedAt,snapshot.approvedAt,snapshot.closedAt,snapshot.verifiedAt,snapshot.paidAt]
        .every(time => instant.safeParse(time).success) ||
      Date.parse(snapshot.lastIssue) > Date.parse(a.handoverAtUtc) ||
      Date.parse(a.handoverAtUtc) > Date.parse(snapshot.submittedAt) ||
      Date.parse(snapshot.submittedAt) > Date.parse(snapshot.approvedAt) ||
      Date.parse(snapshot.approvedAt) > Date.parse(snapshot.verifiedAt) ||
      Date.parse(snapshot.closedAt) < Date.parse(a.handoverAtUtc) || Date.parse(snapshot.closedAt) > stop ||
      Date.parse(snapshot.verifiedAt) < Date.parse(a.handoverAtUtc) ||
      Date.parse(snapshot.paidAt) < Date.parse(snapshot.verifiedAt)) return hold("databaseEvidence")
  if (Date.parse(input.checks.S05.atUtc) < Date.parse(snapshot.lastIssue) ||
      Date.parse(input.checks.S06.atUtc) < Date.parse(snapshot.submittedAt) ||
      Date.parse(input.checks.S07.atUtc) < Date.parse(snapshot.approvedAt) ||
      Date.parse(input.checks.S08.atUtc) < Math.max(Date.parse(snapshot.closedAt),Date.parse(snapshot.verifiedAt)) ||
      Date.parse(input.checks.S09.atUtc) < Date.parse(snapshot.paidAt)) return hold("checkChronology")
  const { signoffs, ...body } = input
  const evidenceSha256 = hash({ body, snapshot })
  const signatures = roles.map(role => signoffs[role])
  for (const [i, role] of roles.entries()) {
    const signed = signatures[i]
    if (!signoff.safeParse(signed).success || signed.lead !== staff[role + "Lead"] ||
        signed.evidenceSha256 !== evidenceSha256 || Date.parse(signed.signedAtUtc) < latest ||
        Date.parse(signed.signedAtUtc) > now) blockers.push(role + "Signoff")
    else refs.push(signed.reference)
  }
  if (!distinct(...refs)) blockers.push("reusedProof")
  if (blockers.length) return result("HOLD", blockers, { evidenceSha256 })
  // The leads sign the evidence. Independent review also covers both completed
  // signoff records so replacing a reference or signature time invalidates it.
  const reviewSha256 = hash({ evidenceSha256, signoffs })
  if (mode === "review") return result("READY_FOR_INDEPENDENT_REVIEW", [], { evidenceSha256, reviewSha256 })

  // Compare an already recorded decision. Never issue a certificate or write a
  // decision here. Register provenance and actual signatures need human review.
  const { decisionBytes, trustedDecision } = options
  if (!Buffer.isBuffer(decisionBytes) || !digest.safeParse(trustedDecision).success ||
      createHash("sha256").update(decisionBytes).digest("hex") !== trustedDecision) return hold("decisionRegister")
  let record
  try { record = decision.parse(JSON.parse(decisionBytes.toString("utf8").replace(/^\uFEFF/, ""))) }
  catch { return hold("decisionFields") }
  if (record.runId !== plan.runId || record.reviewSha256 !== reviewSha256) return hold("decisionScope")
  const participants = [...Object.values(staff), ...records.map(id => input.checks[id].witness)]
  if (participants.some(id => id.toLowerCase() === record.reviewer.toLowerCase())) return hold("independentReviewer")
  if (!distinct(...refs, record.reference)) return hold("reusedProof")
  const at = Date.parse(record.decidedAtUtc)
  if (at > now || signatures.some(s => Date.parse(s.signedAtUtc) > at)) return hold("decisionTime")
  return result("SITE_DECISION_MATCHED", [], { reviewSha256, decisionSha256: trustedDecision })
}

async function main(args) {
  const [mode = "review", file, trustedArtifact, trustedPlan, fifth, sixth] = args
  if (args.length && args.length !== ({ plan: 3, issue: 6, review: 4, confirm: 6 })[mode]) throw new Error("Command")
  const input = file ? JSON.parse(readBytes(file, 1024 * 1024).toString("utf8").replace(/^\uFEFF/, "")) : template()
  const extra = mode === "confirm"
    ? { decisionBytes: readBytes(fifth, 16384), trustedDecision: sixth }
    : { proposed: { reference: fifth, quantity: sixth } }
  const report = await evaluate(input, { mode, trustedArtifact, trustedPlan, ...extra,
    folder: file ? path.dirname(path.resolve(file)) : "" })
  console.log(JSON.stringify(report))
  process.exitCode = report.status === "HOLD" ? 1 : 0
}

if (require.main === module) main(process.argv.slice(2)).catch(() => {
  // A driver error can contain connection information. Keep it out of the report.
  console.error(JSON.stringify(result("HOLD", ["inputOrDatabaseUnavailable"])))
  process.exitCode = 2
})

module.exports = { evaluate, template, proofDigest }
