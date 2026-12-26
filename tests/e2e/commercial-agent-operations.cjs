const { createRequire } = require("node:module")
const path = require("node:path")
const { strict: assert } = require("node:assert")
const local = createRequire(path.resolve("package.json"))
const { chromium } = local("@playwright/test")
const { expect } = local("@playwright/test")
const { createRequestProbe } = require("./commercial-agent-request-probe.cjs")

async function login(context, email, password, base) {
  const response = await context.request.post(base + "/api/auth/sign-in/email", {
    timeout: 580000, headers: { origin: base }, data: { email, password },
  })
  assert(response.ok(), "Synthetic sign-in failed with HTTP " + response.status())
}

async function selectMatching(locator, pattern) {
  const value = await locator.locator("option").filter({ hasText: pattern }).first().getAttribute("value", { timeout: 30000 })
  assert(value, "Missing expected option " + pattern)
  await locator.selectOption(value)
}

async function main() {
  // The local Next server must use the same freshly seeded disposable database.
  require("./commercial-agent-fixture.cjs").target()
  assert(process.env.COMMERCIAL_AGENT_RUN_DIR, "Provide a local screenshot directory")
  const controllerPassword = process.env.COMMERCIAL_AGENT_BROWSER_CONTROLLER_PASSWORD
  assert(process.env.COMMERCIAL_AGENT_BROWSER_CASHIER_PASSWORD && process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD && controllerPassword,
    "Provide the same synthetic passwords used for the disposable fixture")
  const base = "http://127.0.0.1:38487"
  const browser = await chromium.launch({ executablePath: process.env.COMMERCIAL_AGENT_CHROME, headless: true })
  const output = process.env.COMMERCIAL_AGENT_RUN_DIR
  const probe = createRequestProbe()
  const lostAcknowledgement = process.env.AGENT_TEST_LOST_ACK === "1"
  let evidencePage, failed = false
  try {
    const cashier = await browser.newContext({ viewport: { width: 1365, height: 900 } })
    probe.observe(cashier)
    await login(cashier, "commercial-agent-cashier@example.invalid", process.env.COMMERCIAL_AGENT_BROWSER_CASHIER_PASSWORD, base)
    const page = await cashier.newPage()
    evidencePage = page
    page.setDefaultTimeout(60000)
    page.on("pageerror", (error) => console.error("Browser page error:", error.message))
    await page.goto(base + "/en/dashboard/commercial-agents", { timeout: 580000 })
    assert(!page.url().includes("/login"), "The disposable cashier session was lost")
    await page.getByRole("tab", { name: "Agents", exact: true }).click({ timeout: 580000 })
    await page.getByLabel("Name", { exact: true }).fill("Pilot Agent")
    await page.getByLabel("Agent code", { exact: true }).fill("PILOT-AGENT")
    await page.getByRole("button", { name: "Add agent" }).click()
    await expect(page.locator("li").filter({ hasText: /Pilot Agent .*PILOT-AGENT/i }).first()).toBeVisible({ timeout: 60000 })
    await page.getByRole("tab", { name: "Dispatches" }).click()
    const dispatch = page.getByRole("tabpanel", { name: "Dispatches" })
    await selectMatching(dispatch.locator("select[name=agentId]"), /Pilot Agent/)
    await selectMatching(dispatch.locator("select[name=sourceLocationId]"), /Pilot Factory Warehouse/)
    await dispatch.getByLabel("Paper slip reference").fill("PILOT-DISPATCH")
    await dispatch.locator('input[name=acknowledgement]').fill("SIGNED-71")
    await selectMatching(dispatch.locator("select[name^=item-]"), /Pilot Finished Goods/)
    await selectMatching(dispatch.locator("select[name^=trace-]"), /BL-071/)
    await dispatch.getByLabel("Quantity", { exact: true }).fill("100")
    await dispatch.getByRole("button", { name: "Record dispatch" }).click()
    await expect(dispatch.getByRole("status").filter({ hasText: "Dispatch recorded" })).toBeVisible({ timeout: 60000 })

    await page.getByRole("tab", { name: "Daily settlement" }).click()
    const settlement = page.getByRole("tabpanel", { name: "Daily settlement" })
    await selectMatching(settlement.locator("select[name=agentId]"), /Pilot Agent/)
    await selectMatching(settlement.locator("select[name=posSessionId]"), /PILOT-SHIFT/)
    await settlement.getByLabel("Paper slip reference").fill("PILOT-SETTLEMENT")
    await settlement.getByRole("checkbox", { name: /Pilot Finished Goods/i }).check({ timeout: 30000 })
    await settlement.getByLabel("Sold", { exact: true }).fill("75")
    await settlement.getByLabel("Saleable returns", { exact: true }).fill("19")
    await settlement.getByLabel("Damaged", { exact: true }).fill("3")
    await settlement.getByLabel("Missing", { exact: true }).fill("2")
    await settlement.getByLabel("Sales total (XAF)", { exact: true }).fill("37500")
    await settlement.getByLabel("Declared cash (XAF)", { exact: true }).fill("37500")
    await settlement.getByLabel("Counted cash (XAF)", { exact: true }).fill("36500")
    await settlement.getByLabel("Existing cash receipt reference").fill("PILOT-RECEIPT")
    await settlement.getByLabel("Reason for discrepancy").fill("Three damaged, two unaccounted for, and cash short by 1,000 XAF.")
    await settlement.getByRole("checkbox",{name:/I inspected/}).check()
    await page.screenshot({ path: path.join(output, "commercial-agent-cashier-en.png"), fullPage: true })
    if (lostAcknowledgement) {
      await require("./commercial-agent-lost-ack.cjs").testLostAck(page, settlement, probe)
      console.log("Confirmed one committed sales-point summary after the deliberately lost response and exact retry.")
      return
    }
    await settlement.getByRole("button", { name: "Record settlement" }).click()
    await expect(settlement.getByRole("status").filter({ hasText: "Settlement recorded" })).toBeVisible({ timeout: 60000 })

    const reviewer = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    probe.observe(reviewer)
    await login(reviewer, "commercial-agent-reviewer@example.invalid", process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD, base)
    const review = await reviewer.newPage()
    evidencePage = review
    await review.goto(base + "/en/dashboard/commercial-agents", { timeout: 580000 })
    await review.getByRole("tab", { name: "History" }).click()
    await review.locator("summary").filter({ hasText: "PILOT-SETTLEMENT" }).click()
    await review.getByLabel("Review decision").selectOption("APPROVED")
    await review.getByLabel("Review note").fill("Counted cash and accepted stock reviewed. The two missing units remain held.")
    await review.getByRole("button", { name: "Record review" }).click()
    await expect(review.locator("summary").filter({ hasText: "PILOT-SETTLEMENT" })).toContainText("Approved", { timeout: 60000 })
    await review.screenshot({ path: path.join(output, "commercial-agent-review-en.png"), fullPage: true })

    await review.locator("summary").filter({hasText:"Pilot Agent"}).filter({hasText:"Open"}).first().click()
    await review.getByLabel("Custody confirmation and reason").fill("One sealed unit retained under route sheet 19")
    await review.getByRole("button",{name:"Approve overnight custody"}).click()
    await expect(review.locator("summary").filter({hasText:"Overnight custody approved"})).toBeVisible({timeout:60000})
    await review.locator('input[name=search]').fill("BL-071")
    await review.getByRole("button",{name:"Search archive"}).click()
    await expect(review.getByText(/Approved settlements across all pages/)).toBeVisible({timeout:60000})
    await review.screenshot({path:path.join(output,"ops-archive.png"),fullPage:true})

    async function visitHistory(p, french = false) {
      if (process.env.AGENT_WAIT_FOR_REQUESTS !== "0") assert(await probe.settle(p))
      await p.bringToFront()
      await p.goto(base + (french ? "/fr" : "/en") + "/dashboard/commercial-agents", { timeout: 180000 })
      await p.getByRole("tab", { name: french ? "Historique" : "History" }).click({ timeout: 60000 })
    }
    async function openChanges(p) {
      evidencePage = p
      await visitHistory(p)
      const panel = p.locator("#agent-changes")
      await panel.locator("summary").first().click()
      const settlement = panel.locator("summary").filter({hasText:"Manage PILOT-SETTLEMENT"})
      await expect(settlement).toBeVisible({timeout:60000})
      await settlement.click()
      await expect(settlement.locator("..")).toHaveJSProperty("open", true)
      return panel
    }
    if (process.env.AGENT_CHECK_PRINTS === "1") {
      const { checkPrints } = require("./commercial-agent-print-probe.cjs")
      for (const locale of ["en", "fr"]) {
        await visitHistory(review, locale === "fr")
        await checkPrints(review, locale, output)
      }
    }
    for (const operation of ["CORRECT", "RELEASE", "DISPOSE"]) {
      const ref = "QA-" + operation
      const panel = await openChanges(page)
      const correction = operation === "CORRECT"
      await panel.getByLabel("Requested action").selectOption(operation)
      await panel.getByLabel(correction ? "Sale line" : "Quarantined goods").selectOption({index:1})
      if (correction) {
        await panel.getByLabel("Corrected line amount (XAF)").fill("37000")
        await panel.getByLabel("Corrected declared cash (XAF)").fill("37000")
      } else {
        await panel.getByLabel("Quantity to process").fill(operation === "RELEASE" ? "1" : "2")
      }
      await panel.getByLabel("Request reference").fill(ref)
      await panel.getByLabel("Request evidence reference").fill("PROOF-" + ref)
      await panel.getByLabel("Request reason").fill(correction ? "Confirmed transcription on original slip" :
        operation === "RELEASE" ? "Inspector verified the sealed unit" : "QA rejected the remaining two units for disposal")
      await panel.getByRole("button", {name:"Submit request"}).click()
      await expect(panel).toContainText("Request submitted for review.", {timeout:45000})
      const decision = await openChanges(review)
      await expect(decision).toContainText(ref, {timeout:30000})
      await decision.getByLabel("Request decision").selectOption("APPROVED")
      await decision.getByLabel("Review evidence reference").fill("SIGNED-" + ref)
      await decision.getByLabel("Review reason").fill("Checked trace, supporting documents and amounts")
      await decision.getByRole("checkbox", {name:/I confirm/}).check()
      const save = decision.getByRole("button", {name:"Record decision"})
      await save.click()
      const prompt = review.getByRole("dialog")
      const done = decision.getByText("Decision recorded.", {exact:true}).first()
      await expect(done.or(prompt).first()).toBeVisible({timeout:45000})
      if (await prompt.isVisible()) {
        await prompt.locator("input[type=password]").fill(process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD)
        await prompt.locator("button[type=submit]").click()
        await expect(prompt).toBeHidden({timeout:45000})
        await save.click()
      }
      await expect(done).toBeVisible({timeout:45000})
      console.log("Approved " + ref)
    }
    const finalRecord = await openChanges(review)
    await expect(finalRecord).toContainText("QA-DISPOSE")
    await expect(finalRecord).toContainText("37,000")
    await expect(finalRecord.getByText(/In quarantine/)).toHaveCount(0)
    await finalRecord.screenshot({path:path.join(output, "agent-decisions-en.png")})
    async function openShortages(p, french = false) {
      evidencePage = p
      if (!french) await visitHistory(p)
      const panel = p.locator("#agent-shortages")
      await panel.locator("summary").first().click()
      await panel.locator("summary").filter({ hasText: french ? "Examiner PILOT-SETTLEMENT" : "Review PILOT-SETTLEMENT" }).click({ timeout: 60000 })
      return panel
    }
    for (const action of ["RECOVER", "WRITE_OFF"]) {
      const ref = "LOSS-" + action
      const form = await openShortages(page)
      await form.getByLabel("Shortage action").selectOption(action)
      await form.getByLabel("Missing stock line").selectOption({ index: 1 })
      await form.getByLabel("Quantity to resolve").fill("1")
      if (action === "RECOVER") {
        await form.locator("select[name=session]").selectOption({ index: 1 })
        await form.getByRole("checkbox", { name: /I inspected/ }).check()
      }
      await form.getByLabel("Request reference").fill(ref)
      await form.getByLabel("Request reason").fill(action === "RECOVER" ? "Recovered after inspection" : "Documented unrecoverable loss")
      await form.getByLabel("Request evidence reference").fill("SIGNED-" + ref)
      await form.getByRole("button", { name: "Submit shortage request" }).click()
      await expect(form).toContainText("Shortage request submitted for review.", { timeout: 45000 })
      const decision = await openShortages(review)
      await expect(decision).toContainText(ref)
      await decision.getByLabel("Shortage decision").selectOption("APPROVED")
      await decision.getByLabel("Review evidence reference").fill("REVIEW-" + ref)
      await decision.getByLabel("Review reason").fill("Reviewed the signed outcome and inventory evidence")
      await decision.getByRole("checkbox", { name: /I confirm/ }).check()
      const save = decision.getByRole("button", { name: "Record shortage decision" })
      await save.click()
      const prompt = review.getByRole("dialog")
      const done = decision.getByText("Shortage decision recorded.", { exact: true }).first()
      await expect(done.or(prompt).first()).toBeVisible({ timeout: 45000 })
      if (await prompt.isVisible()) {
        await prompt.locator("input[type=password]").fill(process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD)
        await prompt.locator("button[type=submit]").click()
        await expect(prompt).toBeHidden({ timeout: 45000 })
        await save.click()
      }
      await expect(done).toBeVisible({ timeout: 45000 })
      console.log("Approved " + ref)
    }
    const shortages = await openShortages(review)
    await expect(shortages).toContainText("LOSS-WRITE_OFF")
    await expect(shortages).toContainText("LOSS-RECOVER")
    await expect(shortages).toContainText("500.00")
    await expect(shortages.locator('option[value="RECOVER"]')).toHaveCount(0)
    await shortages.screenshot({ path: path.join(output, "agent-shortages-en.png") })

    const frCashier = await cashier.newPage()
    await frCashier.setViewportSize({width:390,height:844})
    await frCashier.goto(base + "/fr/dashboard/commercial-agents",{timeout:180000})
    await expect(frCashier.getByRole("tab", {name:"Rapprochement journalier"})).toBeVisible({timeout:60000})
    await frCashier.screenshot({path:path.join(output,"ops-cashier-fr.png"),fullPage:true})
    const fr = await reviewer.newPage()
    evidencePage = fr
    await fr.setViewportSize({ width: 420, height: 900 })
    await fr.goto(base + "/fr/dashboard/commercial-agents", { timeout: 580000 })
    await expect(fr.getByRole("tab", { name: "Historique" })).toBeVisible({timeout:60000})
    await expect(fr.getByRole("tab", { name: "Rapprochement journalier" })).toHaveCount(0)
    await fr.getByRole("tab", { name: "Historique" }).click()
    await fr.locator("#agent-changes summary").first().click()
    await fr.locator("#agent-changes summary").filter({hasText:"Gérer PILOT-SETTLEMENT"}).click()
    await expect(fr.locator("#agent-changes")).toContainText("QA-DISPOSE")
    await fr.locator("#agent-changes").screenshot({path:path.join(output, "agent-decisions-fr.png")})
    assert(await fr.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "French change history overflow")
    await fr.locator("#agent-changes summary").first().click()
    const history = await openShortages(fr, true)
    await expect(history).toContainText("LOSS-WRITE_OFF")
    await expect(history).toContainText("LOSS-RECOVER")
    await history.screenshot({ path: path.join(output, "agent-shortages-fr.png") })
    assert(await fr.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "French shortage history overflow")
    await history.locator("summary").first().click()
    const settlementSummary = fr.locator("summary:visible").filter({ hasText: "PILOT-SETTLEMENT" })
    await expect(settlementSummary).toBeVisible()
    await settlementSummary.click()
    await fr.screenshot({ path: path.join(output, "commercial-agent-mobile-fr.png"), fullPage: true })
    assert(await fr.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "French horizontal overflow")
    async function disposal(p, scope, french = false) {
      evidencePage = p
      await visitHistory(p, french)
      const panel = p.locator("#agent-reversals")
      await panel.locator("summary").first().click()
      await panel.getByLabel(french ? "Rechercher par agent ou référence" : "Find agent or reference").fill("QA-DISPOSE")
      await panel.getByLabel(french ? "Filtre des contrepassations" : "Reversal filter").selectOption(scope)
      await panel.getByRole("button", { name: french ? "Afficher les contrepassations" : "Show reversals" }).click()
      await expect(panel.getByRole("status").filter({ hasText: "QA-DISPOSE" })).toBeVisible({ timeout: 60000 })
      const summary = panel.locator("summary").filter({ hasText: /^QA-DISPOSE ·/ })
      await summary.click({ timeout: 60000 })
      await expect(panel).toContainText("BL-071")
      await expect(panel).toContainText("PILOT-DISPATCH")
      return panel
    }
    async function submitReversal(p, panel, password, approval) {
      const button = panel.getByRole("button", { name: approval ? "Record reversal decision" : "Submit reversal request" })
      const saved = panel.getByText(approval ? "Reversal decision recorded." : "Reversal request submitted for review.", { exact: true }).first()
      const prompt = p.getByRole("dialog")
      const failure = panel.getByRole("alert").first()
      await panel.getByRole("checkbox", { name: /I confirm/ }).check()
      await button.click()
      await expect(saved.or(prompt).or(failure).first()).toBeVisible({ timeout: 60000 })
      if (await prompt.isVisible()) {
        await prompt.locator("input[type=password]").fill(password)
        await prompt.locator("button[type=submit]").click()
        await expect(prompt).toBeHidden({ timeout: 60000 })
        await button.click()
      }
      await expect(saved.or(failure).first()).toBeVisible({ timeout: 60000 })
      if (await failure.isVisible()) throw new Error("Reversal failed. " + await failure.innerText())
      await expect(saved).toBeVisible()
    }
    const request = await disposal(review, "ACTIVE")
    await expect(request).toContainText("Never restore goods that were destroyed.")
    await request.getByLabel("Reversal reference").fill("UNDO-DISPOSAL-01")
    await request.getByLabel("Reversal reason").fill("Disposal entered in error. Both units remain sealed at the sales point.")
    await request.getByLabel("Reversal evidence reference").fill("COUNT-BL-071")
    await submitReversal(review, request, process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD, false)
    const pending = await disposal(review, "PENDING")
    await expect(pending).toContainText("UNDO-DISPOSAL-01")
    await expect(pending.getByLabel("Reversal decision")).toHaveCount(0)
    await expect(pending.getByLabel("Reversal reference")).toHaveCount(0)

    const controller = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    probe.observe(controller)
    await login(controller, "commercial-agent-controller@example.invalid", controllerPassword, base)
    const independent = await controller.newPage()
    independent.setDefaultTimeout(60000)
    const approval = await disposal(independent, "PENDING")
    await expect(approval).toContainText("COUNT-BL-071")
    await approval.getByLabel("Reversal decision").selectOption("APPROVED")
    await approval.getByLabel("Review evidence reference").fill("SIGNED-COUNT-BL-071")
    await approval.getByLabel("Review reason").fill("Independently counted both units and checked the original disposal journal.")
    await submitReversal(independent, approval, controllerPassword, true)
    const corrected = await openChanges(review)
    await expect(corrected).toContainText("Reversed · UNDO-DISPOSAL-01")
    await expect(corrected).toContainText("QA-DISPOSE")
    await expect(corrected.getByText(/BL-071.* · 2(\.0+)? .*In quarantine/)).toBeVisible()
    await expect(corrected).toContainText("37,000")
    for (const [p, french] of [[independent, false], [fr, true]]) {
      const panel = await disposal(p, "ALL", french)
      await expect(panel.getByRole("heading", { name: french ? "UNDO-DISPOSAL-01 · Approuvé" : "UNDO-DISPOSAL-01 · Approved" })).toBeVisible()
      await expect(panel).toContainText("SIGNED-COUNT-BL-071")
      await expect(panel.locator("form")).toHaveCount(1)
      const fact = async label => (await panel.getByText(label, { exact: true }).locator("..").locator("dd").innerText()).trim()
      for (const [original, reversal] of french
        ? [["Mouvement initial", "Mouvement inverse"], ["Écriture initiale", "Écriture de contrepassation"]]
        : [["Original stock event", "Reversal stock event"], ["Original journal entry", "Reversal journal entry"]]) {
        const before = await fact(original)
        const after = await fact(reversal)
        assert(before && after && before !== after, "Expected separate original and reversing records")
      }
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "Reversal history overflow")
      await panel.screenshot({ path: path.join(output, french ? "agent-reversal-fr.png" : "agent-reversal-en.png") })
    }
    console.log("Browser passed: tracked dispatch and settlement, shortages, independent disposal reversal, original and reversal history in English and French.")
  } catch (error) {
    failed = true
    if (evidencePage) await evidencePage.screenshot({ path: path.join(output, "commercial-agent-browser-failure.png"), fullPage: true }).catch(() => {})
    throw error
  } finally {
    try {
      const report = await probe.finish()
      require("node:fs").writeFileSync(path.join(output, "operations-requests.json"), JSON.stringify(report, null, 2))
      if (!failed && lostAcknowledgement) {
        assert.equal(report.issues.length, 1)
        const [lost] = report.issues
        assert(lost.method === "POST" && lost.route === "operations" && lost.kind === "action" &&
          lost.state === "failed" && lost.failure === "net::ERR_FAILED")
        assert.deepEqual(report.blockers, ["failed","missingResponse"])
      } else if (!failed) assert.deepEqual(report.blockers, [], "Incomplete operations browser requests. Inspect operations-requests.json")
    } finally { await browser.close() }
  }
}
if (require.main === module) main().catch((error) => {
  console.error(error.stack)
  process.exitCode = 1
})
