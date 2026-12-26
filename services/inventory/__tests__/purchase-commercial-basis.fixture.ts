import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { previewPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { approvePurchaseOrder, createPurchaseOrder, executePurchaseOrderLifecycle, getPurchaseOrderApprovalPreview, getPurchaseOrderLifecyclePreview } from "@/services/purchase-order/purchase-order.service"
import type { InvoicePreparationDraft } from "@/services/purchasing/invoice-preparation-contracts"

export const today = () => new Date().toISOString().slice(0, 10)

export async function fixture() {
  const suffix = randomUUID()
  const organization = await db.organization.create({ data: {
    slug: `purchase-financial-${suffix}`, name: "Synthetic purchasing company", country: "CM", currency: "XAF", requestedModules: [],
  } })
  const organizationId = organization.id
  const role = await db.role.create({ data: {
    organizationId, code: "PURCHASE_FIXTURE", nameEn: "Synthetic purchasing role",
    permissions: ["purchases.orders.create", "purchases.orders.read", "purchases.orders.update", "purchases.orders.approve",
      "purchases.orders.receive", "purchasing.ap.invoice.post"],
  } })
  async function actor(firstName: string) {
    const user = await db.user.create({ data: {
      organizationId, email: `${randomUUID()}@example.invalid`, firstName, lastName: "Fixture",
      isActive: true, isVerified: true, emailVerified: true, mfaBackupCodes: [], roles: { connect: { id: role.id } },
    } })
    const session = await db.session.create({ data: {
      userId: user.id, token: randomUUID(), expiresAt: new Date(Date.now() + 3600000),
      assuranceOrganizationId: organizationId, assuranceMethod: "password", assuranceLevel: 1, assuranceVerifiedAt: new Date(),
    } })
    return { organizationId, actorId: user.id, sessionId: session.id, sessionToken: session.token }
  }

  const buyer = await actor("Buyer")
  const reviewer = await actor("Independent reviewer")
  const location = await db.location.create({ data: { organizationId, name: "Fixture location", code: suffix, type: "STORE", allowNegativeStock: false } })
  const supplier = await db.supplier.create({ data: { organizationId, name: "Fixture supplier", code: suffix } })
  const item = await db.item.create({ data: {
    organizationId, slug: suffix, sku: suffix, nameEn: "Tracked fixture stock", imageUrls: [], trackInventory: true, sellingPrice: 150, costPrice: 100,
  } })
  const year = new Date().getUTCFullYear()
  const fiscalYear = await db.fiscalYear.create({ data: {
    organizationId, name: "Synthetic fiscal year", startDate: new Date(Date.UTC(year, 0, 1)), endDate: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
  } })
  await db.accountingPeriod.create({ data: {
    organizationId, fiscalYearId: fiscalYear.id, periodNumber: 1, name: "Synthetic open period", startDate: fiscalYear.startDate, endDate: fiscalYear.endDate,
  } })

  const chart = [
    { mappingKey: "INVENTORY", type: "ASSET", normalBalance: "DEBIT" },
    { mappingKey: "GRNI", type: "LIABILITY", normalBalance: "CREDIT" },
    { mappingKey: "INPUT_VAT", type: "ASSET", normalBalance: "DEBIT" },
    { mappingKey: "ACCOUNTS_PAYABLE", type: "LIABILITY", normalBalance: "CREDIT" },
    { mappingKey: "SUPPLIER_RETURN_CLAIM", type: "ASSET", normalBalance: "DEBIT" },
  ] as const
  await db.chartOfAccount.createMany({ data: chart.map(account => ({
    ...account, organizationId, code: account.mappingKey, nameEn: account.mappingKey, currency: "XAF",
  })) })
  await db.journal.createMany({ data: [
    { organizationId, code: "FIXTURE_INVENTORY", nameEn: "Fixture inventory journal", type: "INVENTORY", isDefault: true },
    { organizationId, code: "FIXTURE_PURCHASE", nameEn: "Fixture purchases journal", type: "PURCHASE", isDefault: true },
  ] })
  await db.postingRule.create({ data: {
    organizationId, code: "FIXTURE_RECEIPT", nameEn: "Fixture receipt rule", sourceType: "GOODS_RECEIPT", postingPurpose: "GOODS_RECEIPT",
    lines: { create: [
      { organizationId, lineNumber: 1, mappingKey: "INVENTORY", side: "DEBIT", amountSource: "COST_AMOUNT" },
      { organizationId, lineNumber: 2, mappingKey: "GRNI", side: "CREDIT", amountSource: "COST_AMOUNT" },
    ] },
  } })
  await db.postingRule.create({ data: {
    organizationId, code: "FIXTURE_INVOICE", nameEn: "Fixture invoice rule", sourceType: "SUPPLIER_INVOICE", postingPurpose: "SUPPLIER_INVOICE",
    lines: { create: [
      { organizationId, lineNumber: 1, mappingKey: "GRNI", side: "DEBIT", amountSource: "COST_AMOUNT" },
      { organizationId, lineNumber: 2, mappingKey: "INPUT_VAT", side: "DEBIT", amountSource: "TAX_AMOUNT" },
      { organizationId, lineNumber: 3, mappingKey: "ACCOUNTS_PAYABLE", side: "CREDIT", amountSource: "GROSS_AMOUNT" },
    ] },
  } })
  return { organizationId, buyer, reviewer, locationId: location.id, supplierId: supplier.id, itemId: item.id }
}

export type Fixture = Awaited<ReturnType<typeof fixture>>
export async function approvedOrder(f: Fixture, discount = 100, shippingCost = 50) {
  const order = await createPurchaseOrder({
    organizationId: f.organizationId, createdById: f.buyer.actorId, supplierId: f.supplierId, locationId: f.locationId,
    date: today(), expectedDeliveryDate: today(), shippingCost,
    orderLines: [{ itemId: f.itemId, quantity: 10, unitPrice: 100, taxRate: 10, discount }],
  })
  const submit = await getPurchaseOrderLifecyclePreview(order.id, f.buyer, "submit")
  await executePurchaseOrderLifecycle(order.id, f.buyer, { kind: "submit", expectedRevision: submit.revision, idempotencyKey: randomUUID() })
  const review = await getPurchaseOrderApprovalPreview(order.id, f.reviewer)
  await approvePurchaseOrder(order.id, f.organizationId, f.reviewer.actorId, { ...f.reviewer, expectedRevision: review.revision, idempotencyKey: randomUUID() })
  return db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id }, include: { lines: true } })
}

export async function receiptCommand(f: Fixture, order: Awaited<ReturnType<typeof approvedOrder>>, receivedQuantity: number) {
  const draft = { kind: "receive" as const, orderId: order.id, inspectionOutcome: "PASSED" as const, items: [{ lineId: order.lines[0].id, receivedQuantity }] }
  const preview = await previewPurchaseReceiving(draft, f.reviewer)
  return { draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }
}

export function invoiceDraft(f: Fixture, lines: Array<{ id: string; receivedQuantity: Prisma.Decimal }>, useExpectedTax = true): InvoicePreparationDraft {
  return {
    supplierId: f.supplierId, invoiceNumber: `SYNTHETIC-${randomUUID()}`, invoiceDate: today(), currency: "XAF",
    documentReference: "https://example.invalid/purchase-fixture", documentSha256: "c".repeat(64),
    lines: lines.map(line => ({
      goodsReceiptLineId: line.id, description: "Tracked fixture stock", quantity: line.receivedQuantity.toString(), unitCost: "100",
      discount: line.receivedQuantity.mul(10).toFixed(2), freight: line.receivedQuantity.mul(5).toFixed(2),
      taxRate: useExpectedTax ? "10" : "0", taxAmount: useExpectedTax ? line.receivedQuantity.mul(10).toFixed(2) : "0",
    })),
  }
}

export async function ledgerBalances(organizationId: string) {
  const journals = await db.journalEntry.findMany({ where: { organizationId }, include: { lines: { include: { account: true } } } })
  const balances = new Map<string, Prisma.Decimal>()
  for (const journal of journals) {
    const total = journal.lines.reduce((sum, line) => sum.plus(line.debit).minus(line.credit), new Prisma.Decimal(0))
    if (!total.isZero()) throw new Error("The synthetic journal is not balanced")
    for (const line of journal.lines) {
      const key = line.account.code
      balances.set(key, (balances.get(key) ?? new Prisma.Decimal(0)).plus(line.debit).minus(line.credit))
    }
  }
  return Object.fromEntries([...balances].map(([key, value]) => [key, value.toFixed(2)]))
}

