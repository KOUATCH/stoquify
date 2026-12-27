// Run with an explicit M12_RECEIPT_CREDIT_TEST_DATABASE_URL for the private PostgreSQL 17 cluster.
// "create" requires an unused database name. "test" and "seed" require the complete pinned schema.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const os = require("node:os")
const { createHash, randomUUID } = require("node:crypto")
const { spawnSync } = require("node:child_process")
const { Client } = require("pg")
const { createNewDatabase } = require("./prisma-local-fresh-bootstrap.js")

const root = path.resolve(__dirname, "..")
const target = "stoquify_customer_credit_test_m12_e32a7b6f"
const role = "m12_credit_fixture"
const last = "20261121170500_customer_receipt_credit_review"
const expectedDigest = "b78d290c045cbc4ea4e946ca2dbaf19d221775cf4ce97f52600cc8123967e1f7"
const hash = bytes => createHash("sha256").update(bytes).digest("hex")

function manifest() {
  const parent = path.join(root, "prisma", "migrations")
  const names = fs.readdirSync(parent, { withFileTypes: true }).filter(f => f.isDirectory() && f.name <= last)
    .map(f => f.name).sort((a, b) => a.localeCompare(b))
  const rows = names.map(name => [name, hash(fs.readFileSync(path.join(parent, name, "migration.sql")))])
  assert.equal(rows.length, 166)
  assert.equal(hash(rows.map(([name, sum]) => name + " " + sum).join("\n")), expectedDigest)
  return { parent, rows }
}

async function attest(url, expectedDatabase, rows) {
  const connection = new URL(url)
  connection.pathname = "/" + expectedDatabase
  const pg = new Client({ connectionString: connection.href, connectionTimeoutMillis: 15000 })
  await pg.connect()
  try {
    const record = (await pg.query("select current_database() db, current_user actor, inet_server_port() port, current_schema() schema, current_setting('server_version_num') version")).rows[0]
    assert.deepEqual([record.db, record.actor, record.port, record.schema], [expectedDatabase, role, 62509, "public"])
    assert.equal(Math.floor(Number(record.version) / 10000), 17)
    if (rows) {
      const applied = (await pg.query("select migration_name, checksum, finished_at from _prisma_migrations where rolled_back_at is null")).rows
      assert.equal(applied.length, rows.length)
      const expected = new Map(rows)
      for (const m of applied) { assert.ok(m.finished_at); assert.equal(m.checksum, expected.get(m.migration_name)) }
    }
  } finally { await pg.end() }
}

function run(args, env) {
  const execution = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit", windowsHide: true })
  if (execution.error) throw execution.error
  assert.equal(execution.status, 0, "The isolated command failed")
}

async function main() {
  assert.notEqual(process.env.NODE_ENV, "production")
  const mode = process.argv[2]
  assert.ok(["create", "test", "seed"].includes(mode), "Choose create, test or seed")
  const url = new URL(process.env.M12_RECEIPT_CREDIT_TEST_DATABASE_URL)
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol))
  assert.deepEqual([url.hostname, url.port, url.pathname, url.username, Array.from(url.searchParams.entries())],
    ["127.0.0.1", "62509", "/" + target, role, [["schema", "public"]]])
  assert.ok(url.password)
  const inputs = manifest()
  await attest(url, mode === "create" ? "postgres" : target, mode === "create" ? undefined : inputs.rows)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "stoquify-m12-customer-credit-"))
  const env = {}
  for (const name of ["Path", "PATH", "SystemRoot", "WINDIR", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "COMSPEC"])
    if (process.env[name]) env[name] = process.env[name]
  Object.assign(env, { NODE_ENV: "test", DATABASE_URL: url.href, DIRECT_URL: url.href, SHADOW_DATABASE_URL: "",
    TEMP: scratch, TMP: scratch, TMPDIR: scratch, CUSTOMER_RECEIPT_CREDIT_ENABLED: "true", RUN_M12_RECEIPT_CREDIT: "1" })
  if (mode === "create") {
    await createNewDatabase(url, target)
    const migrationDir = path.join(scratch, "migrations")
    fs.mkdirSync(migrationDir)
    fs.copyFileSync(path.join(inputs.parent, "migration_lock.toml"), path.join(migrationDir, "migration_lock.toml"))
    for (const [name, sum] of inputs.rows) {
      const dest = path.join(migrationDir, name)
      fs.mkdirSync(dest)
      const bytes = fs.readFileSync(path.join(inputs.parent, name, "migration.sql"))
      assert.equal(hash(bytes), sum)
      fs.writeFileSync(path.join(dest, "migration.sql"), bytes, { flag: "wx" })
    }
    const config = path.join(scratch, "prisma.config.ts")
    fs.writeFileSync(config, "import { defineConfig } from " + JSON.stringify(require.resolve("prisma/config")) +
      "\nexport default defineConfig(" + JSON.stringify({ schema: path.join(root, "prisma", "schema.prisma"), migrations: { path: migrationDir } }) + ")\n")
    run(["node_modules/prisma/build/index.js", "migrate", "deploy", "--config", config], env)
    await attest(url, target, inputs.rows)
    console.log("Verified the 166 private fixture migration checksums.")
    return
  }
  const config = { ...require("../jest.workflow-repairs-postgres.config.cjs"), rootDir: root,
    roots: ["<rootDir>/services/accounting/__tests__"], testMatch: ["**/customer-receipt-credit*.postgres.test.ts"], cacheDirectory: path.join(scratch, "jest") }
  if (process.env.M12_RECEIPT_CREDIT_PRISMA_CLIENT) {
    const client = fs.realpathSync(process.env.M12_RECEIPT_CREDIT_PRISMA_CLIENT)
    config.moduleNameMapper = { "^@prisma/client$": client, ...config.moduleNameMapper }
  }
  const configFile = path.join(scratch, "jest.json")
  fs.writeFileSync(configFile, JSON.stringify(config))
  const suffix = mode === "seed" ? ".browser" : ""
  if (mode === "seed") {
    env.RUN_M12_RECEIPT_CREDIT_BROWSER_SEED = "1"
    env.M12_RECEIPT_CREDIT_MANIFEST = path.join(scratch, "stoquify-receipt-credit-" + randomUUID() + ".json")
  }
  run(["node_modules/jest/bin/jest.js", "--runInBand", "--config", configFile, "--runTestsByPath",
    "services/accounting/__tests__/customer-receipt-credit" + suffix + ".postgres.test.ts"], env)
  if (mode === "seed") console.log("Private browser manifest path", env.M12_RECEIPT_CREDIT_MANIFEST)
}
main().catch(error => { console.error(String(error.message).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[private database]")); process.exitCode = 1 })
