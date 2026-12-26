// Synthetic probe records only. No application, files, browser or server.
const test = require("node:test")
const assert = require("node:assert/strict")
const { reviewRequests } = require("../commercial-agent-request-review.cjs")

function run(mode = "finance") {
  const startUtc = "2026-12-18T10:00:00.000Z"
  const contexts = { operations: 3, finance: 2, drill: 1 }[mode]
  const route = mode === "finance" ? "finance" : "operations"
  const failed = Number(mode === "drill")
  const requests = contexts + 7
  const blockers = failed ? ["failed","missingResponse"] : []
  const groups = { "next GET asset 200 finished": 2, "other GET navigation 307 finished": 1,
    [route + " GET navigation 200 finished"]: contexts, [route + " POST action 200 finished"]: 4 - failed }
  if (failed) groups[route + " POST action no-response failed"] = 1
  const report = { startUtc, groups, blockers,
    totals: { contexts, pages: contexts, requests, finished: requests - failed, responses: requests - failed,
      redirects: 1, failed, missingResponses: failed, pageErrors: 0, pending: 0, httpErrors: 0 },
    issues: failed ? [{ id: 5, page: 1, method: "POST", route, kind: "action", startedMs: 10, endedMs: 18,
      redirectedFrom: null, status: null, state: "failed", failure: "net::ERR_FAILED", faults: blockers,
      nearbyNavigations: [] }] : [] }
  const starts = Array.from({ length: contexts + 4 }, (_, i) => ({
    id: i + 1, method: "POST", route: i < contexts ? "auth" : route, kind: i < contexts ? "other" : "action",
    atUtc: startUtc, event: "start", reason: "request-start", status: null, complete: false,
    writableFinished: false, elapsedMs: 0,
  }))
  const rows = starts.concat(starts.map(row => ({ ...row, event: "finish", reason: "response-finish",
    status: 200, complete: true, writableFinished: true })).reverse())
  return { report, rows, review: () => reviewRequests(mode, report, rows) }
}

test("counts the right logins and actions without pairing cached reads or browser redirects", () => {
  for (const [mode, loginPosts] of [["finance",2], ["operations",3], ["drill",1]]) {
    assert.deepEqual(run(mode).review(), { mode, loginPosts, actionPosts: 4, plannedLostAcks: Number(mode === "drill"),
      browserRequests: loginPosts + 7, serverRequests: loginPosts + 4, browserRedirects: 1, notModified: 0 })
  }
})

test("counts only completed HTTP 304 conditional reads and keeps actions and authentication at 200", () => {
  const { rows, report, review } = run()
  for (const method of ["GET","HEAD"]) {
    const read = { id: rows.length / 2 + 1, method, route: "other", kind: "other" }
    rows.push({ ...rows[0], ...read }, { ...rows.at(-1), ...read, status: 304 })
  }
  assert.equal(review().notModified, 2)
  for (const change of [{ method: "OPTIONS" }, { kind: "action" }, { route: "auth" }]) {
    const altered = rows.map(row => row.id === 7 ? { ...row, ...change } : row)
    assert.throws(() => reviewRequests("finance", report, altered), /conditional read/)
  }
  rows.at(-1).writableFinished = false
  assert.throws(review, /server finish/)
})

test("requires unique, paired and complete HTTP 200 POST finishes, including the planned drill POST", () => {
  for (const change of [
    rows => rows.pop(), rows => rows.push(rows.at(-1)), rows => rows.unshift(rows[0]),
    rows => rows[5].route = "finance", rows => rows[5].kind = "document", rows => rows[5].method = "GET",
    rows => rows[5].event = "aborted", rows => rows[5].complete = false,
    rows => rows[5].writableFinished = false, rows => rows[5].status = 307,
    rows => rows[5].status = 304, rows => rows.at(-1).status = 304,
    rows => { rows.splice(5,1); rows.splice(4,1) },
  ]) {
    const { rows, review } = run("drill")
    change(rows)
    assert.throws(review, /rejected/)
  }
})

test("rejects wrong login counts, missing actions, extra faults and unredacted fields", () => {
  for (const change of [
    ({ rows }) => { for (const row of rows) if (row.id === 2) Object.assign(row, { route: "finance", kind: "action" }) },
    ({ report }) => { report.groups["next GET asset 200 finished"] += 4; delete report.groups["finance POST action 200 finished"] },
    ({ report }) => report.totals.pageErrors++, ({ report }) => report.totals.pending++,
    ({ report }) => report.totals.requests++, ({ report }) => report.blockers.push("requestTimeout"),
    ({ report }) => report.groups["private"] = 1, ({ rows }) => rows[0].body = "private",
    ({ report }) => report.url = "private", ({ report }) => report.groups = null,
  ]) {
    const evidence = run()
    change(evidence)
    assert.throws(evidence.review, error => /rejected/.test(error.message) && !error.message.includes("private"))
  }
})

test("only drill accepts the single known failed operations action without a browser response", () => {
  const { report, rows } = run("drill")
  assert.throws(() => reviewRequests("operations",report,rows), /rejected/)
  for (const change of [{ failure: "net::ERR_ABORTED" }, { status: 200 }, { kind: "navigation" }, { route: "finance" }]) {
    const evidence = run("drill")
    Object.assign(evidence.report.issues[0], change)
    assert.throws(evidence.review, /rejected/)
  }
})
