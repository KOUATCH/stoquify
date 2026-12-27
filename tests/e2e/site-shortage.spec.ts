import { test, expect, type Browser, type Page } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { db } from "../../prisma/db"
import { hashPassword } from "../../lib/password"
import { siteShortageFixture } from "../../services/inventory/__tests__/site-shortage.fixture"

const enabled = process.env.RUN_SITE_SHORTAGE_BROWSER === "1"
test.skip(!enabled, "Requires the isolated site-shortage database and app.")
let fixture: Awaited<ReturnType<typeof siteShortageFixture>>
let base: string

test.beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!)
  const name = process.env.SITE_SHORTAGE_TEST_DATABASE
  const port = Number(process.env.SITE_SHORTAGE_TEST_PORT)
  expect(process.env.NODE_ENV).toBe("test")
  expect(name).toMatch(/^stoquify_transfer_test_m03_[a-f0-9]+$/)
  expect(url.hostname).toBe("127.0.0.1")
  expect(url.pathname).toBe("/" + name)
  expect(Number(url.port)).toBe(port)
  expect(url.searchParams.get("schema") || "public").toBe("public")
  const app = new URL(process.env.SITE_SHORTAGE_BROWSER_BASE!)
  expect(app.protocol).toBe("http:")
  expect(app.hostname).toBe("127.0.0.1")
  base = app.origin
  const rows = await db.$queryRaw<Array<{ name: string; port: number }>>`SELECT current_database() AS name, inet_server_port() AS port`
  expect(rows).toEqual([{ name, port }])
  fixture = await siteShortageFixture()
})
test.afterAll(async () => { await db.$disconnect() })

async function login(browser: Browser, userId: string, mobile = false) {
  const password = randomUUID() + "aA9!"
  const hash = await hashPassword(password)
  const user = await db.user.update({ where: { id: userId, organizationId: fixture.organizationId }, data: { password: hash }, select: { email: true } })
  await db.account.create({ data: { userId, accountId: userId, providerId: "credential", password: hash } })
  const ctx = await browser.newContext({ baseURL: base, viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } })
  await ctx.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  try {
    const response = await ctx.request.post("/api/auth/sign-in/email", { data: { email: user.email, password }, timeout: 240_000 })
    expect(response.status()).toBe(200)
    const permissions = await ctx.request.get("/api/me/permissions")
    expect((await permissions.json()).organizationId).toBe(fixture.organizationId)
    return ctx
  } catch (e) { await ctx.close(); throw e }
}

async function counts(page: Page, low: number, out: number) {
  for (const [label, value] of [["Low Stock", low], ["Out of Stock", out]] as const) {
    const card = page.locator(".dashboard-stat-card").filter({ has: page.getByText(label, { exact: true }) })
    await expect(card.getByText(String(value), { exact: true })).toBeVisible()
  }
}

test("planners reconcile catalogue, filter and site detail, recover a stale edit and respect site grants", async ({ browser }) => {
  const admin = await login(browser, fixture.adminId)
  const planner = await login(browser, fixture.managerId, true)
  const reader = await login(browser, fixture.readerId)
  const overview = "/dashboard/inventory/items/" + fixture.itemId
  const catalogue = "/en/dashboard/inventory/items?q=" + encodeURIComponent(fixture.sku)
  try {
    const all = await admin.newPage(), edit = await planner.newPage(), stale = await planner.newPage(), readOnly = await reader.newPage()
    await all.goto(catalogue, { waitUntil: "commit" })
    await counts(all, 1, 1)
    await all.getByRole("combobox", { name: "Stock status" }).click()
    await all.getByRole("option", { name: "Low stock", exact: true }).click()
    await expect(all).toHaveURL(/stock=low-stock/)
    const item = all.getByRole("link", { name: new RegExp(fixture.sku) })
    await expect(item).toBeVisible()
    await item.click()
    const loc = (page: Page, name: string) => page.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) })
    await expect(loc(all, "A shipping store").getByText("Normal", { exact: true })).toBeVisible()
    await expect(loc(all, "B replenishment store").getByText("Low stock", { exact: true })).toBeVisible()
    await expect(loc(all, "C receiving store").getByText("Stockout", { exact: true })).toBeVisible()
    for (const page of [edit, stale]) {
      await page.goto("/fr" + overview, { waitUntil: "commit" })
      await expect(page.getByRole("heading", { name: "A shipping store" })).toHaveCount(0)
      await page.getByRole("button", { name: "Modifier le seuil" }).click()
      await page.getByLabel("Seuil du site", { exact: true }).fill(page === edit ? "0" : "8")
    }
    await edit.getByRole("button", { name: "Enregistrer le seuil" }).press("Enter")
    await expect(loc(edit, "B replenishment store").getByText("Normal", { exact: true })).toBeVisible()
    await stale.getByRole("button", { name: "Enregistrer le seuil" }).click()
    await expect(loc(stale, "B replenishment store").getByRole("alert")).toBeVisible()
    await stale.getByRole("button", { name: "Actualiser le seuil" }).click()
    await expect(loc(stale, "B replenishment store").getByText(/Seuil de réapprovisionnement · 0/)).toBeVisible()
    const stored = await db.inventoryLevel.findUniqueOrThrow({where: { id: fixture.levels.b }})
    expect([stored.reorderPoint.toString(), stored.reorderPointMode, stored.reorderPointRevision]).toEqual(["0", "OVERRIDE", 1])
    await all.goto(catalogue + "&stock=low-stock", { waitUntil: "commit" })
    await counts(all, 0, 1)
    await expect(all.getByRole("link", {name: new RegExp(fixture.sku)})).toHaveCount(0)
    await readOnly.goto("/en" + overview, { waitUntil: "commit" })
    await expect(loc(readOnly, "C receiving store").getByText("Stockout", { exact: true })).toBeVisible()
    await expect(readOnly.getByRole("heading", { name: "B replenishment store" })).toHaveCount(0)
    await expect(readOnly.getByRole("button", {name: "Edit threshold"})).toHaveCount(0)
  } finally {
    await Promise.all([admin.close(), planner.close(), reader.close()])
  }
})
