import { test, expect, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Login = { email: string; password: string }
type Fixture = {
  organizationId: string; foreignOrgId: string; locations: { id: string; name: string }[]
  asOf: string; earlyRecordedThrough: string; lateRecordedThrough: string
  collector: Login; foreignCollector: Login
}
let f: Fixture, base: string
test.skip(process.env.RUN_AR_PORTFOLIO_BROWSER !== "1", "Requires a seeded disposable AR portfolio and local app.")
test.beforeAll(async () => {
  const target = new URL(process.env.DATABASE_URL!)
  const name = process.env.AR_PORTFOLIO_TEST_DATABASE!
  expect(name).toMatch(/^stoquify_(transfer_test_m02c|ar_test_m11)_[a-f0-9]+$/)
  expect([process.env.NODE_ENV, target.hostname, target.pathname, target.port]).toEqual([
    "test", "127.0.0.1", "/" + name, process.env.AR_PORTFOLIO_TEST_PORT,
  ])
  const app = new URL(process.env.AR_PORTFOLIO_BROWSER_BASE!)
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  const manifest = path.resolve(process.env.AR_PORTFOLIO_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-ar-browser-[a-f0-9-]+\.json$/)
  f = JSON.parse(await readFile(manifest, "utf8"))
})

const route = "/en/dashboard/finance/receivables"

async function prepareCutoffChange(page: Page, recordedThrough: string) {
  // The fixture uses whole minutes. Chrome normalizes zero seconds out of datetime-local values.
  const inputMinute = (utc: string) => {
    expect(utc).toMatch(/:00\.000Z$/)
    return utc.slice(0, 16)
  }
  const effective = page.getByLabel("Effective through (UTC)", { exact: true })
  if (!await effective.isVisible()) await page.getByText("Receivables snapshot dates", { exact: true }).click()
  await effective.fill(inputMinute(f.asOf))
  await page.getByLabel("Entries recorded through (UTC)", { exact: true }).fill(inputMinute(recordedThrough))
  return page.getByRole("button", { name: "Show this snapshot" })
}

type Reading = {
  step: "first-navigation" | "warm-reload" | "next-page" | "cutoff-change"
  cutoff: "current" | "early" | "later"
  elapsedMs: number
}

async function verifyReadOnlyActor(page: Page, organizationId: string) {
  const response = await page.request.get("/api/me/permissions")
  expect(response.ok()).toBeTruthy()
  const actor = await response.json()
  expect(actor.organizationId).toBe(organizationId)
  expect([...actor.permissions].sort()).toEqual(["dashboard.read", "finance.receivables.read"])
}

function invoiceLinks(page: Page) {
  return page.getByRole("button", { name: /^Invoice detail: M11-INV-/ })
}

async function expectOutstanding(page: Page, currency: string, amount: string) {
  const group = page.getByRole("region", { name: currency, exact: true })
  const card = group.getByText("Outstanding", { exact: true }).locator("xpath=../..")
  await expect(card.getByText(amount + " " + currency, { exact: true })).toBeVisible()
}

async function expectPortfolio(page: Page, count: 39 | 40, pageNumber: 1 | 2) {
  await expect(page.getByText(count + " matching invoices", { exact: true })).toBeVisible()
  await expectOutstanding(page, "USD", "792.00")
  await expectOutstanding(page, "XAF", count === 40 ? "2,005.00" : "1,904.75")
  const links = invoiceLinks(page)
  await expect(links).toHaveCount(pageNumber === 1 ? 25 : count - 25)
  await expect(links.first()).toBeVisible()
}

async function invoiceNumbers(page: Page) {
  return (await invoiceLinks(page).allTextContents()).map(value => {
    const match = value.match(/M11-INV-\d{4}/)
    expect(match).not.toBeNull()
    return match![0]
  })
}

function checkCompletePortfolio(visible: string[], count: 39 | 40) {
  const firstNumber = count === 40 ? 1 : 2
  const expected = Array.from({ length: count }, (_, i) => "M11-INV-" + String(firstNumber + i).padStart(4, "0"))
  expect([...visible].sort()).toEqual(expected)
}

test("a read-only collector pages through all invoices and compares ledger totals at two cutoffs", async ({ browser }, testInfo) => {
  test.setTimeout(35 * 60_000)
  const session = await inventoryFixtureSession(browser, base, f.organizationId, f.collector)
  const readings: Reading[] = []
  async function timed(step: Reading["step"], cutoff: Reading["cutoff"], work: () => Promise<void>) {
    const start = performance.now()
    await work()
    const reading = { step, cutoff, elapsedMs: Math.round(performance.now() - start) }
    readings.push(reading)
    console.log("AR_PILOT_BROWSER_SAMPLE " + JSON.stringify(reading))
  }
  try {
    const page = await session.newPage()
    await verifyReadOnlyActor(page, f.organizationId)
    await timed("first-navigation", "current", async () => {
      await page.goto(route, { waitUntil: "commit" })
      await expectPortfolio(page, 39, 1)
    })
    for (const cutoff of ["early", "later"] as const) {
      const early = cutoff === "early"
      const count = early ? 40 : 39
      const recorded = early ? f.earlyRecordedThrough : f.lateRecordedThrough
      const submit = await prepareCutoffChange(page, recorded)
      await timed("cutoff-change", cutoff, async () => {
        await submit.click()
        await expectPortfolio(page, count, 1)
      })
      const first = await invoiceNumbers(page)
      const openNext = async () => timed("next-page", cutoff, async () => {
        const nextPage = { name: "Go to next page", exact: true }
        await page.getByRole("link", nextPage).or(page.getByRole("button", nextPage)).click()
        await expectPortfolio(page, count, 2)
      })
      await openNext()
      const second = await invoiceNumbers(page)
      checkCompletePortfolio(first.concat(second), count)
      const pinned = new URL(page.url()).searchParams
      expect([pinned.get("asOf"), pinned.get("recordedThrough"), pinned.get("page")])
        .toEqual([f.asOf, recorded, "2"])
      for (let sample = 0; sample < 5; sample++) {
        await timed("warm-reload", cutoff, async () => {
          await page.reload({ waitUntil: "commit" })
          await expectPortfolio(page, count, 2)
          await expect(invoiceLinks(page).first()).toContainText(second[0])
        })
        expect(await invoiceNumbers(page)).toEqual(second)
        if (sample < 4) {
          const previousPage = { name: "Go to previous page", exact: true }
          await page.getByRole("link", previousPage).or(page.getByRole("button", previousPage)).click()
          await expectPortfolio(page, count, 1)
          expect(await invoiceNumbers(page)).toEqual(first)
          await openNext()
          expect(await invoiceNumbers(page)).toEqual(second)
        }
      }
      if (early) {
        await page.getByRole("textbox", { name: "Invoice or customer / supplier" }).fill("M11 North Traders")
        await page.getByRole("button", { name: "Search", exact: true }).click()
        await expect(page.getByText("20 matching invoices", { exact: true })).toBeVisible()
        await expectOutstanding(page, "XAF", "2,005.00")
        await page.getByRole("button", { name: "Clear invoice filters" }).click()
        await expect(page.getByText("40 matching invoices", { exact: true })).toBeVisible()
      }
    }
    await testInfo.attach("ar-aging-render-timings", {
      body: Buffer.from(JSON.stringify({ unit: "ms", readings }, null, 2)),
      contentType: "application/json",
    })
  } finally { await session.close() }
})

test("another company's collector cannot open the first company's site portfolio", async ({ browser }) => {
  const session = await inventoryFixtureSession(browser, base, f.foreignOrgId, f.foreignCollector, true)
  try {
    const page = await session.newPage()
    await verifyReadOnlyActor(page, f.foreignOrgId)
    await page.goto(route + "?locationId=" + encodeURIComponent(f.locations[0].id), { waitUntil: "commit" })
    await expect(page.getByText("Invoice evidence is unavailable", { exact: true })).toBeVisible()
    await expect(page.getByText("M11 North Traders", { exact: true })).toHaveCount(0)
    await expect(page.getByRole("button", { name: /^Invoice detail: M11-/ })).toHaveCount(0)
    await page.goto(route, { waitUntil: "commit" })
    await expect(page.getByRole("main").getByText("Separate AR fixture · Current invoice position", { exact: true })).toBeVisible()
    await expect(page.getByText("0 matching invoices", { exact: true })).toBeVisible()
    await expect(invoiceLinks(page)).toHaveCount(0)
    await expect(page.getByRole("region", { name: "XAF", exact: true })).toHaveCount(0)
    await expect(page.getByRole("region", { name: "USD", exact: true })).toHaveCount(0)
  } finally { await session.close() }
})
