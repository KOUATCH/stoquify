import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { sourceInvoice } from "@/services/order-to-cash/__tests__/delivery-invoice-origin.fixture"
import { splitInvoiceReceiptFixture } from "@/services/order-to-cash/__tests__/customer-receipt-lookup.fixture"
import { createCustomerStatementSnapshot } from "../customer-statement.service"

export const creditGrants = {
  maker: ["finance.receivables.read", "finance.receivables.collect"],
  checker: ["finance.receivables.read", "accounting.journal.post", "accounting.exports.create", "accounting.exports.read"],
  independent: ["finance.receivables.read", "accounting.journal.post", "finance.receivables.reverse"],
  denied: ["finance.receivables.read"],
}

export async function guardReceiptCreditDatabase() {
  const url = new URL(process.env.DATABASE_URL!)
  expect([process.env.NODE_ENV, process.env.RUN_M12_RECEIPT_CREDIT, url.hostname, url.port, url.pathname])
    .toEqual(["test", "1", "127.0.0.1", "62509", "/stoquify_customer_credit_test_m12_e32a7b6f"])
  const proof = await db.$queryRaw`SELECT current_database() AS db, current_user AS actor, current_schema() AS schema,
    inet_server_port() AS port, (SELECT count(*)::int FROM _prisma_migrations WHERE finished_at IS NOT NULL
      AND rolled_back_at IS NULL) AS migrations, (SELECT checksum FROM _prisma_migrations
      WHERE migration_name='20261121170000_customer_receipt_credit' AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS credit,
      (SELECT checksum FROM _prisma_migrations WHERE migration_name='20261121170500_customer_receipt_credit_review'
       AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS review`
  expect(proof).toEqual([{ db: url.pathname.slice(1), actor: "m12_credit_fixture", schema: "public", port: 62509,
    migrations: 166, credit: "165fb572feb9d36d83dacad35cac08932f352162f35e649035b6eec770aed825",
    review: "e277456578fb2f91acf71d8de35a67ad1a4af2866c2f352eb9f0069dc04a0e62" }])
}

export async function creditFixture() {
  await guardReceiptCreditDatabase()
  const { f, order, first, second, receipt: exactReceipt, remainderReceipt: receipt } = await splitInvoiceReceiptFixture(90, true, 55)
  const third = await sourceInvoice(f, order.id, 8.33)
  const docs = [first.ar, second.ar, third.ar]
  expect(docs.map(d => [d.sourceSalesOrderId, d.totalAmount.toFixed(2)])).toEqual([
    [order.id, "60.00"], [order.id, "30.00"], [order.id, "10.00"],
  ])
  const actors = { maker: f.sales, checker: f.billing, independent: f.warehouse, denied: f.denied }
  for (const key of Object.keys(actors) as Array<keyof typeof actors>) {
    const role = await db.role.findUniqueOrThrow({ where: { id: actors[key].roleId } })
    await db.role.update({ where: { id: role.id }, data: { permissions: [...new Set([...role.permissions, ...creditGrants[key]])] } })
  }
  const liability = await db.chartOfAccount.create({ data: { organizationId: f.organizationId, code: "M12_UNAPPLIED",
    mappingKey: "CUSTOMER_UNAPPLIED_CREDIT", nameEn: "Fixture customer liabilities", type: "LIABILITY", normalBalance: "CREDIT", currency: "XAF" } })
  await db.journal.create({ data: { organizationId: f.organizationId, code: "M12_CREDIT_ADJ",
    nameEn: "Fixture customer credit adjustments", type: "ADJUSTMENT", isDefault: true } })
  const effectiveDate = new Date().toISOString().slice(0, 10)
  const propose = () => ({ customerId: f.customerId, paymentTransactionId: receipt.id,
    allocations: docs.slice(0, 2).map(d => ({ documentId: d.id, amount: d.totalAmount.toFixed(2) })),
    effectiveDate, reason: "Customer remitted more than the first two invoices", commandId: randomUUID() })
  const statement = () => createCustomerStatementSnapshot({ organizationId: f.organizationId, customerId: f.customerId,
    currency: "XAF", periodStart: new Date(effectiveDate.slice(0, 7) + "-01T00:00:00.000Z"), periodEnd: new Date(),
    generatedById: actors.checker.actorId, correlationId: randomUUID(), idempotencyKey: randomUUID() })
  return { f, actors, first: first.ar, second: second.ar, third: third.ar, receipt, exactReceipt, liability, effectiveDate, propose, statement }
}
