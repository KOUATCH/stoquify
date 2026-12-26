// Runs against an already-running isolated Stoquify app backed by the selected
// migrated test database. The fixture checks the database identity before writing.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function main() {
  const tracked = process.argv.includes("--tracked");
  const shortage = process.argv.includes("--shortage");
  const damage = process.argv.includes("--damage");
  assert.ok([tracked, shortage, damage].filter(Boolean).length <= 1, "Select one release fixture per run");
  const base = new URL(process.env.TRANSFER_BROWSER_BASE || "");
  const url = new URL(process.env.DATABASE_URL || "");
  const database = process.env.TRANSFER_BROWSER_DATABASE || "";
  assert.equal(base.hostname, "127.0.0.1");
  assert.equal(base.protocol, "http:");
  assert.equal(base.pathname, "/");
  assert.equal(url.hostname, "127.0.0.1");
  if (damage) {
    assert.match(database, /^stoquify_transfer_damage_test_[a-f0-9]{8}$/);
    assert.equal(url.port, process.env.TRANSFER_DAMAGE_TEST_PORT);
    assert.equal(process.env.TRANSFER_DAMAGE_TEST_DATABASE, database);
  } else {
    assert.match(database, /^stoquify_(?:pos_audit|transfer_test)_[a-z0-9_]+$/);
  }
  assert.equal(url.pathname, "/" + database);
  assert.equal(url.searchParams.get("schema") || "public", "public");
  const root = path.resolve(__dirname, "..");
  const manifest = path.join(
    os.tmpdir(),
    (damage ? "stoquify-damage-" : "stoquify-transfer-") + randomUUID() + ".json",
  );
  const env = {
    ...process.env,
    NODE_ENV: "test",
    RUN_TRANSFER_SHORTAGE_BROWSER: shortage ? "1" : "0",
    RUN_TRANSFER_DAMAGE_BROWSER: damage ? "1" : "0",
    TRANSFER_DAMAGE_BROWSER_MANIFEST: damage ? manifest : undefined,
    TRANSFER_DAMAGE_BROWSER_BASE: damage ? base.origin : undefined,
    RUN_TRANSFER_BROWSER_FIXTURE: "1",
    RUN_TRANSFER_TRACKING_BROWSER: tracked ? "1" : "0",
    TRANSFER_BROWSER_MANIFEST: manifest,
  };
  function run(args) {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      env,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }
  try {
    const setup = run([
      "node_modules/jest/bin/jest.js",
      "--config",
      "jest.workflow-repairs-postgres.config.cjs",
      "--testMatch=**/*.postgres.test.ts",
      "--runInBand",
      "--no-cache",
      "--runTestsByPath",
      damage ? "services/inventory/__tests__/transfer-damage-browser.postgres.test.ts" :
        shortage ? "services/inventory/__tests__/transfer-shortage-browser.postgres.test.ts" : "services/inventory/__tests__/stock-transfer-containment-browser.postgres.test.ts",
    ]);
    if (setup !== 0) return setup;
    assert.ok(fs.existsSync(manifest), "The transfer fixture did not run");
    return run([
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      damage ? "playwright.transfer-damage.config.ts" : "playwright.transfer-containment.config.ts",
      ...(tracked ? ["--grep", "tracked custody keeps"] : []),
    ]);
  } finally {
    fs.rmSync(manifest, { force: true });
  }
}

if (require.main === module) process.exitCode = main();
