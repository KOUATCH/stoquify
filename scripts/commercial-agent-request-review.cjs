// Offline Phase 8 review. Browser groups support counting writes, not pairing
// individual requests or proving commits. The separate drill checks database state.
const fs = require("node:fs")
const path = require("node:path")
const { isDeepStrictEqual: equal } = require("node:util")

function check(ok, category) {
  if (!ok) throw new Error("Request evidence rejected: " + category)
}
const shape = (row, fields) => row && typeof row === "object" &&
  equal(Object.keys(row).sort(), fields.split(" ").sort())
const count = n => Number.isSafeInteger(n) && n >= 0
const utc = t => typeof t === "string" && Number.isFinite(Date.parse(t)) && new Date(t).toISOString() === t

function reviewRequests(mode, report, rows) {
  check(["finance", "operations", "drill"].includes(mode), "mode")
  const route = mode === "finance" ? "finance" : "operations"
  const logins = { finance: 2, operations: 3, drill: 1 }[mode]
  const loss = Number(mode === "drill")
  const faults = loss ? ["failed", "missingResponse"] : []
  check(shape(report, "startUtc totals groups blockers issues") && utc(report.startUtc) &&
    equal(report.blockers, faults) && Array.isArray(report.issues) && report.issues.length === loss, "browser faults")
  const { totals, groups } = report
  check(groups && typeof groups === "object" && !Array.isArray(groups) && Array.isArray(rows), "records")
  check(shape(totals, "contexts pages pageErrors requests responses finished failed pending redirects httpErrors missingResponses") &&
    Object.values(totals).every(count) && totals.contexts === logins && totals.pages >= logins &&
    !totals.pageErrors && !totals.pending && !totals.httpErrors && totals.failed === loss &&
    totals.missingResponses === loss && totals.finished === totals.requests - loss &&
    totals.responses === totals.finished && totals.redirects <= totals.requests, "browser totals")
  if (loss) {
    const [issue] = report.issues
    check(shape(issue, "id page method route kind startedMs redirectedFrom status state endedMs failure faults nearbyNavigations") &&
      count(issue.id) && issue.id > 0 && issue.id <= totals.requests && issue.page === 1 &&
      issue.route === route && issue.method === "POST" && issue.kind === "action" && issue.redirectedFrom === null &&
      issue.state === "failed" && issue.failure === "net::ERR_FAILED" && issue.status === null &&
      count(issue.startedMs) && count(issue.endedMs) && issue.startedMs <= issue.endedMs &&
      equal(issue.faults, faults) && equal(issue.nearbyNavigations, []), "lost acknowledgement")
  }
  let requests = 0, actions = 0, failed = 0, navigations = 0
  for (const [group, n] of Object.entries(groups)) {
    check(count(n) && n > 0, "browser count")
    requests += n
    if (group === route + " POST action 200 finished") actions += n
    else if (group === route + " POST action no-response failed") failed += n
    else {
      // Cache hits and automatic redirects need not have matching server rows.
      check(/^(operations|finance|api|next|other) (GET|HEAD|OPTIONS) (asset|navigation|component|prefetch|data) [23]\d\d finished$/.test(group) &&
        !(group.includes(" OPTIONS ") && group.endsWith(" 304 finished")), "browser group")
      if (group === route + " GET navigation 200 finished") navigations += n
    }
  }
  check(requests === totals.requests && failed === loss && navigations >= logins && actions >= (loss ? 3 : 1), "browser coverage")

  const open = new Map()
  let starts = 0, actionPosts = 0, loginPosts = 0, notModified = 0
  for (const row of rows) {
    check(shape(row, "id method route kind atUtc event reason status complete writableFinished elapsedMs") &&
      utc(row.atUtc) && count(row.elapsedMs) && ["operations","finance","api","auth","next","other"].includes(row.route) &&
      ["action","document","rsc","rsc-prefetch","prefetch","other"].includes(row.kind), "server schema")
    if (row.event === "start") {
      check(row.id === ++starts && row.reason === "request-start" && row.status === null &&
        row.writableFinished === false && typeof row.complete === "boolean", "server start")
      open.set(row.id, row)
      continue
    }
    const start = open.get(row.id)
    check(start && start.method === row.method && start.route === row.route && start.kind === row.kind &&
      start.atUtc <= row.atUtc && start.elapsedMs <= row.elapsedMs && row.event === "finish" &&
      ["response-finish","response-close"].includes(row.reason) &&
      row.complete === true && row.writableFinished === true, "server finish")
    if (row.status === 304) {
      check(["GET","HEAD"].includes(row.method) && row.kind !== "action" && row.route !== "auth", "conditional read")
      notModified++
    } else check(row.status === 200, "server status")
    open.delete(row.id)
    if (row.method === "POST") {
      check(start.atUtc >= report.startUtc, "run window")
      if (row.route === "auth" && row.kind === "other") loginPosts++
      else {
        check(row.route === route && row.kind === "action", "unexpected POST")
        actionPosts++
      }
    } else check(row.kind !== "action" && ["GET","HEAD","OPTIONS"].includes(row.method), "unexpected method")
  }
  check(!open.size && loginPosts === logins && actionPosts === actions + failed, "server coverage")
  return { mode, browserRequests: requests, serverRequests: starts, actionPosts, loginPosts, notModified,
    browserRedirects: totals.redirects, plannedLostAcks: failed }
}

function reviewRun(mode, directory) {
  const read = file => fs.readFileSync(path.join(directory, file), "utf8")
  let report, rows
  try {
    report = JSON.parse(read(mode === "finance" ? "finance-requests.json" : "operations-requests.json"))
    rows = read("server-requests.jsonl").trimEnd().split(/\r?\n/).map(line => JSON.parse(line))
  } catch { throw new Error("Request evidence missing or unreadable") }
  return reviewRequests(mode, report, rows)
}

if (require.main === module) {
  try { console.log(JSON.stringify(reviewRun(process.argv[2], process.argv[3]))) }
  catch (error) {
    console.error(error.message.startsWith("Request evidence ") ? error.message : "Request evidence rejected")
    process.exitCode = 1
  }
}
module.exports = { reviewRequests, reviewRun }
