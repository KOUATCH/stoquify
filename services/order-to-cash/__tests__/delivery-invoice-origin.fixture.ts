import { createHash, randomUUID } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { createCustomerLedgerEntry } from "@/services/accounting/customer-ledger.service"
import { ensurePostedCustomerReceivableDocumentInTx } from "@/services/accounting/customer-receivable-document.service"
import { postDeliveryInvoiceAccounting } from "@/services/accounting/postings/post-delivery-order"
import { createFiscalDocumentFromPostedSource } from "@/services/compliance/fiscal-document.service"
import { markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { retainDeliveryInvoiceOriginInTx } from "../delivery-invoice-origin.service"
import type { DeliveryFixture } from "./delivery-credit.fixture"

export async function billHeader(
  tx: Prisma.TransactionClient,
  f: DeliveryFixture,
  orderId: string,
  sourceKey: string | null,
  net: number,
) {
  const invoiceNumber = "ORIGIN-" + randomUUID(),
    postedAt = new Date()
  const event = await recordBusinessEventInTx(tx, {
    organizationId: f.organizationId,
    actorId: f.billing.actorId,
    locationId: f.locationId,
    eventType: "delivery.order.billed",
    eventSource: "INTERNAL",
    idempotencyKey: randomUUID(),
    sourceType: "DELIVERY_ORDER",
    sourceId: orderId,
    payload: { salesOrderId: orderId, invoiceNumber },
  })
  return tx.deliveryBillingOutcome.create({
    data: {
      organizationId: f.organizationId,
      salesOrderId: orderId,
      invoiceSourceKey: sourceKey,
      invoiceNumber,
      currency: "XAF",
      subtotal: net,
      taxAmount: net / 5,
      totalAmount: net + net / 5,
      documentHash: createHash("sha256").update(invoiceNumber).digest("hex"),
      commandEventId: event.event.id,
      postedAt,
      postedById: f.billing.actorId,
    },
  })
}

export function fiscalInvoiceInput(
  f: DeliveryFixture,
  bill: Awaited<ReturnType<typeof billHeader>>,
): Parameters<typeof createFiscalDocumentFromPostedSource>[0] {
  const { organizationId } = f,
    actorId = f.billing.actorId
  return {
    organizationId,
    createdById: actorId,
    documentType: "SALES_INVOICE",
    sourceType: "DELIVERY_INVOICE",
    sourceId: bill.id,
    sourceNumber: bill.invoiceNumber,
    issueDate: bill.postedAt,
    countryCode: "CM",
    currency: "XAF",
    fiscalPeriodKey: "ANNUAL",
    sequenceScopeKey: "M10A",
    idempotencyKey: randomUUID(),
    subtotal: bill.subtotal.toString(),
    discountAmount: "0",
    taxAmount: bill.taxAmount.toString(),
    totalAmount: bill.totalAmount.toString(),
    enqueueCertification: false,
    adapterEnvironment: "FAKE_SANDBOX",
    lines: [
      {
        lineNumber: 1,
        description: "Synthetic shipment invoice source",
        quantity: "1",
        unitPrice: bill.subtotal.toString(),
        discountAmount: "0",
        taxAmount: bill.taxAmount.toString(),
        lineSubtotal: bill.subtotal.toString(),
        lineTotal: bill.totalAmount.toString(),
      },
    ],
  }
}

/** Invoice-source fixtures call native financial services; dispatch/recipient acceptance is a separate milestone. */
type InvoiceOptions = { legacy?: boolean; fiscal?: boolean; retain?: boolean }
export async function sourceInvoiceInTx(
  tx: Prisma.TransactionClient,
  f: DeliveryFixture,
  salesOrderId: string,
  net: number,
  options: InvoiceOptions = {},
) {
  const { organizationId } = f,
    actorId = f.billing.actorId
  const bill = await billHeader(tx, f, salesOrderId, options.legacy ? null : randomUUID(), net)
  const accounting = await postDeliveryInvoiceAccounting(
    {
      organizationId,
      salesOrderId,
      sourceId: bill.id,
      sourceNumber: bill.invoiceNumber,
      actorId,
      postingDate: bill.postedAt,
      grossAmount: bill.totalAmount,
      netAmount: bill.subtotal,
      taxAmount: bill.taxAmount,
      idempotencyKey: randomUUID(),
    },
    tx,
  )
  const arInput = {
    organizationId,
    customerId: f.customerId,
    salesOrderId,
    actorId,
    issuedAt: bill.postedAt,
    sourceEventId: bill.commandEventId,
    ...(options.legacy ? {} : { deliveryBillingOutcomeId: bill.id }),
    initialUnpaidAmount: bill.totalAmount,
    metadata: { source: "DELIVERY_BILLING_OUTCOME", billingOutcomeId: bill.id },
  }
  const ar = await ensurePostedCustomerReceivableDocumentInTx(tx, arInput)
  const ledger = await createCustomerLedgerEntry(tx, {
    organizationId,
    customerId: f.customerId,
    type: "SALE",
    debit: bill.totalAmount,
    description: "Synthetic trade invoice",
    referenceType: "CUSTOMER_RECEIVABLE_DOCUMENT",
    referenceId: ar.document.id,
    entryDate: bill.postedAt,
    enforceCreditLimit: false,
  })
  const fiscal = options.fiscal
    ? await createFiscalDocumentFromPostedSource(fiscalInvoiceInput(f, bill), tx)
    : null
  await tx.deliveryBillingOutcome.update({
    where: { id: bill.id },
    data: {
      customerReceivableDocumentId: ar.document.id,
      customerLedgerEntryId: ledger.id,
      ledgerPostingBatchId: accounting.postingBatch.id,
      journalEntryId: accounting.journalEntry.id,
      fiscalDocumentId: fiscal?.id,
    },
  })
  await markBusinessEventAppliedInTx(tx, organizationId, bill.commandEventId)
  const proof =
    options.retain === false
      ? null
      : await retainDeliveryInvoiceOriginInTx(tx, { organizationId, billingOutcomeId: bill.id })
  return { bill, ar: ar.document, arInput, fiscal, proof, journal: accounting.journalEntry.id }
}
export function sourceInvoice(f: DeliveryFixture, salesOrderId: string, net: number, options: InvoiceOptions = {}) {
  return db.$transaction((tx) => sourceInvoiceInTx(tx, f, salesOrderId, net, options), { timeout: 60_000 })
}
