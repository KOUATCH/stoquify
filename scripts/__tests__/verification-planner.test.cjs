const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { after, before, test } = require("node:test")
const { hashText } = require("../verify-agent-workflow-contract.js")
const { gitEnvironment, plan, readOptions } = require("../verification-planner.cjs")

const parent = fs.realpathSync(os.tmpdir())
let root, base

function write(relative, content) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function git(...args) {
  return execFileSync("git", ["-c", "user.name=Planner Test", "-c", "user.email=planner@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", `core.hooksPath=${path.join(root, "unused-hooks")}`,
    ...args], { cwd: root, env: gitEnvironment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim()
}

before(() => {
  root = fs.mkdtempSync(path.join(parent, "stoquify-verification-planner-"))
  git("init", "--quiet", "--template=")
  const script = 'throw new Error("The planner must not execute registered commands")\n'
  write("verify.cjs", script)
  write("package.json", JSON.stringify({ scripts: { "agent:workflow:check": "node verify.cjs" } }))
  write("docs/ecc/command-registry.json", JSON.stringify({
    schemaVersion: 1,
    requiredReferences: [],
    commands: {
      "agent:workflow:check": {
        script: "node verify.cjs", auditAllowed: true, reason: "Fixture command", lifecycle: { pre: null, post: null },
        files: { "verify.cjs": hashText(script) },
      },
    },
  }))
  write(".gitignore", ".env*\n")
  write("docs/test guide.md", "Original\n")
  write("docs/ecc/WORKFLOW.md", "Original workflow\n")
  write("services/pos/example-reader.service.ts", "// original reader\n")
  write("services/pos/__tests__/example-reader.service.test.ts", "// unit candidate\n")
  write("services/pos/__tests__/example-reader.postgres.test.ts", "// database candidate\n")
  write("services/pos/__tests__/example-reader.fixture.ts", "// fixture only\n")
  write("services/payroll/__tests__/unrelated.test.ts", "// unrelated unit\n")
  git("add", ".")
  git("commit", "--quiet", "-m", "Base fixture")
  base = git("rev-parse", "HEAD")
  write("docs/test guide.md", "Revised\n")
  write("docs/ecc/WORKFLOW.md", "Revised workflow\n")
  write("services/pos/example-reader.service.ts", "// revised reader\n")
  write("services/pos/__tests__/example-reader.service.test.ts", "// revised unit candidate\n")
  git("add", "docs/test guide.md", "docs/ecc/WORKFLOW.md", "services/pos")
  git("commit", "--quiet", "-m", "Revised reader and documentation")
  write("services/purchasing/payment-method-eligibility.ts", "// untracked AP change\n")
  write("actions/modules/module-control.actions.ts", "// untracked type change\n")
  write("components/DataTableComponents/DataTablePagination.tsx", "// untracked shared change\n")
  write("src/unknown.ts", "// untracked, unmapped\n")
  write(".env.private", "ignored\n")
  write("docs/ecc/WORKFLOW.md", "Changed workflow\n")
})

after(() => {
  if (!root) return
  const resolved = fs.realpathSync(root)
  assert.equal(path.dirname(resolved), parent)
  assert.match(path.basename(resolved), /^stoquify-verification-planner-/)
  fs.rmSync(resolved, { recursive: true, force: true })
})

test("discovers untracked AP source, keeps evidence unrun, and marks absent test files", () => {
  const file = "services/purchasing/payment-method-eligibility.ts"
  const result = plan(root, readOptions(["--", file]))
  assert.deepEqual(result.source.changes, [{ status: "?", path: file }])
  assert.equal(result.source.comparison, "working-tree")
  assert.ok(result.advisory && result.registry.ok && result.needsScopeReview)
  for (const kind of ["mocked-unit", "postgres", "browser"]) {
    const item = result.obligations.find(obligation => obligation.kind === kind)
    assert.equal(item.evidence, "not-run")
    assert.ok(item.candidates.length && item.candidates.every(candidate => candidate.status === "missing"))
  }
})

test("scopes a historical docs diff to the specified commits and a literal path", () => {
  const result = plan(root, readOptions(["--base", base, "--head", "HEAD", "--", "docs/test guide.md"]))
  assert.deepEqual(result.source.changes, [{ status: "M", path: "docs/test guide.md" }])
  assert.equal(result.source.comparison, "commits")
  assert.notEqual(result.source.head, result.source.base)
  assert.ok(result.obligations.length && result.obligations.every(item => ["source", "manual"].includes(item.kind)))
  const workflow = plan(root, readOptions(["--base", base, "--head", "HEAD", "--", "docs/ecc/WORKFLOW.md"]))
  assert.deepEqual(workflow.obligations.flatMap(item => item.commands).map(({ name, status }) => ({ name, status })),
    [{ name: "agent:workflow:check", status: "review-required" }])
})

test("separates typecheck from conditional runtime evidence without approving its execution", () => {
  const result = plan(root, readOptions(["--", "actions/modules/module-control.actions.ts"]))
  const typecheck = result.obligations.find(item => item.kind === "typecheck")
  assert.match(typecheck.when, /types, imports or exports/)
  assert.equal(typecheck.evidence, "not-run")
  assert.deepEqual(typecheck.commands.map(({ name, status }) => ({ name, status })), [{ name: "typecheck", status: "unclassified" }])
  assert.ok(result.obligations.find(item => item.kind === "mocked-unit").when)
  assert.ok(!result.obligations.some(item => ["postgres", "browser"].includes(item.kind)))
})

test("surfaces focused tests and fixture files from the compared head as suggestions", () => {
  const unitPath = "services/pos/__tests__/example-reader.service.test.ts"
  const postgresPath = "services/pos/__tests__/example-reader.postgres.test.ts"
  const setupPath = "services/pos/__tests__/example-reader.fixture.ts"
  fs.unlinkSync(path.join(root, postgresPath))
  try {
    const result = plan(root, readOptions(["--summary", "--base", base, "--head", "HEAD", "--",
      "services/pos/example-reader.service.ts", unitPath]))
    const unit = result.obligations.find(item => item.id === "pos-focused-unit")
    const postgres = result.obligations.find(item => item.id === "pos-transaction-proof")
    assert.deepEqual(unit.candidates, [{ path: unitPath, status: "present", basis: "changed-test" }])
    assert.deepEqual(postgres.candidates, [{ path: postgresPath, status: "present", basis: "matching-name" }])
    assert.deepEqual(postgres.fixtures, [{ path: setupPath, status: "present", basis: "matching-name" }])
    assert.equal(postgres.evidence, "not-run")
    assert.ok(result.needsScopeReview && postgres.when)
  } finally {
    write(postgresPath, "// database candidate\n")
  }
})

test("flags shared and unmapped changes and omits ignored files", () => {
  const result = plan(root, readOptions([]))
  assert.ok(result.widen.length && result.needsScopeReview)
  assert.deepEqual(result.unmappedPaths, ["src/unknown.ts"])
  assert.ok(result.obligations.some(item => item.id === "unmapped-scope-review"))
  assert.ok(!result.source.changes.some(change => change.path === ".env.private"))
})

test("keeps the workflow check advisory and withdraws eligibility when the registry drifts", () => {
  const options = readOptions(["--", "docs/ecc/WORKFLOW.md"])
  const eligible = plan(root, options).obligations.flatMap(item => item.commands)
  assert.equal(eligible.length, 1)
  assert.equal(eligible[0].status, "registry-eligible")
  const scriptFile = path.join(root, "verify.cjs")
  const original = fs.readFileSync(scriptFile, "utf8")
  try {
    write("verify.cjs", "// changed runner\n")
    const result = plan(root, options)
    assert.equal(result.registry.ok, false)
    assert.match(result.registry.errors.join(" "), /Reviewed file drift/)
    assert.ok(result.needsScopeReview)
    assert.deepEqual(result.obligations.flatMap(item => item.commands).map(command => command.status), ["review-required"])
  } finally {
    write("verify.cjs", original)
  }
})

test("rejects traversal and malformed arguments", () => {
  for (const args of [["--", "../outside"], ["--", "C:/outside"], ["--"], ["--base"], ["--head", "--base"]]) {
    assert.throws(() => readOptions(args))
  }
})
