// Requires an isolated, pre-seeded finance fixture and the matching local Next server.
const { createRequire } = require("node:module")
const path = require("node:path")
const { strict: assert } = require("node:assert")
const { chromium, expect } = createRequire(path.resolve("package.json"))("@playwright/test")
const { createRequestProbe } = require("./commercial-agent-request-probe.cjs")

const base = "http://127.0.0.1:38487"
const timeout = 60000

async function login(browser, role, password, probe) {
  const context = await browser.newContext({ viewport: { width: 1365, height: 900 } })
  probe.observe(context)
  const response = await context.request.post(base + "/api/auth/sign-in/email", {
    timeout: 580000, headers: { origin: base }, data: { email: "commercial-agent-" + role + "@example.invalid", password },
  })
  assert(response.ok(), "Synthetic sign-in failed with HTTP " + response.status())
  const page = await context.newPage()
  page.setDefaultTimeout(timeout)
  page.on("pageerror", error => console.error("Browser page error:", error.message))
  return page
}

async function selectAccount(panel, name, label) {
  const input = panel.getByRole("combobox", { name, exact: true })
  const options = input.locator('option:not([value=""])')
  await options.first().waitFor({ state: "attached" })
  const match = options.filter({ hasText: label })
  await expect(match).toHaveCount(1)
  await input.selectOption(await match.getAttribute("value"))
}

async function submit(page, panel, password, action, confirmation) {
  const button = panel.getByRole("button", { name: action, exact: true })
  const saved = panel.getByText(confirmation, { exact: true }).first()
  const prompt = page.getByRole("dialog")
  const error = panel.getByRole("alert")
  await button.click()
  await expect(saved.or(prompt).or(error).first()).toBeVisible({ timeout })
  if (await prompt.isVisible()) {
    await prompt.locator("input[type=password]").fill(password)
    await prompt.locator("button[type=submit]").click()
    await expect(prompt).toBeHidden({ timeout })
    await button.click()
  }
  await expect(saved.or(error).first()).toBeVisible({ timeout })
  if (await error.first().isVisible()) throw new Error("Finance command failed. " + await error.first().innerText())
  await expect(saved).toBeVisible({ timeout })
}

async function main() {
  require("./commercial-agent-fixture.cjs").target()
  const output = process.env.COMMERCIAL_AGENT_RUN_DIR
  const makerPassword = process.env.COMMERCIAL_AGENT_BROWSER_CASHIER_PASSWORD
  const reviewerPassword = process.env.COMMERCIAL_AGENT_BROWSER_REVIEWER_PASSWORD
  assert(output, "Provide a local screenshot directory")
  assert(makerPassword && reviewerPassword && makerPassword !== reviewerPassword, "Provide the two synthetic fixture passwords")
  const browser = await chromium.launch({ executablePath: process.env.COMMERCIAL_AGENT_CHROME, headless: true })
  const probe = createRequestProbe()
  let evidencePage, failed = false
  try {
    const maker = await login(browser, "cashier", makerPassword, probe)
    const reviewer = await login(browser, "reviewer", reviewerPassword, probe)

    async function visit(page, name, locale = "en") {
      if (process.env.AGENT_WAIT_FOR_REQUESTS !== "0") assert(await probe.settle(page))
      await page.bringToFront()
      evidencePage = page
      await page.goto(base + "/" + locale + "/dashboard/commercial-agents/finance", { timeout: 580000 })
      assert(!page.url().includes("/login"), "Synthetic finance session was lost")
      await page.getByRole("tab", { name, exact: true }).click()
      return page.getByRole("tabpanel", { name, exact: true })
    }

    async function open(page, kind, locale = "en") {
      const sale = kind === "sale"
      const name = sale ? locale === "fr" ? "Comptabiliser les ventes" : "Post sales"
        : locale === "fr" ? "Commissions mensuelles" : "Monthly commissions"
      const tab = await visit(page, name, locale)
      const summary = tab.locator("summary").filter({ hasText: sale ? /^PILOT-SETTLEMENT ·/ : /^Pilot Agent ·/ })
      await summary.click()
      const record = summary.locator("..")
      const panel = record.locator('[data-finance-control="' + kind + '"]')
      await panel.locator("summary").first().click()
      await expect(panel.getByRole("button", { name: locale === "fr" ? "Actualiser le dossier" : "Refresh financial record" })).toBeVisible({ timeout })
      await expect(panel.getByRole("alert")).toHaveCount(0)
      return { record, panel }
    }

    async function requestAndApprove(kind, operation, reference, reason, complete) {
      const { panel } = await open(maker, kind)
      await panel.getByLabel("Financial action").selectOption(operation)
      await complete(panel)
      await panel.getByLabel("Request reference").fill(reference)
      await panel.getByLabel("Request reason").fill(reason)
      await panel.getByLabel("Request evidence reference").fill("EVIDENCE-" + reference)
      await submit(maker, panel, makerPassword, "Submit for independent review", "Request submitted for independent review.")
      await expect(panel).toContainText(reference, { timeout })
      await expect(panel.getByLabel("Review decision")).toHaveCount(0)
      const review = (await open(reviewer, kind)).panel
      await expect(review).toContainText(reference, { timeout })
      await review.getByLabel("Review decision").selectOption("APPROVED")
      await review.getByLabel("Review reason").fill("Checked the source record, amounts and supporting documents")
      await review.getByLabel("Review evidence reference").fill("REVIEW-" + reference)
      await review.getByRole("checkbox", { name: /I confirm/ }).check()
      await submit(reviewer, review, reviewerPassword, "Record review decision", "Review decision recorded.")
      console.log("Approved " + reference)
    }

    const sales = await visit(maker, "Post sales")
    await selectAccount(sales, "Settlement", /PILOT-SETTLEMENT/)
    await sales.getByLabel("Reviewed output tax").fill("2500")
    await sales.getByLabel("Tax review evidence reference").fill("PILOT-TAX")
    await selectAccount(sales, "Agent receivable", /Agent receivable/)
    await selectAccount(sales, "Sales revenue", /Net sales/)
    await selectAccount(sales, "Output tax liability", /Output tax/)
    await selectAccount(sales, "Cost of goods sold", /Cost of goods sold/)
    await selectAccount(sales, "Inventory asset", /Inventory/)
    await selectAccount(sales, "Deposit clearing liability", /Deposit clearing/)
    await submit(maker, sales, makerPassword, "Post approved sale", "Sales journal posted.")
    console.log("Posted PILOT-SETTLEMENT")

    await requestAndApprove("sale", "CORRECT_SALE", "FIX-SALE-01", "Corrected sales summary and reviewed output tax", async panel => {
      await expect(panel).toContainText("37,500.00 XAF")
      await panel.getByLabel("Corrected gross (XAF)").fill("36000")
      await panel.getByLabel("Corrected output tax (XAF)").fill("2000")
      await panel.getByLabel("Tax review evidence reference").fill("TAX-REVIEW-01")
      await selectAccount(panel, "Output tax liability", /Output tax/i)
    })
    const updated = await open(reviewer, "sale")
    await expect(updated.record).toContainText("34,000.00 XAF")
    await expect(updated.panel).toContainText("36,000.00 XAF")
    await updated.panel.getByText("Decision history", { exact: true }).click()
    await expect(updated.panel.getByText(/FIX-SALE-01 .*Approved/)).toBeVisible()
    await expect(updated.panel.getByText("TAX-REVIEW-01", { exact: true })).toBeVisible()
    await updated.record.screenshot({ path: path.join(output, "finance-controls-en.png") })

    const mobile = await reviewer.context().newPage()
    mobile.setDefaultTimeout(timeout)
    await mobile.setViewportSize({ width: 390, height: 844 })
    const french = await open(mobile, "sale", "fr")
    await french.panel.getByText("Historique des décisions", { exact: true }).click()
    await expect(french.panel.getByText(/FIX-SALE-01 .*Approuvée/)).toBeVisible()
    await expect(french.panel).toContainText(/36\s*000,00 XAF/)
    await french.record.screenshot({ path: path.join(output, "finance-controls-fr.png") })
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      "French financial history overflows the mobile viewport")

    const deposits = await visit(maker, "Reconcile deposits")
    const handover = deposits.locator("summary").filter({ hasText: /^PILOT-SETTLEMENT ·/ })
    await expect(handover).toContainText("Outstanding 36,000.00 XAF", { timeout })
    await handover.click()
    const receipt = handover.locator("..")
    await receipt.getByRole("button", { name: "Find posted receipts" }).click()
    await selectAccount(receipt, "Posted receipt", /PILOT-RECEIPT/)
    await receipt.getByLabel("Reconciliation reason").fill("Checked the independent receipt against the signed count")
    await submit(maker, receipt, makerPassword, "Verify and reconcile deposit", "Deposit reconciled.")
    await expect(handover).toContainText("Outstanding 0.00 XAF", { timeout })
    await expect(receipt.getByText("Verified collections", { exact: true }).locator("..")).toContainText("36,000.00 XAF")
    await receipt.screenshot({ path: path.join(output, "finance-deposit-en.png") })
    console.log("Reconciled PILOT-RECEIPT")

    const commissions = await visit(maker, "Monthly commissions")
    await selectAccount(commissions, "Agent", /Pilot Agent/)
    await commissions.getByLabel("Commission rate (%)").fill("10")
    await submit(maker, commissions, makerPassword, "Calculate monthly commission", "Commission statement saved.")
    await expect(commissions.locator("summary").filter({ hasText: /^Pilot Agent ·/ })).toContainText("3,500.00 XAF", { timeout })
    console.log("Calculated commission for the prior month")

    await requestAndApprove("statement", "ACCRUE", "ACCRUE-01", "Confirmed eligible net sales and monthly rate", async panel => {
      await expect(panel).toContainText("3,500.00 XAF")
      await selectAccount(panel, "Expense account", /Agent commission expense/i)
      await selectAccount(panel, "Commission payable account", /Agent commission payable/i)
    })
    await requestAndApprove("statement", "PAY", "PAID-01", "Retained signed voucher for the first instalment", async panel => {
      await panel.getByLabel("Payment amount (XAF)").fill("1000")
      await selectAccount(panel, "Cash or bank account", /Cash on hand/i)
      await panel.getByLabel("Payment reference").fill("CASH-AGENT-01")
    })
    const payment = await open(reviewer, "statement")
    await expect(payment.panel).toContainText("1,000.00 XAF")
    await expect(payment.panel).toContainText("2,500.00 XAF")
    await payment.panel.getByText("Decision history", { exact: true }).click()
    await expect(payment.panel.getByText(/PAID-01 .*Approved/)).toBeVisible()
    await expect(payment.panel.getByText(/ACCRUE-01 .*Approved/)).toBeVisible()
    await payment.record.screenshot({ path: path.join(output, "finance-payment-en.png") })
    await requestAndApprove("statement", "PAY", "PAID-02", "Confirmed the remaining amount against the signed final voucher", async panel => {
      await panel.getByLabel("Payment amount (XAF)").fill("2500")
      await selectAccount(panel, "Cash or bank account", /Cash on hand/i)
      await panel.getByLabel("Payment reference").fill("CASH-AGENT-02")
    })
    const paid = await open(reviewer, "statement")
    await expect(paid.record.locator("summary").first()).toContainText(" · Paid")
    await expect(paid.record.getByText("Amount due", { exact: true }).locator("..")).toHaveText("Amount due0.00 XAF")
    await expect(paid.panel.locator('option[value="PAY"]')).toHaveCount(0)
    await paid.panel.getByText("Decision history", { exact: true }).click()
    for (const ref of ["PAID-01", "PAID-02"]) {
      await expect(paid.panel.getByText(new RegExp(ref + " .*Approved"))).toBeVisible()
    }
    await paid.record.screenshot({ path: path.join(output, "finance-paid-en.png") })
    const paidFr = await open(mobile, "statement", "fr")
    await expect(paidFr.record.locator("summary").first()).toContainText(" · Réglée")
    await expect(paidFr.record.getByText("Reste à payer", { exact: true }).locator("..")).toHaveText(/Reste à payer\s*0,00 XAF/)
    await expect(paidFr.panel.locator('option[value="PAY"]')).toHaveCount(0)
    assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      "French paid statement overflows the mobile viewport")
    await paidFr.record.screenshot({ path: path.join(output, "finance-paid-fr.png") })
    console.log("Browser passed: posted sale, correction, reconciliation, monthly calculation, independent approvals, partial and final payment in English and French.")
  } catch (error) {
    failed = true
    if (evidencePage) await evidencePage.screenshot({ path: path.join(output, "finance-control-failure.png"), fullPage: true }).catch(() => {})
    throw error
  } finally {
    try {
      const report = await probe.finish()
      require("node:fs").writeFileSync(path.join(output, "finance-requests.json"), JSON.stringify(report, null, 2))
      if (!failed) assert.deepEqual(report.blockers, [], "Incomplete finance browser requests. Inspect finance-requests.json")
    } finally { await browser.close() }
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.stack)
  process.exitCode = 1
})
