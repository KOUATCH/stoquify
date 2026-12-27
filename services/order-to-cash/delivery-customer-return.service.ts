import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/services/_shared/action-errors"
import { lockAccountingPeriodCatalogInTx } from "@/services/accounting/accounting-period-catalog.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { createCustomerLedgerEntry } from "@/services/accounting/customer-ledger.service"
import { recordDeliveryCreditAppliedToReceivableInTx } from "@/services/accounting/customer-receivable-delivery-credit.service"
import { postInspectedDeliveryReturnAccounting } from "@/services/accounting/postings/post-delivery-order"
import { postBilledCustomerReturnStockInTx } from "@/services/inventory/inventory-stock-event.service"
import {
  hashBusinessPayload,
  recordBusinessEventInTx,
  markBusinessEventAppliedInTx,
} from "@/services/events/business-event.service"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { allocateDeliveryCommercialSlice, quoteDeliveryReturn } from "./delivery-commercial-basis"
import {
  readBilledDeliveryReturnOriginInTx,
  readReceivedDeliveryReturnOriginInTx,
} from "./delivery-return-origin.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { postBilledReturnCreditJournalInTx } from "./delivery-return-credit-journal"

const id = z.string().trim().min(1).max(191)
const positive = z
  .string()
  .regex(/^\d{1,9}(?:\.\d{1,3})?$/)
  .refine((value) => new Prisma.Decimal(value).gt(0))
const command = { commandId: id, salesOrderId: id, locationId: id }
export const receiveBilledDeliveryReturnSchema = z
  .object({
    ...command,
    proofId: id,
    shipmentLineId: id,
    billingOutcomeId: id,
    quantity: positive,
    inspectionReference: id,
    disposition: z.enum(["RESTOCK", "HOLD"]),
  })
  .strict()
export const approveBilledDeliveryReturnCreditSchema = z
  .object({
    ...command,
    returnId: id,
    postingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()
const policyReview = (m: string) => new BusinessRuleError(m, "REVIEW_REQUIRED")
export const deliveryCustomerReturnPilotEnabled = () =>
  process.env.TRADE_CUSTOMER_RETURNS_TEST_ENABLED === "true"
type Tx = Prisma.TransactionClient
async function schemaReady(tx: Tx, credit = false) {
  const [ready] = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('delivery_customer_return_credits') IS NOT NULL
    AND to_regclass('delivery_shipment_invoice_lines') IS NOT NULL AND to_regclass('delivery_return_close_scopes') IS NOT NULL
    AND (NOT ${credit} OR to_regclass('delivery_receivable_credit_evidence_v1') IS NOT NULL) AS installed`
  if (!ready.installed)
    throw policyReview("Finance must review this return until its original invoiced custody is available.")
}
async function lockCommand(
  tx: Tx,
  actor: DeliveryActor,
  data: { commandId: string; salesOrderId: string; locationId: string },
) {
  const [o] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM sales_orders WHERE id=${data.salesOrderId} AND "organizationId"=${actor.organizationId}
    AND "locationId"=${data.locationId} AND channel='DELIVERY' AND "deletedAt" IS NULL FOR UPDATE`
  if (!o) throw new NotFoundError("Delivery order is unavailable at this site.")
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.organizationId, data.commandId])},0))::text`
}
async function bindCorrectionPeriodInTx(
  tx: Tx,
  input: {
    organizationId: string
    returnId: string
    sourceId: string
    kind: "RESTOCK" | "CREDIT"
    originalPeriodId: string
    effectiveAt: Date
    openPeriodId: string
  },
) {
  const n =
    await tx.$executeRaw`INSERT INTO delivery_return_close_scopes(id,"organizationId","returnId",kind,"periodId","effectiveAt")
    SELECT ${input.sourceId},${input.organizationId},${input.returnId},${input.kind},p.id,(${input.effectiveAt}::timestamptz AT TIME ZONE 'UTC')
    FROM accounting_periods p JOIN accounting_periods original ON original."organizationId"=p."organizationId"
     AND original.id=${input.originalPeriodId} AND original.status='CLOSED' AND p."startDate">original."endDate"
    WHERE p.id=${input.openPeriodId} AND p."organizationId"=${input.organizationId} AND p.status='OPEN'`
  if (n === 1) {
    const [qualified] = await tx.$queryRaw<{ ready: string }[]>`SELECT set_config('stoquify.delivery_return_close_scope',${input.sourceId},true) AS ready
      WHERE to_regclass('delivery_return_close_revision_links') IS NOT NULL`
    if (!qualified) throw policyReview("Finance must verify the signed-period return controls before this correction can post.")
  } else if (input.kind === "CREDIT")
    throw policyReview("The original close and open correction period must be verified.")
}
type Returned = {
  id: string
  proofId: string
  shipmentLineId: string
  billingOutcomeId: string
  receivableDocumentId: string
  quantity: Prisma.Decimal
  stockCost: Prisma.Decimal
  previouslyReturned: Prisma.Decimal
  receivedById: string
  receivedAt: Date
  disposition: string
}
export async function receiveBilledDeliveryReturn(
  actor: DeliveryActor,
  input: z.input<typeof receiveBilledDeliveryReturnSchema>,
) {
  const data = receiveBilledDeliveryReturnSchema.parse(input),
    qty = new Prisma.Decimal(data.quantity)
  const digest = hashBusinessPayload({ ...data, quantity: qty.toFixed(3) })
  return db.$transaction(
    async (tx) => {
      const auth = await authorizeDeliveryInTx(tx, actor, "inventory.levels.adjust", data.locationId)
      await schemaReady(tx)
      await lockCommand(tx, actor, data)
      const [saved] = await tx.$queryRaw<
        { id: string; receivedById: string; commandHash: string }[]
      >`SELECT id,"receivedById","commandHash" FROM delivery_customer_returns
      WHERE "organizationId"=${actor.organizationId} AND "commandId"=${data.commandId}`
      if (saved) {
        if (saved.receivedById !== actor.actorId || saved.commandHash !== digest)
          throw new ConflictError("The return receipt reference belongs to a different request.")
        return { returnId: saved.id, replayed: true }
      }
      if (!deliveryCustomerReturnPilotEnabled())
        throw policyReview("New customer return receipts are paused.")
      const origin = await readReceivedDeliveryReturnOriginInTx(tx, { ...actor, ...data }),
        physical = origin.physical
      const [prior] = await tx.$queryRaw<
        { qty: Prisma.Decimal }[]
      >`SELECT coalesce(sum(quantity),0) AS qty FROM delivery_customer_returns
      WHERE "organizationId"=${actor.organizationId} AND "shipmentLineId"=${data.shipmentLineId}`
      if (physical.serialNumber && !qty.eq(1))
        throw policyReview("The complete original serial must be returned.")
      const cost = allocateDeliveryCommercialSlice(
        { merchandiseNet: physical.acceptedCost, merchandiseTax: 0, discount: 0, freight: 0, freightTax: 0 },
        physical.acceptedQuantity,
        prior.qty,
        qty,
      ).merchandiseNet
      const priced = origin.invoiceAmounts
        ? quoteDeliveryReturn({
            billedQuantity: origin.billedQuantity,
            invoiceAmounts: origin.invoiceAmounts,
            acceptedOrigins: origin.acceptedOrigins,
            shipmentLineId: data.shipmentLineId,
            previouslyReturned: prior.qty,
            quantity: qty,
            freightDecision: "CREDIT_ORIGINAL_SHARE",
          })
        : null
      const now = new Date(),
        returnId = randomUUID()
      let stockPeriodId: string | undefined
      if (data.disposition === "RESTOCK") {
        if (!hasRbacPermission(auth.permissions, "inventory.adjust.approve"))
          throw new ForbiddenError(
            "An inventory inspector must approve returning this unit to saleable stock.",
          )
        if (physical.expiryDate && physical.expiryDate <= now.toISOString().slice(0, 10))
          throw policyReview("Expired goods must remain held at the receiving site.")
        await lockAccountingPeriodCatalogInTx(tx, actor.organizationId, "shared")
        stockPeriodId = (await getOpenPeriodForDate(actor.organizationId, now, tx)).id
        const item = await tx.item.findFirst({
          where: { id: physical.itemId, organizationId: actor.organizationId },
          select: { trackInventory: true, trackSerialNumbers: true, trackBatches: true, trackExpiry: true },
        })
        if (
          !item?.trackInventory ||
          item.trackSerialNumbers !== Boolean(physical.serialNumber) ||
          (item.trackBatches && !physical.batchNumber) ||
          (item.trackExpiry && !physical.expiryDate)
        )
          throw policyReview("The current item policy and original tracking identity require inspection.")
      }
      await tx.$executeRaw`INSERT INTO delivery_customer_returns(id,"organizationId","salesOrderId","locationId","billingOutcomeId","billingLineId","shipmentLineId","receivableDocumentId","inventoryTransactionId",
      "proofId","receivedById","commandId","commandHash",quantity,"stockCost","previouslyReturned","inspectionReference",disposition,"receivedAt","merchandiseNet","merchandiseTax","retainedFreight","retainedFreightTax")
      VALUES(${returnId},${actor.organizationId},${data.salesOrderId},${data.locationId},${data.billingOutcomeId},${origin.billingLineId},${data.shipmentLineId},${origin.receivableDocumentId},${physical.inventoryTransactionId},
      ${data.proofId},${actor.actorId},${data.commandId},${digest},${qty},${cost},${prior.qty},${data.inspectionReference},${data.disposition},${now},${priced?.merchandiseNet ?? null},${priced?.merchandiseTax ?? null},${priced?.freight ?? null},${priced?.freightTax ?? null})`
      if (data.disposition === "RESTOCK" && stockPeriodId) {
        await bindCorrectionPeriodInTx(tx, {
          organizationId: actor.organizationId,
          returnId,
          sourceId: returnId,
          kind: "RESTOCK",
          originalPeriodId: origin.invoicePeriodId,
          effectiveAt: now,
          openPeriodId: stockPeriodId,
        })
        if (physical.serialNumber) {
          const updated = await tx.serialNumber.updateMany({
            where: {
              organizationId: actor.organizationId,
              itemId: physical.itemId,
              locationId: data.locationId,
              serialNumber: physical.serialNumber,
              status: "SOLD",
              inTransitTransferLineId: null,
            },
            data: { status: "AVAILABLE" },
          })
          if (updated.count !== 1)
            throw new ConflictError("The serial is no longer held in its original sold state.")
        }
        const stock = await postBilledCustomerReturnStockInTx(tx, actor.organizationId, returnId)
        if (stock.movementTransactionIds.length !== 1 || !stock.totalCost.eq(cost))
          throw new ConflictError("The returned stock movement must preserve its original carrying value.")
        const journal = cost.gt(0)
          ? await postInspectedDeliveryReturnAccounting(
              {
                organizationId: actor.organizationId,
                salesOrderId: data.salesOrderId,
                sourceId: returnId,
                sourceNumber: returnId,
                originalGoodsIssueId: origin.goodsIssueId,
                costAmount: cost,
                actorId: actor.actorId,
                postingDate: now,
                idempotencyKey: "billed-return-cost:" + returnId,
              },
              tx,
            )
          : null
        await tx.$executeRaw`INSERT INTO delivery_customer_return_receipts("returnId","organizationId","stockMovementId","issueReversalJournalId")
        VALUES(${returnId},${actor.organizationId},${stock.movementTransactionIds[0]},${journal?.journalEntry.id ?? null})`
      }
      return { returnId, replayed: false }
    },
    { timeout: 45000 },
  )
}
export async function approveBilledDeliveryReturnCredit(
  actor: DeliveryActor,
  input: z.input<typeof approveBilledDeliveryReturnCreditSchema>,
) {
  const data = approveBilledDeliveryReturnCreditSchema.parse(input),
    digest = hashBusinessPayload(data),
    when = new Date(data.postingDate + "T00:00:00.000Z")
  if (
    !Number.isFinite(+when) ||
    when.toISOString().slice(0, 10) !== data.postingDate ||
    data.postingDate > new Date().toISOString().slice(0, 10)
  )
    throw policyReview("Choose a valid open accounting date through today.")
  return db.$transaction(
    async (tx) => {
      await authorizeDeliveryInTx(tx, actor, "accounting.journal.post", data.locationId)
      await schemaReady(tx, true)
      await lockCommand(tx, actor, data)
      const [saved] = await tx.$queryRaw<
        {
          id: string
          returnId: string
          approvedById: string
          commandHash: string
          receivableDocumentId: string
          journalEntryId: string
        }[]
      >`
      SELECT id,"returnId","approvedById","commandHash","receivableDocumentId","journalEntryId" FROM delivery_customer_return_credits
      WHERE "organizationId"=${actor.organizationId} AND ("returnId"=${data.returnId} OR "commandId"=${data.commandId}) ORDER BY id LIMIT 1`
      if (saved) {
        if (
          saved.returnId !== data.returnId ||
          saved.approvedById !== actor.actorId ||
          saved.commandHash !== digest
        )
          throw new ConflictError("The stored credit belongs to another decision or reference.")
        return {
          returnId: saved.returnId,
          creditId: saved.id,
          receivableDocumentId: saved.receivableDocumentId,
          journalEntryId: saved.journalEntryId,
          replayed: true,
        }
      }
      if (!deliveryCustomerReturnPilotEnabled())
        throw policyReview("New approvals of customer return credits are paused.")
      const [r] = await tx.$queryRaw<
        Returned[]
      >`SELECT * FROM delivery_customer_returns WHERE id=${data.returnId} AND "organizationId"=${actor.organizationId}
      AND "salesOrderId"=${data.salesOrderId} AND "locationId"=${data.locationId} FOR UPDATE`
      if (!r) throw new NotFoundError("Return receipt is unavailable at this site.")
      if (r.receivedById === actor.actorId)
        throw new ForbiddenError("A Finance user other than the receiver must approve the customer credit.")
      if (r.disposition !== "RESTOCK")
        throw policyReview("Held goods require a completed inspection before this credit can post.")
      if (data.postingDate < r.receivedAt.toISOString().slice(0, 10))
        throw policyReview("The correction date cannot precede the physical return.")
      const origin = await readBilledDeliveryReturnOriginInTx(tx, {
        ...actor,
        ...data,
        proofId: r.proofId,
        shipmentLineId: r.shipmentLineId,
        billingOutcomeId: r.billingOutcomeId,
      })
      if (!origin.invoiceAmounts || origin.fiscalDocumentId)
        throw policyReview(
          "Original charge evidence and any required fiscal credit note must be reviewed before this pilot can post.",
        )
      await lockAccountingPeriodCatalogInTx(tx, actor.organizationId, "shared")
      const [original] = await tx.$queryRaw<
        { id: string; status: string; endDate: Date }[]
      >`SELECT id,status::text,"endDate" FROM accounting_periods WHERE id=${origin.invoicePeriodId} AND "organizationId"=${actor.organizationId} FOR SHARE`
      const open = await getOpenPeriodForDate(actor.organizationId, when, tx)
      if (original?.status !== "CLOSED" || open.startDate <= original.endDate)
        throw policyReview(
          "For this test, post the credit in an open period after the closed original invoice period.",
        )
      const item = quoteDeliveryReturn({
        billedQuantity: origin.billedQuantity,
        invoiceAmounts: origin.invoiceAmounts,
        acceptedOrigins: origin.acceptedOrigins,
        shipmentLineId: r.shipmentLineId,
        previouslyReturned: r.previouslyReturned,
        quantity: r.quantity,
        freightDecision: "RETAIN_ORIGINAL_CHARGE",
      })
      if (!item.stockCost.eq(r.stockCost) || item.total.lte(0))
        throw policyReview("The original stock cost and merchandise credit must reconcile.")
      const creditId = randomUUID(),
        facts = {
          returnId: r.id,
          creditId,
          billingOutcomeId: r.billingOutcomeId,
          receivableDocumentId: r.receivableDocumentId,
          quantity: r.quantity.toFixed(3),
          merchandiseNet: item.merchandiseNet.toFixed(2),
          merchandiseTax: item.merchandiseTax.toFixed(2),
          freight: "0.00",
          freightTax: "0.00",
          amount: item.total.toFixed(2),
          currency: origin.currency,
          originalPeriodId: original.id,
          postingPeriodId: open.id,
          effectiveAt: when.toISOString(),
          reason: data.reason,
        }
      await bindCorrectionPeriodInTx(tx, {
        organizationId: actor.organizationId,
        returnId: r.id,
        sourceId: creditId,
        kind: "CREDIT",
        originalPeriodId: original.id,
        effectiveAt: when,
        openPeriodId: open.id,
      })
      const evidenceHash = hashBusinessPayload(facts)
      const event = await recordBusinessEventInTx(tx, {
        organizationId: actor.organizationId,
        eventType: "delivery.return.credit_posted",
        eventSource: "INTERNAL",
        schemaVersion: 1,
        idempotencyKey: "delivery-customer-credit:" + data.commandId,
        actorId: actor.actorId,
        locationId: data.locationId,
        occurredAt: when,
        sourceType: "DELIVERY_INVOICE",
        sourceId: creditId,
        documentHash: evidenceHash,
        payload: facts,
      })
      if (!event.created) throw new ConflictError("This customer credit event has already been used.")
      const journal = await postBilledReturnCreditJournalInTx(tx, {
        ...actor,
        ...data,
        creditId,
        billingOutcomeId: r.billingOutcomeId,
        customerId: origin.customerId,
        originalJournalId: origin.journalEntryId,
        periodId: open.id,
        effectiveAt: when,
        currency: origin.currency,
        merchandiseNet: item.merchandiseNet,
        merchandiseTax: item.merchandiseTax,
      })
      const ledger = await createCustomerLedgerEntry(tx, {
        organizationId: actor.organizationId,
        customerId: origin.customerId,
        type: "CREDIT_NOTE",
        credit: item.total,
        description: "Returned merchandise on " + origin.invoiceNumber,
        referenceType: "CUSTOMER_RECEIVABLE_DOCUMENT",
        referenceId: r.receivableDocumentId,
        entryDate: when,
      })
      await tx.$executeRaw`INSERT INTO delivery_customer_return_credits(id,"organizationId","returnId","receivableDocumentId","commandId","commandHash",quantity,"merchandiseNet","merchandiseTax",freight,"freightTax",amount,currency,
      "effectiveAt","approvedById","journalEntryId","ledgerPostingBatchId","customerLedgerEntryId","businessEventId","evidenceHash",reason)
      VALUES(${creditId},${actor.organizationId},${r.id},${r.receivableDocumentId},${data.commandId},${digest},${r.quantity},${item.merchandiseNet},${item.merchandiseTax},0,0,${item.total},${origin.currency},
      ${when},${actor.actorId},${journal.journalEntryId},${journal.ledgerPostingBatchId},${ledger.id},${event.event.id},${evidenceHash},${data.reason})`
      await markBusinessEventAppliedInTx(tx, actor.organizationId, event.event.id)
      await recordDeliveryCreditAppliedToReceivableInTx(tx, {
        organizationId: actor.organizationId,
        documentId: r.receivableDocumentId,
        creditId,
        amount: item.total.toFixed(2),
        effectiveAt: when,
        actorId: actor.actorId,
        businessEventId: event.event.id,
        evidenceHash,
      })
      return {
        returnId: r.id,
        creditId,
        receivableDocumentId: r.receivableDocumentId,
        journalEntryId: journal.journalEntryId,
        replayed: false,
      }
    },
    { timeout: 45000 },
  )
}
