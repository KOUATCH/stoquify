import { expect, test, type Locator, type Page } from "@playwright/test"
import { PrismaClient, type Prisma } from "@prisma/client"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { verifyInvoiceFixtureDatabase } from "./delivery-invoice-origin-fixture"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Login = { email: string; password: string }
type Manifest = {
  organizationId: string
  doc: { customerId: string; documentId: string; documentNumber: string }
  cashier: Login
  reviewer: Login
  cashierId: string
  reviewerId: string
  promiseId: string
  settlement: { id: string; settlementNumber: string; journalEntryId: string }
}
let db: PrismaClient, f: Manifest, base: string
test.skip(
  process.env.RUN_M13_PROMISE_REVERSAL_BROWSER !== "1",
  "Requires a private collections reversal tenant.",
)
test.beforeAll(async () => {
  db = new PrismaClient<Prisma.PrismaClientOptions>({ datasourceUrl: process.env.DATABASE_URL })
  await verifyInvoiceFixtureDatabase(db)
  const filename = path.resolve(process.env.M13_PROMISE_REVERSAL_MANIFEST!)
  expect(path.dirname(filename)).toBe(path.resolve(tmpdir()))
  expect(path.basename(filename)).toMatch(/^stoquify-collections-reversal-[a-f0-9-]+\.json$/)
  const origin = new URL(process.env.M13_COLLECTIONS_BROWSER_BASE!)
  expect([origin.protocol, origin.hostname]).toEqual(["http:", "127.0.0.1"])
  base = origin.origin
  f = JSON.parse(await readFile(filename, "utf8"))
  expect(f.reviewerId).not.toBe(f.cashierId)
})
test.afterAll(async () => {
  await db?.$disconnect()
})

async function invoice(page: Page) {
  const params = new URLSearchParams({ customerId: f.doc.customerId, selected: f.doc.documentId })
  await page.goto("/en/dashboard/finance/receivables/history?" + params, { waitUntil: "commit" })
  return page.getByRole("dialog", { name: f.doc.documentNumber, exact: true })
}
async function followup(page: Page) {
  const drawer = await invoice(page)
  await drawer.getByRole("button", { name: "Invoice follow-up", exact: true }).click()
  return drawer.getByRole("region", { name: "Invoice follow-up", exact: true })
}
async function amount(area: Locator, label: string, value: string) {
  await expect(
    area
      .locator("dt")
      .filter({ hasText: new RegExp("^" + label + "$") })
      .locator("..")
      .locator("dd"),
  ).toHaveText(value + " XAF")
}
const settlement = () =>
  db.customerSettlement.findUniqueOrThrow({
    where: { id: f.settlement.id, organizationId: f.organizationId, customerId: f.doc.customerId },
  })

test("a full on-time promise reopens after an independent Finance officer reverses the posted receipt", async ({
  browser,
}) => {
  const original = await settlement()
  expect(original.status).toBe("POSTED")
  expect(original.receivedById).toBe(f.cashierId)
  expect(original.journalEntryId).toBe(f.settlement.journalEntryId)
  const cashier = await inventoryFixtureSession(browser, base, f.organizationId, f.cashier)
  try {
    const page = await cashier.newPage()
    const paid = await followup(page)
    await expect(paid.getByText("Promise paid in full on time", { exact: true })).toBeVisible()
    await expect(paid.getByText("Invoice paid", { exact: true })).toBeVisible()
    await expect(paid.getByText("Invoice balance · 0.00 XAF", { exact: true })).toBeVisible()
    await amount(paid, "Paid on time", "100.00")
    await amount(paid, "Paid late", "0.00")
    await amount(paid, "Reversed", "0.00")
    await expect((await invoice(page)).getByRole("button", { name: "Review reversal" })).toHaveCount(0)
    const independent = await inventoryFixtureSession(browser, base, f.organizationId, f.reviewer)
    try {
      const drawer = await invoice(await independent.newPage())
      await drawer.getByRole("button", { name: "Review reversal" }).click()
      await drawer.getByLabel("Reversal date").fill(original.settlementDate.toISOString().slice(0, 10))
      await drawer
        .getByLabel("Reason for reversal")
        .fill("Bank confirmed return of the customer's XAF100 transfer.")
      await drawer.getByLabel("Supporting evidence file").setInputFiles({
        name: "bank-return.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Isolated bank return advice for this payment."),
      })
      await drawer.getByRole("checkbox", { name: /I confirm this payment/ }).check()
      await drawer.getByRole("button", { name: "Confirm reversal" }).click()
      await expect
        .poll(
          async () =>
            (await settlement()).status === "REVERSED" ||
            (await drawer.getByLabel("Current password").isVisible()),
        )
        .toBe(true)
      if ((await settlement()).status === "POSTED") {
        await drawer.getByLabel("Current password").fill(f.reviewer.password)
        await drawer.getByRole("button", { name: "Verify identity", exact: true }).click()
        await drawer.getByRole("button", { name: "Retry the same reversal", exact: true }).click()
      }
      await expect.poll(async () => (await settlement()).status).toBe("REVERSED")
    } finally {
      await independent.close()
    }
    const reversed = await settlement()
    expect(reversed.reversedById).toBe(f.reviewerId)
    expect(reversed.reversalDate?.toISOString()).toBe(original.settlementDate.toISOString())
    expect(reversed.journalEntryId).toBe(original.journalEntryId)
    const counterpart = await db.journalEntry.findUniqueOrThrow({
      where: { id: reversed.reversalJournalEntryId!, organizationId: f.organizationId },
      include: { lines: { include: { account: true } } },
    })
    expect(counterpart).toMatchObject({ status: "POSTED", reversalOfEntryId: original.journalEntryId })
    expect(counterpart.lines.map((l) => [l.account.mappingKey, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([
      ["ACCOUNTS_RECEIVABLE", "100.00", "0.00"],
      ["BANK", "0.00", "100.00"],
    ])
    const state = await db.customerReceivableDocumentState.findFirstOrThrow({
      where: { organizationId: f.organizationId, documentId: f.doc.documentId },
      orderBy: { version: "desc" },
    })
    expect([state.unpaidAmount.toFixed(2), state.paidAmount.toFixed(2)]).toEqual(["100.00", "0.00"])
    const history = await db.$queryRaw<{ responseId: string; revision: number }[]>`
      SELECT "responseId",revision FROM collections_followup_revisions WHERE "organizationId"=${f.organizationId}
      AND "customerId"=${f.doc.customerId} AND "documentId"=${f.doc.documentId} ORDER BY revision`
    expect(history).toEqual([{ responseId: f.promiseId, revision: 1 }])
    const reopened = await followup(page)
    await expect(reopened.getByText("Invoice balance · 100.00 XAF", { exact: true })).toBeVisible()
    await expect(reopened.getByText("Promise paid in full on time", { exact: true })).toHaveCount(0)
    await expect(reopened.getByText("Invoice paid", { exact: true })).toHaveCount(0)
    await amount(reopened, "Paid on time", "0.00")
    await amount(reopened, "Paid late", "0.00")
    await amount(reopened, "Reversed", "100.00")
    await expect(
      reopened
        .getByRole("listitem")
        .filter({ hasText: f.settlement.settlementNumber })
        .filter({ hasText: "Reversed on " }),
    ).toHaveCount(1)
  } finally {
    await cashier.close()
  }
})
