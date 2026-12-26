// Run both repository gates without a baseline. Keep their release status separate
// from the count attributed to the commercial agent workflow.
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..")
const output = path.join(root, ".next", "agent-changes-proof")
fs.mkdirSync(output, { recursive: true })
const dir = fs.mkdtempSync(path.join(output, "boundaries-"))
console.log("Boundary reports in", path.relative(root, dir))

for (const name of ["inventory", "service"]) {
  const report = path.join(dir, name)
  const result = spawnSync(process.execPath, [
    path.join(__dirname, name + "-boundary-gate.js"), "--mode", "fail",
    "--out", report + ".md", "--json-out", report + ".json",
  ], { cwd: root, windowsHide: true, stdio: "inherit" })
  if (result.error) throw result.error
  const { findings, summary } = JSON.parse(fs.readFileSync(report + ".json", "utf8"))
  assert.equal(findings.length, summary.totalFindings)
  assert(findings.every(row => typeof row.file === "string" && typeof row.allowed === "boolean"))
  const active = findings.filter(row => !row.allowed)
  assert.equal(active.length, summary.activeViolationCount)
  assert.equal(result.status, active.length ? 1 : 0, name + " gate status does not match its report")
  const scoped = active.filter(row => /(^|[\\/])commercial-agents?([\\/.-]|$)/i.test(row.file))
  console.log(JSON.stringify({ gate: name, repositoryExit: result.status, repositoryViolations: active.length,
    commercialAgentViolations: scoped.length, locations: scoped.map(row => row.file + ":" + row.line) }))
  if (result.status) process.exitCode = result.status
}
