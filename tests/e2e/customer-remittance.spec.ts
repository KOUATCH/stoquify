import { expect, test, type Locator, type Page } from "@playwright/test"
import { PrismaClient, type Prisma } from "@prisma/client"
import { readFile } from "node:fs/promises"
import { inventoryFixtureSession } from "./inventory-fixture-session"
import { verifyInvoiceFixtureDatabase } from "./delivery-invoice-origin-fixture"
import { remittanceFinancialState, remittanceManifest, type RemittanceFixture } from "./customer-remittance-fixture"

test.skip(process.env.RUN_M12_REMITTANCE_BROWSER !== "1", "Requires the isolated remittance fixture and local app.")
let db: PrismaClient, f: RemittanceFixture, base: string
test.beforeAll(async () => {
  db = new PrismaClient<Prisma.PrismaClientOptions>({ datasourceUrl: process.env.DATABASE_URL })
  await verifyInvoiceFixtureDatabase(db)
  const app = new URL(process.env.M12_REMITTANCE_BROWSER_BASE!)
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  f = JSON.parse(await readFile(remittanceManifest(), "utf8"))
})
test.afterAll(async () => { await db?.$disconnect() })

async function openInvoice(page: Page, invoice: RemittanceFixture["first"], customerId = f.customerId) {
  await page.goto("/en/dashboard/finance/receivables/history?customerId=" + customerId, { waitUntil: "commit" })
  const row = page.getByRole("row").filter({ hasText: invoice.number })
  await row.getByRole("button", { name: new RegExp(invoice.number + "$") }).click()
  const drawer = page.getByRole("dialog", { name: invoice.number, exact: true })
  await expect(drawer.getByText(invoice.id, { exact: true })).toBeVisible()
  return drawer
}

async function verifyIdentity(drawer: Locator, password: string, retry: string) {
  await drawer.getByLabel("Current password").fill(password)
  await drawer.getByRole("button", { name: "Verify identity", exact: true }).click()
  await drawer.getByRole("button", { name: retry, exact: true }).click()
}

async function attachEvidence(drawer: Locator) {
  await drawer.getByLabel("Supporting evidence file").setInputFiles({
    name: "remittance.txt", mimeType: "text/plain", buffer: Buffer.from("Synthetic remittance advice"),
  })
}

test("shows a XAF 10 remainder before policy approval, then posts, recovers and reverses a separate fully allocated receipt", async ({ browser }) => {
  const where = { organizationId: f.organizationId, customerId: f.customerId }
  expect(await db.customerSettlement.count({where})).toBe(0)
  const cashier = await inventoryFixtureSession(browser, base, f.organizationId, f.collector)
  try {
    const page = await cashier.newPage()
    let drawer = await openInvoice(page, f.first)
    await drawer.getByRole("button", { name: "Record customer payment" }).click()
    await drawer.getByRole("button", { name: "Allocate across invoices" }).click()
    const receipt = drawer.getByRole("combobox", { name: "Confirmed provider receipt (optional)" })
    await drawer.getByRole("button", { name: "Older receipts" }).click()
    await expect(receipt.getByRole("option", { name: new RegExp(f.receipt.reference) })).toHaveCount(1)
    await drawer.getByLabel("Bank or provider reference").fill("old-remittance")
    await drawer.getByRole("button", { name: "Find receipts" }).click()
    await expect(receipt.getByRole("option")).toHaveCount(2)
    await drawer.getByLabel("Bank or provider reference").fill(f.remainderReceipt.reference)
    await drawer.getByRole("button", { name:"Find receipts" }).click()
    await expect(receipt.getByRole("option", {name:new RegExp(f.remainderReceipt.reference)})).toHaveCount(1)
    await receipt.selectOption(f.remainderReceipt.id)
    const scope = {...where,receiptId:f.remainderReceipt.id,invoiceIds:[f.first.id,f.second.id]}
    const before = await remittanceFinancialState(db,scope)
    expect(before.payment.amount.toFixed(2)).toBe("100.00")
    expect(before.payment).toMatchObject({state:"CONFIRMED",sourceType:null,sourceId:null,ledgerPostingBatchId:null})
    const statementWhere = {...where,id:f.originalStatementId}
    const originalStatement = await db.customerStatementSnapshot.findFirstOrThrow({where:statementWhere})
    expect(originalStatement.closingBalance.toFixed(2)).toBe("90.00")

    await drawer.getByRole("combobox", { name: /^Add an invoice/ }).selectOption(f.second.id)
    const second = drawer.getByRole("textbox", { name: f.second.number, exact: true })
    await second.fill("30.00")
    await expect(drawer.getByRole("textbox",{name:f.first.number,exact:true})).toHaveValue("60.00")
    await expect(drawer.getByText("Remaining to allocate · 10.00 XAF")).toBeVisible()
    await attachEvidence(drawer)
    await drawer.getByRole("button", { name: "Confirm payment" }).click()
    await expect(drawer.getByRole("alert").filter({ hasText: "allocate the full receipt" })).toBeVisible()
    expect(await remittanceFinancialState(db,scope)).toEqual(before)
    expect(await db.customerStatementSnapshot.findFirstOrThrow({where:statementWhere})).toEqual(originalStatement)
    await drawer.getByLabel("Bank or provider reference").fill(f.receipt.reference)
    await drawer.getByRole("button", { name:"Find receipts" }).click()
    await expect(receipt.getByRole("option",{name:new RegExp(f.receipt.reference)})).toHaveCount(1)
    await receipt.selectOption(f.receipt.id)
    await expect(second).toHaveValue("30.00")
    await expect(drawer.getByText("Remaining to allocate · 0.00 XAF")).toBeVisible()

    let responseLost = false
    await page.route("**/*", async route => {
      const request = route.request()
      if (responseLost || request.method() !== "POST" || !request.headers()["next-action"]) return route.fallback()
      const response = await route.fetch({ timeout: 180_000 })
      if (await db.customerSettlement.count({ where }) === 1) {
        responseLost = true
        return route.abort("failed")
      }
      return route.fulfill({ response })
    })
    await drawer.getByRole("button", { name: "Confirm payment" }).click()
    await expect.poll(async () => responseLost || await drawer.getByLabel("Current password").isVisible()).toBe(true)
    if (!responseLost) await verifyIdentity(drawer, f.collector.password, "Retry the same payment")
    await expect.poll(() => responseLost).toBe(true)
    await expect(drawer.getByRole("alert").filter({ hasText: "payment could not be confirmed" })).toBeVisible()
    await expect(drawer.getByRole("button", { name: "Retry the same payment" })).toBeEnabled()
    const posted = await db.customerSettlement.findFirstOrThrow({ where, include: { allocations: true } })
    expect(posted.amount.toFixed(2)).toBe("90.00")
    expect((await remittanceFinancialState(db,scope)).payment).toEqual(before.payment)
    expect(Object.fromEntries(posted.allocations.map(a => [a.customerReceivableDocumentId, a.amount.toFixed(2)])))
      .toEqual({ [f.first.id]: "60.00", [f.second.id]: "30.00" })
    const journal = await db.journalEntry.findUniqueOrThrow({ where: { id: posted.journalEntryId! }, include: { lines: { include: { account: true } } } })
    expect(journal.lines.map(l => [l.account.mappingKey, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([
      ["ACCOUNTS_RECEIVABLE", "0.00", "90.00"], ["BANK", "90.00", "0.00"],
    ])
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: f.receipt.id, organizationId: f.organizationId } }))
      .toMatchObject({ sourceType: "CUSTOMER_SETTLEMENT", ledgerPostingBatchId: posted.ledgerPostingBatchId })
    drawer = await openInvoice(page, f.first)
    await drawer.getByRole("button", { name: "Retry the same payment" }).click()
    await expect.poll(() => page.evaluate(() => !Object.keys(sessionStorage).some(k => k.startsWith("stoquify:ar-payment:")))).toBe(true)
    expect(await db.customerSettlement.count({ where })).toBe(1)
    expect(await db.customerSettlement.findFirstOrThrow({ where })).toMatchObject({ id: posted.id, journalEntryId: posted.journalEntryId })
    await expect(drawer.getByText(new RegExp(posted.settlementNumber))).toBeVisible()
    await expect(drawer.getByRole("button", { name: "Review reversal" })).toHaveCount(0)
  } finally { await cashier.close() }

  const reviewer = await inventoryFixtureSession(browser, base, f.organizationId, f.reviewer)
  try {
    const page = await reviewer.newPage()
    const drawer = await openInvoice(page, f.second)
    await drawer.getByRole("button", { name: "Review reversal" }).click()
    await drawer.getByLabel("Reason for reversal").fill("Independently reviewed return of the fixture receipt")
    await attachEvidence(drawer)
    await drawer.getByRole("checkbox", { name: /I confirm this payment/ }).check()
    await drawer.getByRole("button", { name: "Confirm reversal" }).click()
    const reversed = () => db.customerSettlement.count({ where: { ...where, status: "REVERSED" } })
    await expect.poll(async () => (await reversed()) === 1 || await drawer.getByLabel("Current password").isVisible()).toBe(true)
    if (await reversed() === 0) await verifyIdentity(drawer, f.reviewer.password, "Retry the same reversal")
    await expect.poll(reversed).toBe(1)
    const record = await db.customerSettlement.findFirstOrThrow({ where })
    expect(record.receivedById).not.toBe(record.reversedById)
    expect(record.reversalJournalEntryId).toBeTruthy()
    const unclaimed = await db.paymentTransaction.findFirstOrThrow({where:{organizationId:f.organizationId,id:f.remainderReceipt.id}})
    expect(unclaimed.amount.toFixed(2)).toBe("100.00")
    expect(unclaimed).toMatchObject({state:"CONFIRMED",sourceType:null,sourceId:null,ledgerPostingBatchId:null})
    for (const [invoice, amount] of [[f.first, "60.00"], [f.second, "30.00"]] as const) {
      const state = await db.customerReceivableDocumentState.findFirstOrThrow({
        where: { organizationId: f.organizationId, documentId: invoice.id }, orderBy: { version: "desc" },
      })
      expect(state.unpaidAmount.toFixed(2)).toBe(amount)
      const detail = await openInvoice(page, invoice)
      await expect(detail.getByText(record.settlementNumber + " · Reversed")).toBeVisible()
    }
  } finally { await reviewer.close() }
})

test("a cashier in another tenant finds only its own confirmed remittance", async ({ browser }) => {
  const other = f.foreign
  expect(await db.customerSettlement.count({ where: { organizationId: other.organizationId } })).toBe(0)
  const context = await inventoryFixtureSession(browser, base, other.organizationId, other.collector)
  try {
    const page = await context.newPage()
    const drawer = await openInvoice(page, other.first, other.customerId)
    await drawer.getByRole("button", { name: "Record customer payment" }).click()
    await drawer.getByRole("button", { name: "Allocate across invoices" }).click()
    const bank = drawer.getByRole("combobox", { name: "Confirmed provider receipt (optional)" })
    const lookup = async (reference: string) => {
      await drawer.getByLabel("Bank or provider reference").fill(reference)
      await drawer.getByRole("button", { name: "Find receipts" }).click()
    }
    await lookup(f.receipt.reference)
    await expect(bank.locator("option").filter({ hasText: f.receipt.reference })).toHaveAttribute(
      "value",
      other.receiptId,
    )
    await lookup(f.remainderReceipt.reference)
    await expect(bank.getByRole("option")).toHaveCount(1)
    await expect(bank.locator("option")).toHaveAttribute("value", "")
    expect(await db.customerSettlement.count({ where: { organizationId: other.organizationId } })).toBe(0)
  } finally {
    await context.close()
  }
})

test("a confirmed EUR 90 receipt cannot be selected for two XAF invoices while XAF 90 remains available", async ({ browser }) => {
  const { organizationId, customerId, first, second, euroReceipt, collector, receiptId } = f.foreign
  const scope = { organizationId, customerId, invoiceIds: [first.id, second.id], receiptId: euroReceipt.id }
  const before = await remittanceFinancialState(db, scope)
  expect(before.payment.amount.toFixed(2)).toBe("90.00")
  expect(before.payment).toMatchObject({ state: "CONFIRMED", currencyCode: "EUR", sourceId: null, ledgerPostingBatchId: null })
  const authority = await db.providerEvent.findFirstOrThrow({ where: { organizationId, id: before.payment.providerAuthorityEventId! },
    include: { providerAccount: { include: { settlementLedgerAccount: true } } } })
  expect(authority.amount?.toFixed(2)).toBe("90.00")
  expect(authority).toMatchObject({ currencyCode: "EUR", direction: "INBOUND", status: "PROCESSED", signatureValid: true,
    providerReference: euroReceipt.reference, providerAccount: { status: "ACTIVE", currencyCode: "EUR",
      settlementLedgerAccount: { currency: "EUR", type: "ASSET", normalBalance: "DEBIT" } } })

  const session = await inventoryFixtureSession(browser, base, organizationId, collector)
  try {
    const drawer = await openInvoice(await session.newPage(), first, customerId)
    await drawer.getByRole("button", { name: "Record customer payment" }).click()
    await drawer.getByRole("button", { name: "Allocate across invoices" }).click()
    await drawer.getByRole("combobox", { name: /^Add an invoice/ }).selectOption(second.id)
    await drawer.getByRole("textbox", { name: second.number, exact: true }).fill("30.00")
    await expect(drawer.getByText("Open balance · 60.00 XAF", { exact: true })).toBeVisible()
    await expect(drawer.getByText("Open balance · 30.00 XAF", { exact: true })).toBeVisible()
    const bank = drawer.getByRole("combobox", { name: "Confirmed provider receipt (optional)" })
    const reference = drawer.getByLabel("Bank or provider reference")
    const search = drawer.getByRole("button", { name: "Find receipts" })
    await reference.fill(f.receipt.reference)
    await search.click()
    await expect(bank.locator("option").filter({ hasText: f.receipt.reference })).toHaveAttribute("value", receiptId)
    await reference.fill(euroReceipt.reference)
    await search.click()
    await expect(drawer.getByText("No matching unclaimed confirmation is available in this preview.")).toBeVisible()
    await expect(bank.getByRole("option")).toHaveCount(1)
    await expect(bank.getByRole("option")).toHaveAttribute("value", "")
    await expect(bank).toHaveValue("")

    await reference.fill(f.receipt.reference)
    await search.click()
    await expect(bank.locator("option").filter({ hasText: f.receipt.reference })).toHaveAttribute("value", receiptId)
    await bank.selectOption(receiptId)
    await expect(bank).toHaveValue(receiptId)
    await expect(drawer.getByRole("textbox", { name: first.number, exact: true })).toHaveValue("60.00")
    await expect(drawer.getByRole("textbox", { name: second.number, exact: true })).toHaveValue("30.00")
    await expect(drawer.getByText("Remaining to allocate · 0.00 XAF")).toBeVisible()
    expect(await remittanceFinancialState(db, scope)).toEqual(before)
  } finally { await session.close() }
})
