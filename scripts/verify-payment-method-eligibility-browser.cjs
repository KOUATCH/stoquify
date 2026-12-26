const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const { randomUUID } = require("node:crypto")
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path")
function main() {
  const base = new URL(process.env.PAYMENT_ELIGIBILITY_BROWSER_BASE || "")
  const url = new URL(process.env.DATABASE_URL || "")
  const name = process.env.PAYMENT_ELIGIBILITY_TEST_DATABASE,
    port = Number(process.env.PAYMENT_ELIGIBILITY_TEST_PORT)
  assert.equal(base.protocol, "http:")
  assert.equal(base.hostname, "127.0.0.1")
  assert.equal(base.pathname, "/")
  assert.ok(!base.username && !base.password)
  assert.match(name ?? "", /^stoquify_treasury_test_m05_[a-f0-9]+$/)
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
  assert.equal(url.protocol, "postgresql:")
  assert.equal(url.hostname, "127.0.0.1")
  assert.equal(Number(url.port), port)
  assert.equal(url.pathname, "/" + name)
  assert.equal(url.searchParams.get("schema") ?? "public", "public")
  const root = path.resolve(__dirname, "..")
  const manifest = path.join(os.tmpdir(), "stoquify-payment-method-" + randomUUID() + ".json")
  const env = {
    ...process.env,
    NODE_ENV: "test",
    RUN_SUPPLIER_PAYMENT_ELIGIBILITY_BROWSER: "1",
    SUPPLIER_BANK_CALENDAR_BROWSER: process.argv.includes("--calendar") ? "1" : "",
    SUPPLIER_BANK_RETURN_BROWSER: process.argv.includes("--return-review") ? "1" : "",
    SUPPLIER_PAYMENT_RETURN_REVIEW_ENABLED: process.argv.includes("--return-review") ? "true" : process.env.SUPPLIER_PAYMENT_RETURN_REVIEW_ENABLED,
    PAYMENT_ELIGIBILITY_BROWSER_MANIFEST: manifest,
  }
  const run = (args) => {
    const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit", windowsHide: true })
    if (result.error) throw result.error
    return result.status ?? 1
  }
  try {
    const setup = run([
      "node_modules/jest/bin/jest.js",
      "--config",
      "jest.workflow-repairs-postgres.config.cjs",
      "--roots",
      "services/purchasing/__tests__",
      "--testMatch=**/*.postgres.test.ts",
      "--runInBand",
      "--runTestsByPath",
      "services/purchasing/__tests__/payment-method-eligibility-browser.postgres.test.ts",
    ])
    if (setup !== 0) return setup
    assert.ok(fs.existsSync(manifest), "The guarded supplier-payment browser fixture did not run")
    return run([
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "playwright.supplier-payment-eligibility.config.ts",
      ...(process.argv.includes("--binding-only") ? ["--grep", "independent reviewer binds"] : []),
      ...(process.argv.includes("--cash-only") ? ["--grep", "cash with a missing ledger"] : []),
      ...(process.argv.includes("--calendar") ? ["--grep", "holiday-delayed bank debit"] : []),
      ...(process.argv.includes("--return-review") ? ["--grep", "closed June payment stays in Finance review"] : []),
    ])
  } finally {
    fs.rmSync(manifest, { force: true })
  }
}
if (require.main === module) process.exitCode = main()
