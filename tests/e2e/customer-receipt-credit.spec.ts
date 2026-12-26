import { expect, test, type Locator, type Page } from "@playwright/test"
import { PrismaClient, type Prisma } from "@prisma/client"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Login = { email: string; password: string }
type Invoice = { id: string; number: string; amount: string }
type Manifest = {
  organizationId: string
  customerId: string
  businessDate: string
  maker: Login
  checker: Login
  independent: Login
  actorIds: { maker: string; checker: string; independent: string }
  first: Invoice
  second: Invoice
  third: Invoice
  receipt: { id: string; reference: string }
  originalStatementId: string
}
let f: Manifest, db: PrismaClient, base: string
test.skip(
  process.env.RUN_M12_CREDIT_BROWSER !== "1",
  "Requires a dedicated receipt-credit tenant and its loopback PostgreSQL fixture.",
)
test.beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!),
    app = new URL(process.env.M12_CREDIT_BROWSER_BASE!)
  const database = "stoquify_customer_credit_test_m12_e32a7b6f"
  expect([
    process.env.NODE_ENV,
    url.hostname,
    url.port,
    url.pathname,
    url.searchParams.get("schema") ?? "public",
  ]).toEqual(["test", "127.0.0.1", "62509", "/" + database, "public"])
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  db = new PrismaClient<Prisma.PrismaClientOptions>({ datasourceUrl: url.href })
  expect(
    await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`,
  ).toEqual([{ name: database, port: 62509, schema: "public" }])
  const manifest = path.resolve(process.env.M12_CREDIT_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-receipt-credit-[a-f0-9-]+\.json$/)
  f = JSON.parse(await readFile(manifest, "utf8"))
  expect(new Set(Object.values(f.actorIds)).size).toBe(Object.values(f.actorIds).length)
})
test.afterAll(async () => {
  await db?.$disconnect()
})

async function invoice(page: Page, doc: Invoice) {
  const response = await page.goto(
    "/en/dashboard/finance/receivables/history?customerId=" + encodeURIComponent(f.customerId),
    { waitUntil: "commit" },
  )
  expect(response?.status()).toBe(200)
  await page
    .getByRole("row")
    .filter({ hasText: doc.number })
    .getByRole("button", { name: new RegExp(doc.number + "$") })
    .click()
  const drawer = page.getByRole("dialog", { name: doc.number, exact: true })
  await expect(drawer.getByText(doc.id, { exact: true })).toBeVisible()
  return drawer
}
function creditRow(drawer: Locator) {
  return drawer.getByRole("listitem", { name: f.receipt.reference, exact: true })
}
function term(region: Locator, name: string) {
  return region.getByText(name, { exact: true }).locator("xpath=following-sibling::dd[1]")
}
async function facts() {
  return db.$queryRaw<
    Array<{ operation: string; actorId: string; amount: string; journalId: string | null }>
  >`
    SELECT e.operation,e."actorId",e.amount::text AS amount,e."journalEntryId" AS "journalId"
    FROM customer_receipt_credit_events e JOIN customer_receipt_credits c ON c.id=e."creditId" AND c."organizationId"=e."organizationId"
    WHERE c."organizationId"=${f.organizationId} AND c."customerId"=${f.customerId} AND c."receiptId"=${f.receipt.id}
    ORDER BY e."createdAt",e.id`
}
async function saved(operation: string) {
  return (await facts()).some((x) => x.operation === operation)
}
async function authIfNeeded(area: Locator, password: string, done: () => Promise<boolean>) {
  const secret = area.getByLabel("Current password", { exact: true })
  await expect.poll(async () => (await done()) || (await secret.isVisible())).toBe(true)
  if (await done()) return
  await secret.fill(password)
  await area.getByRole("button", { name: "Verify identity", exact: true }).click()
  await area.getByRole("button", { name: "Retry the same credit request", exact: true }).click()
}
async function balances() {
  return Promise.all(
    [f.first, f.second, f.third].map(async (doc) => {
      const state = await db.customerReceivableDocumentState.findFirstOrThrow({
        where: { organizationId: f.organizationId, documentId: doc.id },
        orderBy: { version: "desc" },
      })
      return state.unpaidAmount.toFixed(2)
    }),
  )
}
async function confirm(drawer: Locator, label: string, operation: string, who: Login) {
  const area = drawer.getByRole("region", { name: "Customer credit", exact: true })
  await area.getByRole("button", { name: label, exact: true }).click()
  await authIfNeeded(area, who.password, () => saved(operation))
  await expect.poll(() => saved(operation)).toBe(true)
}

test("holds a split remittance for Finance, posts once, applies its credit and reverses in source order", async ({
  browser,
}) => {
  const original = await db.customerStatementSnapshot.findUniqueOrThrow({
    where: { id: f.originalStatementId },
  })
  const where = { organizationId: f.organizationId, customerId: f.customerId }
  expect(await balances()).toEqual(["60.00", "30.00", "10.00"])
  const maker = await inventoryFixtureSession(browser, base, f.organizationId, f.maker)
  try {
    const page = await maker.newPage(),
      drawer = await invoice(page, f.first)
    await drawer.getByRole("button", { name: "Record customer payment" }).click()
    await drawer.getByRole("button", { name: "Allocate across invoices" }).click()
    const receipt = drawer.getByRole("combobox", { name: "Confirmed provider receipt (optional)" })
    await expect(receipt.locator('option[value="' + f.receipt.id + '"]')).toHaveCount(0)
    await drawer.getByLabel("Bank or provider reference").fill(f.receipt.reference)
    await drawer.getByRole("button", { name: "Find receipts" }).click()
    await receipt.selectOption(f.receipt.id)
    await drawer.getByRole("combobox", { name: /^Add an invoice/ }).selectOption(f.second.id)
    await drawer.getByRole("textbox", { name: f.second.number, exact: true }).fill("30.00")
    await expect(drawer.getByText("Remaining to allocate · 10.00 XAF")).toBeVisible()
    await drawer.getByRole("button", { name: "Review customer credit" }).click()
    const form = drawer.getByRole("form", { name: "Submit for Finance approval" })
    await form
      .getByLabel("Reason", { exact: true })
      .fill("Cash advice identifies two invoices and retains the remainder for the customer")
    await confirm(drawer, "Submit for Finance approval", "PROPOSE", f.maker)
    await expect(creditRow(drawer).getByText(/Awaiting Finance approval/)).toBeVisible()
    await expect(creditRow(drawer).getByRole("button", { name: "Review credit approval" })).toHaveCount(0)
    expect(await db.customerSettlement.count({ where })).toBe(0)
    expect(await balances()).toEqual(["60.00", "30.00", "10.00"])
  } finally {
    await maker.close()
  }

  const checker = await inventoryFixtureSession(browser, base, f.organizationId, f.checker)
  try {
    const page = await checker.newPage()
    await page.goto("/en/dashboard/finance/receivables/history", { waitUntil: "commit" })
    await page.getByRole("button", { name: "Customer credits awaiting approval" }).click()
    await page.getByRole("link", { name: new RegExp(f.receipt.reference) }).click()
    const drawer = page.getByRole("dialog"),
      area = drawer.getByRole("region", { name: "Customer credit", exact: true })
    await creditRow(drawer).getByRole("button", { name: "Review credit approval" }).click()
    let lost = false
    await page.route("**/*", async (route) => {
      if (lost || route.request().method() !== "POST" || !route.request().headers()["next-action"])
        return route.fallback()
      const reply = await route.fetch({ timeout: 180_000 })
      if (await saved("APPROVE")) {
        lost = true
        return route.abort("failed")
      }
      return route.fulfill({ response: reply })
    })
    await area.getByRole("button", { name: "Approve and post receipt" }).click()
    await authIfNeeded(area, f.checker.password, async () => lost)
    await expect.poll(() => lost).toBe(true)
    await area.getByRole("button", { name: "Retry the same credit request" }).click()
    await expect(term(creditRow(drawer), "Available customer credit")).toHaveText("10.00 XAF")
    expect(await db.customerSettlement.count({ where })).toBe(1)
    expect(await balances()).toEqual(["0.00", "0.00", "10.00"])

    const response = await page.goto(
      "/en/dashboard/customers/" + encodeURIComponent(f.customerId) + "/statement",
      { waitUntil: "commit" },
    )
    expect(response?.status()).toBe(200)
    await expect(page.getByRole("heading", { level: 1, name: "Customer statement", exact: true })).toBeVisible()
    const day = f.businessDate.slice(0, 10)
    await page.getByLabel("Period start").fill(day.slice(0, 7) + "-01")
    await page.getByLabel("Period end").fill(day)
    await page.getByLabel("Confirm your current password").fill(f.checker.password)
    await page.getByRole("button", { name: "Generate immutable statement" }).click()
    await expect(term(page.locator("main"), "Available customer credit")).toHaveText("10.00 XAF")
    await expect(term(page.locator("main"), "Net customer balance")).toHaveText("0.00 XAF")

    const next = await invoice(page, f.third)
    await creditRow(next).getByRole("button", { name: "Apply customer credit" }).click()
    const app = next.getByRole("form", { name: "Confirm credit application" })
    await app.getByLabel(/Amount to apply/).fill("10.00")
    await app.getByLabel("Effective date").fill(day)
    await app
      .getByLabel("Reason", { exact: true })
      .fill("Apply the approved customer balance to the later invoice")
    await confirm(next, "Confirm credit application", "APPLY", f.checker)
    await expect(term(creditRow(next), "Available customer credit")).toHaveText("0.00 XAF")
    await expect(next.getByText("Applied customer credit", { exact: true }).first()).toBeVisible()
    await expect(creditRow(next).getByRole("button", { name: "Undo application" })).toHaveCount(0)
    expect(await balances()).toEqual(["0.00", "0.00", "0.00"])
  } finally {
    await checker.close()
  }

  const independent = await inventoryFixtureSession(browser, base, f.organizationId, f.independent)
  try {
    const page = await independent.newPage(),
      drawer = await invoice(page, f.third),
      row = creditRow(drawer)
    await expect(
      row.getByText("Undo each later application before reversing the original receipt."),
    ).toBeVisible()
    await expect(row.getByRole("button", { name: "Reverse original receipt" })).toHaveCount(0)
    await row.getByRole("button", { name: "Undo application" }).click()
    const undo = drawer.getByRole("form", { name: "Confirm undo application" })
    await undo
      .getByLabel("Reason")
      .fill("Correct the later application before reversing the original receipt")
    await undo.getByLabel("Effective date").fill(f.businessDate.slice(0, 10))
    await confirm(drawer, "Confirm undo application", "UNDO", f.independent)
    await expect(term(row, "Available customer credit")).toHaveText("10.00 XAF")
    expect(await balances()).toEqual(["0.00", "0.00", "10.00"])
    const first = await invoice(page, f.first)
    await creditRow(first).getByRole("button", { name: "Reverse original receipt" }).click()
    const reverse = first.getByRole("form", { name: "Confirm original receipt reversal" })
    await reverse.getByLabel("Reason").fill("Independently reverse the original bank receipt")
    await reverse.getByLabel("Effective date").fill(f.businessDate.slice(0, 10))
    await confirm(first, "Confirm original receipt reversal", "REVERSE", f.independent)
    await expect(
      creditRow(first)
        .getByText(/Receipt reversed/)
        .first(),
    ).toBeVisible()
    await expect(term(creditRow(first), "Available customer credit")).toHaveText("0.00 XAF")
  } finally {
    await independent.close()
  }
  expect(await balances()).toEqual(["60.00", "30.00", "10.00"])
  expect(await db.customerSettlement.count({ where })).toBe(1)
  expect((await facts()).map((x) => [x.operation, x.actorId, x.amount])).toEqual([
    ["PROPOSE", f.actorIds.maker, "10.00"],
    ["APPROVE", f.actorIds.checker, "10.00"],
    ["APPLY", f.actorIds.checker, "10.00"],
    ["UNDO", f.actorIds.independent, "10.00"],
    ["REVERSE", f.actorIds.independent, "10.00"],
  ])
  const postings = await db.$queryRaw<{ operation: string; bank: string; ar: string; liability: string }[]>`
    SELECT e.operation,
      coalesce(sum(l.debit-l.credit) FILTER (WHERE l."accountId"=c."bankAccountId"),0)::numeric(14,2)::text AS bank,
      coalesce(sum(l.debit-l.credit) FILTER (WHERE l."accountId"=c."arAccountId"),0)::numeric(14,2)::text AS ar,
      coalesce(sum(l.debit-l.credit) FILTER (WHERE l."accountId"=c."liabilityAccountId"),0)::numeric(14,2)::text AS liability
    FROM customer_receipt_credit_events e JOIN customer_receipt_credits c ON c.id=e."creditId" AND c."organizationId"=e."organizationId"
    JOIN journal_entry_lines l ON l."journalEntryId"=e."journalEntryId" AND l."organizationId"=c."organizationId"
    WHERE c."organizationId"=${f.organizationId} AND c."receiptId"=${f.receipt.id}
    GROUP BY e.id,e.operation,e."createdAt" ORDER BY e."createdAt",e.id`
  expect(postings).toEqual([
    { operation: "APPROVE", bank: "100.00", ar: "-90.00", liability: "-10.00" },
    { operation: "APPLY", bank: "0.00", ar: "-10.00", liability: "10.00" },
    { operation: "UNDO", bank: "0.00", ar: "10.00", liability: "-10.00" },
    { operation: "REVERSE", bank: "-100.00", ar: "90.00", liability: "10.00" },
  ])
  expect(
    await db.customerStatementSnapshot.findUniqueOrThrow({ where: { id: f.originalStatementId } }),
  ).toEqual(original)
})
