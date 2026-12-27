import { expect, test, type Page } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { readFile } from "node:fs/promises"
import { inventoryFixtureSession } from "./inventory-fixture-session"
import {
  invoiceEconomicDigest,
  invoiceFixtureManifest,
  verifyInvoiceFixtureDatabase,
  type HistoricInvoice,
  type InvoiceFixture,
} from "./delivery-invoice-origin-fixture"

test.skip(
  process.env.RUN_TRADE_INVOICE_ORIGIN_BROWSER !== "1",
  "Requires the verified private invoice-origin database and app.",
)
let db: PrismaClient, f: InvoiceFixture, base: string
test.beforeAll(async () => {
  db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL })
  await verifyInvoiceFixtureDatabase(db)
  const app = new URL(process.env.TRADE_INVOICE_ORIGIN_BROWSER_BASE!)
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  f = JSON.parse(await readFile(invoiceFixtureManifest(), "utf8"))
  expect(await invoiceEconomicDigest(db, f.organizationId)).toBe(f.economicDigest)
})
test.afterAll(async () => {
  try {
    if (f)
      for (const tenant of [f, f.foreign, f.parity]) {
        expect(await invoiceEconomicDigest(db, tenant.organizationId)).toBe(tenant.economicDigest)
      }
  } finally {
    await db?.$disconnect()
  }
})

async function chooseInvoice(page: Page, invoice: Pick<HistoricInvoice, "number" | "arId" | "amount">) {
  const choice = page.getByRole("row").filter({ hasText: invoice.number })
  await expect(choice).toHaveCount(1)
  await choice.getByRole("button", { name: new RegExp(invoice.number + "$") }).click()
  const drawer = page.getByRole("dialog", { name: invoice.number, exact: true })
  await expect(drawer.getByText(invoice.arId, { exact: true })).toBeVisible()
  await expect(page).toHaveURL(new RegExp("selected=" + invoice.arId))
  await drawer.getByRole("button", { name: "Record customer payment", exact: true }).click()
  const amount = drawer.getByRole("textbox", { name: "Amount (XAF)", exact: true })
  await expect(amount).toBeVisible()
  expect(Number(await amount.inputValue())).toBe(Number(invoice.amount))
  return drawer
}

test("a collector can choose each invoice on one order and open its own balance and records", async ({
  browser,
}, testInfo) => {
  const session = await inventoryFixtureSession(browser, base, f.organizationId, f.finance)
  try {
    const page = await session.newPage()
    const response = await page.goto("/en/dashboard/sales/deliveries?site=" + f.siteId + "&order=" + f.orderId, {
      waitUntil: "commit",
    })
    await expect(page.getByRole("heading", { name: f.orderNumber, exact: true })).toBeVisible()
    const payload = await response!.text()
    for (const invoice of f.invoices) {
      for (const id of [invoice.arId, invoice.journalId, invoice.fiscalId]) expect(payload.includes(id)).toBe(true)
      const item = page.getByRole("listitem").filter({ hasText: invoice.number })
      await item.getByText("Invoice records", { exact: true }).click()
      await expect(item.getByText("Receivable · " + invoice.arId, { exact: true })).toBeVisible()
      await expect(item.getByText("Journal entry · " + invoice.journalId, { exact: true })).toBeVisible()
      await expect(item.getByText("Fiscal document · " + invoice.fiscalId, { exact: true })).toBeVisible()
    }
    await testInfo.attach("trade-invoice-records", {
      body: await page.screenshot(),
      contentType: "image/png",
    })

    const history = "/en/dashboard/finance/receivables/history?customerId=" + f.customerId
    await page.goto(history, { waitUntil: "commit" })
    for (const invoice of f.invoices) {
      const drawer = await chooseInvoice(page, invoice)
      await testInfo.attach("selected-invoice-" + invoice.amount, {
        body: await drawer.screenshot(),
        contentType: "image/png",
      })
      await drawer.getByRole("button", { name: "Cancel", exact: true }).click()
      await drawer.getByRole("button", { name: "Close", exact: true }).first().click()
      await expect(drawer).toHaveCount(0)
    }
    await page.setViewportSize({ width: 390, height: 844 })
    for (const invoice of f.invoices) {
      await expect(page.getByRole("heading", { name: invoice.number, exact: true })).toBeVisible()
    }
    expect(await invoiceEconomicDigest(db, f.organizationId)).toBe(f.economicDigest)
  } finally {
    await session.close()
  }
})

test("sales can see the two invoice numbers while fiscal evidence stays with Finance and within its tenant", async ({
  browser,
}) => {
  const sales = await inventoryFixtureSession(browser, base, f.organizationId, f.sales)
  try {
    const page = await sales.newPage()
    const response = await page.goto("/en/dashboard/sales/deliveries?site=" + f.siteId + "&order=" + f.orderId, {
      waitUntil: "commit",
    })
    await expect(page.getByRole("heading", { name: f.orderNumber, exact: true })).toBeVisible()
    const payload = await response!.text()
    for (const invoice of f.invoices) {
      expect(payload.includes(invoice.number)).toBe(true)
      for (const id of [invoice.arId, invoice.journalId, invoice.fiscalId]) expect(payload.includes(id)).toBe(false)
      await expect(page.getByRole("listitem").filter({ hasText: invoice.number })).toBeVisible()
      await expect(page.getByText(invoice.journalId, { exact: false })).toHaveCount(0)
      await expect(page.getByText(invoice.fiscalId, { exact: false })).toHaveCount(0)
    }
    await expect(page.getByText("Invoice records", { exact: true })).toHaveCount(0)
  } finally {
    await sales.close()
  }
  const other = await inventoryFixtureSession(browser, base, f.foreign.organizationId, f.foreign.finance)
  try {
    const page = await other.newPage()
    await page.goto("/en/dashboard/sales/deliveries?site=" + f.siteId + "&order=" + f.orderId, {
      waitUntil: "commit",
    })
    await expect(page.getByRole("heading", { name: "Dashboard page not found" })).toBeVisible()
    for (const invoice of f.invoices) {
      await expect(page.getByText(invoice.number, { exact: false })).toHaveCount(0)
      await expect(page.getByText(invoice.fiscalId, { exact: false })).toHaveCount(0)
    }
    const legacy = f.foreign.legacy
    await page.goto("/en/dashboard/finance/receivables/history?customerId=" + legacy.customerId, {
      waitUntil: "commit",
    })
    await chooseInvoice(page, legacy)
  } finally {
    await other.close()
  }
})

test("a collector opens the POS credit sale and imported opening receivable by their own document numbers", async ({
  browser,
}, testInfo) => {
  const ctx = await inventoryFixtureSession(browser, base, f.parity.organizationId, f.parity.finance)
  try {
    const page = await ctx.newPage()
    for (const kind of ["pos", "opening"] as const) {
      const invoice = f.parity[kind]
      await page.goto("/en/dashboard/finance/receivables/history?customerId=" + invoice.customerId, {
        waitUntil: "commit",
      })
      const drawer = await chooseInvoice(page, invoice)
      await testInfo.attach(kind + "-receivable", {
        body: await drawer.screenshot(),
        contentType: "image/png",
      })
      await drawer.getByRole("button", { name: "Cancel", exact: true }).click()
      await drawer.getByRole("button", { name: "Close", exact: true }).first().click()
      await expect(drawer).toHaveCount(0)
    }
  } finally {
    await ctx.close()
  }
})
