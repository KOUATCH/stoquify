// Synthetic events only. No browser, credentials, files or network calls.
const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { createRequestProbe } = require("../../tests/e2e/commercial-agent-request-probe.cjs")

function fixture() {
  const context = new EventEmitter()
  const page = new EventEmitter()
  context.pages = () => [page]
  const probe = createRequestProbe()
  probe.observe(context)
  const send = (overrides = {}) => {
    const req = {
      url: () => "http://127.0.0.1:38487/fr/dashboard/commercial-agents/finance?token=private",
      headers: () => ({ "next-action": "private", cookie: "private" }),
      method: () => "POST", resourceType: () => "fetch",
      isNavigationRequest: () => false, redirectedFrom: () => null,
      frame: () => ({ page: () => page }),
      failure: () => ({ errorText: "net::ERR_ABORTED" }), ...overrides,
    }
    context.emit("request", req)
    return {
      req, response: status => context.emit("response", { request: () => req, status: () => status }),
      finish: () => context.emit("requestfinished", req),
      fail: () => context.emit("requestfailed", req),
    }
  }
  return { context, page, probe, send }
}

const navigation = { method: () => "GET", isNavigationRequest: () => true }

test("counts observed redirects and successful actions once, without body or header values", async () => {
  const { context, probe, send } = fixture()
  probe.observe(context)
  const first = send(navigation)
  first.response(307)
  first.finish()
  const second = send({ ...navigation, redirectedFrom: () => first.req })
  second.response(200)
  second.finish()
  const write = send()
  write.response(200)
  write.finish()
  const result = await probe.finish()
  assert.deepEqual(result.blockers, [])
  assert.equal(result.groups["finance POST action 200 finished"], 1)
  assert.equal(result.totals.finished, 3)
  assert.equal(result.totals.redirects, 1)
  assert.equal(context.listenerCount("request"), 0)
  assert.doesNotMatch(JSON.stringify(result), /private|cookie|next-action|https?:|token/)
})

test("an interrupted 200 response is a failure even alongside a new navigation", async () => {
  const { context, probe, send } = fixture()
  const write = send()
  write.response(200)
  const other = new EventEmitter()
  context.emit("page", other)
  const separate = send({ ...navigation, frame: () => ({ page: () => other }) })
  separate.response(200)
  separate.finish()
  const same = send(navigation)
  write.fail()
  same.response(200)
  same.finish()
  const result = await probe.finish()
  assert.deepEqual(result.blockers, ["failed"])
  assert.equal(result.totals.responses, 3)
  assert.equal(result.totals.failed, 1)
  assert.equal(result.issues[0].failure, "net::ERR_ABORTED")
  assert.deepEqual(result.issues[0].nearbyNavigations.map(n => n.id), [3])
})

test("surfaces missing responses, HTTP errors, unexpected origins and page errors with fixed categories", async () => {
  const { page, probe, send } = fixture()
  page.emit("pageerror", new Error("private"))
  const denied = send()
  denied.response(403)
  denied.finish()
  const failed = send({ url: () => "https://private.example.invalid/secret",
    frame: () => { throw new Error("private") }, method: () => "private",
    failure: () => ({ errorText: "private" }) })
  failed.fail()
  const result = await probe.finish()
  assert.deepEqual(result.blockers, ["externalRequest", "failed", "httpError", "missingResponse", "pageError"])
  assert.equal(result.totals.httpErrors, 1)
  assert.equal(result.totals.missingResponses, 1)
  assert.doesNotMatch(JSON.stringify(result), /private|secret|cookie|next-action|https?:|token/)
})

test("settling is bounded and a late successful response cannot erase the timeout", async () => {
  const { page, probe, send } = fixture()
  const write = send()
  assert.equal(await probe.settle(page, 0), false)
  write.response(200)
  write.finish()
  assert.equal(await probe.settle(page), true)
  assert.deepEqual((await probe.finish()).blockers, ["requestTimeout"])
})

test("navigation waits for late page activity and detects assets interrupted by a navigation already in progress", async () => {
  const { page, probe, send } = fixture()
  let settled = false
  const waiting = probe.settle(page).then(ok => { settled = true; return ok })
  await Promise.resolve()
  assert.equal(settled, false)
  const doc = send(navigation)
  const asset = send({ method: () => "GET", headers: () => ({}), resourceType: () => "image" })
  asset.fail()
  doc.response(200)
  doc.finish()
  assert.equal(await waiting, true)
  const result = await probe.finish()
  assert.equal(result.issues[0].assetType, "image")
  assert.equal(result.issues[0].nearbyNavigations[0].id, 1)
  assert.deepEqual(result.blockers, ["failed","missingResponse"])
})

test("an empty exercise or a missed request cannot pass", async () => {
  const { context, probe } = fixture()
  context.emit("requestfinished", {})
  assert.deepEqual((await probe.finish()).blockers, ["noAgentRequests", "untrackedCompletion"])
})
