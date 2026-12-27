import "server-only"
import { reviewQuoteOrderInTx } from "./trade-quote-fulfilment.service"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import type { DeliveryActor } from "./delivery-authority"
import {
  auditDeliveryCommand,
  deterministicNumber,
  loadDeliveryOrderInTx,
  lockAuthorizedOrder,
  postDeliveryInvoiceEvidenceInTx,
  recordCommandEvent,
  replayedCommandSource,
  type GovernedDeliveryOrder,
} from "./delivery-order.service"
import {
  allocateShipmentCommercialBasisInTx,
  readRemainingShipmentCreditInTx,
} from "./delivery-shipment-credit.service"
import { getChargedShipmentSliceInTx, retainChargedShipmentSliceInTx, type ChargedSlice } from "./delivery-charged-shipment.service"
import { readAcceptedShipmentForBillingInTx } from "./delivery-shipment-read.service"
import { advanceDeliveryShipmentOrderInTx } from "./delivery-shipment.service"

const id = z.string().min(1).max(191)
const commandSchema = z
  .object({
    salesOrderId: id,
    proofId: id,
    expectedVersion: z.number().int().nonnegative(),
    commandId: id,
  })
  .strict()
type Command = z.infer<typeof commandSchema>
type Accepted = Awaited<ReturnType<typeof readAcceptedShipmentForBillingInTx>>
type Tx = Prisma.TransactionClient

async function acceptedInvoiceOrder(
  tx: Tx, order: GovernedDeliveryOrder, proof: Accepted, quotation: Awaited<ReturnType<typeof reviewQuoteOrderInTx>>,
) {
  const chargedSlices = new Map<string, ChargedSlice>()
  let freight = new Prisma.Decimal(0)
  let freightTax = new Prisma.Decimal(0)
  const quantities = new Map<string, Prisma.Decimal>()
  for (const line of proof.lines) {
    quantities.set(
      line.salesOrderLineId,
      (quantities.get(line.salesOrderLineId) ?? new Prisma.Decimal(0)).plus(line.acceptedQuantity),
    )
  }
  const lines: GovernedDeliveryOrder["lines"] = []
  let subtotal = new Prisma.Decimal(0),
    discount = new Prisma.Decimal(0),
    taxAmount = new Prisma.Decimal(0)
  for (const [salesOrderLineId, quantity] of quantities) {
    const line = order.lines.find((row) => row.id === salesOrderLineId)
    if (!line || quantity.lte(0) || line.billedQuantity.plus(quantity).gt(line.quantity))
      throw new ConflictError("The accepted quantity exceeds this order line's remaining quantity.")
    const scope = {
      organizationId: order.organizationId,
      customerId: order.customerId,
      salesOrderId: order.id,
      salesOrderLineId,
      quantity,
    }
    const charged = order.shippingCost.gt(0) ? await getChargedShipmentSliceInTx(tx, scope) : null
    if (charged) {
      chargedSlices.set(salesOrderLineId, charged)
      freight = freight.plus(charged.freight)
      freightTax = freightTax.plus(charged.freightTax)
    }
    const basis = charged
      ? {
          subtotal: charged.merchandiseNet.plus(charged.discount),
          discount: charged.discount,
          tax: charged.merchandiseTax.plus(charged.freightTax),
          gross: charged.total,
        }
      : await allocateShipmentCommercialBasisInTx(tx, scope, quotation?.terms.lines)
    subtotal = subtotal.plus(basis.subtotal)
    discount = discount.plus(basis.discount)
    taxAmount = taxAmount.plus(basis.tax)
    lines.push({
      ...line,
      deliveredQuantity: quantity,
      billedQuantity: quantity,
      discount: basis.discount,
      taxAmount: basis.tax,
      lineTotal: basis.gross,
    })
  }
  return {
    ...order,
    lines,
    subtotal,
    discount,
    taxAmount,
    shippingCost: freight,
    freightTax,
    chargedSlices,
    total: subtotal.minus(discount).plus(taxAmount).plus(freight),
  }
}

async function retainedInvoice(tx: Tx, proof: Accepted, billingOutcomeId: string, replayed: boolean) {
  const origin = await tx.deliveryInvoiceOrigin.findFirst({
    where: {
      billingOutcomeId,
      organizationId: proof.organizationId,
      salesOrderId: proof.salesOrderId,
    },
    select: {
      receivableDocumentId: true,
      journalEntryId: true,
      billing: {
        select: {
          invoiceNumber: true,
          totalAmount: true,
          currency: true,
          invoiceSourceKey: true,
        },
      },
    },
  })
  if (!origin || origin.billing.invoiceSourceKey !== proof.invoiceSourceKey)
    throw new ConflictError(
      "Finance must reconcile this proof with its original posted invoice and receivable.",
    )
  if (replayed) {
    const [coverage] = await tx.$queryRaw<{ complete: boolean }[]>`
      SELECT NOT EXISTS (
        SELECT FROM delivery_shipment_proof_lines p
        WHERE p."proofId"=${proof.proofId} AND p."acceptedQuantity">0 AND NOT EXISTS (
          SELECT FROM delivery_shipment_invoice_lines x JOIN delivery_billing_lines l ON l.id=x."billingLineId"
          WHERE x."shipmentLineId"=p."shipmentLineId" AND x."organizationId"=${proof.organizationId}
            AND l."billingOutcomeId"=${billingOutcomeId} AND x."acceptedQuantity"=p."acceptedQuantity"
            AND x."acceptedCost"=p."acceptedCost"
        )
      ) AS complete`
    if (!coverage.complete)
      throw new ConflictError("Finance must review the historical invoice's incomplete shipment attribution.")
  }
  return {
    salesOrderId: proof.salesOrderId,
    proofId: proof.proofId,
    billingOutcomeId,
    invoiceNumber: origin.billing.invoiceNumber,
    totalAmount: origin.billing.totalAmount.toFixed(2),
    currency: origin.billing.currency,
    receivableDocumentId: origin.receivableDocumentId,
    journalEntryId: origin.journalEntryId,
    replayed,
  }
}

/** Bill the immutable recipient acceptance. Quantities, prices and tax come exclusively from retained records. */
export async function billAcceptedDeliveryProof(input: DeliveryActor & Command) {
  const { organizationId, actorId, sessionId, sessionToken, ...values } = input
  const command = commandSchema.parse(values)
  const { salesOrderId, proofId, expectedVersion, commandId } = command
  const payload = {
    commandType: "BILL_ACCEPTED_DELIVERY_PROOF",
    schemaVersion: 1,
    ...command,
  }
  return db.$transaction(
    async (tx) => {
      await lockAuthorizedOrder(
        tx,
        { organizationId, actorId, sessionId, sessionToken },
        salesOrderId,
        "accounting.journal.post",
      )
      const [schema] = await tx.$queryRaw<
        { installed: boolean }[]
      >`SELECT to_regclass('delivery_shipment_invoice_lines') IS NOT NULL AS installed`
      if (!schema?.installed)
        throw new BusinessRuleError("Shipment invoice billing is awaiting its database upgrade.")
      const replay = await replayedCommandSource(tx, organizationId, commandId, payload, actorId)
      const proof = await readAcceptedShipmentForBillingInTx(tx, {
        organizationId,
        salesOrderId,
        proofId,
      })
      if (proof.existingBillingOutcomeId) {
        const result = await retainedInvoice(tx, proof, proof.existingBillingOutcomeId, true)
        if (!replay) {
          const alias = await recordBusinessEventInTx(tx, {
            organizationId,
            actorId,
            locationId: proof.locationId,
            sourceId: salesOrderId,
            sourceType: "DELIVERY_ORDER",
            eventSource: "INTERNAL",
            eventType: "delivery.invoice.recovered",
            schemaVersion: 1,
            idempotencyKey: commandId,
            payload,
            metadata: { billingOutcomeId: proof.existingBillingOutcomeId },
            outboxMessages: [],
          })
          await markBusinessEventAppliedInTx(tx, organizationId, alias.event.id)
        }
        return result
      }
      if (replay) throw new ConflictError("The original billing command has no qualified posted invoice.")
      const order = await loadDeliveryOrderInTx(tx, organizationId, salesOrderId)
      if (order.version !== expectedVersion)
        throw new ConflictError("The delivery changed. Reload its accepted quantities before billing.")
      if (order.status !== "DELIVERED" && order.status !== "PROCESSING")
        throw new BusinessRuleError("This delivery is unavailable for billing.")
      const quotation = await reviewQuoteOrderInTx(tx, order, "BILL")
      const credit = await readRemainingShipmentCreditInTx(tx, {
        organizationId,
        salesOrderId,
        customerId: order.customerId,
      })
      const invoice = await acceptedInvoiceOrder(tx, order, proof, quotation)
      if (
        credit.state !== "ISSUED" ||
        credit.currency !== order.organization.currency ||
        invoice.total.lte(0) ||
        invoice.total.gt(credit.remaining)
      )
        throw new ConflictError(
          "The accepted invoice requires a positive amount covered by the original issued customer credit.",
        )

      const issuedAt = new Date()
      const invoiceNumber = deterministicNumber("INV", organizationId, proof.invoiceSourceKey)
      const documentHash = hashBusinessPayload({
        invoiceNumber,
        salesOrderId,
        proofId,
        shipmentId: proof.shipmentId,
        total: invoice.total.toFixed(2),
        lines: invoice.lines.map((l) => ({
          line: l.id,
          quantity: l.billedQuantity.toFixed(3),
          discount: l.discount.toFixed(2),
          tax: l.taxAmount.toFixed(2),
          total: l.lineTotal.toFixed(2),
        })),
        acceptance: proof.lines.map((l) => ({
          line: l.shipmentLineId,
          movement: l.inventoryTransactionId,
          quantity: l.acceptedQuantity.toFixed(3),
          cost: l.acceptedCost.toFixed(2),
        })),
      })
      const event = await recordCommandEvent(tx, {
        organizationId,
        salesOrderId,
        actorId,
        locationId: order.locationId,
        commandId,
        payload,
        eventType: "delivery.order.billed",
        outboxEventName: "delivery.order.billed",
      })
      const bill = await tx.deliveryBillingOutcome.create({
        data: {
          organizationId,
          salesOrderId,
          invoiceSourceKey: proof.invoiceSourceKey,
          invoiceNumber,
          currency: credit.currency,
          subtotal: invoice.subtotal,
          discountAmount: invoice.discount,
          taxAmount: invoice.taxAmount,
          totalAmount: invoice.total,
          documentHash,
          commandEventId: event.event.id,
          postedAt: issuedAt,
          postedById: actorId,
          lines: {
            create: invoice.lines.map((l) => ({
              organizationId,
              salesOrderLineId: l.id,
              itemId: l.itemId,
              deliveredQuantity: l.deliveredQuantity,
              billedQuantity: l.billedQuantity,
              unitPrice: l.unitPrice,
              discountAmount: l.discount,
              taxRate: l.taxRate,
              taxAmount: l.taxAmount,
              lineTotal: l.lineTotal,
            })),
          },
        },
        include: { lines: true },
      })
      const nativeLines = new Map(bill.lines.map((l) => [l.salesOrderLineId, l.id]))
      const links = proof.lines.map((l) => {
        const billingLineId = nativeLines.get(l.salesOrderLineId)
        if (!billingLineId) throw new ConflictError("The invoice is missing an accepted shipment line.")
        return Prisma.sql`(${l.shipmentLineId},${organizationId},${billingLineId},${l.acceptedQuantity},${l.acceptedCost})`
      })
      await tx.$executeRaw`INSERT INTO delivery_shipment_invoice_lines("shipmentLineId","organizationId","billingLineId","acceptedQuantity","acceptedCost") VALUES ${Prisma.join(links)}`
      for (const line of bill.lines) {
        const charges = invoice.chargedSlices.get(line.salesOrderLineId)
        if (charges) {
          await retainChargedShipmentSliceInTx(
            tx,
            { organizationId, salesOrderId, salesOrderLineId: line.salesOrderLineId, quantity: line.billedQuantity },
            charges,
            { billingLineId: line.id },
          )
        }
      }
      const financial = await postDeliveryInvoiceEvidenceInTx(tx, {
        ...(invoice.chargedSlices.size ? { freight: { net: invoice.shippingCost, tax: invoice.freightTax } } : {}),
        order: invoice,
        billingOutcomeId: bill.id,
        invoiceNumber,
        actorId,
        issuedAt,
        commandId,
        eventId: event.event.id,
        wholeOrder: false,
      })
      for (const line of invoice.lines) {
        await tx.salesOrderLine.update({
          where: { id: line.id },
          data: { billedQuantity: { increment: line.billedQuantity } },
        })
      }
      await advanceDeliveryShipmentOrderInTx(tx, {
        organizationId,
        salesOrderId,
        actorId,
        eventId: event.event.id,
      })
      await auditDeliveryCommand(tx, {
        organizationId,
        salesOrderId,
        actorId,
        eventId: event.event.id,
        action: "DELIVERY_ACCEPTED_PROOF_BILLED",
        after: {
          proofId,
          shipmentId: proof.shipmentId,
          billingOutcomeId: bill.id,
          invoiceNumber,
          documentHash,
          ...(quotation && { quoteId: quotation.quoteId, version: quotation.version, pricingHash: quotation.pricingHash }),
          ...financial,
        },
      })
      await markBusinessEventAppliedInTx(tx, organizationId, event.event.id)
      return retainedInvoice(tx, proof, bill.id, false)
    },
    { timeout: 30000 },
  )
}
