// Local preview only. Simulate provisioning a private volume after the package
// has been sealed. Never use the source uploads or an existing storage mount.
const fs = require("node:fs")
const path = require("node:path")
const assert = require("node:assert/strict")
const { request } = require("@playwright/test")
const { target } = require("./commercial-agent-fixture.cjs")
const { inTestSnapshot } = require("../../scripts/commercial-agent-site-readback.cjs")

async function main() {
  const url = new URL(target())
  assert.equal(url.host, "127.0.0.1:55485")
  assert(/^\/stoquify_commercial_agent_test_f009[0-9a-f]{4}$/.test(url.pathname))
  assert.equal(process.env.AGENT_TEST_MEDIA, "1")
  const org = await inTestSnapshot(process.env.COMMERCIAL_AGENT_TEST_DATABASE, async client => {
    const { rows } = await client.query("SELECT id FROM organizations WHERE slug='commercial-agent-browser-fixture'")
    assert.equal(rows.length, 1)
    assert(/^[a-z0-9]+$/i.test(rows[0].id))
    return rows[0].id
  })
  const preview = path.resolve(__dirname, "../../.next-phase9-pilot/site-preview")
  const runtime = path.join(preview, "runtime")
  assert.equal(fs.realpathSync.native(runtime), runtime)
  assert.equal(JSON.parse(fs.readFileSync(path.join(preview, "local-only.json"), "utf8")).liveRelease, "HOLD")
  const storage = path.join(runtime, ".private")
  const uploads = path.join(storage, "uploads")
  const tenant = path.join(uploads, org)
  const file = path.join(tenant, "probe.png")
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")
  const origin = "http://127.0.0.1:38487"
  const client = await request.newContext({ baseURL: origin, maxRedirects: 0, timeout: 120000 })
  const uri = "/api/uploads/" + org + "/probe.png"
  const status = async (name, expected) => {
    const response = await client.get(name)
    assert.equal(response.status(), expected, "Media response status " + response.status() + ", expected " + expected)
    if (expected !== 200) assert(!(await response.body()).equals(png))
    return response
  }
  const created = []
  try {
    for (const folder of [storage, uploads, tenant]) {
      fs.mkdirSync(folder)
      created.push(folder)
    }
    fs.writeFileSync(file, png, { flag: "wx" })
    try {
      await status(uri, 401)
      const login = await client.post("/api/auth/sign-in/email", { headers: { origin }, data: {
        email: "commercial-agent-reviewer@example.invalid", password: process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD,
      } })
      assert.equal(login.status(), 200)
      await status("/api/uploads/another-test-org/probe.png", 403)
      const result = await status(uri, 200)
      assert.equal(result.headers()["cache-control"], "private, no-store")
      assert.equal(result.headers()["content-type"], "image/png")
      assert((await result.body()).equals(png))
    } finally {
      assert.equal(fs.realpathSync.native(file), file)
      assert(fs.readFileSync(file).equals(png))
      fs.unlinkSync(file)
    }
    await status(uri, 404)
    console.log("Media preview passed: anonymous 401, wrong organization 403, authorized private PNG 200, removed 404.")
  } finally {
    for (const folder of created.reverse()) fs.rmdirSync(folder)
    await client.dispose()
  }
}

if (require.main === module) main().catch(error => {
  console.error("Media rehearsal failed", error.name, error.stack?.split("\n").find(line => line.includes(" at ") && line.includes("site-media.cjs"))?.trim())
  if (error.message.startsWith("Media response status")) console.error(error.message)
  process.exitCode = 1
})
