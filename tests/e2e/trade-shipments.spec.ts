import { expect, test, type Browser, type Locator, type Page } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { readFile } from "node:fs/promises"
import { inventoryFixtureSession } from "./inventory-fixture-session"
import { shipmentManifest, verifyShipmentDatabase, type ShipmentFixture, type ShipmentScenario } from "./trade-shipment-fixture"

test.skip(process.env.RUN_M10B_SHIPMENT_BROWSER !== "1", "Requires the isolated shipment database and signed-in actors.")
let db: PrismaClient, fixtures: ShipmentFixture, base: string
test.beforeAll(async () => {
  db = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL })
  await verifyShipmentDatabase(db)
  const app = new URL(process.env.M10B_SHIPMENT_BROWSER_BASE!)
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  fixtures = JSON.parse(await readFile(shipmentManifest(), "utf8"))
  expect(fixtures.split.organizationId).not.toBe(fixtures.refused.organizationId)
})
test.afterAll(async () => { await db?.$disconnect() })

async function withActor(browser: Browser, f: ShipmentScenario, role: "sales" | "warehouse" | "finance" | "inspector",
  work: (area: Locator, page: Page) => Promise<void>) {
  const session = await inventoryFixtureSession(browser, base, f.organizationId, f[role])
  try {
    const page = await session.newPage()
    await page.goto("/en/dashboard/sales/deliveries?" + new URLSearchParams({ site: f.locationId, order: f.orderId }), { waitUntil: "commit" })
    await expect(page.getByRole("heading", { name: f.orderNumber, exact: true })).toBeVisible()
    const area = page.getByRole("region", { name: "Shipment fulfilment", exact: true })
    await expect(area).toBeVisible()
    await work(area, page)
  } finally { await session.close() }
}
async function balance(area: Locator, name: string, quantity: number) {
  await expect(area.locator("dl dt").filter({ hasText: new RegExp("^" + name + "$") }).locator("..").locator("dd")).toHaveText(String(quantity))
}
async function detailForm(area: Locator, label: string) {
  await area.locator("summary").filter({ hasText: new RegExp("^" + label + "$") }).click()
  return area.getByRole("form", { name: label, exact: true })
}
const orderScope = (f: ShipmentScenario) => ({ organizationId: f.organizationId, salesOrderId: f.orderId })

async function dispatch(browser: Browser, f: ShipmentScenario, quantity: number, remaining: number) {
  await withActor(browser, f, "warehouse", async area => {
    const form = await detailForm(area, "Dispatch shipment")
    await form.getByRole("spinbutton", { name: "Quantity", exact: true }).fill(String(quantity))
    await form.getByRole("button", { name: "Dispatch shipment", exact: true }).click()
    await balance(area, "Unshipped", remaining)
    await balance(area, "Awaiting proof", quantity)
    await expect(area.getByRole("button", { name: "Invoice accepted quantities" })).toHaveCount(0)
  })
}
async function proof(browser: Browser, f: ShipmentScenario, accepted: number, refused: number, reference: string) {
  await withActor(browser, f, "sales", async area => {
    const form = area.getByRole("form", { name: "Proof of delivery" })
    await form.getByLabel("Recipient name").fill("Customer receiving manager")
    await form.getByLabel("Delivery proof reference").fill(reference)
    await form.getByLabel("Accepted quantity").fill(String(accepted))
    await form.getByLabel("Refused quantity").fill(String(refused))
    if (refused) await form.getByLabel("Refusal reason").fill("Carton damaged in transit")
    await form.getByRole("button", { name: "Record delivery proof" }).click()
    await expect(area.getByText("Customer receiving manager · " + reference)).toBeVisible()
    await balance(area, "Awaiting proof", 0)
    if (refused) {
      await balance(area, "Unshipped", 4)
      await balance(area, "Replacement due", 1)
      await balance(area, "Return due", 1)
      await expect(area.getByText(/sales order owner decides/)).toBeVisible()
      await expect(area.getByText(/independent supervisor must inspect/)).toBeVisible()
      await expect(area.getByText(/Value awaiting return inspection/)).toHaveCount(0)
      await expect(area.getByRole("button", { name: "Restock inspected return" })).toHaveCount(0)
    }
  })
}
async function bill(browser: Browser, f: ShipmentScenario, count: number, total: string) {
  await withActor(browser, f, "finance", async area => {
    if (f.orderId === fixtures.refused.orderId) await expect(area.getByText("Value awaiting return inspection · 100.00 XAF")).toBeVisible()
    await area.getByRole("button", { name: "Invoice accepted quantities" }).click()
    const posted = () => db.deliveryBillingOutcome.count({ where: orderScope(f) })
    await expect.poll(async () => await posted() === count || await area.getByLabel("Current password").isVisible()).toBe(true)
    if (await posted() !== count) {
      await area.getByLabel("Current password").fill(f.finance.password)
      await area.getByRole("button", { name: "Verify my identity" }).click()
      await area.getByRole("button", { name: "Retry the same shipment command" }).click()
    }
    await expect.poll(posted).toBe(count)
    const invoice = await db.deliveryBillingOutcome.findFirstOrThrow({ where: orderScope(f), orderBy: { postedAt: "desc" } })
    expect(invoice.totalAmount.toFixed(2)).toBe(total)
    const origin = await db.$queryRaw<{ sourceKey: string; proofId: string }[]>`
      SELECT bill."invoiceSourceKey" AS "sourceKey", proof.id AS "proofId"
      FROM delivery_billing_outcomes bill
      JOIN delivery_shipment_proofs proof ON bill."invoiceSourceKey" = 'delivery-proof:' || proof.id
      JOIN delivery_shipments shipment ON shipment.id = proof."shipmentId" AND shipment."organizationId" = bill."organizationId"
      WHERE bill.id = ${invoice.id} AND bill."organizationId" = ${f.organizationId}
        AND bill."salesOrderId" = ${f.orderId} AND shipment."salesOrderId" = bill."salesOrderId"`
    expect(origin).toHaveLength(1)
    expect(origin[0].sourceKey).toBe("delivery-proof:" + origin[0].proofId)
    expect(invoice.customerReceivableDocumentId).toBeTruthy()
    expect(invoice.journalEntryId).toBeTruthy()
    await expect(area.getByText("Invoice · " + invoice.invoiceNumber)).toBeVisible()
    await expect(area.getByRole("button", { name: "Invoice accepted quantities" })).toHaveCount(0)
  })
}

test("two accepted shipments invoice six and four units to distinct receivables", async ({ browser }) => {
  const f = fixtures.split
  await dispatch(browser, f, 6, 4)
  expect(await db.deliveryBillingOutcome.count({ where: orderScope(f) })).toBe(0)
  await proof(browser, f, 6, 0, "POD-SIX")
  await bill(browser, f, 1, "432.00")
  await dispatch(browser, f, 4, 0)
  await proof(browser, f, 4, 0, "POD-FOUR")
  await bill(browser, f, 2, "288.00")
  const invoices = await db.deliveryBillingOutcome.findMany({ where: orderScope(f) })
  expect(new Set(invoices.map(i => i.customerReceivableDocumentId)).size).toBe(2)
  expect(new Set(invoices.map(i => i.journalEntryId)).size).toBe(2)
  expect(await db.salesOrder.findUniqueOrThrow({ where: { id: f.orderId } })).toMatchObject({ status: "COMPLETED" })
  await withActor(browser, f, "sales", async area => {
    await balance(area, "Accepted", 10)
    await balance(area, "Invoiced", 10)
  })
})

test("a refusal separates stock to inspect, the replacement and the unshipped backorder", async ({ browser }) => {
  const f = fixtures.refused
  await dispatch(browser, f, 6, 4)
  await proof(browser, f, 5, 1, "POD-REFUSAL")
  await bill(browser, f, 1, "360.00")
  const stock = async () => {
    const level = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId: f.locationId } } })
    return [level.quantityOnHand, level.quantityReserved, level.quantityAvailable, level.totalValue].map(n => n.toNumber())
  }
  expect(await stock()).toEqual([4, 4, 0, 400])
  await withActor(browser, f, "inspector", async area => {
    const form = area.getByRole("form", { name: "Return inspection" })
    await form.getByLabel("Inspected saleable quantity").fill("1")
    await form.getByLabel("Inspection reference").fill("INSP-RETURN-1")
    await form.getByRole("button", { name: "Restock inspected return" }).click()
    await balance(area, "Return due", 0)
    await balance(area, "Replacement due", 1)
    expect(await stock()).toEqual([5, 4, 1, 500])
  })
  await withActor(browser, f, "sales", async area => {
    const replacement = await detailForm(area, "Cancel replacement")
    await replacement.getByLabel("Quantity", { exact: true }).fill("1")
    await replacement.getByLabel("Cancellation reason").fill("Customer declined replacement")
    await replacement.getByRole("button", { name: "Cancel replacement" }).click()
    await balance(area, "Replacement due", 0)
    await balance(area, "Unshipped", 4)
    const remaining = await detailForm(area, "Cancel unshipped backorder")
    await remaining.getByLabel("Quantity", { exact: true }).fill("4")
    await remaining.getByLabel("Cancellation reason").fill("Customer cancelled the remaining units")
    await remaining.getByRole("button", { name: "Cancel unshipped backorder" }).click()
    await balance(area, "Unshipped cancelled", 4)
    await balance(area, "Replacement cancelled", 1)
    await balance(area, "Invoiced", 5)
    expect(await stock()).toEqual([5, 0, 5, 500])
  })
  await withActor(browser, f, "finance", async area => {
    await expect(area.getByText("Value awaiting return inspection · 0.00 XAF")).toBeVisible()
  })
})
