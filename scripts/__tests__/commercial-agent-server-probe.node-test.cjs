const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const path = require("node:path")
const { observe, target } = require("../../tests/e2e/commercial-agent-server-probe.cjs")

function exchange(headers = {}, url = "/fr/dashboard/commercial-agents/finance?reference=private") {
  return {
    socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1", localPort: 38487 },
    request: Object.assign(new EventEmitter(), { complete: false, method: "POST", url, headers }),
    response: Object.assign(new EventEmitter(), { headersSent: false, statusCode: 200, writableFinished: false }),
  }
}

test("server probe distinguishes completed actions from interrupted responses and omits user data", () => {
  const rows = []
  const start = observe(row => rows.push(row))
  const completed = exchange({ "next-action": "private", cookie: "private" })
  const dropped = exchange({ rsc: "1", "next-router-prefetch": "1" }, "/en/dashboard/commercial-agents?_rsc=private")
  start(completed)
  start(dropped)
  dropped.request.complete = true
  dropped.response.emit("close")
  completed.request.complete = true
  completed.response.headersSent = true
  completed.response.writableFinished = true
  completed.response.emit("finish")
  completed.response.emit("close")
  assert.deepEqual(rows.map(r => [r.id, r.event, r.route, r.kind, r.status, r.complete, r.writableFinished]), [
    [1, "start", "finance", "action", null, false, false],
    [2, "start", "operations", "rsc-prefetch", null, false, false],
    [2, "aborted", "operations", "rsc-prefetch", null, true, false],
    [1, "finish", "finance", "action", 200, true, true],
  ])
  assert.ok(rows.every(r => Number.isFinite(Date.parse(r.atUtc)) && r.elapsedMs >= 0))
  assert.doesNotMatch(JSON.stringify(rows), /private|reference|cookie|dashboard|_rsc/)
})

test("only known interrupted actions receive labels and no header or file path escapes", () => {
  for (const [name, label] of [["loadAgentFinanceControl","loadAgentFinanceControl"],["private","unclassified"]]) {
    const rows = []
    const e = exchange({ "next-action": "private" })
    observe(row => rows.push(row), { private: { filename: "private/actions/commercial-agents/control.ts", exportedName: name } })(e)
    e.response.emit("close")
    assert.equal(rows[1].interruptedAction, label)
    assert.doesNotMatch(JSON.stringify(rows), /private|actions\/|control.ts/)
  }
})

test("incomplete uploads stay aborted even if a later close or finish fires", () => {
  const rows = []
  const e = exchange({ "next-action": "private" }, "/company/private/customer")
  e.request.method = "PRIVATE"
  observe(row => rows.push(row))(e)
  e.response.headersSent = true
  e.request.emit("aborted")
  e.response.emit("close")
  e.response.emit("finish")
  assert.equal(rows.length, 2)
  assert.equal(rows[1].event, "aborted")
  assert.equal(rows[1].reason, "request-aborted")
  assert.equal(rows[1].complete, false)
  assert.equal(rows[1].status, 200)
  assert.doesNotMatch(JSON.stringify(rows), /private|company|customer/i)
})

test("only the designated loopback listener and peer are observed", () => {
  for (const override of [{ localPort: 3000 }, { remoteAddress: "192.0.2.1" }, { localAddress: "0.0.0.0" }]) {
    const e = exchange()
    Object.assign(e.socket, override)
    observe(assert.fail)(e)
  }
})

test("refuses unrelated paths, database targets and unset run flags before opening a file", () => {
  const name = "stoquify_commercial_agent_test_f008abcd"
  const url = "postgresql://stoquify_test@127.0.0.1:55485/" + name + "?schema=public"
  const env = { HOSTNAME: "127.0.0.1", PORT: "38487", NODE_ENV: "production", RUN_COMMERCIAL_AGENT_POSTGRES: "1",
    COMMERCIAL_AGENT_TEST_DATABASE: name, DATABASE_URL: url, DIRECT_URL: url,
    COMMERCIAL_AGENT_RUN_DIR: path.resolve(__dirname, "../../.next/agent-changes-proof/commercial-agents-verification/phase8-f008abcd") }
  const remote = url.replace("127.0.0.1", "192.0.2.1")
  for (const override of [
    { RUN_COMMERCIAL_AGENT_POSTGRES: "" }, { HOSTNAME: "0.0.0.0" }, { PORT: "3000" },
    { DATABASE_URL: remote, DIRECT_URL: remote }, { DIRECT_URL: remote }, { SHADOW_DATABASE_URL: remote },
    { COMMERCIAL_AGENT_TEST_DATABASE: "live" }, { COMMERCIAL_AGENT_RUN_DIR: path.join(__dirname, "phase8-f008abcd") },
    { COMMERCIAL_AGENT_RUN_DIR: env.COMMERCIAL_AGENT_RUN_DIR.replace("phase8-", "phase7-") },
  ]) assert.equal(target({ ...env, ...override }), undefined)
})
