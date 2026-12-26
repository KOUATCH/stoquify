import "server-only"

import { Prisma, type BusinessEvent, type PurchaseOrderStatus } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { lockJournalReversalCatalogInTx, lockJournalReversalClosePeriodsInTx } from "@/services/accounting/journal-reversal-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { recordInventoryValuationCloseInvalidationInTx } from "@/services/inventory/inventory-close-invalidation.service"
import { postGoodsReceiptStockCorrectionInTx, prepareGoodsReceiptStockCorrectionInTx } from "@/services/inventory/inventory-stock-event.service"
import { invalidatePostedPurchaseDocumentReversalCloseInTx, postPostedPurchaseDocumentReversalInTx, preparePostedPurchaseDocumentReversalInTx } from "@/services/purchasing/posted-purchase-document-reversal-ledger"
import { readSupplierInvoiceReversalEvidence } from "@/services/purchasing/supplier-invoice-reversal-evidence"
import { purchaseReceivingAuthority, purchaseReceivingScopeSchema, type PurchaseReceivingScope } from "./purchase-receiving-authority"
import { readReceiptRecognitionEvidence, readReceiptRecognitionSource } from "./receipt-recognition-source"
import {
  appliedReceiptCorrectionSchema, receiptCorrectionApprovalSchema, receiptCorrectionRequestSchema, receiptCorrectionSourceSchema,
  type AppliedReceiptCorrection, type ReceiptCorrectionApproval, type ReceiptCorrectionRequest, type ReceiptCorrectionReview, type ReceiptCorrectionSource,
} from "./posted-receipt-correction.contracts"

const requestType = "purchase.goods_receipt.correction_requested"
const appliedType = "purchase.goods_receipt.corrected"
const requestKey = (ref: string) => `receipt-correction-request:${ref}`
const appliedKey = (receiptId: string) => `receipt-correction-applied:${receiptId}`
const sourceType = "GOODS_RECEIPT_CORRECTION"
const json = (value: unknown) => value as Record<string, unknown> | null
const authority = (tx: Prisma.TransactionClient, scope: PurchaseReceivingScope) => purchaseReceivingAuthority(tx, scope, "correct")
const verificationRequired = () => new BusinessRuleError("The retained receipt correction evidence requires review.", "RECEIPT_EVIDENCE_REQUIRED")
const stepUpRequired = () => new BusinessRuleError("Verify your current password before posting a receipt correction.", "FRESH_AUTH_REQUIRED")

function matchRetainedEvent(event: BusinessEvent, kind: string) {
  return event.eventType === kind && event.eventSource === "INTERNAL" && event.sourceType === sourceType &&
    event.status === "APPLIED" && event.schemaVersion === 1 && !!event.processedAt &&
    event.payloadHash === hashBusinessPayload(event.payload)
}

function readRequest(event: BusinessEvent) {
  const parsed = receiptCorrectionRequestSchema.safeParse(json(event.payload)?.command)
  if (!matchRetainedEvent(event, requestType) || !parsed.success || !event.actorId ||
    event.sourceId !== parsed.data.receiptId || event.idempotencyKey !== requestKey(parsed.data.requestReference)) throw verificationRequired()
  return { id: event.id, actorId: event.actorId, ...parsed.data }
}

export async function readAppliedReceiptCorrectionsInTx(tx: Prisma.TransactionClient, organizationId: string, receiptIds: string[]) {
  if (!receiptIds.length) return new Map<string, AppliedReceiptCorrection>()
  const events = await tx.businessEvent.findMany({
    where: { organizationId, sourceType, sourceId: { in: receiptIds }, eventType: appliedType },
  })
  const results = new Map<string, AppliedReceiptCorrection>()
  for (const event of events) {
    const result = appliedReceiptCorrectionSchema.safeParse(json(event.payload)?.result)
    if (!matchRetainedEvent(event, appliedType) || !result.success || results.has(result.data.receiptId) ||
      event.sourceId !== result.data.receiptId || event.idempotencyKey !== appliedKey(result.data.receiptId) ||
      event.actorId !== result.data.approvedById || result.data.requestedById === result.data.approvedById || event.postingBatchId !== result.data.postingBatchId ||
      event.occurredAt.toISOString() !== result.data.correctionAt) throw verificationRequired()
    const { orderId, receiptId, requestId, reviewedRevision, approvedById, sourceHash, reason } = result.data
    if (event.documentHash !== hashBusinessPayload({
      command: { orderId, receiptId, requestId, expectedRevision: reviewedRevision }, actorId: approvedById, sourceHash, requestReason: reason,
    })) throw verificationRequired()
    results.set(result.data.receiptId, result.data)
  }
  return results
}

async function lockSource(tx: Prisma.TransactionClient, organizationId: string, input: ReceiptCorrectionSource) {
  // Receiving, returns, matching, and correction share the supplier and receipt lock order.
  await tx.$queryRaw`SELECT s.id FROM suppliers s JOIN purchase_orders p ON p."supplierId" = s.id WHERE s."organizationId" = ${organizationId} AND p."organizationId" = ${organizationId} AND p.id = ${input.orderId} FOR UPDATE OF s`
  await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${input.orderId} AND "organizationId" = ${organizationId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM goods_receipts WHERE id = ${input.receiptId} AND "purchaseOrderId" = ${input.orderId} AND "organizationId" = ${organizationId} FOR UPDATE`
  const receipt = await tx.goodsReceipt.findFirst({
    where: { id: input.receiptId, purchaseOrderId: input.orderId, organizationId, deletedAt: null,
      purchaseOrder: { organizationId, deletedAt: null, supplier: { organizationId } }, location: { organizationId, isActive: true, deletedAt: null } },
    include: {
      location: { select: { name: true } },
      purchaseOrder: { include: { lines: { orderBy: { id: "asc" } } } },
      lines: { orderBy: { id: "asc" }, include: { item: { select: { organizationId: true, nameEn: true, nameFr: true } } } },
    },
  })
  if (!receipt || receipt.lines.some(line => line.item.organizationId !== organizationId)) throw new NotFoundError("The posted receipt was not found.")
  return receipt
}

async function planInTx(tx: Prisma.TransactionClient, receipt: Awaited<ReturnType<typeof lockSource>>, occurredAt: Date) {
  const { organizationId, purchaseOrder: order } = receipt
  if (!["RECEIVED", "COMPLETED"].includes(receipt.status) || !receipt.inventoryPostedAt ||
    !["PARTIALLY_RECEIVED", "RECEIVED", "COMPLETED", "CANCELLED"].includes(order.status)) {
    throw new BusinessRuleError("Only an accepted receipt with retained posting evidence can be corrected.", "REVIEW_REQUIRED")
  }
  const source = await readReceiptRecognitionSource(tx, organizationId, receipt.id)
  if (!source) throw verificationRequired()
  const evidence = await readReceiptRecognitionEvidence(tx, source)
  if (!evidence.stockVerified || !["POSTED", "NOT_REQUIRED"].includes(evidence.accountingStatus) ||
    evidence.accountingStatus === "POSTED" && (!evidence.journalId || !evidence.batchId)) throw verificationRequired()
  const invoiceSources = await tx.supplierInvoice.findMany({
    where: { organizationId, lines: { some: { goodsReceiptLineId: { in: receipt.lines.map(line => line.id) } } } },
    orderBy: { id: "asc" },
  })
  for (const invoice of invoiceSources) {
    if (invoice.status !== "CANCELLED" || (invoice.postedAt || invoice.postedBusinessEventId || invoice.ledgerPostingBatchId) && !await readSupplierInvoiceReversalEvidence(tx, invoice)) {
      throw new BusinessRuleError("An invoice still depends on this receipt. Resolve or reverse it from AP before correcting the receipt.", "REVIEW_REQUIRED")
    }
  }
  if (await tx.purchaseReturn.count({ where: { organizationId, goodsReceiptId: receipt.id } })) {
    throw new BusinessRuleError("This receipt has supplier return history. Review the linked return and credit evidence before correcting.", "REVIEW_REQUIRED")
  }
  const orderQuantities = order.lines.map(line => {
    const correction = receipt.lines.filter(sourceLine => sourceLine.purchaseOrderLineId === line.id)
      .reduce((sum, sourceLine) => sum.plus(sourceLine.receivedQuantity), new Prisma.Decimal(0))
    const received = line.receivedQuantity.minus(correction)
    if (received.lt(0) || received.gt(line.orderedQuantity)) throw verificationRequired()
    return { id: line.id, received, correction, original: line.receivedQuantity, ordered: line.orderedQuantity }
  })
  const nextStatus: PurchaseOrderStatus = order.status === "CANCELLED" ? "CANCELLED" :
    orderQuantities.every(line => line.received.eq(0)) ? "APPROVED" : "PARTIALLY_RECEIVED"

  const stock = await prepareGoodsReceiptStockCorrectionInTx(tx, {
    organizationId, receiptId: receipt.id, locationId: receipt.locationId, stockLineCount: source.manifest.lines.filter(line => line.stockTracked).length,
  })
  const originalDate = new Date(source.manifest.effectiveAt)
  const journal = evidence.journalId && evidence.batchId ? await preparePostedPurchaseDocumentReversalInTx(tx, {
    organizationId, sourceType: "GOODS_RECEIPT", sourceId: receipt.id, postingBatchId: evidence.batchId,
    journalEntryId: evidence.journalId, originalDate, occurredAt,
  }) : null
  if (journal && !journal.originalTotal.eq(source.inventoryValue)) throw verificationRequired()
  const period = journal ? { id: journal.reversalPeriodId } : await getOpenPeriodForDate(organizationId, occurredAt, tx)
  const originalPeriod = journal ? { id: journal.original.periodId } : await getOpenPeriodForDate(organizationId, originalDate, tx)
  const affectedPeriodIds = journal?.affectedPeriodIds ?? await lockJournalReversalClosePeriodsInTx(tx, organizationId, {
    originalPeriodId: originalPeriod.id, reversalPeriodId: period.id, originalEntryDate: originalDate,
    reversalDate: occurredAt, includeLaterPeriods: true,
  })
  if (!journal) {
    const periodIds = [...new Set([period.id, originalPeriod.id])]
    if (await tx.accountingPeriod.count({ where: { organizationId, id: { in: periodIds }, status: "OPEN" } }) !== periodIds.length) {
      throw new BusinessRuleError("The original and correction accounting periods must both be open.", "PERIOD_UNAVAILABLE")
    }
  }
  const revision = hashBusinessPayload({
    version: 1, sourceHash: source.sourceHash, evidence, originalPeriodId: originalPeriod.id, correctionPeriodId: period.id,
    stock: stock.movements.map(({ item: _item, ...movement }) => movement), levels: stock.levels,
    orderStatus: order.status, orderQuantities, invoices: invoiceSources.map(invoice => ({ id: invoice.id, status: invoice.status, reversalBusinessEventId: invoice.reversalBusinessEventId })),
  })
  const quantity = receipt.lines.reduce((sum, line) => sum.plus(line.receivedQuantity), new Prisma.Decimal(0)).toFixed(3)
  return { source, revision, quantity, journal, stock, orderQuantities, nextStatus, affectedPeriodIds, periodId: period.id }
}

export async function getPostedReceiptCorrectionReview(raw: unknown, scopeInput: PurchaseReceivingScope): Promise<ReceiptCorrectionReview> {
  const input = receiptCorrectionSourceSchema.parse(raw), scope = purchaseReceivingScopeSchema.parse(scopeInput)
  return db.$transaction(async tx => {
    await lockJournalReversalCatalogInTx(tx, scope.organizationId)
    const actor = await authority(tx, scope)
    const receipt = await lockSource(tx, scope.organizationId, input)
    const plan = await planInTx(tx, receipt, new Date())
    const latest = await tx.businessEvent.findFirst({
      where: { organizationId: scope.organizationId, sourceType, sourceId: receipt.id, eventType: requestType },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    })
    const request = latest ? readRequest(latest) : null
    return {
      ...input, orderNumber: receipt.purchaseOrder.orderNumber, receiptNumber: receipt.receiptNumber, location: receipt.location.name,
      currency: plan.source.manifest.currency, value: plan.source.inventoryValue.toFixed(2), quantity: plan.quantity, revision: plan.revision,
      requiresFreshAuth: !actor.fresh, canApprove: !!request && request.expectedRevision === plan.revision &&
        request.actorId !== scope.actorId && plan.source.manifest.acceptance.actorId !== scope.actorId,
      request: request ? { id: request.id, reason: request.reason, isCurrent: request.expectedRevision === plan.revision } : null,
      lines: receipt.lines.map(line => ({ id: line.id, nameEn: line.item.nameEn, nameFr: line.item.nameFr ?? line.item.nameEn,
        quantity: line.receivedQuantity.toFixed(3), value: line.lineTotal.toFixed(2) })),
    }
  }, { timeout: 20000 })
}

export async function requestPostedReceiptCorrection(raw: ReceiptCorrectionRequest, scopeInput: PurchaseReceivingScope) {
  const input = receiptCorrectionRequestSchema.parse(raw), scope = purchaseReceivingScopeSchema.parse(scopeInput)
  return db.$transaction(async tx => {
    await lockJournalReversalCatalogInTx(tx, scope.organizationId)
    if (!(await authority(tx, scope)).fresh) throw stepUpRequired()
    const receipt = await lockSource(tx, scope.organizationId, input)
    const previous = await tx.businessEvent.findFirst({ where: { organizationId: scope.organizationId, eventSource: "INTERNAL", idempotencyKey: requestKey(input.requestReference) } })
    if (previous) {
      const retained = readRequest(previous)
      if (retained.actorId !== scope.actorId || hashBusinessPayload(json(previous.payload)?.command) !== hashBusinessPayload(input)) {
        throw new IdempotencyConflictError("This receipt correction reference belongs to another request.")
      }
      return { requestId: retained.id }
    }
    const plan = await planInTx(tx, receipt, new Date())
    if (!(await authority(tx, scope)).fresh) throw stepUpRequired()
    if (plan.revision !== input.expectedRevision) throw new ConflictError("Receipt or inventory evidence changed. Review it again.")
    const request = await recordBusinessEventInTx(tx, {
      organizationId: scope.organizationId, actorId: scope.actorId, eventType: requestType, eventSource: "INTERNAL",
      schemaVersion: 1, sourceType, sourceId: receipt.id, idempotencyKey: requestKey(input.requestReference),
      occurredAt: new Date(), payload: { command: input },
    })
    if (!request.created) {
      if ((await tx.businessEvent.findUniqueOrThrow({ where: { id: request.event.id } })).actorId !== scope.actorId) throw new IdempotencyConflictError("This receipt correction reference belongs to another actor.")
    } else await markBusinessEventAppliedInTx(tx, scope.organizationId, request.event.id)
    return { requestId: request.event.id }
  }, { timeout: 20000 })
}

export async function approvePostedReceiptCorrection(raw: ReceiptCorrectionApproval, scopeInput: PurchaseReceivingScope) {
  const input = receiptCorrectionApprovalSchema.parse(raw), scope = purchaseReceivingScopeSchema.parse(scopeInput)
  return db.$transaction(async tx => {
    await lockJournalReversalCatalogInTx(tx, scope.organizationId)
    if (!(await authority(tx, scope)).fresh) throw stepUpRequired()
    const receipt = await lockSource(tx, scope.organizationId, input)
    const previous = (await readAppliedReceiptCorrectionsInTx(tx, scope.organizationId, [receipt.id])).get(receipt.id)
    if (previous) {
      if (receipt.status !== "CANCELLED" || previous.orderId !== input.orderId || previous.requestId !== input.requestId ||
        previous.approvedById !== scope.actorId || previous.reviewedRevision !== input.expectedRevision) throw new ConflictError("This receipt has already been corrected.")
      return { ...previous, replayed: true }
    }
    const event = await tx.businessEvent.findFirst({ where: { id: input.requestId, organizationId: scope.organizationId, sourceType, sourceId: receipt.id } })
    if (!event) throw new NotFoundError("The receipt correction request was not found.")
    const request = readRequest(event)
    if (request.orderId !== input.orderId || request.actorId === scope.actorId) throw new ForbiddenError("Another authorized person must approve the receipt correction.")
    const occurredAt = new Date()
    const plan = await planInTx(tx, receipt, occurredAt)
    if (plan.source.manifest.acceptance.actorId === scope.actorId) throw new ForbiddenError("Another authorized person must approve corrections to your receipt.")
    if (plan.revision !== input.expectedRevision || request.expectedRevision !== input.expectedRevision) throw new ConflictError("Receipt or inventory evidence changed. Request a new review before approving.")
    if (!(await authority(tx, scope)).fresh) throw stepUpRequired()

    const documentHash = hashBusinessPayload({ command: input, actorId: scope.actorId, sourceHash: plan.source.sourceHash, requestReason: request.reason })
    const posting = plan.journal ? await postPostedPurchaseDocumentReversalInTx(tx, plan.journal, {
      correctionId: request.id, sourceNumber: receipt.receiptNumber, actorId: scope.actorId, reason: request.reason, documentHash,
    }) : null
    const stock = await postGoodsReceiptStockCorrectionInTx(tx, plan.stock, {
      correctionId: request.id, receiptNumber: receipt.receiptNumber, actorId: scope.actorId, occurredAt, documentHash,
      accountingPostingBatchId: posting?.ledgerBatch.id, affectedPeriodIds: plan.affectedPeriodIds,
    })
    if (stock.replayed || stock.movementTransactionIds.length !== plan.stock.movements.length || !stock.totalCost.eq(plan.source.inventoryValue)) throw verificationRequired()
    for (const line of plan.orderQuantities) if (line.correction.gt(0)) {
      const changed = await tx.purchaseOrderLine.updateMany({ where: { id: line.id, purchaseOrderId: input.orderId, receivedQuantity: line.original }, data: { receivedQuantity: line.received } })
      if (changed.count !== 1) throw new ConflictError("Purchase order capacity changed during correction.")
    }
    await tx.purchaseOrder.update({ where: { id: input.orderId }, data: { status: plan.nextStatus } })
    const corrected = await tx.goodsReceipt.updateMany({
      where: { id: receipt.id, organizationId: scope.organizationId, status: receipt.status },
      data: { status: "CANCELLED", ...(receipt.supplierDeliveryReferenceKey && !receipt.purchaseDeliveryId ? { supplierDeliveryReferenceReleasedAt: occurredAt } : {}) },
    })
    if (corrected.count !== 1) throw new ConflictError("The receipt changed during correction.")
    const result: AppliedReceiptCorrection = {
      orderId: input.orderId, receiptId: input.receiptId, receiptNumber: receipt.receiptNumber, requestId: request.id, reason: request.reason,
      reviewedRevision: plan.revision, sourceHash: plan.source.sourceHash, requestedById: request.actorId, approvedById: scope.actorId,
      correctionAt: occurredAt.toISOString(), quantity: plan.quantity, value: plan.source.inventoryValue.toFixed(2), currency: plan.source.manifest.currency,
      stockEventId: stock.eventId ?? null, journalEntryId: posting?.journalEntryId ?? null, postingBatchId: posting?.ledgerBatch.id ?? null,
      sourceLinkId: posting?.accountingSourceLinkId ?? null, movementIds: stock.movementTransactionIds,
    }
    const retained = await recordBusinessEventInTx(tx, {
      organizationId: scope.organizationId, actorId: scope.actorId, eventType: appliedType, eventSource: "INTERNAL",
      schemaVersion: 1, sourceType, sourceId: receipt.id, idempotencyKey: appliedKey(receipt.id), occurredAt, documentHash,
      postingBatchId: result.postingBatchId ?? undefined, payload: { result },
      outboxMessages: [{ channel: "NOTIFICATION", eventName: appliedType, payload: { orderId: input.orderId, receiptId: receipt.id, correctionId: request.id } }],
    })
    if (!retained.created) throw new ConflictError("A correction already exists for this receipt.")
    await markBusinessEventAppliedInTx(tx, scope.organizationId, retained.event.id)
    await tx.auditLog.create({ data: { organizationId: scope.organizationId, userId: scope.actorId, entityType: "GoodsReceipt",
      entityId: receipt.id, action: "CORRECT_POSTED_GOODS_RECEIPT", changes: result } })
    if (plan.journal && posting) await invalidatePostedPurchaseDocumentReversalCloseInTx(tx, plan.journal, posting, {
      correctionId: request.id, actorId: scope.actorId, documentHash,
    })
    else await recordInventoryValuationCloseInvalidationInTx(tx, {
      organizationId: scope.organizationId, sourceId: request.id, periodId: plan.periodId, occurredAt, affectedPeriodIds: plan.affectedPeriodIds,
      actorId: scope.actorId, documentHash,
    })
    return { ...result, replayed: false }
  }, { timeout: 20000 })
}
