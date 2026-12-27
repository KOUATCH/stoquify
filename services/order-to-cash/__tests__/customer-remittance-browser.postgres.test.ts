import { writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { createCustomerStatementSnapshot } from "@/services/accounting/customer-statement.service"
import { db } from "@/prisma/db"
import { createBrowserCredentials } from "./delivery-browser-credential.fixture"
import { verifyInvoiceFixtureDatabase } from "@/tests/e2e/delivery-invoice-origin-fixture"
import { remittanceManifest, type RemittanceFixture } from "@/tests/e2e/customer-remittance-fixture"
import { foreignCurrencyReceipt, splitInvoiceReceiptFixture } from "./customer-receipt-lookup.fixture"

const seed = process.env.RUN_M12_REMITTANCE_BROWSER_SEED === "1" ? it : it.skip

seed("prepares two customer invoices, 52 bank confirmations and independent signed-in actors", async () => {
  await verifyInvoiceFixtureDatabase(db)
  const filename = remittanceManifest()
  const { f, first, second, receipt, remainderReceipt } = await splitInvoiceReceiptFixture(90, true)
  const end = new Date(),
    start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1))
  const statement = await createCustomerStatementSnapshot({
    organizationId: f.organizationId,
    customerId: f.customerId,
    periodStart: start,
    periodEnd: end,
    currency: "XAF",
    generatedById: f.billing.actorId,
    idempotencyKey: randomUUID(),
    correlationId: randomUUID(),
  })
  expect(statement.closingBalance).toBe("90.00")
  const other = await splitInvoiceReceiptFixture()
  const euroReceipt = await foreignCurrencyReceipt(other.f.organizationId)
  const fixture: RemittanceFixture = {
    organizationId: f.organizationId,
    customerId: f.customerId,
    collector: await createBrowserCredentials(f.sales, [
      "finance.receivables.read",
      "finance.receivables.collect",
    ]),
    reviewer: await createBrowserCredentials(f.billing, [
      "finance.receivables.read",
      "finance.receivables.reverse",
    ]),
    first: { id: first.ar.id, number: first.ar.documentNumber },
    second: { id: second.ar.id, number: second.ar.documentNumber },
    receipt: { id: receipt.id, reference: receipt.reference },
    remainderReceipt: { id: remainderReceipt.id, reference: remainderReceipt.reference },
    originalStatementId: statement.statementId,
    foreign: {
      organizationId: other.f.organizationId,
      customerId: other.f.customerId,
      collector: await createBrowserCredentials(other.f.sales, [
        "finance.receivables.read",
        "finance.receivables.collect",
      ]),
      first: { id: other.first.ar.id, number: other.first.ar.documentNumber },
      second: { id: other.second.ar.id, number: other.second.ar.documentNumber },
      receiptId: other.receipt.id,
      euroReceipt: { id: euroReceipt.id, reference: euroReceipt.reference },
    },
  }
  expect(fixture.first.number).not.toBe(fixture.second.number)
  expect(await db.paymentTransaction.count({ where: { organizationId: f.organizationId } })).toBe(52)
  expect(await db.customerSettlement.count({ where: { organizationId: f.organizationId } })).toBe(0)
  await writeFile(filename, JSON.stringify(fixture), { flag: "wx", mode: 0o600 })
}, 240_000)
