import { expect, test, type Browser, type BrowserContext } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { jsPDF } from "jspdf"
import { z } from "zod"
import en from "../../messages/en.json"
import fr from "../../messages/fr.json"
import { inventoryFixtureSession } from "./inventory-fixture-session"

const credential = z.object({ email: z.string().email(), password: z.string().min(20), actorId: z.string().min(1) })
const amount = z.string().regex(/^\d+(?:\.\d{1,3})?$/)
const fixtureSchema = z.object({
  organizationId: z.string().min(1), supplierId: z.string().min(1), receiptId: z.string().min(1), receiptLineId: z.string().min(1),
  poReference: z.string().min(1), supplierReference: z.string().min(1), invoiceNumber: z.string().min(1),
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), currency: z.literal("XAF"),
  quantity: amount, unitCost: amount, taxRate: amount, subtotal: amount, tax: amount, total: amount,
  maker: credential, approver: credential,
})
type Fixture = z.infer<typeof fixtureSchema>

test.skip(process.env.RUN_SUPPLIER_INVOICE_INTAKE_BROWSER !== "1", "Requires the private synthetic AP invoice fixture and isolated local application.")

function localOrigin(configured: string) {
  const url = new URL(configured)
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.href !== `${url.origin}/`) {
    throw new Error("An explicit local application origin is required")
  }
  return url.origin
}

async function loadFixture() {
  const manifest = await realpath(process.env.SUPPLIER_INVOICE_INTAKE_BROWSER_MANIFEST ?? "")
  const temp = await realpath(tmpdir())
  const relative = path.relative(temp, manifest)
  if (relative.startsWith("..") || path.isAbsolute(relative) || !relative.endsWith(".private.json")) {
    throw new Error("The synthetic invoice fixture must be a private JSON file under the OS temporary directory")
  }
  const check = fixtureSchema.safeParse(JSON.parse(await readFile(manifest, "utf8")))
  if (!check.success || check.data.maker.actorId === check.data.approver.actorId || check.data.maker.email === check.data.approver.email) {
    throw new Error("The private invoice fixture must contain distinct maker and approver identities")
  }
  return check.data
}

async function verifyDatabase(db: PrismaClient, target: URL, fixture: Fixture) {
  const [row] = await db.$queryRaw<Array<{ name: string; port: number; schema: string }>>`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`
  const name = target.pathname.slice(1)
  if (row?.name !== name || row.port !== Number(target.port) || row.schema !== "public") throw new Error("The database is not the named synthetic test target")
  const receipt = await db.goodsReceiptLine.findFirst({
    where: { id: fixture.receiptLineId, goodsReceiptId: fixture.receiptId, goodsReceipt: { organizationId: fixture.organizationId },
      purchaseOrderLine: { purchaseOrder: { organizationId: fixture.organizationId, supplierId: fixture.supplierId, orderNumber: fixture.poReference } } },
    select: { id: true },
  })
  if (!receipt) throw new Error("The synthetic supplier receipt does not exist in the isolated database")
}

function syntheticInvoice(fixture: Fixture) {
  const pdf = new jsPDF({ unit: "pt", format: "letter", compress: true })
  pdf.setFontSize(9)
  const header = ["STOQUIFY QUALIFICATION INVOICE A", `INVOICE NUMBER: ${fixture.invoiceNumber}`,
    `SUPPLIER REGISTRATION: ${fixture.supplierReference}`, `INVOICE DATE: ${fixture.invoiceDate}`,
    `CURRENCY: ${fixture.currency}`, `PURCHASE ORDER: ${fixture.poReference}`]
  header.forEach((row, index) => pdf.text(row, 36, 36 + index * 16))
  const columnOffsets = [36, 106, 246, 302, 370, 455]
  const labels = ["ITEM", "DESCRIPTION", "QUANTITY", "UNIT COST", "TAX %", "TAX AMOUNT"]
  const values = ["FIXTURE-01", "Tracked fixture stock", fixture.quantity, fixture.unitCost, fixture.taxRate, fixture.tax]
  labels.forEach((label, index) => pdf.text(label, columnOffsets[index], 205))
  values.forEach((value, index) => pdf.text(value, columnOffsets[index], 225))
  const totals = [`SUBTOTAL: ${fixture.subtotal}`, `TAX: ${fixture.tax}`, `TOTAL: ${fixture.total}`]
  totals.forEach((row, index) => pdf.text(row, 36, 260 + index * 16))
  return Buffer.from(pdf.output("arraybuffer"))
}

async function fixtureContext(browser: Browser, base: string, organizationId: string, actor: z.infer<typeof credential>, mobile = false) {
  const context = await inventoryFixtureSession(browser, base, organizationId, { email: actor.email, password: actor.password }, mobile)
  try {
    const session = await context.request.get("/api/auth/get-session")
    if (!session.ok() || (await session.json())?.user?.id !== actor.actorId) throw new Error("The session does not belong to the synthetic fixture actor")
    return context
  } catch (error) {
    await context.close()
    throw error
  }
}

test("captures an English PDF with a maker and posts once with a separate French approver", async ({ browser }, testInfo) => {
  const base = localOrigin(process.env.SUPPLIER_INVOICE_INTAKE_BROWSER_BASE ?? "")
  const target = new URL(process.env.DATABASE_URL ?? "")
  if (process.env.NODE_ENV !== "test" || target.protocol !== "postgresql:" || target.hostname !== "127.0.0.1" || !target.port ||
    !/^\/stoquify_pos_audit_\d{8}_[a-f0-9]{8,16}$/.test(target.pathname) || target.searchParams.get("schema") !== "public") {
    throw new Error("This browser test needs an explicitly named disposable PostgreSQL database")
  }
  const fixture = await loadFixture()
  const db = new PrismaClient({ datasourceUrl: target.href })
  let maker: BrowserContext | undefined, approver: BrowserContext | undefined
  try {
    await verifyDatabase(db, target, fixture)
    maker = await fixtureContext(browser, base, fixture.organizationId, fixture.maker)
    const prepare = await maker.newPage()
    const parameters = new URLSearchParams({ supplier: fixture.supplierId, receipt: fixture.receiptId })
    await prepare.goto(`/en/dashboard/purchases/payables/prepare?${parameters}`, { waitUntil: "commit" })
    await expect(prepare.getByRole("heading", { name: en.invoicePreparation.title, exact: true })).toBeVisible()
    const pdf = syntheticInvoice(fixture)
    await prepare.getByLabel("Supplier invoice PDF", { exact: true }).setInputFiles({ name: "synthetic-invoice.pdf", mimeType: "application/pdf", buffer: pdf })
    await prepare.getByRole("button", { name: "Read PDF", exact: true }).press("Enter")
    const suggestions = prepare.getByRole("button", { name: "Use PDF suggestions", exact: true })
    await expect(suggestions).toBeEnabled()
    await suggestions.press("Enter")
    await expect(prepare.getByRole("heading", { name: "PDF suggestions", exact: true })).toBeFocused()
    await expect(prepare.getByLabel(en.invoicePreparation.number, { exact: true })).toHaveValue(fixture.invoiceNumber)
    const retained = await prepare.getByRole("link", { name: "Download retained PDF", exact: true }).getAttribute("href")
    if (!retained || new URL(retained).origin !== base) throw new Error("The retained invoice URL is outside the local fixture application")
    const document = await maker.request.get(retained)
    expect(document.status()).toBe(200)
    expect((await document.body()).equals(pdf)).toBe(true)
    await prepare.getByRole("combobox", { name: /^Match a receipt line/ }).selectOption(fixture.receiptLineId)
    await prepare.getByRole("button", { name: en.invoicePreparation.review, exact: true }).press("Enter")
    const preparation = prepare.getByRole("dialog")
    await expect(preparation.getByText(`${fixture.total} ${fixture.currency}`, { exact: true })).toBeVisible()
    await preparation.getByRole("button", { name: en.invoicePreparation.confirm, exact: true }).press("Enter")
    await expect(preparation.getByText(en.invoicePreparation.noPosting, { exact: true })).toBeVisible()
    await testInfo.attach("maker-preparation", { body: await prepare.screenshot(), contentType: "image/png" })

    const invoice = await db.supplierInvoice.findFirstOrThrow({ where: { organizationId: fixture.organizationId, supplierId: fixture.supplierId, invoiceNumber: fixture.invoiceNumber }, select: { id: true, status: true, createdById: true } })
    expect(invoice).toMatchObject({ status: "MATCHED", createdById: fixture.maker.actorId })
    const ledgerScope = { organizationId: fixture.organizationId, referenceId: invoice.id }
    expect(await db.supplierLedgerEntry.count({ where: ledgerScope })).toBe(0)

    approver = await fixtureContext(browser, base, fixture.organizationId, fixture.approver, true)
    const approve = await approver.newPage()
    await approve.goto("/fr/dashboard/purchases/payables/approve", { waitUntil: "commit" })
    await expect(approve.getByRole("heading", { name: fr.invoiceApproval.title, exact: true })).toBeVisible()
    await approve.getByRole("radio", { name: new RegExp(fixture.invoiceNumber.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).check()
    await approve.getByRole("button", { name: fr.invoiceApproval.review, exact: true }).press("Enter")
    const approval = approve.getByRole("dialog")
    const confirm = approval.getByRole("button", { name: fr.invoiceApproval.confirm, exact: true })
    await expect(confirm).toBeVisible()
    const password = approval.getByLabel(fr.invoiceApproval.password, { exact: true })
    if (await password.isVisible()) {
      try { await password.fill(fixture.approver.password) }
      catch { throw new Error("Unable to enter the synthetic approver's confirmation") }
    }
    await confirm.press("Enter")
    await expect(approval.getByText(fr.invoiceApproval.posted, { exact: true })).toBeVisible()
    expect(await db.supplierLedgerEntry.count({ where: ledgerScope })).toBe(1)
    expect(await db.supplierInvoice.findUniqueOrThrow({ where: { id: invoice.id }, select: { approvedById: true } })).toEqual({ approvedById: fixture.approver.actorId })
    await testInfo.attach("approver-posting", { body: await approve.screenshot(), contentType: "image/png" })
  } finally {
    await approver?.close()
    await maker?.close()
    await db.$disconnect()
  }
})
