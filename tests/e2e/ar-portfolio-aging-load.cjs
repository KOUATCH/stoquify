// Run against the seeded M11 fixture and a separately launched production build.
// The runner never seeds, migrates, or starts an application or database.
const assert = require("node:assert/strict")
const { readFile, readdir, writeFile } = require("node:fs/promises")
const { tmpdir } = require("node:os")
const path = require("node:path")
const { performance } = require("node:perf_hooks")
const { chromium } = require("@playwright/test")

const route = "/en/dashboard/finance/receivables"
const readGrants = ["dashboard.read", "finance.receivables.read"]
const thresholds = { open: 3000, next: 2000 }
const timeout = 90_000
const freshTrafficWindow = () => new Promise(resolve => setTimeout(resolve, 61_000))

function safeError(error) {
  // Playwright's multiline transport diagnostics can include signed cookies.
  return String(error.message).replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/)[0]
    .replace(/(?:https?|postgres(?:ql)?):\/\/\S+/gi, "[local route]")
    .replace(/(?:cookie|authorization|password|token)\s*[:=].*$/i, "[private header]").slice(0, 350)
}

function summarize(samples, targetMs) {
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = percentile => sorted[Math.ceil(percentile * sorted.length) - 1]
  return {
    samples: sorted.length, p50Ms: rank(0.5), p95Ms: rank(0.95), maxMs: rank(1),
    targetMs, withinTarget: sorted.filter(ms => ms <= targetMs).length,
    pass: rank(0.95) <= targetMs,
  }
}

async function prepareRequest(phase, request) {
  let response = await request()
  for (let retry = 0; response.status() === 429 && retry < 3; retry++) {
    const headers = response.headers()
    const waitSeconds = Number(headers["retry-after"] ?? headers["x-retry-after"])
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 120) break
    console.log(JSON.stringify({ phase, status: 429, retryAfterSeconds: waitSeconds }))
    await new Promise(resolve => setTimeout(resolve, (waitSeconds + 1) * 1000))
    response = await request()
  }
  return response
}

async function signedReader(browser, origin, login, orgId) {
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 1280, height: 900 } })
  const loginResponse = await prepareRequest("setup-login", () => context.request.post("/api/auth/sign-in/email", { data: login, headers: { Origin: origin }, timeout }))
  assert.equal(loginResponse.status(), 200, "Normal email sign-in failed")
  const response = await prepareRequest("setup-permissions", () => context.request.get("/api/me/permissions", { timeout, maxRetries: 1 }))
  assert.equal(response.status(), 200, "Authenticated permissions request failed")
  const actor = await response.json()
  assert.equal(actor.organizationId, orgId)
  assert.ok(actor.userId)
  assert.deepEqual([...actor.permissions].sort(), readGrants)
  const cookie = (await context.cookies()).find(item => /session[_-]token$/i.test(item.name))
  assert.ok(cookie?.value, "Missing signed session cookie")
  if (process.env.AR_PILOT_OPERATIONAL_PROFILE === "1") {
    await context.addInitScript(() => {
      if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) return
      const stats = { count: 0, longestMs: 0, totalMs: 0 }
      window[Symbol.for("stoquify.pilot.longtasks")] = stats
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          stats.count++
          stats.longestMs = Math.max(stats.longestMs, Math.round(entry.duration))
          stats.totalMs += Math.round(entry.duration)
        }
      })
      observer.observe({ type: "longtask", buffered: true })
    })
  }
  const page = await context.newPage()
  page.setDefaultTimeout(timeout)
  return { context, page, userId: actor.userId, organizationId: orgId, session: cookie.value }
}

function expectedRefs(count) {
  const start = count === 40 ? 1 : 2
  return Array.from({ length: count }, (_, index) => "M11-INV-" + String(start + index).padStart(4, "0"))
}

// Exercise Chrome's rendered interface. Keep all readiness conditions in one browser
// frame, including the currency balances, exact invoice links, and visible row count.
async function visiblePage(page, count, pageNumber, baseline, readyTimeout = timeout) {
  const handle = await page.waitForFunction(({ count, pageNumber, baseline, allowed }) => {
    function visible(node) {
      return !!node?.getClientRects().length && getComputedStyle(node).visibility !== "hidden"
    }
    function hasBalance(currency, amount) {
      const section = document.querySelector('section[aria-label="' + currency + '"]')
      if (!section) return false
      const label = [...section.querySelectorAll("div")].find(el => !el.childElementCount && el.textContent.trim() === "Outstanding")
      const value = label?.parentElement?.nextElementSibling
      return visible(value) && value.textContent.trim() === amount + " " + currency
    }
    const summary = [...document.querySelectorAll("p[aria-live]")].find(el => el.textContent.trim() === count + " matching invoices")
    if (!visible(summary) || !hasBalance("USD", "792.00") || !hasBalance("XAF", count === 40 ? "2,005.00" : "1,904.75")) return false
    const links = [...document.querySelectorAll('button[aria-label^="Invoice detail: M11-INV-"]')]
    const refs = links.map(el => el.textContent.trim())
    if (refs.length !== (pageNumber === 1 ? 25 : count - 25) || !links.every(visible)) return false
    if (new Set(refs).size !== refs.length || !refs.every(ref => allowed.includes(ref))) return false
    if (baseline && refs.some((ref, i) => ref !== baseline[i])) return false
    const navigation = performance.getEntriesByType("navigation")[0]
    return {
      refs, navigationToVisibleMs: Math.round(performance.now()),
      responseStartMs: Math.round(navigation?.responseStart || 0),
      domInteractiveMs: Math.round(navigation?.domInteractive || 0),
      responseEndMs: Math.round(navigation?.responseEnd || 0),
      documentTransferBytes: navigation?.transferSize || 0,
      documentDecodedBytes: navigation?.decodedBodySize || 0,
      firstContentfulPaintMs: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0),
      longTasks: window[Symbol.for("stoquify.pilot.longtasks")],
    }
  }, { count, pageNumber, baseline, allowed: expectedRefs(count) }, { timeout: readyTimeout, polling: "raf" }).catch(async error => {
    const state = await page.evaluate(() => ({
      route: location.pathname, invoiceButtons: document.querySelectorAll('button[aria-label^="Invoice detail: M11-INV-"]').length,
      usdCard: Boolean(document.querySelector('section[aria-label="USD"]')),
      xafCard: Boolean(document.querySelector('section[aria-label="XAF"]')),
      reportUnavailable: document.body.innerText.includes("Invoice evidence is unavailable"),
    })).catch(() => ({}))
    throw new Error("Aging rows were unavailable for count " + count + ", page " + pageNumber + " " + JSON.stringify(state), { cause: error })
  })
  const ready = performance.now()
  const observed = await handle.jsonValue()
  await handle.dispose()
  return { observed, ready }
}

async function paintedPage(page, count, number, baseline) {
  const first = await visiblePage(page, count, number, baseline)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return visiblePage(page, count, number, first.observed.refs)
}

function isPermissionRequest(request) {
  const url = new URL(request.url())
  return url.pathname === "/api/me/permissions" && url.origin === new URL(process.env.AR_PORTFOLIO_BROWSER_BASE).origin
}

async function verifyPermissionResponse(response, reader) {
  assert.ok(response, "The visit's permission request did not finish")
  assert.equal(response.status(), 200, "The signed visit did not receive an authorized permission response")
  const authority = await response.json()
  assert.ok(authority.userId === reader.userId && authority.organizationId === reader.organizationId, "The signed visit changed actor or organization")
  assert.deepEqual([...authority.permissions].sort(), readGrants)
}

async function openFirst(page, baseline, reader) {
  const start = performance.now()
  const grantResponse = reader ? page.waitForRequest(isPermissionRequest, { timeout }).then(request => request.response()) : Promise.resolve(null)
  const [response, grant] = await Promise.all([page.goto(route, { waitUntil: "commit" }), grantResponse])
  let permissionVerifiedMs
  if (reader) {
    await verifyPermissionResponse(grant, reader)
    permissionVerifiedMs = Math.round(performance.now() - start)
  }
  const { observed, ready } = reader ? await paintedPage(page, 39, 1, baseline) : await visiblePage(page, 39, 1, baseline)
  assert.equal(response.status(), 200)
  assert.equal(new URL(page.url()).searchParams.get("page"), null)
  return { ...observed, permissionVerifiedMs, elapsedMs: Math.round(ready - start) }
}

async function clickNext(page, count, firstRefs, baseline, reader) {
  const originalDocument = reader ? await page.evaluate(() => performance.timeOrigin) : null
  let permissionRequest
  const observe = request => { if (isPermissionRequest(request)) permissionRequest = request }
  if (reader) page.on("request", observe)
  try {
    const start = performance.now()
    const target = { name: "Go to next page", exact: true }
    await page.getByRole("link", target).or(page.getByRole("button", target)).click()
    let view = await visiblePage(page, count, 2, baseline)
    if (reader) {
      if (originalDocument !== await page.evaluate(() => performance.timeOrigin)) {
        const request = permissionRequest ?? await page.waitForRequest(isPermissionRequest, { timeout })
        await verifyPermissionResponse(await request.response(), reader)
      }
      view = await paintedPage(page, count, 2, view.observed.refs)
    }
    assert.equal(new URL(page.url()).searchParams.get("page"), "2")
    assert.deepEqual([...firstRefs, ...view.observed.refs].sort(), expectedRefs(count))
    return { refs: view.observed.refs, elapsedMs: Math.round(view.ready - start) }
  } finally {
    if (reader) page.off("request", observe)
  }
}

function observeTraffic(readers, roundForReader) {
  const throttles = []
  const measuredRequests = {}
  const observers = readers.map(({ page }, i) => {
    const observe = response => {
      const currentRound = roundForReader(i)
      const pathname = new URL(response.url()).pathname
      if (pathname.startsWith("/_next/") && response.status() !== 429) return
      const phase = pathname === route ? "report" : pathname === "/api/me/permissions" ? "permissions"
        : pathname.startsWith("/api/auth/") ? "session" : pathname.startsWith("/_next/") ? "asset"
        : pathname.startsWith("/en/dashboard") ? "other-dashboard" : "other"
      if (currentRound > 0) {
        const request = response.request()
        const headers = request.headers()
        const kind = headers["next-router-prefetch"] || headers.purpose === "prefetch" ? "prefetch" : request.method()
        const label = phase + "/" + kind + "/" + response.status()
        measuredRequests[label] = (measuredRequests[label] ?? 0) + 1
      }
      if (response.status() !== 429) return
      const event = { readers: readers.length, round: currentRound, reader: i + 1, phase, status: 429 }
      throttles.push(event)
      console.log(JSON.stringify(event))
    }
    page.on("response", observe)
    return () => page.off("response", observe)
  })
  return { throttles, measuredRequests, stop: () => observers.forEach(remove => remove()) }
}

async function measure(readers, rounds) {
  const samples = [], warmup = []
  const slowest = {}
  const actions = []
  let currentRound = 0
  const traffic = observeTraffic(readers, () => currentRound)
  let firstNetworkTrace, nextNetworkTrace
  let expectedFirst, expectedNext
  let error
  let consecutiveUnusableRounds = 0
  async function timeAction(readerIndex, phase, action) {
    const started = performance.now()
    const record = { round: currentRound, reader: readerIndex + 1, phase }
    try {
      const observation = await action()
      actions.push({ ...record, success: true, elapsedMs: observation.elapsedMs,
        permissionVerifiedMs: observation.permissionVerifiedMs, responseStartMs: observation.responseStartMs,
        domInteractiveMs: observation.domInteractiveMs, navigationToVisibleMs: observation.navigationToVisibleMs })
      return observation
    } catch (failure) {
      const error = safeError(failure)
      const failed = { ...record, success: false, elapsedMs: Math.round(performance.now() - started), error }
      console.log(JSON.stringify({ readers: readers.length, failedAction: failed }))
      actions.push(failed)
      return null
    }
  }
  try {
    for (let round = 0; round <= rounds; round++) {
      currentRound = round
      await Promise.all(readers.map(({ page }) => page.goto("about:blank", { waitUntil: "commit" })))
      // A barrier starts each cohort together. A fast reader cannot run ahead and
      // dilute the database, application and renderer demand from concurrent readers.
      const first = await Promise.all(readers.map((reader, i) => timeAction(i, "open", () => openFirst(reader.page, expectedFirst, reader))))
      if (round === 0) firstNetworkTrace = await networkTrace(readers[0].page)
      const next = await Promise.all(readers.map(({ page }, i) => first[i]
        ? timeAction(i, "next", () => clickNext(page, 39, first[i].refs, expectedNext, readers[i])) : null))
      if (round === 0 && first[0]) {
        nextNetworkTrace = (await networkTrace(readers[0].page)).slice(firstNetworkTrace.length)
        console.log(JSON.stringify({ readers: readers.length, warmup: {
          responseStartMs: first[0].responseStartMs, domInteractiveMs: first[0].domInteractiveMs,
          navigationToVisibleMs: first[0].navigationToVisibleMs, firstNetworkTrace, nextNetworkTrace,
        } }))
      }
      expectedFirst ??= first.find(Boolean)?.refs
      expectedNext ??= next.find(Boolean)?.refs
      const cohort = []
      for (let i = 0; i < readers.length; i++) {
        if (!first[i] || !next[i]) continue
        assert.deepEqual(first[i].refs, expectedFirst)
        assert.deepEqual(next[i].refs, expectedNext)
        const row = { round, reader: i + 1, openMs: first[i].elapsedMs, nextMs: next[i].elapsedMs,
          permissionVerifiedMs: first[i].permissionVerifiedMs, responseStartMs: first[i].responseStartMs, domInteractiveMs: first[i].domInteractiveMs,
          responseEndMs: first[i].responseEndMs, documentTransferBytes: first[i].documentTransferBytes,
          documentDecodedBytes: first[i].documentDecodedBytes, firstContentfulPaintMs: first[i].firstContentfulPaintMs,
          navigationToVisibleMs: first[i].navigationToVisibleMs }
        if (round === 0) warmup.push(row)
        else samples.push(row)
        cohort.push(row)
      }
      if (round > 0 && cohort.length) {
        // Collect attribution after both timed interactions. An HTTP trace for the
        // slowest observed visit helps distinguish shell, permission and report reads.
        for (const metric of ["openMs", "nextMs"]) {
          const worst = cohort.reduce((a, b) => a[metric] >= b[metric] ? a : b)
          if (!slowest[metric] || worst[metric] > slowest[metric][metric]) {
            const trace = await networkTrace(readers[worst.reader - 1].page)
            slowest[metric] = { ...worst, reportRequests: trace }
          }
        }
      }
      console.log(JSON.stringify({ readers: readers.length, round, openMs: first.map(x => x?.elapsedMs), nextMs: next.map(x => x?.elapsedMs) }))
      if (round > 0) consecutiveUnusableRounds = cohort.length ? 0 : consecutiveUnusableRounds + 1
      if (consecutiveUnusableRounds >= 2) throw new Error("No reader completed a pair in two consecutive measured cohorts")
    }
  } catch (failure) {
    error = safeError(failure)
    console.log(JSON.stringify({ readers: readers.length, abortedRound: currentRound, error }))
  } finally {
    traffic.stop()
  }
  return { readers: readers.length, rounds, complete: samples.length === readers.length * rounds, error,
    warmup, samples, actions, slowest, throttles: traffic.throttles, measuredRequests: traffic.measuredRequests, warmupNetwork: { firstNetworkTrace, nextNetworkTrace },
    open: samples.length ? summarize(samples.map(x => x.openMs), thresholds.open) : null,
    next: samples.length ? summarize(samples.map(x => x.nextMs), thresholds.next) : null }
}

async function networkTrace(page) {
  // Collect attribution outside timed interactions. Strip queries and omit
  // asset paths, URL parameters, auth payloads, cookies, and user identifiers.
  return page.evaluate(() => performance.getEntriesByType("resource").flatMap(entry => {
    const { pathname } = new URL(entry.name)
    const phase = ({
      "/api/auth/get-session": "session", "/api/me/permissions": "permissions",
      "/en/dashboard/finance/receivables": "receivables",
    })[pathname]
    return phase ? [{ phase, startMs: Math.round(entry.startTime), durationMs: Math.round(entry.duration) }] : []
  }))
}

async function measureStaggered(readers, rounds) {
  const intervalMs = 30_000, staggerMs = 6_000
  assert.equal(readers.length, 5)
  const activeRounds = readers.map(() => 0)
  const traffic = observeTraffic(readers, index => activeRounds[index])
  const warmup = [], samples = [], actions = []
  let startAt = performance.now()
  let expectedFirst, expectedNext
  async function visit(reader, index, round) {
    const scheduledAt = startAt + round * intervalMs + index * staggerMs
    await new Promise(resolve => setTimeout(resolve, Math.max(0, scheduledAt - performance.now())))
    activeRounds[index] = round
    const { page } = reader
    await page.goto("about:blank", { waitUntil: "commit" })
    const visitStart = performance.now()
    let action = "open", actionStart = visitStart
    try {
      const first = await openFirst(page, expectedFirst, reader)
      expectedFirst ??= first.refs
      assert.deepEqual(first.refs, expectedFirst)
      actions.push({ round, reader: index + 1, action, success: true, ms: first.elapsedMs })
      action = "next"
      actionStart = performance.now()
      const next = await clickNext(page, 39, first.refs, expectedNext, reader)
      expectedNext ??= next.refs
      assert.deepEqual(next.refs, expectedNext)
      actions.push({ round, reader: index + 1, action, success: true, ms: next.elapsedMs })
      const { refs: _invoiceRefs, elapsedMs: openMs, ...navigation } = first
      const observation = { round, reader: index + 1, openMs, nextMs: next.elapsedMs,
        scheduleDriftMs: Math.round(visitStart - scheduledAt), ...navigation }
      if (round === 0) warmup.push(observation)
      else samples.push(observation)
      console.log(JSON.stringify({ profile: "staggered", round, reader: index + 1, openMs, nextMs: next.elapsedMs }))
    } catch (failure) {
      const error = safeError(failure)
      const record = { round, reader: index + 1, action, success: false, ms: Math.round(performance.now() - actionStart), error }
      actions.push(record)
      console.log(JSON.stringify({ profile: "staggered", failedAction: record }))
    }
  }
  try {
    // Warm-up uses the same cadence. Every reader remains signed in and keeps
    // the report open between visits. Scheduled waits occur before the click clock.
    await Promise.all(readers.map((reader, index) => visit(reader, index, 0)))
    startAt = performance.now() - intervalMs
    await Promise.all(readers.map(async (reader, index) => {
      for (let round = 1; round <= rounds; round++) await visit(reader, index, round)
    }))
  } finally { traffic.stop() }
  return { readers: readers.length, rounds, profile: "staggered", intervalMs, staggerMs,
    complete: samples.length === readers.length * rounds, warmup, samples, actions,
    throttles: traffic.throttles, measuredRequests: traffic.measuredRequests,
    open: samples.length ? summarize(samples.map(row => row.openMs), thresholds.open) : null,
    next: samples.length ? summarize(samples.map(row => row.nextMs), thresholds.next) : null }
}

async function probeDocumentDelivery(readers) {
  // The already-authenticated browser contexts download HTML without running
  // its scripts or painting it. This attribution never enters a UI percentile.
  return Promise.all(readers.map(async (reader, index) => {
    const start = performance.now()
    const response = await reader.context.request.get(route, { headers: { Accept: "text/html" }, timeout })
    const body = await response.body()
    const elapsedMs = Math.round(performance.now() - start)
    const html = body.toString("utf8")
    const refs = [...new Set(html.match(/M11-INV-\d{4}/g) ?? [])]
    const authorizedReport = refs.length === 25 && refs.every(ref => expectedRefs(39).includes(ref))
      && html.includes("1,904.75") && html.includes("792.00")
    return { reader: index + 1, status: response.status(), elapsedMs, decodedHtmlBytes: body.byteLength,
      html: response.headers()["content-type"]?.includes("text/html") === true, authorizedReport, uniqueInvoiceRefs: refs.length }
  }))
}

async function traceOneVisit(reader, origin, manifestPath) {
  assert.equal(path.basename(manifestPath), "app-paths-manifest.json")
  const appPaths = JSON.parse(await readFile(manifestPath, "utf8"))
  const known = new Set(["/", "/api/auth/get-session", "/api/me/permissions"])
  for (const key of Object.keys(appPaths)) {
    const routeParts = key.split("/").slice(0, -1).filter(part => part && !part.startsWith("(") && !part.startsWith("@"))
    for (const locale of ["en", "fr"]) {
      const routePath = "/" + routeParts.map(part => part === "[locale]" ? locale : part).join("/")
      if (!routePath.includes("[")) known.add(routePath)
    }
  }
  for (const asset of await readdir(path.join(__dirname, "../../public"), { recursive: true })) {
    const name = "/" + asset.split(path.sep).join("/")
    if (/^\/[a-zA-Z0-9_@./-]+$/.test(name) && !/[a-f0-9]{12,}|\d{7,}/i.test(name)) known.add(name)
  }
  const { page } = reader
  const visits = [], pending = new Map()
  let stage = "cold-open"
  page.on("request", request => {
    const url = new URL(request.url())
    if (url.origin !== origin || url.pathname.startsWith("/_next/")) return
    const headers = request.headers()
    const normalized = known.has(url.pathname) ? url.pathname : "<" + request.resourceType() + ":unlisted>"
    const entry = {
      stage, path: normalized, method: request.method(), resource: request.resourceType(),
      prefetch: Boolean(headers["next-router-prefetch"] || headers.purpose?.includes("prefetch")),
      flight: headers.rsc === "1", action: Boolean(headers["next-action"]),
    }
    pending.set(request, entry)
    visits.push(entry)
  })
  page.on("response", response => {
    const entry = pending.get(response.request())
    if (entry) entry.status = response.status()
  })
  for (const name of ["cold", "warm"]) {
    await page.goto("about:blank", { waitUntil: "commit" })
    stage = name + "-open"
    const first = await openFirst(page)
    // Let viewport-triggered navigation prefetches settle for attribution only.
    await new Promise(resolve => setTimeout(resolve, 2_000))
    stage = name + "-next"
    await clickNext(page, 39, first.refs)
    await new Promise(resolve => setTimeout(resolve, 2_000))
  }
  return { mode: "Diagnostic only, cold then warm full navigation and Next; no active request interception", visits }
}

async function diagnoseReader(reader, index, fixture, phase) {
  const { page, context, userId } = reader
  const sessionResponse = await prepareRequest("diagnostic-session", () => context.request.get("/api/auth/get-session", { timeout }))
  const permissionsResponse = await prepareRequest("diagnostic-permissions", () => context.request.get("/api/me/permissions", { timeout }))
  const session = sessionResponse.ok() ? await sessionResponse.json() : null
  const permissions = permissionsResponse.ok() ? await permissionsResponse.json() : null
  const started = performance.now()
  const html = await page.goto(route, { waitUntil: "commit" })
  const doc = await html.text()
  let correctRows = false
  try { await visiblePage(page, 39, 1, undefined, 15_000); correctRows = true } catch {}
  const ui = await page.evaluate(() => {
    const candidates = ["Customer receivables", "Outstanding invoices", "Invoice evidence is unavailable", "Access denied",
      "An active organization is required", "This finance page is not available for this role", "Loading is taking longer than expected",
      "Session expired", "Sign in", "Invoice aging", "Unauthorized", "Something went wrong", "Application error",
      "Loading", "Permission required", "Stale session", "A fresh session is required", "Loading workspace", "Dashboard"]
    const headings = [...document.querySelectorAll("h1,h2,h3,[role=alert]")].map(el => el.innerText?.trim()).filter(Boolean)
    const text = document.body.innerText
    return {
      expectedPath: location.pathname === "/en/dashboard/finance/receivables",
      knownHeadings: [...new Set(headings.flatMap(h => candidates.filter(known => h.toLowerCase().includes(known.toLowerCase()))))],
      headingCount: headings.length, knownStates: candidates.filter(known => text.toLowerCase().includes(known.toLowerCase())),
      invoiceRows: document.querySelectorAll('button[aria-label^="Invoice detail: M11-INV-"]').length,
      documentVisibility: document.visibilityState, hasFocus: document.hasFocus(), readyState: document.readyState,
    }
  })
  const evidence = {
    phase, reader: index + 1, sessionStatus: sessionResponse.status(), permissionsStatus: permissionsResponse.status(),
    sessionUserMatches: session?.user?.id === userId, sessionOrgMatches: session?.user?.organizationId === fixture.organizationId,
    grantUserMatches: permissions?.userId === userId, grantOrgMatches: permissions?.organizationId === fixture.organizationId,
    exactGrants: JSON.stringify([...(permissions?.permissions ?? [])].sort()) === JSON.stringify(readGrants),
    documentStatus: html.status(), initialDocumentHasInvoices: /M11-INV-\d{4}/.test(doc),
    correctRows, elapsedMs: Math.round(performance.now() - started), ui,
  }
  console.log(JSON.stringify({ diagnosticReader: evidence }))
  return evidence
}

async function inspectScriptFreeDocument(browser, first, origin) {
  const context = await browser.newContext({ baseURL: origin, storageState: await first.context.storageState(), javaScriptEnabled: false })
  try {
    const page = await context.newPage()
    await page.goto(route, { waitUntil: "load", timeout })
    return await page.evaluate(() => {
      function state(node) {
        return { present: Boolean(node), visible: Boolean(node?.getClientRects().length && getComputedStyle(node).visibility !== "hidden"),
          hiddenAncestor: Boolean(node?.closest("[hidden]")), inertAncestor: Boolean(node?.closest("[inert]")) }
      }
      return {
        usd: state(document.querySelector('section[aria-label="USD"]')), xaf: state(document.querySelector('section[aria-label="XAF"]')),
        firstInvoice: state(document.querySelector('button[aria-label^="Invoice detail: M11-INV-"]')),
        nextAnchor: state([...document.querySelectorAll("a[href]")].find(link =>
          (link.getAttribute("aria-label") || link.textContent.trim()) === "Go to next page")),
        matchedCount: state([...document.querySelectorAll("p[aria-live]")].find(el => el.textContent.trim() === "39 matching invoices")),
      }
    })
  } finally { await context.close() }
}

async function verifyCutoffs(page, fixture) {
  const evidence = []
  for (const [name, count, recordedThrough] of [
    ["early", 40, fixture.earlyRecordedThrough], ["later", 39, fixture.lateRecordedThrough],
  ]) {
    const effective = page.getByLabel("Effective through (UTC)", { exact: true })
    if (!await effective.isVisible()) await page.getByText("Receivables snapshot dates", { exact: true }).click()
    await effective.fill(fixture.asOf.slice(0, 16))
    await page.getByLabel("Entries recorded through (UTC)", { exact: true }).fill(recordedThrough.slice(0, 16))
    await page.getByRole("button", { name: "Show this snapshot" }).click()
    const { observed } = await visiblePage(page, count, 1)
    const second = await clickNext(page, count, observed.refs)
    const pinned = new URL(page.url()).searchParams
    assert.deepEqual([pinned.get("asOf"), pinned.get("recordedThrough")], [fixture.asOf, recordedThrough])
    await page.reload({ waitUntil: "commit" })
    await visiblePage(page, count, 2, second.refs)
    evidence.push({ name, recordedThrough, effective: fixture.asOf, openInvoices: count,
      rows: [25, count - 25], outstanding: { USD: "792.00", XAF: count === 40 ? "2005.00" : "1904.75" },
      allInvoiceRefsOnce: true, pinnedReload: true })
    console.log(JSON.stringify({ phase: "cutoff", name, rows: [25, count - 25], passed: true }))
  }
  return evidence
}

async function verifyServerPaging(browser, reader, origin) {
  const context = await browser.newContext({
    baseURL: origin, viewport: { width: 1280, height: 900 },
    storageState: await reader.context.storageState(), javaScriptEnabled: false,
  })
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(timeout)
    const document = await page.goto(route, { waitUntil: "load" })
    assert.equal(document.status(), 200)
    const first = (await visiblePage(page, 39, 1, undefined, 5_000)).observed
    const next = page.getByRole("link", { name: "Go to next page", exact: true })
    const href = await next.getAttribute("href")
    assert.equal(new URL(href, origin).searchParams.get("page"), "2")
    await next.click()
    const second = await visiblePage(page, 39, 2)
    assert.deepEqual([...first.refs, ...second.observed.refs].sort(), expectedRefs(39))
    return { javaScriptEnabled: false, firstRows: first.refs.length, nextRows: second.observed.refs.length, allInvoiceRefsOnce: true }
  } finally { await context.close() }
}

async function verifyOtherTenant(reader, fixture) {
  try {
    const denied = await reader.page.goto(route + "?locationId=" + encodeURIComponent(fixture.locations[0].id), { waitUntil: "commit" })
    await reader.page.getByText("Invoice evidence is unavailable", { exact: true }).waitFor()
    assert.equal(/M11-INV-\d{4}|M11 North Traders/.test(await denied.text()), false, "Pilot evidence in denied document or hydration payload")
    const refs = reader.page.locator('button[aria-label^="Invoice detail: M11-INV-"]')
    const currencyCards = reader.page.locator('section[aria-label="USD"], section[aria-label="XAF"]')
    assert.equal(await refs.count(), 0)
    assert.equal(await currencyCards.count(), 0)
    assert.equal(await reader.page.getByText("M11 North Traders", { exact: true }).count(), 0)
    const own = await reader.page.goto(route, { waitUntil: "commit" })
    await reader.page.getByText("Separate AR fixture · Current invoice position", { exact: true }).waitFor()
    await reader.page.getByText("0 matching invoices", { exact: true }).waitFor()
    assert.equal(await refs.count(), 0)
    assert.equal(await currencyCards.count(), 0)
    assert.equal(/M11-INV-\d{4}|M11 North Traders/.test(await own.text()), false, "Pilot evidence in control tenant's document or hydration payload")
    return { permissions: readGrants, foreignSiteDenied: true, ownInvoiceCount: 0, disclosedPilotRows: 0, hydrationPayloadsClear: true }
  } finally { await reader.context.close() }
}

async function main() {
  assert.equal(process.env.RUN_AR_PORTFOLIO_BROWSER, "1", "Explicit M11 browser fixture opt-in is required")
  const db = new URL(process.env.DATABASE_URL)
  assert.match(process.env.AR_PORTFOLIO_TEST_DATABASE || "", /^stoquify_ar_test_m11_[a-f0-9]+$/)
  assert.deepEqual([db.hostname, db.port, db.pathname], [
    "127.0.0.1", process.env.AR_PORTFOLIO_TEST_PORT, "/" + process.env.AR_PORTFOLIO_TEST_DATABASE,
  ])
  const url = new URL(process.env.AR_PORTFOLIO_BROWSER_BASE)
  assert.deepEqual([url.hostname, url.origin + "/"], ["127.0.0.1", url.href])
  assert.ok(["http:", "https:"].includes(url.protocol))
  const manifest = path.resolve(process.env.AR_PORTFOLIO_BROWSER_MANIFEST)
  assert.equal(path.dirname(manifest), path.resolve(tmpdir()))
  assert.match(path.basename(manifest), /^stoquify-ar-browser-[a-f0-9-]+\.json$/)
  const fixture = JSON.parse(await readFile(manifest, "utf8"))
  assert.equal(process.env.AR_PORTFOLIO_AGING_ENABLED, "true")
  assert.equal(process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS, fixture.organizationId)
  assert.notEqual(fixture.organizationId, fixture.foreignOrgId)
  const buildId = process.env.AR_PILOT_BUILD_ID || ""
  assert.match(buildId, /^[\w-]{4,120}$/)
  assert.notEqual(buildId, "development")
  const output = path.resolve(process.env.AR_PILOT_BROWSER_RESULT)
  const readers = Number(process.env.AR_PILOT_CONCURRENT_READERS || 5)
  assert.ok(Number.isInteger(readers) && readers >= 2 && readers <= 10)
  const readersPath = path.resolve(process.env.AR_PILOT_READERS_MANIFEST)
  assert.equal(path.dirname(readersPath), path.dirname(manifest))
  assert.match(path.basename(readersPath), /^stoquify-ar-browser-readers-[a-f0-9-]+\.json$/)
  const logins = JSON.parse(await readFile(readersPath, "utf8")).readers
  assert.equal(logins.length, readers)
  assert.equal(logins[0].email === fixture.collector.email, true)
  assert.equal(new Set(logins.map(login => login.email)).size, readers)
  const browser = await chromium.launch({
    channel: "chrome", headless: true,
    args: ["--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=localhost;127.0.0.1;[::1]"],
  })
  try {
    const first = await signedReader(browser, url.origin, fixture.collector, fixture.organizationId)
    // A development server cannot satisfy the expected production asset identity.
    const asset = await first.context.request.get("/_next/static/" + buildId + "/_buildManifest.js")
    assert.equal(asset.status(), 200)
    assert.match(await asset.text(), /__BUILD_MANIFEST/)
    if (process.env.AR_PILOT_REQUEST_TRACE === "1") {
      const trace = await traceOneVisit(first, url.origin, process.env.AR_PILOT_NEXT_APP_PATHS)
      await writeFile(output + ".paths.json", JSON.stringify(trace, null, 2) + "\n", { flag: "wx" })
      const scriptFree = await inspectScriptFreeDocument(browser, first, url.origin)
      console.log(JSON.stringify({ diagnosticScriptFree: scriptFree }))
      const all = [first]
      for (let i = 1; i < readers; i++) all.push(await signedReader(browser, url.origin, logins[i], fixture.organizationId))
      assert.equal(new Set(all.map(reader => reader.userId)).size, readers)
      const independent = []
      for (const [index, reader] of all.entries()) {
        independent.push(await diagnoseReader(reader, index, fixture, "independent"))
        await reader.page.goto("about:blank")
      }
      await freshTrafficWindow()
      const simultaneous = await Promise.all(all.map((reader, i) => diagnoseReader(reader, i, fixture, "simultaneous")))
      await writeFile(output, JSON.stringify({ buildId, recordedAt: new Date().toISOString(), ...trace, scriptFree, independent, simultaneous }, null, 2) + "\n", { flag: "wx" })
      console.log("AR_PRODUCTION_REQUEST_TRACE " + JSON.stringify({ buildId, requests: trace.visits.length }))
      return
    }
    const cohort = [first]
    for (let i = 1; i < readers; i++) {
      cohort.push(await signedReader(browser, url.origin, logins[i], fixture.organizationId))
    }
    assert.equal(new Set(cohort.map(reader => reader.session)).size, readers)
    assert.equal(new Set(cohort.map(reader => reader.userId)).size, readers)
    const foreign = await signedReader(browser, url.origin, fixture.foreignCollector, fixture.foreignOrgId)
    // Load regimes are independent. The real middleware's one-minute traffic
    // window is allowed to expire between setups and regimes, never within them.
    await freshTrafficWindow()
    const operational = process.env.AR_PILOT_OPERATIONAL_PROFILE === "1"
    let single
    if (!operational) {
      single = await measure([first], 20)
      await writeFile(output + ".single.json", JSON.stringify(single, null, 2) + "\n", { flag: "wx" })
      await first.page.goto("about:blank", { waitUntil: "commit" })
      await freshTrafficWindow()
    }
    const load = operational ? await measureStaggered(cohort, 10) : await measure(cohort, 10)
    await writeFile(output + ".load.json", JSON.stringify(load, null, 2) + "\n", { flag: "wx" })
    if (operational) {
      try {
        const proof = await probeDocumentDelivery(cohort)
        await writeFile(output + ".document-only.json", JSON.stringify(proof, null, 2) + "\n", { flag: "wx" })
        console.log(JSON.stringify({ phase: "document-only", status: proof.map(row => row.status), elapsedMs: proof.map(row => row.elapsedMs) }))
      } catch (error) {
        console.log(JSON.stringify({ phase: "document-only", failed: true, error: safeError(error) }))
      }
    }
    for (const reader of cohort.slice(1)) await reader.context.close()
    await first.page.goto("about:blank", { waitUntil: "commit" })
    await freshTrafficWindow()
    async function recordCheck(label, check) {
      let observation
      try { observation = { pass: true, result: await check() } }
      catch (error) { observation = { pass: false, error: safeError(error) } }
      await writeFile(output + "." + label + ".json", JSON.stringify(observation, null, 2) + "\n", { flag: "wx" })
      console.log(JSON.stringify({ phase: label, pass: observation.pass }))
      return observation
    }
    const cutoffs = await recordCheck("cutoffs", async () => {
      await openFirst(first.page)
      return verifyCutoffs(first.page, fixture)
    })
    const tenantIsolation = await recordCheck("tenant", () => verifyOtherTenant(foreign, fixture))
    const serverPaging = process.env.AR_PILOT_VERIFY_SERVER_PAGING === "1"
      ? await recordCheck("server-paging", () => verifyServerPaging(browser, first, url.origin)) : undefined
    const groups = single ? [single, load] : [load]
    const measuredThrottles = groups.flatMap(group => group.throttles).filter(event => event.round > 0)
    const pass = groups.every(group => group.complete && group.open?.pass && group.next?.pass) && measuredThrottles.length === 0
    const result = { recordedAt: new Date().toISOString(), buildId, chrome: browser.version(), database: db.pathname.slice(1),
      permissions: readGrants, thresholdsMs: thresholds, concurrentSessions: readers,
      invoicePopulation: 1024, readerAccountsInPilot: readers, measuredThrottles: measuredThrottles.length, timingPass: pass,
      loadProfile: operational ? "five readers, 30-second intervals, six-second stagger" : "synchronized",
      method: "Nearest-rank p95, warm HTTP cache, one excluded open/Next pair per reader per group. Full navigation from blank through the new visit's real permissions response and correct balances and rows on subsequent animation frames. Next click through stable correct second-page rows. Login excluded. No quota reset within a load regime.",
      firstPageAndPaging: { single, load }, cutoffs, tenantIsolation, serverPaging }
    await writeFile(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
    console.log("AR_PRODUCTION_BROWSER " + JSON.stringify({ timingPass: pass, cutoffs: cutoffs.pass, tenantIsolation: tenantIsolation.pass,
      serverPaging: serverPaging?.pass, single: single && [single.open, single.next], load: [load.open, load.next] }))
    if (!pass) process.exitCode = 2
    else if (!cutoffs.pass || !tenantIsolation.pass) process.exitCode = 3
    else if (serverPaging?.pass === false) process.exitCode = 4
  } finally { await browser.close() }
}

main().catch(error => {
  console.error(safeError(error))
  process.exitCode = 1
})
