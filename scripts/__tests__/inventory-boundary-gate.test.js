const fs = require("fs")
const os = require("os")
const path = require("path")
const { spawnSync } = require("child_process")
const { createHash } = require("node:crypto")

const gatePath = process.env.INVENTORY_GATE_TEST_PATH || path.resolve(__dirname, "../inventory-boundary-gate.js")

function writeFile(root, relativePath, contents) {
  const target = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, contents, "utf8")
}

describe("inventory boundary gate", () => {
  it("classifies only the retained source at the pinned path and keeps scanning evidence directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-review-"))
    try {
      const file = "what-next/workflow-modernization/2026-09-05-run-01/evidence/source-reversal-before-inventory-7626709c-c422-4302-a71c-5a2224db92d8/inventory-adjustment-reversal.service.ts"
      const original = fs.readFileSync(path.resolve(__dirname, "../..", file), "utf8")
      const run = () => spawnSync(process.execPath, [gatePath, "--root", root, "--mode", "fail"], { encoding: "utf8" })
      writeFile(root, file, original)
      expect(run().status).toBe(0)
      writeFile(root, file, original + "\n// This content no longer matches the review.\n")
      expect(run().status).toBe(1)
      writeFile(root, file, original)
      writeFile(root, path.join(path.dirname(file), "new-copy.ts"), original)
      expect(run().status).toBe(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30000)

  it("rejects fixture target changes, URL overrides and a mismatched connected database", async () => {
    const { commandCenterTarget, retentionTarget, retentionLevel, verifyRetentionSql, verifySalesFixture } = require("../reviewed-stock-fixture-guards.cjs")
    const database = "stoquify_replay_command_center_phase10_abcd012345"
    const url = "postgresql://codex_fixture@127.0.0.1:55485/" + database + "?schema=public"
    expect(commandCenterTarget({ database, url }, 10)).toBe(url)
    expect(() => commandCenterTarget({ database, url }, 9)).toThrow()
    expect(() => commandCenterTarget({ database, url: url + "&host=external.invalid" }, 10)).toThrow()
    expect(() => commandCenterTarget({ database, url: url.replace("127.0.0.1", "external.invalid") }, 10)).toThrow()
    const target = { database: "stoquify_pos_audit_20261018_d5f8832f3f", user: "retention_fixture", host: "localhost", port: 61862 }
    expect(retentionTarget(target)).toMatch(/^postgresql:\/\/retention_fixture@localhost:61862\//)
    expect(() => retentionTarget({ ...target, port: "61862?host=external.invalid" })).toThrow()
    const fixture = { organizationId: "p08-manager-abc123def456", itemId: "p08-item-abc123def456", locationId: "p08-location-abc123def456" }
    const key = { itemId_locationId: { itemId: fixture.itemId, locationId: fixture.locationId } }
    expect(retentionLevel(fixture)).toEqual(key)
    expect(() => retentionLevel({ ...fixture, itemId: undefined })).toThrow()
    expect(() => retentionLevel({ ...fixture, locationId: "p08-location-0123456789ab" })).toThrow()
    const connection = (name, role) => ({ query: async () => ({ rows: [{ name, role }] }) })
    await expect(verifyRetentionSql(connection(target.database, target.user), target)).resolves.toBeUndefined()
    await expect(verifyRetentionSql(connection("other", target.user), target)).rejects.toThrow()
    await expect(verifyRetentionSql(connection(target.database, "other"), target)).rejects.toThrow()
    const id = "bb00000001"
    const sales = "postgresql://sales_accounting_fixture@127.0.0.1:56612/stoquify_auth_sales_20261108_" + id
    const connected = overrides => ({ $queryRaw: async () => [{ name: "stoquify_auth_sales_20261108_" + id,
      role: "sales_accounting_fixture", address: "127.0.0.1", port: 56612, schema: "public", ...overrides }] })
    for (const mismatch of [{ name: "different" }, { role: "other" }, { port: 5432 }, { address: "10.1.1.1" }, { schema: "other" }]) {
      await expect(verifySalesFixture(connected(mismatch), id, sales)).rejects.toThrow(/identity/)
    }
    await expect(verifySalesFixture(connected(), id, sales)).resolves.toBeUndefined()
  })

  it("invalidates a reviewed fixture when its source or a transitive guard changes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-boundary-gate-"))
    try {
      const fixture = "async function fixture(db) { await db.inventoryLevel.create({}) }\n"
      const guard = "module.exports = () => { throw new Error('guard') }\n"
      const hash = text => createHash("sha256").update(text).digest("hex")
      writeFile(root, "scripts/boost-pos-demo-stock.ts", fixture)
      writeFile(root, "scripts/disposable-fixture-guard.js", guard)
      writeFile(root, "scripts/inventory-boundary-fixtures.json", JSON.stringify({ version: 1, fixtures: [{
        file: "scripts/boost-pos-demo-stock.ts", sha256: hash(fixture), reason: "Synthetic test of hash binding only.",
        guards: [{ file: "scripts/disposable-fixture-guard.js", sha256: hash(guard) }],
      }] }))
      const run = () => spawnSync(process.execPath, [gatePath, "--root", root, "--mode", "fail"], { encoding: "utf8" })
      expect(run().status).toBe(0)
      const manifestPath = path.join(root, "scripts/inventory-boundary-fixtures.json")
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      const altered = JSON.parse(JSON.stringify(manifest))
      altered.fixtures[0].guards = []
      fs.writeFileSync(manifestPath, JSON.stringify(altered))
      expect(run().status).toBe(1)
      altered.fixtures[0].guards = [{ file: "scripts/unrelated.js", sha256: hash(guard) }]
      writeFile(root, "scripts/unrelated.js", guard)
      fs.writeFileSync(manifestPath, JSON.stringify(altered))
      expect(run().status).toBe(1)
      fs.writeFileSync(manifestPath, JSON.stringify(manifest))
      writeFile(root, "scripts/disposable-fixture-guard.js", "module.exports = () => true\n")
      expect(run().status).toBe(1)
      writeFile(root, "scripts/disposable-fixture-guard.js", guard)
      writeFile(root, "scripts/boost-pos-demo-stock.ts", fixture + "// changed fixture\n")
      expect(run().status).toBe(1)
      writeFile(root, "scripts/boost-pos-demo-stock.ts", fixture)
      writeFile(root, "scripts/unreviewed-copy.js", fixture)
      expect(run().status).toBe(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
  it("ignores generated Next output while preserving runtime stock mutation findings", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-boundary-gate-"))
    try {
      writeFile(
        root,
        ".next-slice410/server/app/[locale]/dashboard/payroll/page.js",
        "async function generated(db) { await db.inventoryLevel.create({ data: {} }) }\n",
      )
      writeFile(
        root,
        "runtime-stock.js",
        "async function runtime(db) { await db.inventoryLevel.create({ data: {} }) }\n",
      )

      const result = spawnSync(process.execPath, [gatePath, "--root", root, "--mode", "report"], {
        encoding: "utf8",
      })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain("runtime-stock.js")
      expect(result.stdout).not.toContain(".next-slice410")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("ignores Codex certification workspaces while preserving the candidate source tree", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-boundary-gate-"))
    try {
      writeFile(
        root,
        ".codex-tmp/release-candidate/source/runtime-stock.js",
        "async function copied(db) { await db.inventoryLevel.create({ data: {} }) }\n",
      )
      writeFile(
        root,
        "services/runtime-stock.js",
        "async function runtime(db) { await db.inventoryLevel.create({ data: {} }) }\n",
      )

      const result = spawnSync(process.execPath, [gatePath, "--root", root, "--mode", "report"], {
        encoding: "utf8",
      })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain("services/runtime-stock.js")
      expect(result.stdout).not.toContain(".codex-tmp")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects a demo marker without reviewed disposable database guards", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-boundary-gate-"))
    try {
      writeFile(
        root,
        "scripts/local-e2e-fixture.js",
        "// @inventory-boundary-demo-script\nasync function seed(db) { await db.inventoryLevel.create({ data: {} }) }\n",
      )

      const result = spawnSync(process.execPath, [gatePath, "--root", root, "--mode", "fail"], {
        encoding: "utf8",
      })

      expect(result.status).toBe(1)
      expect(result.stdout).toContain("Active violations: 1")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("detects multiline and literal bracket stock writes, while ignoring comments and strings", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-boundary-gate-"))
    try {
      writeFile(root, "services/rogue.js", `
        db.inventoryLevel
          .update({})
        db["inventoryTransaction"]["create"]({})
        db.inventoryLevel?.deleteMany({})
        // db.inventoryLevel.create({})
        const example = "db.inventoryLevel.create({})"
      `)
      const result = spawnSync(process.execPath, [gatePath, "--root", root, "--mode", "fail"], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("Active violations: 3")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("fails every configured direct mutation outside the inventory kernel while preserving the kernel allowlist", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-boundary-gate-"))
    try {
      const directMutations = [
        "db.inventoryLevel.create({})",
        "db.inventoryLevel.createMany({})",
        "db.inventoryLevel.createManyAndReturn({})",
        "db.inventoryLevel.update({})",
        "db.inventoryLevel.updateMany({})",
        "db.inventoryLevel.updateManyAndReturn({})",
        "db.inventoryLevel.upsert({})",
        "db.inventoryLevel.delete({})",
        "db.inventoryLevel.deleteMany({})",
        "db.inventoryTransaction.create({})",
        "db.inventoryTransaction.createMany({})",
        "db.inventoryTransaction.createManyAndReturn({})",
        "db.inventoryTransaction.update({})",
        "db.inventoryTransaction.updateMany({})",
        "db.inventoryTransaction.updateManyAndReturn({})",
        "db.inventoryTransaction.upsert({})",
        "db.inventoryTransaction.delete({})",
        "db.inventoryTransaction.deleteMany({})",
      ].join("\n")
      writeFile(root, "services/inventory/kernel-writer.cts", directMutations)
      writeFile(root, "services/rogue-stock-writer.mts", directMutations)
      const jsonOut = path.join(root, "boundary-report.json")

      const result = spawnSync(
        process.execPath,
        [gatePath, "--root", root, "--mode", "fail", "--json-out", jsonOut],
        { encoding: "utf8" },
      )
      const report = JSON.parse(fs.readFileSync(jsonOut, "utf8"))

      expect(result.status).toBe(1)
      expect(result.stdout).toContain("Active violations: 18")
      expect(result.stderr).toContain("Inventory boundary failed: 18")
      expect(report.summary).toEqual({
        totalFindings: 36,
        activeViolationCount: 18,
        allowedFindingCount: 18,
        byClassification: { UNKNOWN_STOCK_MUTATION: 18 },
      })
      expect(
        report.findings.filter((finding) => finding.file === "services/inventory/kernel-writer.cts"),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            allowed: true,
            classification: "ALLOWED_INVENTORY_KERNEL",
          }),
        ]),
      )
      expect(
        report.findings.filter((finding) => finding.file === "services/rogue-stock-writer.mts"),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            allowed: false,
            classification: "UNKNOWN_STOCK_MUTATION",
          }),
        ]),
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
