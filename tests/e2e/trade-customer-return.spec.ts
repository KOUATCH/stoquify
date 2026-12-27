import { expect, test, type Page } from "@playwright/test"
import { PrismaClient, type Prisma } from "@prisma/client"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Login = { email: string; password: string }
type Fixture = {
  organizationId: string; siteId: string; salesOrderId: string; invoiceNumber: string; receivableDocumentId: string
  shipmentLineId: string; billingOutcomeId: string; serialNumber: string; itemSku: string; closedPeriodId: string
  openPeriodId: string; postingDate: string; receiver: Login; finance: Login; wrongSite: Login
  sales: Login; chargedDraftId: string; agreedTotal: string
  chargeLines: { salesOrderLineId: string; freight: string; freightTax: string; taxReference: string }[]
}
test.skip(process.env.RUN_M10C_RETURN_BROWSER !== "1", "Requires the prepared, isolated billed-return fixture.")
let db: PrismaClient, f: Fixture, base: string
test.beforeAll(async () => {
  db = new PrismaClient<Prisma.PrismaClientOptions>({ datasourceUrl: process.env.DATABASE_URL })
  const database = new URL(process.env.DATABASE_URL!)
  const expectedDatabase = "stoquify_billed_return_test_m10c_49fa326b"
  expect([process.env.NODE_ENV, database.hostname, database.port, database.pathname, database.searchParams.get("schema") ?? "public"])
    .toEqual(["test", "127.0.0.1", "62417", "/" + expectedDatabase, "public"])
  expect(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`)
    .toEqual([{ name: expectedDatabase, port: 62417, schema: "public" }])
  const source = path.resolve(process.env.M10C_RETURN_BROWSER_MANIFEST!)
  expect(path.dirname(source)).toBe(path.resolve(tmpdir()))
  expect(path.basename(source)).toMatch(/^stoquify-billed-return-[a-f0-9-]+\.json$/)
  const app = new URL(process.env.M10C_RETURN_BROWSER_BASE!)
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  f = JSON.parse(await readFile(source, "utf8"))
  expect(f.receiver.email).not.toBe(f.finance.email)
  expect(f.closedPeriodId).not.toBe(f.openPeriodId)
})
test.afterAll(async () => { await db?.$disconnect() })

async function delivery(page: Page, order = f.salesOrderId, expectSiteDenial = false) {
  const response = await page.goto("/en/dashboard/sales/deliveries?" + new URLSearchParams({ site: f.siteId, order }), { waitUntil: "commit" })
  expect(response?.status()).toBe(200)
  const area = page.getByRole("region", { name: "Freight and billed returns" })
  const expected = expectSiteDenial ? page.getByRole("heading", { name: "Dashboard page not found" }) : area
  const readFailed = page.getByRole("heading", { name: "Sales could not load" })
  await expect(expected.or(readFailed)).toBeVisible()
  if (await readFailed.isVisible()) await page.getByRole("button", { name: "Try again", exact: true }).click()
  await expect(expected).toBeVisible()
  return area
}
async function historicalEvidence() {
  const where = { organizationId: f.organizationId }
  const closed = await db.accountingPeriod.findFirstOrThrow({ where: { ...where, id: f.closedPeriodId } })
  expect(closed.status).toBe("CLOSED")
  const through = new Date(closed.endDate.toISOString().slice(0, 10) + "T23:59:59.999Z")
  const evidence = await Promise.all([
    db.journalEntry.findMany({ where: { ...where, periodId: closed.id }, orderBy: { id: "asc" }, include: { lines: { orderBy: { id: "asc" } } } }),
    db.deliveryBillingOutcome.findFirstOrThrow({ where: { ...where, id: f.billingOutcomeId } }),
    db.customerReceivableDocument.findFirstOrThrow({ where: { ...where, id: f.receivableDocumentId } }),
    db.customerReceivableDocumentState.findMany({ where: { ...where, documentId: f.receivableDocumentId, effectiveAt: { lte: through } }, orderBy: { version: "asc" } }),
    db.closePackExport.findMany({ where: { ...where, periodId: closed.id }, orderBy: { id: "asc" } }),
  ])
  expect(evidence[0].length).toBeGreaterThan(0)
  expect(evidence[1].invoiceNumber).toBe(f.invoiceNumber)
  expect(evidence[3].length).toBeGreaterThan(0)
  const certified = evidence[4].filter(pack => pack.isCertified)
  expect(certified.length).toBeGreaterThan(0)
  for (const pack of certified) expect(JSON.stringify(pack.metadata)).not.toContain('"EVIDENCE_STALE"')
  return createHash("sha256").update(JSON.stringify([closed, ...evidence])).digest("hex")
}
function credits() {
  return db.$queryRaw<{ id: string; returnId: string; journalEntryId: string; amount: string; freight: string; freightTax: string; day: string }[]>
    `SELECT c.id,c."returnId",c."journalEntryId",c.amount::text,c.freight::text,c."freightTax"::text,
       to_char(c."effectiveAt" AT TIME ZONE 'UTC','YYYY-MM-DD') AS day
     FROM delivery_customer_return_credits c JOIN delivery_customer_returns r ON r.id=c."returnId" AND r."organizationId"=c."organizationId"
     WHERE c."organizationId"=${f.organizationId} AND c."receivableDocumentId"=${f.receivableDocumentId} AND r."shipmentLineId"=${f.shipmentLineId}`
}
function state() {
  return db.customerReceivableDocumentState.findFirstOrThrow({
    where: { organizationId: f.organizationId, documentId: f.receivableDocumentId }, orderBy: { version: "desc" },
  })
}

test("returns the invoiced serial, credits only merchandise in the open month, and safely replays a lost response", async ({ browser }) => {
  const historical = await historicalEvidence(), opening = await state()
  const originalSerial = await db.serialNumber.findFirstOrThrow({ where: { organizationId: f.organizationId, serialNumber: f.serialNumber } })
  expect(originalSerial.status).toBe("SOLD")
  const level = () => db.inventoryLevel.findFirstOrThrow({ where: { itemId: originalSerial.itemId, locationId: f.siteId,
    item: { organizationId: f.organizationId }, location: { organizationId: f.organizationId } } })
  const stockBefore = await level()
  expect(await credits()).toHaveLength(0)
  const denied = await inventoryFixtureSession(browser, base, f.organizationId, f.wrongSite)
  try {
    const page = await denied.newPage()
    await delivery(page, f.salesOrderId, true)
    await expect(page.getByText(f.serialNumber, { exact: false })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Record billed return" })).toHaveCount(0)
  } finally { await denied.close() }
  const warehouse = await inventoryFixtureSession(browser, base, f.organizationId, f.receiver)
  try {
    const area = await delivery(await warehouse.newPage())
    const form = area.getByRole("form", { name: "Return against invoice " + f.invoiceNumber, exact: true }).filter({ hasText: f.serialNumber })
    await expect(form).toContainText(f.itemSku)
    await form.getByLabel("Inspection reference").fill("Physical return of invoiced serial")
    await form.getByLabel("Receipt disposition").selectOption("RESTOCK")
    await form.getByRole("button", { name: "Record billed return" }).click()
    await expect(area.getByText(/Physical return of invoiced serial.*Awaiting Finance/)).toBeVisible()
    await expect(area.getByRole("button", { name: "Post item-only credit" })).toHaveCount(0)
    await expect(area.getByText("Merchandise net", { exact: true })).toHaveCount(0)
    expect(await credits()).toHaveLength(0)
    expect((await state()).id).toBe(opening.id)
  } finally { await warehouse.close() }
  const stock = () => db.$queryRaw<{ quantity: string; cost: string; status: string; locationId: string; movement: string }[]>
    `SELECT m.quantity::text AS quantity,m."totalCost"::text AS cost,s.status::text AS status,s."locationId",m.id AS movement
     FROM delivery_customer_returns r JOIN delivery_customer_return_receipts rr ON rr."returnId"=r.id AND rr."organizationId"=r."organizationId"
     JOIN inventory_transactions m ON m.id=rr."stockMovementId" AND m."organizationId"=r."organizationId" AND m.type='SALES_RETURN'
     JOIN serial_numbers s ON s."organizationId"=r."organizationId" AND s."itemId"=m."itemId" AND s."serialNumber"=${f.serialNumber}
     WHERE r."organizationId"=${f.organizationId} AND r."shipmentLineId"=${f.shipmentLineId}`
  const restored = await stock()
  expect(restored).toEqual([{ quantity: "1.000", cost: "93.37", status: "AVAILABLE", locationId: f.siteId, movement: expect.any(String) }])
  const stockAfter = await level()
  expect(stockAfter.quantityAvailable.minus(stockBefore.quantityAvailable).toFixed(3)).toBe("1.000")
  expect(stockAfter.quantityOnHand.minus(stockBefore.quantityOnHand).toFixed(3)).toBe("1.000")
  expect(stockAfter.totalValue.minus(stockBefore.totalValue).toFixed(2)).toBe("93.37")

  const finance = await inventoryFixtureSession(browser, base, f.organizationId, f.finance)
  try {
    const page = await finance.newPage()
    let area = await delivery(page)
    for (const [label, value] of [["Merchandise net", "66.66"], ["Merchandise tax", "12.83"],
      ["Freight retained", "3.34"], ["Freight tax retained", "0.64"], ["Item-only credit", "79.49"]]) {
      await expect(area.locator("dt").filter({ hasText: new RegExp("^" + label + "$") }).locator("..").locator("dd")).toHaveText(value + " XAF")
    }
    const form = area.getByRole("form", { name: "Item credit approval" })
    await expect(form.getByLabel("Open accounting period").locator('option[value="' + f.closedPeriodId + '"]')).toHaveCount(0)
    await form.getByLabel("Open accounting period").selectOption(f.openPeriodId)
    await form.getByLabel("Credit posting date").fill(f.postingDate)
    await form.getByLabel("Credit reason").fill("Return the merchandise price and merchandise tax only")
    let responseLost = false
    await page.route("**/*", async route => {
      const req = route.request()
      if (responseLost || req.method() !== "POST" || !req.headers()["next-action"]) return route.fallback()
      const response = await route.fetch({ timeout: 180_000 })
      if ((await credits()).length === 1) { responseLost = true; return route.abort("failed") }
      return route.fulfill({ response })
    })
    await form.getByRole("button", { name: "Post item-only credit" }).click()
    await expect.poll(async () => responseLost || await area.getByLabel("Current password").isVisible()).toBe(true)
    if (!responseLost) {
      await area.getByLabel("Current password").fill(f.finance.password)
      await area.getByRole("button", { name: "Verify my identity" }).click()
      await area.getByRole("button", { name: "Retry the saved command" }).click()
    }
    await expect.poll(() => responseLost).toBe(true)
    await expect(area.getByRole("alert").filter({ hasText: "retry the same command" })).toBeVisible()
    area = await delivery(page)
    await area.getByRole("button", { name: "Retry the saved command" }).click()
    await expect(area.getByRole("button", { name: "Retry the saved command" })).toHaveCount(0)
    const rows = await credits()
    expect(rows).toHaveLength(1)
    const [posted] = rows
    expect(posted).toMatchObject({ amount: "79.49", freight: "0.00", freightTax: "0.00", day: f.postingDate })
    await expect(area.getByText("Credit reference · " + posted.id)).toBeVisible()
    const journal = await db.journalEntry.findFirstOrThrow({ where: { id: posted.journalEntryId, organizationId: f.organizationId },
      include: { lines: { include: { account: true } } } })
    expect(journal.periodId).toBe(f.openPeriodId)
    expect(journal.lines.map(l => [l.account.mappingKey, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([
      ["ACCOUNTS_RECEIVABLE", "0.00", "79.49"], ["OUTPUT_VAT", "12.83", "0.00"], ["SALES_REVENUE", "66.66", "0.00"],
    ])
    const current = await state()
    expect(current.paidAmount.toFixed(2)).toBe(opening.paidAmount.toFixed(2))
    expect(opening.unpaidAmount.minus(current.unpaidAmount).toFixed(2)).toBe("79.49")
    expect(current.metadata).toMatchObject({ deliveryCreditV1: { creditedAmount: "79.49" } })
    const invoice = await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: f.receivableDocumentId } })
    const historyResponse = await page.goto("/en/dashboard/finance/receivables/history?customerId=" + encodeURIComponent(invoice.customerId), { waitUntil: "commit" })
    expect(historyResponse?.status(), "The authenticated AR History page must be available").toBe(200)
    const row = page.getByRole("row").filter({ hasText: invoice.documentNumber })
    const invoiceDetails = row.getByRole("button", { name: new RegExp(invoice.documentNumber + "$") })
    await expect(invoiceDetails).toBeVisible()
    await invoiceDetails.click()
    const drawer = page.getByRole("dialog", { name: invoice.documentNumber, exact: true })
    await expect(drawer.getByText("Customer credits")).toBeVisible()
    await expect(drawer.getByText(/79\.49/).first()).toBeVisible()
    await expect(drawer.getByText("Cash collected")).toBeVisible()
    expect(await historicalEvidence()).toBe(historical)
    const statementResponse = await page.goto("/en/dashboard/customers/" + encodeURIComponent(invoice.customerId) + "/statement", { waitUntil: "commit" })
    expect(statementResponse?.status(), "The authenticated Customer Statement page must be available").toBe(200)
    await expect(page.getByLabel("Period start")).toBeVisible()
    await page.getByLabel("Period start").fill(f.postingDate.slice(0, 7) + "-01")
    await page.getByLabel("Period end").fill(f.postingDate)
    await page.getByLabel("Confirm your current password").fill(f.finance.password)
    await page.getByRole("button", { name: "Generate immutable statement" }).click()
    await expect(page.getByText("Closing balance", { exact: true })).toBeVisible()
    const statement = await db.customerStatementSnapshot.findFirstOrThrow({ where: { organizationId: f.organizationId, customerId: invoice.customerId,
      periodStart: new Date(f.postingDate.slice(0, 7) + "-01T00:00:00Z") }, orderBy: { generatedAt: "desc" } })
    const credit = await db.customerLedgerEntry.findFirstOrThrow({ where: { organizationId: f.organizationId,
      customerId: invoice.customerId, referenceType: "CUSTOMER_RECEIVABLE_DOCUMENT", referenceId: invoice.id, type: "CREDIT_NOTE" } })
    expect(statement.sourceLedgerEntryIds).toContain(credit.id)
    expect(statement.periodCredits.toFixed(2)).toBe("79.49")
    expect(statement.openingBalance.plus(statement.periodDebits).minus(statement.periodCredits).eq(statement.closingBalance)).toBe(true)
    await expect(page.getByText(statement.closingBalance.toFixed(2) + " XAF", { exact: true })).toBeVisible()
  } finally { await finance.close() }
  expect(await stock()).toEqual(restored)
  expect((await level()).totalValue.toFixed(2)).toBe(stockAfter.totalValue.toFixed(2))
  expect(await historicalEvidence()).toBe(historical)
})

test("Sales specifies the agreed freight and a different Finance actor approves it", async ({ browser }) => {
  expect(f.chargedDraftId).not.toBe(f.salesOrderId)
  const sales = await inventoryFixtureSession(browser, base, f.organizationId, f.sales)
  try {
    const area = await delivery(await sales.newPage(), f.chargedDraftId)
    await area.getByText("Prepare freight terms", { exact: true }).click()
    const form = area.getByRole("form", { name: "Freight terms" })
    await form.getByLabel("Agreement reference").fill("Signed customer freight terms")
    await form.getByLabel("Agreed invoice total", { exact: false }).fill(f.agreedTotal)
    for (const line of f.chargeLines) {
      await form.locator('[name="' + line.salesOrderLineId + '-freight"]').fill(line.freight)
      await form.locator('[name="' + line.salesOrderLineId + '-tax"]').fill(line.freightTax)
      await form.locator('[name="' + line.salesOrderLineId + '-basis"]').fill(line.taxReference)
    }
    await form.getByRole("button", { name: "Submit freight terms" }).click()
    await expect(area.getByText(/Signed customer freight terms.*Agreed total/)).toBeVisible()
    await expect(area.getByRole("button", { name: "Approve freight terms" })).toHaveCount(0)
  } finally { await sales.close() }
  const finance = await inventoryFixtureSession(browser, base, f.organizationId, f.finance)
  try {
    const area = await delivery(await finance.newPage(), f.chargedDraftId)
    await area.getByRole("button", { name: "Approve freight terms" }).click()
    const success = area.getByText("Freight terms approved", { exact: true })
    await expect.poll(async () => await success.isVisible() || await area.getByLabel("Current password").isVisible()).toBe(true)
    if (!await success.isVisible()) {
      await area.getByLabel("Current password").fill(f.finance.password)
      await area.getByRole("button", { name: "Verify my identity" }).click()
      await area.getByRole("button", { name: "Retry the saved command" }).click()
    }
    await expect(success).toBeVisible()
    const rows = await db.$queryRaw<{ differentActors: boolean; total: string }[]>`
      SELECT p."preparedById"<>a."approvedById" AS "differentActors",p."agreedTotal"::text AS total
      FROM delivery_order_charge_plans p JOIN delivery_order_charge_approvals a ON a."planId"=p.id AND a."organizationId"=p."organizationId"
      WHERE p."organizationId"=${f.organizationId} AND p."salesOrderId"=${f.chargedDraftId}`
    expect(rows).toEqual([{ differentActors: true, total: f.agreedTotal }])
  } finally { await finance.close() }
})
