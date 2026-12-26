const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { test } = require("node:test")

const directories = {
  7: "phase-7-release-2026-10-24",
  8: "phase-8-blocker-fixes-2026-10-25",
  9: "phase-9-parity-acceptance-2026-10-25",
  10: "phase-10-combined-release-2026-10-25",
}

// Load only the metadata readers under a fresh root. Never open a real pointer or client.
function fixtures(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stoquify-command-center-test-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const entries = {}
  for (const phase of [7, 8, 9, 10]) {
    const file = path.join("docs", "command-center", directories[phase], "environment.cjs")
    const copy = path.join(root, file)
    fs.mkdirSync(path.dirname(copy), { recursive: true })
    fs.copyFileSync(path.resolve(__dirname, "../..", file), copy)
    const { state, pointer } = require(copy)
    const suffix = String(phase).padStart(10, "0")
    const work = path.join(root, ".codex-tmp", "phase" + phase + "-" + suffix)
    fs.mkdirSync(work, { recursive: true })
    const database = (phase < 9 ? "stoquify_local_command_center_e2e_" : "stoquify_replay_command_center_phase" + phase + "_") + suffix
    const cluster = phase < 9 ? path.join(work, phase === 7 ? "cluster" : "cluster-retry") : entries[8].cluster
    const url = "postgresql://codex_fixture:" + "a".repeat(64) + "@127.0.0.1:55091/" + database + "?schema=public&connection_limit=12"
    const write = (metadata = {}, privateFields = {}) => {
      fs.writeFileSync(pointer, JSON.stringify({ work, cluster, database, dbPort: 55091, ...metadata }))
      fs.writeFileSync(path.join(work, "private.json"), JSON.stringify({ url, secrets: {}, ...privateFields }))
    }
    entries[phase] = { state, write, work, cluster, url }
    write()
  }
  return entries
}

test("fixture metadata cannot be replaced through private state or a redirected URL", (t) => {
  for (const { state, write, url } of Object.values(fixtures(t))) {
    assert.equal(state().url, url)
    for (const key of ["work", "cluster", "database", "dbPort"]) {
      write({}, { [key]: "changed" })
      assert.throws(state, /private state override/)
    }
    write({}, { secrets: { PGHOST: "external.invalid" } })
    assert.throws(state, /private environment key/)
    for (const changed of [
      url.replace("55091", "55092"),
      url.replace("127.0.0.1", "external.invalid"),
      url.replace("stoquify_", "unrelated_"),
      url.replace("codex_fixture", "another_user"),
      url + "&host=external.invalid",
    ]) {
      write({}, { url: changed })
      assert.throws(state, /private database URL/)
    }
    write({ database: "unrelated" })
    assert.throws(state, /Unexpected/)
    write({ cluster: "unrelated" })
    assert.throws(state, /cluster owner/)
    write()
  }
})

test("replays must use the phase 8 retry cluster, port and credentials", (t) => {
  const entries = fixtures(t)
  const owner = entries[8]
  for (const { state, write, url } of [entries[9], entries[10]]) {
    write({ dbPort: 55092 }, { url: url.replace("55091", "55092") })
    assert.throws(state, /cluster owner/)
    write({}, { url: url.replace("a".repeat(64), "b".repeat(64)) })
    assert.throws(state, /replay database URL/)
    write()
    owner.write({}, { cluster: "unrelated" })
    assert.throws(state, /private state override/)
    const cluster = path.join(owner.work, "cluster")
    owner.write({ cluster })
    assert.equal(owner.state().cluster, cluster)
    write({ cluster })
    assert.throws(state, /cluster owner/)
    owner.write()
    write()
  }
})
