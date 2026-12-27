import { expect, test, type Browser, type Locator, type Page } from "@playwright/test"
import { PrismaClient, type Prisma } from "@prisma/client"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { verifyInvoiceFixtureDatabase } from "./delivery-invoice-origin-fixture"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Login = { email: string; password: string }
type Invoice = { customerId: string; documentId: string; documentNumber: string }
type Manifest = {
  organizationId: string; manager: Login; collectorA: Login; collectorB: Login; reader: Login
  ownerAId: string; ownerBId: string; promise1: string; promise2: string; businessDate: string
  doc1: Invoice; doc2: Invoice; sibling: Invoice; cashEvidence: { organizationId: string; manager: Login; doc: Invoice }
}
let db: PrismaClient, f: Manifest, base: string
test.skip(process.env.RUN_M13_COLLECTIONS_BROWSER !== "1", "Requires a private collections test tenant.")
test.beforeAll(async () => {
  db = new PrismaClient<Prisma.PrismaClientOptions>({ datasourceUrl: process.env.DATABASE_URL })
  await verifyInvoiceFixtureDatabase(db)
  const manifest = path.resolve(process.env.M13_COLLECTIONS_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-collections-[a-f0-9-]+\.json$/)
  const app = new URL(process.env.M13_COLLECTIONS_BROWSER_BASE!)
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  f = JSON.parse(await readFile(manifest, "utf8"))
  expect(f.ownerAId).not.toBe(f.ownerBId)
  expect(f.doc1.customerId).not.toBe(f.doc2.customerId)
})
test.afterAll(async () => { await db?.$disconnect() })
const history = "/en/dashboard/finance/receivables/history"
async function followup(page: Page, doc: Invoice) {
  await page.goto(history + "?" + new URLSearchParams({ customerId: doc.customerId, selected: doc.documentId }), { waitUntil: "commit" })
  const drawer = page.getByRole("dialog", { name: doc.documentNumber, exact: true })
  await drawer.getByRole("button", { name: "Invoice follow-up", exact: true }).click()
  return drawer.getByRole("region", { name: "Invoice follow-up", exact: true })
}
async function versions(doc: Invoice) {
  return db.$queryRaw<{ revision: number; ownerId: string }[]>`
    SELECT revision,"ownerId" FROM collections_followup_revisions WHERE "organizationId"=${f.organizationId}
    AND "customerId"=${doc.customerId} AND "documentId"=${doc.documentId} ORDER BY revision`
}
async function stepUpIfRequired(area: Locator, login: Login, completed: () => Promise<boolean>) {
  await expect.poll(async () => await completed() || await area.getByLabel("Current password").isVisible()).toBe(true)
  if (await completed()) return
  await area.getByLabel("Current password").fill(login.password)
  await area.getByRole("button", { name: "Verify my identity" }).click()
  await area.getByRole("button", { name: "Retry the saved follow-up" }).click()
}
async function assign(area: Locator, ownerId: string, responseId: string, note: string) {
  await area.getByLabel("Assigned collector").selectOption(ownerId)
  await area.getByLabel("Linked invoice response").selectOption(responseId)
  await area.getByLabel("Next contact date").fill(f.businessDate)
  await area.getByLabel("Follow-up note").fill(note)
  await area.getByRole("button", { name: "Save follow-up" }).click()
}
async function checkQueue(browser: Browser, login: Login, included: Invoice, excluded: Invoice) {
  const session = await inventoryFixtureSession(browser, base, f.organizationId, login)
  try {
    const page = await session.newPage()
    await page.goto(history, { waitUntil: "commit" })
    const queue = page.getByRole("region", { name: "Collections follow-ups" })
    await queue.getByRole("button", { name: "Collections follow-ups" }).click()
    await expect(queue.getByRole("button", { name: included.documentNumber, exact: true })).toBeVisible()
    await expect(queue.getByRole("button", { name: excluded.documentNumber, exact: true })).toHaveCount(0)
    const denied = await followup(page, excluded)
    await expect(denied.getByRole("alert")).toBeVisible()
    await expect(denied.getByRole("button", { name: "Save follow-up" })).toHaveCount(0)
  } finally { await session.close() }
}

test("assigns two customers independently, recovers a lost reply and removes access after reassignment", async ({ browser }) => {
  const session = await inventoryFixtureSession(browser, base, f.organizationId, f.manager)
  try {
    const page = await session.newPage()
    let area = await followup(page, f.doc1), lost = false
    await page.route("**/*", async route => {
      const req = route.request()
      if (lost || req.method() !== "POST" || !req.headers()["next-action"]) return route.fallback()
      const response = await route.fetch({ timeout: 180_000 })
      if ((await versions(f.doc1)).length === 1) { lost = true; return route.abort("failed") }
      return route.fulfill({ response })
    })
    await assign(area, f.ownerAId, f.promise1, "Arrange first customer call")
    await stepUpIfRequired(area, f.manager, async () => lost)
    await expect.poll(() => lost).toBe(true)
    await expect(area.getByRole("alert").filter({ hasText: "retry the saved request" })).toBeVisible()
    area = await followup(page, f.doc1)
    await area.getByRole("button", { name: "Retry the saved follow-up" }).click()
    await expect(area.getByText("Follow-up saved.", { exact: true })).toBeVisible()
    expect(await versions(f.doc1)).toEqual([{ ownerId: f.ownerAId, revision: 1 }])
    area = await followup(page, f.doc2)
    await assign(area, f.ownerBId, f.promise2, "Agree second customer contact")
    await stepUpIfRequired(area, f.manager, async () => (await versions(f.doc2)).length === 1)
    await expect.poll(() => versions(f.doc2)).toEqual([{ ownerId: f.ownerBId, revision: 1 }])
    await checkQueue(browser, f.collectorA, f.doc1, f.doc2)
    await checkQueue(browser, f.collectorB, f.doc2, f.doc1)
    area = await followup(page, f.doc1)
    await assign(area, f.ownerBId, f.promise1, "Handover to second collector")
    await stepUpIfRequired(area, f.manager, async () => (await versions(f.doc1)).length === 2)
    await expect.poll(() => versions(f.doc1)).toEqual([{ ownerId: f.ownerAId, revision: 1 }, { ownerId: f.ownerBId, revision: 2 }])
    const oldOwner = await inventoryFixtureSession(browser, base, f.organizationId, f.collectorA)
    try {
      const denied = await followup(await oldOwner.newPage(), f.doc1)
      await expect(denied.getByRole("alert")).toBeVisible()
      await expect(denied.getByLabel("Follow-up note")).toHaveCount(0)
    } finally { await oldOwner.close() }
    expect(await versions(f.sibling)).toHaveLength(0)
  } finally { await session.close() }
})

test("shows the paid invoice with Friday's XAF 60 on time and Monday's XAF 40 late", async ({ browser }) => {
  const evidence = f.cashEvidence
  expect(evidence.organizationId).toBe(f.organizationId)
  const session = await inventoryFixtureSession(browser, base, evidence.organizationId, f.collectorA)
  try {
    const area = await followup(await session.newPage(), evidence.doc)
    await expect(area.getByText("Invoice paid", { exact: true })).toBeVisible()
    await expect(area.getByText("Invoice balance · 0.00 XAF", { exact: true })).toBeVisible()
    await expect(area.getByText("Promise paid in full on time", { exact: true })).toHaveCount(0)
    await expect(area.getByLabel("Assigned collector")).toHaveCount(0)
    for (const [label, amount] of [["Paid on time", "60.00 XAF"], ["Paid late", "40.00 XAF"], ["Reversed", "0.00 XAF"]]) {
      await expect(area.locator("dt").filter({ hasText: new RegExp("^" + label + "$") }).locator("..").locator("dd")).toHaveText(amount)
    }
    const rows = await db.$queryRaw<{ dow: number; amount: string }[]>`
      SELECT extract(isodow FROM ((s."settlementDate" AT TIME ZONE 'UTC') AT TIME ZONE o.timezone))::int AS dow,a.amount::text
      FROM customer_settlement_allocations a JOIN customer_settlements s ON s.id=a."customerSettlementId" AND s."organizationId"=a."organizationId"
      JOIN organizations o ON o.id=s."organizationId" WHERE a."organizationId"=${evidence.organizationId}
      AND a."customerReceivableDocumentId"=${evidence.doc.documentId} ORDER BY s."settlementDate"`
    expect(rows).toEqual([{ dow: 5, amount: "60.00" }, { dow: 1, amount: "40.00" }])
  } finally { await session.close() }
})
