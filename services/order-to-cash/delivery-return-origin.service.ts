import "server-only"
import { readBoundQuoteInTx } from "./trade-quote-fulfilment.service"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, NotFoundError } from "@/services/_shared/action-errors"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { readChargedInvoiceLineInTx } from "./delivery-charged-shipment.service"
import { readAcceptedShipmentForBillingInTx } from "./delivery-shipment-read.service"

type Scope = DeliveryActor & {
  salesOrderId: string
  locationId: string
  proofId: string
  shipmentLineId: string
  billingOutcomeId: string
}

const review = (message: string) => new BusinessRuleError(message, "REVIEW_REQUIRED")

/** Finance review of an accepted, invoiced return. Recipient refusals use their own custody record. */
export function readBilledDeliveryReturnOriginInTx(tx: Prisma.TransactionClient, scope: Scope) {
  return readOriginal(tx, scope, "accounting.journal.post")
}

/** Internal receipt command; the operator response contains only the custody reference. */
export function readReceivedDeliveryReturnOriginInTx(tx: Prisma.TransactionClient, scope: Scope) {
  return readOriginal(tx, scope, "inventory.levels.adjust")
}

async function readOriginal(
  tx: Prisma.TransactionClient,
  scope: Scope,
  permission: "inventory.levels.adjust" | "accounting.journal.post",
) {
  await authorizeDeliveryInTx(tx, scope, permission, scope.locationId, "read")
  const [order] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM sales_orders WHERE id=${scope.salesOrderId} AND "organizationId"=${scope.organizationId}
      AND "locationId"=${scope.locationId} AND channel='DELIVERY' AND "deletedAt" IS NULL FOR UPDATE`
  if (!order) throw new NotFoundError("Delivery order is unavailable at this site.")
  const [schema] = await tx.$queryRaw<{ installed: boolean; quotations: boolean }[]>`
    SELECT to_regclass('delivery_shipment_invoice_lines') IS NOT NULL AS installed,
      to_regclass('trade_quote_conversions') IS NOT NULL AS quotations`
  if (!schema.installed)
    throw review("Finance must review this delivery until its billed physical origins are available.")
  const proof = await readAcceptedShipmentForBillingInTx(tx, scope)
  const physical = proof.lines.find((row) => row.shipmentLineId === scope.shipmentLineId)
  if (!physical || proof.existingBillingOutcomeId !== scope.billingOutcomeId)
    throw review(
      "The returned physical line must have been accepted on this invoice's own proof of delivery.",
    )

  const quotation = schema.quotations ? await readBoundQuoteInTx(tx, scope.organizationId, scope.salesOrderId) : undefined
  // A partial invoice is the difference of two rounded cumulative allocations.
  // Verify its basis against the frozen price and tax without adding VAT again to inclusive units.
  const merchandiseLine = quotation ? Prisma.sql`EXISTS (
    SELECT FROM jsonb_array_elements(${JSON.stringify(quotation.terms.lines)}::jsonb) q
    WHERE q->>'itemId'=bl."itemId" AND b.currency=${quotation.terms.currency}
      AND so."customerId"=${quotation.terms.customerId} AND so."locationId"=${quotation.terms.locationId}
      AND bl."unitPrice"=(q->>'unitPrice')::numeric AND bl."taxRate"=(q->>'taxRate')::numeric
      AND bl."discountAmount"=0 AND bl."billedQuantity" BETWEEN 0.001 AND (q->>'quantity')::numeric
      AND abs(bl."taxAmount"-(q->>'tax')::numeric * CASE WHEN (q->>'taxInclusive')::boolean
        THEN bl."lineTotal"/(q->>'total')::numeric ELSE bl."billedQuantity"/(q->>'quantity')::numeric END)<0.01
      AND abs(CASE WHEN (q->>'taxInclusive')::boolean
        THEN bl."lineTotal"-(q->>'total')::numeric*bl."billedQuantity"/(q->>'quantity')::numeric
        ELSE bl."lineTotal"-bl."taxAmount"-(q->>'net')::numeric*bl."billedQuantity"/(q->>'quantity')::numeric END)<0.01
  )` : Prisma.sql`bl."lineTotal"=round(bl."unitPrice"*bl."billedQuantity",2)-bl."discountAmount"+bl."taxAmount"`
  const [bill] = await tx.$queryRaw<
    {
      invoiceNumber: string
      currency: string
      billingLineId: string
      billedQuantity: Prisma.Decimal
      discount: Prisma.Decimal
      tax: Prisma.Decimal
      total: Prisma.Decimal
      merchandiseOnly: boolean
      customerId: string
      receivableDocumentId: string
      journalEntryId: string
      fiscalDocumentId: string | null
      issuedCurrency: string | null
      issueJournalEntryId: string | null
      postedAt: Date
      invoicePeriodId: string
      goodsIssueId: string
    }[]
  >`SELECT b."invoiceNumber",b.currency,l.id AS "billingLineId",l."billedQuantity",
      l."discountAmount" AS discount,l."taxAmount" AS tax,l."lineTotal" AS total,
      (so."shippingCost"=0 AND b."totalAmount"=b.subtotal-b."discountAmount"+b."taxAmount" AND
        (SELECT coalesce(sum(bl."lineTotal"),0)=b."totalAmount" AND coalesce(sum(bl."taxAmount"),0)=b."taxAmount"
            AND coalesce(sum(bl."discountAmount"),0)=b."discountAmount"
            AND bool_and(${merchandiseLine})
          FROM delivery_billing_lines bl WHERE bl."billingOutcomeId"=b.id AND bl."organizationId"=b."organizationId")) AS "merchandiseOnly",
      so."customerId",origin."receivableDocumentId",origin."journalEntryId",c."fiscalDocumentId",
      ig.currency AS "issuedCurrency",ig.id AS "issueJournalEntryId",b."postedAt",ij."periodId" AS "invoicePeriodId",i.id AS "goodsIssueId"
    FROM delivery_billing_outcomes b
    JOIN sales_orders so ON so.id=b."salesOrderId" AND so."organizationId"=b."organizationId"
    JOIN delivery_billing_lines l ON l."billingOutcomeId"=b.id AND l."organizationId"=b."organizationId"
    JOIN delivery_invoice_origins origin ON origin."billingOutcomeId"=b.id AND origin."salesOrderId"=so.id
      AND origin."organizationId"=b."organizationId"
    JOIN delivery_invoice_origin_candidates c ON c."billingOutcomeId"=origin."billingOutcomeId"
      AND c."organizationId"=origin."organizationId" AND c."reviewReason" IS NULL
    JOIN journal_entries ij ON ij.id=origin."journalEntryId" AND ij."organizationId"=b."organizationId" AND ij.status='POSTED'
    JOIN delivery_shipments s ON s.id=${proof.shipmentId} AND s."salesOrderId"=so.id AND s."organizationId"=b."organizationId"
    JOIN delivery_goods_issues i ON i.id=s."goodsIssueId" AND i."salesOrderId"=so.id
      AND i."organizationId"=b."organizationId" AND i."locationId"=s."locationId" AND i.kind='ISSUE'
    LEFT JOIN journal_entries ig ON ig.id=i."journalEntryId" AND ig."organizationId"=i."organizationId"
      AND ig."postingBatchId"=i."ledgerPostingBatchId" AND ig."sourceType"='DELIVERY_GOODS_ISSUE'
      AND ig."sourceId"=i.id AND ig."postingPurpose"='GOODS_ISSUE' AND ig.status='POSTED'
    WHERE b.id=${scope.billingOutcomeId} AND b."organizationId"=${scope.organizationId} AND b."salesOrderId"=${scope.salesOrderId}
      AND so."locationId"=${scope.locationId} AND b."invoiceSourceKey"=${proof.invoiceSourceKey} AND b.status='POSTED'
      AND l."salesOrderLineId"=${physical.salesOrderLineId} AND l."itemId"=${physical.itemId}`
  if (!bill || (physical.acceptedCost.gt(0) && !bill.issuedCurrency))
    throw review("The original posted invoice, receivable, or goods-issue journal requires Finance review.")
  const links = await tx.$queryRaw<
    {
      shipmentLineId: string
      acceptedQuantity: Prisma.Decimal
      acceptedCost: Prisma.Decimal
    }[]
  >`SELECT "shipmentLineId","acceptedQuantity","acceptedCost" FROM delivery_shipment_invoice_lines
      WHERE "organizationId"=${scope.organizationId} AND "billingLineId"=${bill.billingLineId}`
  const siblings = proof.lines.filter((row) => row.salesOrderLineId === physical.salesOrderLineId)
  const linksByOrigin = new Map(links.map((row) => [row.shipmentLineId, row]))
  const totalQuantity = siblings.reduce((sum, row) => sum.plus(row.acceptedQuantity), new Prisma.Decimal(0))
  if (
    links.length !== siblings.length ||
    !totalQuantity.eq(bill.billedQuantity) ||
    siblings.some((row) => {
      const link = linksByOrigin.get(row.shipmentLineId)
      return (
        !link || !link.acceptedQuantity.eq(row.acceptedQuantity) || !link.acceptedCost.eq(row.acceptedCost)
      )
    })
  )
    throw review(
      "Finance must reconcile every billed physical line against its accepted quantity and issue cost.",
    )

  // Historical split invoices supported zero freight. Preserve the source until a charged invoice retains
  // its approved freight, its own tax and the original ledger accounts separately.
  const invoiceAmounts = bill.merchandiseOnly
    ? {
        merchandiseNet: bill.total.minus(bill.tax),
        merchandiseTax: bill.tax,
        discount: bill.discount,
        freight: new Prisma.Decimal(0),
        freightTax: new Prisma.Decimal(0),
      }
    : await readChargedInvoiceLineInTx(tx, scope.organizationId, bill.billingLineId)
  return {
    organizationId: scope.organizationId,
    salesOrderId: scope.salesOrderId,
    locationId: scope.locationId,
    customerId: bill.customerId,
    shipmentId: proof.shipmentId,
    proofId: scope.proofId,
    physical,
    billingOutcomeId: scope.billingOutcomeId,
    billingLineId: bill.billingLineId,
    invoiceNumber: bill.invoiceNumber,
    postedAt: bill.postedAt,
    invoicePeriodId: bill.invoicePeriodId,
    goodsIssueId: bill.goodsIssueId,
    currency: bill.currency,
    issuedCurrency: bill.issuedCurrency,
    issueJournalEntryId: bill.issueJournalEntryId,
    journalEntryId: bill.journalEntryId,
    receivableDocumentId: bill.receivableDocumentId,
    fiscalDocumentId: bill.fiscalDocumentId,
    acceptedOrigins: siblings,
    billedQuantity: bill.billedQuantity,
    invoiceAmounts,
    chargeReviewRequired: invoiceAmounts === null,
  }
}
