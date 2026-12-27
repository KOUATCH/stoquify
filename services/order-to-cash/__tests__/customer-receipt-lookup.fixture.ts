import { createHash, randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { approvedOrder, fixture, receiptCommand } from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { confirmDeliveryOrder, postDeliveryGoodsIssue, createDeliveryBillingOutcome } from "../delivery-order.service"
import { deliveryCreditFixture, deliveryDraft, prepareTradeCustomer } from "./delivery-credit.fixture"
import { sourceInvoice } from "./delivery-invoice-origin.fixture"

export async function customerReceiptFixtureRows(organizationId: string, oldestAmount = 12, includeRemainderReceipt = false, rowCount = 52) {
  const ledger = await db.chartOfAccount.create({ data: {
    organizationId, code: "M12BANK", type: "ASSET", normalBalance: "DEBIT", nameEn: "Fixture collection bank", currency: "XAF", mappingKey: "BANK",
  } })
  const rail = await db.paymentRail.create({ data: { organizationId, type: "BANK_TRANSFER", code: "BANK", name: "Fixture transfer" } })
  const account = await db.providerAccount.create({ data: {
    organizationId, paymentRailId: rail.id, providerCode: "BANK", displayName: "Test collection bank", status: "ACTIVE",
    currencyCode: "XAF", externalAccountHash: randomUUID(), settlementLedgerAccountId: ledger.id,
  } })
  await db.journal.create({ data: { organizationId, code: "M12BANK", nameEn: "Fixture receipts", type: "BANK", isDefault: true } })
  await db.postingRule.create({ data: { organizationId, code: "M12RECEIPT", nameEn: "Fixture bank receipt",
    sourceType: "CUSTOMER_SETTLEMENT", postingPurpose: "CUSTOMER_SETTLEMENT", lines: { create: [
      { organizationId, mappingKey: "BANK", lineNumber: 1, side: "DEBIT", amountSource: "SOURCE_AMOUNT" },
      { organizationId, mappingKey: "ACCOUNTS_RECEIVABLE", lineNumber: 2, side: "CREDIT", amountSource: "SOURCE_AMOUNT" },
    ] } } })
  const prefix = randomUUID()
  const businessDate = new Date()
  businessDate.setUTCHours(0, 0, 0, 0)
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    id: prefix + "-" + String(i).padStart(2, "0"), event: randomUUID(), txn: "BANK-" + i,
    reference: i === 0 ? "OLD-REMITTANCE-51" : i === 1 && includeRemainderReceipt ? "UNAPPLIED-REMITTANCE-100" : "OTHER-" + i,
    amount: i === 0 ? oldestAmount : i === 1 && includeRemainderReceipt ? 100 : 12,
    occurredAt: new Date(businessDate.getTime() + Math.floor(i / 2) * 60000),
  }))
  await db.$transaction(async tx => {
    await tx.providerEvent.createMany({ data: rows.map((row, i) => ({
      id: row.event, organizationId, providerAccountId: account.id, providerEventId: row.event,
      providerTransactionId: row.txn, providerReference: row.reference, eventType: "PAYMENT_CONFIRMED",
      status: "PROCESSED", direction: "INBOUND", amount: i === 22 ? 11 : row.amount, currencyCode: "XAF",
      rawPayload: { fixture: true }, rawPayloadHash: "a".repeat(64), signatureValid: true, occurredAt: row.occurredAt,
    })) })
    await tx.paymentTransaction.createMany({ data: rows.map((row, i) => ({
      id: row.id, organizationId, providerAccountId: account.id, providerAuthorityEventId: row.event, providerTransactionId: row.txn,
      providerReference: i === 0 ? null : row.reference, direction: "INBOUND", state: "CONFIRMED", currencyCode: "XAF",
      amount: row.amount, occurredAt: i === 0 ? null : row.occurredAt, confirmedAt: row.occurredAt,
    })) })
  })
  return rows
}

export async function splitInvoiceReceiptFixture(oldestAmount = 90, includeRemainderReceipt = false, rowCount = 52) {
  const f = await deliveryCreditFixture()
  const order = await deliveryDraft(f)
  const first = await sourceInvoice(f, order.id, 50)
  const second = await sourceInvoice(f, order.id, 25)
  const rows = await customerReceiptFixtureRows(f.organizationId, oldestAmount, includeRemainderReceipt, rowCount)
  return { f, order, first, second, receipt: rows[0], remainderReceipt: rows[1] }
}

export async function foreignCurrencyReceipt(organizationId: string, amount = 90) {
  const currencyCode = "EUR"
  const reference = "EUR-REMITTANCE-" + randomUUID()
  const occurredAt = new Date()
  const txn = randomUUID()
  const rawPayload = { fixture: true, reference, amount, currencyCode }
  return db.$transaction(async tx => {
    const bank = await tx.chartOfAccount.create({ data: {
      organizationId, code: "M12EUR", type: "ASSET", normalBalance: "DEBIT",
      nameEn: "Fixture euro collection bank", currency: currencyCode,
    } })
    const rail = await tx.paymentRail.create({ data: {
      organizationId, code: "M12EUR", name: "Fixture euro bank transfers", type: "BANK_TRANSFER", currencyCode,
    } })
    const account = await tx.providerAccount.create({ data: {
      organizationId, paymentRailId: rail.id, providerCode: "M12EUR", displayName: "Fixture euro bank",
      status: "ACTIVE", currencyCode, externalAccountHash: randomUUID(), settlementLedgerAccountId: bank.id,
    } })
    const event = await tx.providerEvent.create({ data: {
      organizationId, providerAccountId: account.id, providerEventId: randomUUID(), providerTransactionId: txn,
      providerReference: reference, eventType: "PAYMENT_CONFIRMED", status: "PROCESSED", direction: "INBOUND",
      amount, currencyCode, rawPayload,
      rawPayloadHash: createHash("sha256").update(JSON.stringify(rawPayload)).digest("hex"),
      signatureValid: true, occurredAt,
    } })
    const payment = await tx.paymentTransaction.create({ data: {
      organizationId, providerAccountId: account.id, providerAuthorityEventId: event.id, providerTransactionId: txn,
      providerReference: reference, direction: "INBOUND", state: "CONFIRMED", amount, currencyCode, occurredAt,
      confirmedAt: occurredAt,
    } })
    return { id: payment.id, reference, currencyCode, amount, occurredAt }
  })
}

/** Post the original invoice and stock using EUR before simulating a later XAF collection currency. */
export async function historicalEuroInvoiceFixture() {
  const base = await fixture()
  const f = await prepareTradeCustomer(base)
  const { organizationId } = f
  await db.$transaction([
    db.organization.update({ where: { id: organizationId }, data: { currency: "EUR" } }),
    db.chartOfAccount.updateMany({ where: { organizationId }, data: { currency: "EUR" } }),
    db.item.update({ where: { id: f.itemId }, data: { sellingPrice: 75 } }),
  ])
  const po = await approvedOrder(base, 0, 0)
  await confirmPurchaseReceiving(await receiptCommand(base, po, 1), base.reviewer)
  const cmd = (actor: typeof f.sales, order: { id: string; version: number }) => ({
    ...actor, salesOrderId: order.id, expectedVersion: order.version, commandId: randomUUID(),
  })
  const reserved = (await confirmDeliveryOrder(cmd(f.sales, await deliveryDraft(f)))).order
  const issued = (await postDeliveryGoodsIssue(cmd(f.warehouse, reserved))).order
  const billed = (await createDeliveryBillingOutcome(cmd(f.billing, issued))).order.deliveryBillingOutcomes[0]
  const document = await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: billed.customerReceivableDocumentId! } })
  const journal = await db.journalEntry.findUniqueOrThrow({ where: { id: billed.journalEntryId! }, include: { lines: true } })
  expect(document.currency).toBe("EUR")
  expect(document.totalAmount.toFixed(2)).toBe("90.00")
  expect(journal.status).toBe("POSTED")
  expect(journal.currency).toBe("EUR")
  expect(new Set(journal.lines.map(line => line.currency))).toEqual(new Set(["EUR"]))

  // Only the tenant's current setting changes. Historical invoice and GL evidence remain in euros.
  await db.organization.update({ where: { id: organizationId }, data: { currency: "XAF" } })
  const [receipt] = await customerReceiptFixtureRows(organizationId, 90)
  return { f, document, journal, receipt }
}
