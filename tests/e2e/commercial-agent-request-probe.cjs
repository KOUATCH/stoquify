// Passive Playwright browser-context observation. The separate API login is
// asserted by each caller. Do not capture bodies, headers, URLs or error text.
const { performance } = require("node:perf_hooks")
const { setTimeout: delay } = require("node:timers/promises")

function describe(request) {
  const url = new URL(request.url())
  const local = url.origin === "http://127.0.0.1:38487"
  const route = !local ? "external"
    : /^\/(en|fr)\/dashboard\/commercial-agents\/finance\/?$/.test(url.pathname) ? "finance"
    : /^\/(en|fr)\/dashboard\/commercial-agents\/?$/.test(url.pathname) ? "operations"
    : url.pathname.startsWith("/_next/") ? "next"
    : url.pathname.startsWith("/api/") ? "api" : "other"
  const method = ["GET","POST","HEAD","OPTIONS","PATCH","DELETE","PUT"].includes(request.method())
    ? request.method() : "other"
  const keys = Object.keys(request.headers())
  const kind = request.isNavigationRequest() ? "navigation"
    : keys.includes("next-action") ? "action"
    : keys.includes("next-router-prefetch") ? "prefetch"
    : keys.includes("rsc") ? "component"
    : ["fetch","xhr","eventsource"].includes(request.resourceType()) ? "data" : "asset"
  return { method, route, kind }
}

function failureCode(request) {
  const code = request.failure()?.errorText
  return ["net::ERR_ABORTED", "net::ERR_CONNECTION_RESET", "net::ERR_CONNECTION_CLOSED",
    "net::ERR_FAILED", "net::ERR_TIMED_OUT", "net::ERR_INTERNET_DISCONNECTED"].includes(code) ? code : "other"
}

function createRequestProbe() {
  const startUtc = new Date().toISOString()
  const start = performance.now()
  const contexts = new Set()
  const pages = new Map()
  const subscriptions = []
  const requests = new WeakMap()
  const rows = []
  const blockers = new Set()
  let pageErrors = 0

  function listen(target, event, listener) {
    target.on(event, listener)
    subscriptions.push(() => target.off(event, listener))
  }

  function trackPage(page) {
    if (!pages.has(page)) {
      pages.set(page, pages.size + 1)
      listen(page, "pageerror", () => { pageErrors++ })
    }
    return pages.get(page)
  }

  function observe(context) {
    if (contexts.has(context)) return
    contexts.add(context)
    context.pages().forEach(trackPage)
    listen(context, "page", trackPage)
    listen(context, "request", request => {
      // The frame can be absent for a worker or a very early navigation.
      let page = null
      try { page = trackPage(request.frame().page()) } catch { /* No associated frame. */ }
      const previous = request.redirectedFrom()
      const row = {
        id: rows.length + 1, page, ...describe(request), startedMs: Math.round(performance.now() - start),
        redirectedFrom: previous ? requests.get(previous)?.id ?? 0 : null,
        status: null, state: "pending",
      }
      requests.set(request, row)
      rows.push(row)
    })
    listen(context, "response", response => {
      const row = requests.get(response.request())
      if (row) row.status = response.status()
      else blockers.add("untrackedResponse")
    })
    for (const event of ["requestfinished","requestfailed"]) {
      listen(context, event, request => {
        const row = requests.get(request)
        if (!row) return blockers.add("untrackedCompletion")
        row.endedMs = Math.round(performance.now() - start)
        row.state = event === "requestfinished" ? "finished" : "failed"
        if (row.state === "failed") {
          row.failure = failureCode(request)
          if (row.kind === "asset") {
            const type = request.resourceType()
            row.assetType = ["image","font","stylesheet","script","media"].includes(type) ? type : "other"
          }
        }
      })
    }
  }

  // Wait before intentionally leaving a page. Never intercept,
  // retry, drop or relabel a failed request, even if navigation overlapped it.
  async function settle(page, timeoutMs = 15000) {
    const id = page ? pages.get(page) : undefined
    if (page && !id) throw new Error("Page is outside the observed contexts")
    const until = performance.now() + timeoutMs
    // A finished action can schedule more requests on the next render. Wait
    // for a quiet interval, including requests that start during this wait.
    let quietSince = performance.now()
    let seen = rows.length
    const relevant = row => !id || !row.page || row.page === id
    while (true) {
      const now = performance.now()
      const pending = rows.some(row => relevant(row) && row.state === "pending")
      if (pending || rows.slice(seen).some(relevant)) quietSince = null
      if (!pending && quietSince === null) quietSince = now
      seen = rows.length
      if (quietSince !== null && now - quietSince >= 250) return true
      if (performance.now() >= until) {
        blockers.add("requestTimeout")
        return false
      }
      await delay(25)
    }
  }

  async function finish() {
    await settle()
    for (const unsubscribe of subscriptions) unsubscribe()
    const navigations = rows.filter(row => row.kind === "navigation")
    const totals = { contexts: contexts.size, pages: pages.size, pageErrors, requests: rows.length,
      responses: 0, finished: 0, failed: 0, pending: 0, redirects: 0, httpErrors: 0, missingResponses: 0 }
    const groups = {}
    const issues = []
    if (pageErrors) blockers.add("pageError")
    if (!rows.some(row => ["operations","finance"].includes(row.route))) blockers.add("noAgentRequests")
    for (const row of rows) {
      const key = [row.route, row.method, row.kind, row.status ?? "no-response", row.state].join(" ")
      groups[key] = (groups[key] || 0) + 1
      totals[row.state]++
      if (row.status !== null) totals.responses++
      if (row.redirectedFrom !== null) totals.redirects++
      const faults = []
      if (row.state !== "finished") faults.push(row.state)
      if (row.status === null) { totals.missingResponses++; faults.push("missingResponse") }
      if (row.status >= 400) { totals.httpErrors++; faults.push("httpError") }
      if (row.route === "external") faults.push("externalRequest")
      if (row.redirectedFrom === 0) faults.push("untrackedRedirect")
      if (!faults.length) continue
      for (const fault of faults) blockers.add(fault)
      const end = row.endedMs ?? Math.round(performance.now() - start)
      // Temporal association only. Never infer a safe cancellation or commit.
      const nearbyNavigations = navigations.filter(n => n.page && n.page === row.page && n.id !== row.id &&
        (n.endedMs ?? end) >= row.startedMs && n.startedMs <= end + 250)
        .map(n => ({ id: n.id, startRelativeToEndMs: n.startedMs - end, status: n.status, state: n.state }))
      issues.push({ ...row, faults, nearbyNavigations })
    }
    return { startUtc, totals, groups, blockers: [...blockers].sort(), issues }
  }

  return { observe, settle, finish }
}

module.exports = { createRequestProbe }
