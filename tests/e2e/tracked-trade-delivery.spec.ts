import { expect, test, type BrowserContext, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "pg"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Actor = { email: string; password: string }
type Fixture = {
  organizationId: string; siteId: string; itemId: string; itemSku: string; customerId: string
  batchNumber: string; expiryDate: string; serials: string[]
  sales: Actor; warehouse: Actor; billing: Actor; otherSiteManager: Actor
}

test.skip(process.env.RUN_TRACKED_TRADE_BROWSER !== "1", "Requires the private tracked trade fixture.")

test("the receiving site reserves, rescans and invoices the same transferred serial", async ({ browser }) => {
  const url = new URL(process.env.DATABASE_URL!)
  expect([process.env.NODE_ENV, url.hostname, url.port]).toEqual(["test", "127.0.0.1", process.env.TRACKED_TRADE_TEST_PORT])
  const name = process.env.TRACKED_TRADE_TEST_DATABASE!
  expect(name).toMatch(/^stoquify_transfer_damage_test_[a-f0-9]{8}$/)
  expect(url.pathname).toBe("/" + name)
  const base = new URL(process.env.TRADE_DELIVERY_BROWSER_BASE!)
  expect([base.protocol, base.hostname]).toEqual(["http:", "127.0.0.1"])
  const manifest = path.resolve(process.env.TRACKED_TRADE_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-tracked-trade-[a-f0-9-]+\.json$/)
  const f: Fixture = JSON.parse(await readFile(manifest, "utf8"))
  const db = new Client({ connectionString: url.href })
  const contexts: BrowserContext[] = []
  await db.connect()
  try {
    expect((await db.query("SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema")).rows)
      .toEqual([{ name, port: Number(url.port), schema: "public" }])
    for (const actor of [f.sales, f.warehouse, f.billing, f.otherSiteManager])
      contexts.push(await inventoryFixtureSession(browser, base.origin, f.organizationId, actor))
    const [sales, warehouse, finance, other] = await Promise.all(contexts.map(context => context.newPage()))
    const list = "/en/dashboard/sales/deliveries?site=" + f.siteId
    const serial = f.serials[1]
    async function scan(page: Page, value: string) {
      await page.getByLabel("Lot number", { exact: true }).fill(f.batchNumber)
      await page.getByLabel("Expiry date", { exact: true }).fill(f.expiryDate)
      await page.getByLabel("Serial numbers, one per line", { exact: true }).fill(value)
    }
    await sales.goto(list, { waitUntil: "commit" })
    await sales.getByRole("combobox", { name: "Customer", exact: true }).selectOption(f.customerId)
    await sales.getByRole("combobox", { name: "Item to deliver", exact: true }).selectOption(f.itemId)
    await sales.getByRole("button", { name: "Add item", exact: true }).click()
    await sales.getByRole("button", { name: "Create trade order" }).click()
    const heading = sales.getByRole("heading", { name: /^DO-/ })
    await expect(heading).toBeVisible()
    const order = (await db.query('SELECT id FROM sales_orders WHERE "organizationId"=$1 AND "orderNumber"=$2',
      [f.organizationId, await heading.innerText()])).rows[0]
    const detail = list + "&order=" + order.id
    const reserve = sales.getByRole("button", { name: "Check credit and reserve stock" })
    await expect(reserve).toBeDisabled()
    await scan(sales, serial)
    await reserve.click()
    await expect(sales.getByText("Credit reserved", { exact: true })).toBeVisible()
    await other.goto(detail, { waitUntil: "commit" })
    await expect(other.getByRole("heading", { name: "Dashboard page not found" })).toBeVisible()
    await warehouse.goto(detail, { waitUntil: "commit" })
    const issue = warehouse.getByRole("button", { name: "Post goods issue" })
    await expect(issue).toBeDisabled()
    await scan(warehouse, f.serials[0])
    await issue.click()
    await expect(warehouse.getByRole("alert").filter({ hasText: /selected serial.*unavailable/i })).toBeVisible()
    const posted = async () => (await db.query('SELECT count(*)::int AS count FROM delivery_goods_issues WHERE "organizationId"=$1 AND "salesOrderId"=$2',
      [f.organizationId, order.id])).rows[0].count
    expect(await posted()).toBe(0)
    await scan(warehouse, serial)
    let lost = false
    await warehouse.route("**/dashboard/sales/deliveries**", async route => {
      if (lost || route.request().method() !== "POST" || !route.request().headers()["next-action"]) return route.continue()
      const response = await route.fetch({ timeout: 180_000 })
      if (await posted() === 1) { lost = true; return route.abort("failed") }
      await route.fulfill({ response })
    })
    await issue.click()
    const retry = warehouse.getByRole("button", { name: "Retry the same command" })
    await expect.poll(() => lost).toBe(true)
    await expect(warehouse.getByRole("alert").filter({ hasText: /outcome is uncertain/i })).toBeVisible()
    await expect(retry).toBeEnabled()
    await warehouse.unroute("**/dashboard/sales/deliveries**")
    await warehouse.reload({ waitUntil: "commit" })
    await expect(retry).toBeEnabled()
    await retry.click()
    await expect(warehouse.getByText("Issued and unbilled", { exact: true })).toBeVisible()
    expect(lost).toBe(true)
    expect(await posted()).toBe(1)
    const picked = warehouse.getByRole("list", { name: "Custody history for " + f.itemSku })
    await expect(picked).toContainText(serial)
    await expect(picked.getByText(/Issued cost/)).toHaveCount(0)
    await finance.goto(detail, { waitUntil: "commit" })
    await finance.getByRole("button", { name: "Post invoice", exact: true }).click()
    const completed = finance.getByText("Posted to receivables", { exact: true })
    const password = finance.getByLabel("Password", { exact: true })
    await expect(completed.or(password).first()).toBeVisible()
    if (await password.isVisible()) {
      await password.fill(f.billing.password)
      await finance.getByRole("button", { name: "Verify my identity" }).click()
      await finance.getByRole("button", { name: "Retry the same command" }).click()
    }
    await expect(completed).toBeVisible()
    const picks = await db.query('SELECT p."issueMovementId", p."billingLineId" FROM delivery_tracked_picks p JOIN sales_order_lines l ON l.id=p."salesOrderLineId" WHERE p."organizationId"=$1 AND l."salesOrderId"=$2 AND p."serialNumber"=$3 AND p.state=\'ISSUED\'',
      [f.organizationId, order.id, serial])
    expect(picks.rowCount).toBe(1)
    const history = finance.getByRole("list", { name: "Custody history for " + f.itemSku })
    for (const text of [serial, f.batchNumber, f.expiryDate, "100.00 XAF", picks.rows[0].issueMovementId, picks.rows[0].billingLineId]) {
      expect(text).toBeTruthy()
      await expect(history).toContainText(text)
    }
    await expect(finance.getByText("72.00 XAF", { exact: true })).toBeVisible()
  } finally {
    await Promise.all(contexts.map(context => context.close()))
    await db.end()
  }
})
