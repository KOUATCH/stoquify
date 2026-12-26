import {
  AccountingPostingPurpose,
  AccountingSourceType,
  type InventoryTransaction,
  InventoryTransactionTimeProvenance,
  LedgerPostingBatchStatus,
  Prisma,
  PurchaseCorrectionDirection,
  TransactionReferenceType,
  TransactionType,
} from "@prisma/client"

import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import { recordInventoryValuationCloseInvalidationInTx } from "./inventory-close-invalidation.service"
import { readReceiptRecognitionSource } from "@/services/purchase-order/receipt-recognition-source"
import { validateReceiptReturnStockAllocationInTx, type ReceiptReturnRecognitionV2 } from "@/services/purchasing/receipt-return-recognition"

import { ConcurrentStockUpdateError, InsufficientStockError } from "./inventory-errors"
import { prepareStockClaimsInTx, type ShipmentReplacement, type StockClaimSource } from "./inventory-stock-claim.service"
import { assertStockReservationFloor } from "./stock-reservation-floor"
import { isTransformationConfiguredInTx } from "@/services/modules/transformation-access.service"

type DbClient = Prisma.TransactionClient | typeof db

type LedgerBlockerInput = {
  sourceType: AccountingSourceType
  sourceId: string
  postingPurpose: AccountingPostingPurpose
  blockerCode: string
  message: string
}

type StockEventLineInput = {
  replacement?: ShipmentReplacement
  itemId: string
  locationId: string
  quantity: Prisma.Decimal.Value
  unitCost?: Prisma.Decimal.Value | null
  movementType: TransactionType
  referenceType?: TransactionReferenceType | null
  referenceId?: string | null
  referenceNumber?: string | null
  notes?: string | null
  batchNumber?: string | null
  serialNumbers?: string[]
  expiryDate?: Date | null
  reservedQuantityToConsume?: Prisma.Decimal.Value
  reversalOfTransactionId?: string | null
  receiptValuation?: { version: 2; sourceGoodsReceiptLineId: string; allocatedValue: string; recognitionHash: string }
  acquisitionValue?: string
  /** Positive carrying value allocated to a physical trade pick under the site balance lock. */
  deliveryIssueValue?: string
  // Internal POS adapters only; never accept a client-supplied value override.
  usePOSValuePool?: boolean
  posReturnValuation?: { movementId: string; totalCost: Prisma.Decimal }
  commercialAgentCustody?: "VIRTUAL" | "QUARANTINE"
}

/** Internal handoff from a source owner that retains the prepared period locks. */
export type PurchaseReturnStockControl = {
  transaction: Prisma.TransactionClient
  organizationId: string
  affectedPeriodIds: readonly string[]
  deferCloseInvalidation?: boolean
}

type StockEventInput = {
  claim?: StockClaimSource
  organizationId: string
  eventType: string
  idempotencyKey: string
  eventSource?: "INTERNAL" | "POS" | "SYSTEM"
  actorId?: string | null
  occurredAt?: Date
  sourceType?: AccountingSourceType
  sourceId?: string | null
  accountingPostingBatchId?: string | null
  documentHash?: string | null
  metadata?: Record<string, unknown>
  requiresOpenPeriod?: boolean
  closeInvalidationControl?: PurchaseReturnStockControl
  ledgerBlocker?: LedgerBlockerInput
  outboxEventName?: string
  lines: StockEventLineInput[]
  valuationMethod?: "RECEIPT_REMAINING_POOL_V2"
}

export type InventoryStockEventResult = {
  eventId?: string
  idempotencyKey: string
  documentHash?: string | null
  movementTransactionIds: string[]
  totalCost: Prisma.Decimal
  postingBatchId?: string
  replayed: boolean
}

export type OpeningStockInput = {
  organizationId: string
  itemId: string
  locationId: string
  quantity: Prisma.Decimal.Value
  unitCost?: Prisma.Decimal.Value | null
  batchNumber?: string
  expiryDate?: Date
  createdById?: string | null
  referenceNumber?: string | null
  notes?: string | null
  occurredAt?: Date
  idempotencyKey?: string
}

export type ManualStockCorrectionInput = {
  organizationId: string
  itemId: string
  locationId: string
  quantityDelta: Prisma.Decimal.Value
  unitCost?: Prisma.Decimal.Value | null
  actorId?: string | null
  reason: string
  notes?: string | null
  occurredAt?: Date
  idempotencyKey?: string
}

export type GoodsReceiptStockLineInput = {
  itemId: string
  locationId: string
  quantity: Prisma.Decimal.Value
  unitCost: Prisma.Decimal.Value
  acquisitionValue?: string
  purchaseOrderId?: string | null
  goodsReceiptLineId?: string | null
  notes?: string | null
  batchNumber?: string | null
  serialNumbers?: string[]
  expiryDate?: Date | null
}

export type GoodsReceiptStockInput = {
  organizationId: string
  receiptId: string
  receiptNumber: string
  receivedById?: string | null
  occurredAt?: Date
  documentHash?: string
  receiptRecognitionNotRequired?: boolean
  idempotencyKey?: string
  lines: GoodsReceiptStockLineInput[]
}

export type PurchaseReturnStockLineInput = {
  itemId: string
  locationId: string
  quantity: Prisma.Decimal.Value
  unitCost: Prisma.Decimal.Value
  sourceInventoryTransactionId?: string | null
  sourceGoodsReceiptLineId?: string
  allocatedValue?: Prisma.Decimal.Value
}

export type PurchaseReturnStockInput = {
  organizationId: string
  purchaseReturnId: string
  returnNumber: string
  purchaseOrderId: string
  goodsReceiptId: string
  direction: PurchaseCorrectionDirection
  postedById?: string | null
  occurredAt?: Date
  idempotencyKey: string
  documentHash: string
  accountingPostingBatchId?: string | null
  lines: PurchaseReturnStockLineInput[]
  valuation?: { version: 2; recognition: ReceiptReturnRecognitionV2 }
}

export type POSStockLineInput = {
  itemId: string
  quantity: Prisma.Decimal.Value
  unitCost?: Prisma.Decimal.Value | null
  notes?: string | null
}

export type POSStockIssueInput = {
  organizationId: string
  saleId: string
  orderNumber: string
  locationId: string
  actorId?: string | null
  occurredAt?: Date
  idempotencyKey?: string
  lines: POSStockLineInput[]
}

export type POSStockReturnInput = POSStockIssueInput & {
  correctionType: "REFUND" | "VOID"
  reason: string
}

export type InventoryReservationInput = {
  organizationId: string
  itemId: string
  locationId: string
  quantity: Prisma.Decimal.Value
  actorId: string
  reason: string
  expiresAt?: Date | null
  occurredAt?: Date
  idempotencyKey: string
}

export type InventoryReservationBatchInput = Omit<InventoryReservationInput, "itemId" | "locationId" | "quantity"> & {
  lines: Array<{ itemId: string; locationId: string; quantity: Prisma.Decimal.Value }>
}

export type DeliveryOrderReservationInput = {
  organizationId: string
  salesOrderId: string
  orderNumber: string
  locationId: string
  actorId: string
  occurredAt?: Date
  idempotencyKey: string
  lines: Array<{
    salesOrderLineId: string
    replacement?: ShipmentReplacement
    itemId: string
    quantity: Prisma.Decimal.Value
    unitCost?: Prisma.Decimal.Value | null
  }>
}

export type DeliveryOrderStockIssueInput = {
  organizationId: string
  salesOrderId: string
  goodsIssueId: string
  issueNumber: string
  locationId: string
  actorId: string
  occurredAt?: Date
  idempotencyKey: string
  lines: Array<{
    salesOrderLineId: string
    replacement?: ShipmentReplacement
    itemId: string
    quantity: Prisma.Decimal.Value
    unitCost?: Prisma.Decimal.Value | null
    deliveryIssueValue?: string
    serialNumbers?: string[]
    batchNumber?: string | null
    expiryDate?: Date | null
  }>
}

function hasTransaction(client: DbClient): client is typeof db {
  return "$transaction" in client
}

function decimal(value: Prisma.Decimal.Value) {
  return new Prisma.Decimal(value)
}

function decimal3(value: Prisma.Decimal.Value) {
  return decimal(value).toDecimalPlaces(3)
}

function money(value: Prisma.Decimal.Value) {
  return decimal(value).toDecimalPlaces(2)
}

function maxZero(value: Prisma.Decimal) {
  return value.lt(0) ? new Prisma.Decimal(0) : value
}

function defaultDocumentHash(payload: unknown) {
  return `sha256:${hashBusinessPayload(payload)}`
}

async function assertOpenInventoryPeriod(
  tx: Prisma.TransactionClient,
  organizationId: string,
  occurredAt: Date,
) {
  try {
    return await getOpenPeriodForDate(organizationId, occurredAt, tx)
  } catch {
    throw new BusinessRuleError("An open accounting period is required before posting this stock event.")
  }
}

async function createLedgerBlocker(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    postingBatchId: string
    actorId?: string | null
    documentHash?: string | null
    blocker: LedgerBlockerInput
  },
) {
  const blocked = await tx.ledgerPostingBatch.update({
    where: { id: input.postingBatchId, organizationId: input.organizationId },
    data: {
      status: LedgerPostingBatchStatus.FAILED,
      errorMessage: input.blocker.message,
      metadata: {
        blockerCode: input.blocker.blockerCode,
        documentHash: input.documentHash,
      },
    },
  })

  await tx.ledgerAuditEvent.create({
    data: {
      organizationId: input.organizationId,
      actorId: input.actorId ?? null,
      action: "INVENTORY_STOCK_EVENT_LEDGER_BLOCKED",
      resourceType: "LedgerPostingBatch",
      resourceId: blocked.id,
      postingBatchId: blocked.id,
      message: input.blocker.message,
      metadata: {
        blockerCode: input.blocker.blockerCode,
        sourceType: input.blocker.sourceType,
        sourceId: input.blocker.sourceId,
        postingPurpose: input.blocker.postingPurpose,
      },
    },
  })

  return blocked
}

async function loadItemAndLocation(
  tx: Prisma.TransactionClient,
  organizationId: string,
  line: StockEventLineInput,
) {
  const tracedOpening = line.movementType === TransactionType.INITIAL_STOCK && (line.batchNumber != null || line.expiryDate != null)
  const [item, location] = await Promise.all([
    tx.item.findFirst({
      where: {
        id: line.itemId,
        organizationId,
        isActive: true,
        isDiscontinued: false,
        deletedAt: null,
      },
      select: {
        id: true,
        sku: true,
        nameEn: true,
        organizationId: true,
        trackInventory: true,
        trackBatches: tracedOpening,
        trackExpiry: tracedOpening,
        trackSerialNumbers: tracedOpening,
        costPrice: true,
      },
    }),
    tx.location.findFirst({
      where: {
        id: line.locationId,
        organizationId,
        deletedAt: null,
        ...(line.commercialAgentCustody
          ? { type: line.commercialAgentCustody, isActive: false, allowNegativeStock: false }
          : { isActive: true }),
      },
      select: {
        id: true,
        organizationId: true,
        allowNegativeStock: true,
      },
    }),
  ])

  if (!item) throw new NotFoundError("Inventory item not found or inactive.")
  if (!location) throw new NotFoundError("Inventory location not found or inactive.")
  if (tracedOpening && (!item.trackInventory || item.trackSerialNumbers ||
    item.trackBatches !== Boolean(line.batchNumber) || item.trackExpiry !== Boolean(line.expiryDate))) {
    throw new BusinessRuleError("Opening batch and expiry must match a stock item that does not require serial registration.")
  }
  if (!item.trackInventory) return null

  return { item, location }
}

async function postReservationLine(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    actorId?: string | null
    effectiveAt: Date
    recordedAt: Date
    now: Date
    line: StockEventLineInput
  },
) {
  const loaded = await loadItemAndLocation(tx, input.organizationId, input.line)
  if (!loaded) return null

  const quantity = decimal3(input.line.quantity)
  if (quantity.lte(0)) throw new BusinessRuleError("Reservation quantity must be greater than zero.")

  const level = await tx.inventoryLevel.findUnique({
    where: {
      itemId_locationId: {
        itemId: input.line.itemId,
        locationId: input.line.locationId,
      },
    },
  })

  if (!level) {
    throw new InsufficientStockError(`No inventory found for item ${loaded.item.sku} at this location.`, {
      itemId: input.line.itemId,
      locationId: input.line.locationId,
    })
  }

  assertStockReservationFloor(level)
  if (input.line.referenceType === TransactionReferenceType.MANUAL && !input.line.referenceId &&
      await isTransformationConfiguredInTx(tx, { organizationId: input.organizationId, locationId: input.line.locationId, capability: "stock_claims" })) {
    throw new BusinessRuleError("This branch requires a named stock commitment. Use the order reservation workflow.")
  }
  const available = decimal3(level.quantityAvailable)
  const release = input.line.movementType === TransactionType.RESERVATION_RELEASE
  if (release && level.quantityReserved.lt(quantity)) throw new BusinessRuleError("Release exceeds the reserved inventory at this site.")
  if (!release && available.lt(quantity)) {
    throw new InsufficientStockError(
      `Insufficient available inventory for item ${loaded.item.sku}. Available: ${available.toFixed(3)}, Required: ${quantity.toFixed(3)}`,
      {
        itemId: input.line.itemId,
        locationId: input.line.locationId,
        available: available.toFixed(3),
        required: quantity.toFixed(3),
      },
    )
  }

  const update = await tx.inventoryLevel.updateMany({
    where: {
      id: level.id,
      version: level.version,
      ...(release ? {quantityReserved:{gte:quantity}} : {quantityAvailable:{gte:quantity}}),
    },
    data: {
      quantityReserved: release ? {decrement:quantity} : {increment:quantity},
      quantityAvailable: release ? {increment:quantity} : {decrement:quantity},
      lastTransactionAt: input.now,
      version: { increment: 1 },
    },
  })

  if (update.count !== 1) {
    throw new ConcurrentStockUpdateError(`Inventory changed while reserving item ${loaded.item.sku}.`)
  }

  const movement = await tx.inventoryTransaction.create({
    data: {
      itemId: input.line.itemId,
      locationId: input.line.locationId,
      organizationId: input.organizationId,
      createdById: input.actorId ?? null,
      type: input.line.movementType,
      quantity: new Prisma.Decimal(0),
      unitCost: money(input.line.unitCost ?? level.averageCost ?? loaded.item.costPrice ?? 0),
      totalCost: new Prisma.Decimal(0),
      balanceAfter: decimal3(level.quantityOnHand),
      referenceType: input.line.referenceType ?? TransactionReferenceType.MANUAL,
      referenceId: input.line.referenceId ?? null,
      referenceNumber: input.line.referenceNumber ?? "INVENTORY_RESERVATION",
      notes: input.line.notes ?? null,
      serialNumbers: [],
      effectiveAt: input.effectiveAt,
      recordedAt: input.recordedAt,
      timeProvenance: InventoryTransactionTimeProvenance.EXPLICIT_SOURCE_TIME,
    },
  })

  return {
    movementId: movement.id,
    totalCost: new Prisma.Decimal(0),
  }
}

async function postStockLine(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    actorId?: string | null
    effectiveAt: Date
    recordedAt: Date
    now: Date
    line: StockEventLineInput
  },
) {
  if (input.line.movementType === TransactionType.RESERVATION || input.line.movementType === TransactionType.RESERVATION_RELEASE) {
    return postReservationLine(tx, input)
  }

  const loaded = await loadItemAndLocation(tx, input.organizationId, input.line)
  if (!loaded) return null

  const quantity = decimal3(input.line.quantity)
  if (quantity.eq(0)) return null

  const level = await tx.inventoryLevel.findUnique({
    where: {
      itemId_locationId: {
        itemId: input.line.itemId,
        locationId: input.line.locationId,
      },
    },
  })

  if (!level && quantity.lt(0)) {
    throw new InsufficientStockError(`No inventory found for item ${loaded.item.sku} at this location.`, {
      itemId: input.line.itemId,
      locationId: input.line.locationId,
    })
  }

  const currentOnHand = decimal3(level?.quantityOnHand ?? 0)
  const currentAvailable = decimal3(level?.quantityAvailable ?? 0)
  const currentReserved = decimal3(level?.quantityReserved ?? 0)
  const currentTotalValue = money(level?.totalValue ?? 0)
  const unitCost = money(input.line.unitCost ?? level?.averageCost ?? loaded.item.costPrice ?? 0)
  const reservedToConsume = decimal3(input.line.reservedQuantityToConsume ?? 0)
  const custody = input.line.commercialAgentCustody
  if (level) assertStockReservationFloor(level)
  const allowNegative = loaded.location.allowNegativeStock && quantity.lt(0) && currentReserved.isZero() &&
    !await isTransformationConfiguredInTx(tx, { organizationId: input.organizationId, locationId: input.line.locationId, capability: "stock_claims" })

  if (custody && (!currentAvailable.eq(0) || !currentReserved.eq(0) || !reservedToConsume.eq(0))) {
    throw new ConflictError("Reserved or available stock cannot be present in a commercial agent custody location.")
  }

  if (reservedToConsume.lt(0) || reservedToConsume.gt(currentReserved)) {
    throw new BusinessRuleError("Reserved quantity consumption exceeds the active reservation.")
  }
  if (reservedToConsume.gt(quantity.abs())) {
    throw new BusinessRuleError("Reserved quantity consumption cannot exceed the stock issue quantity.")
  }

  if (quantity.lt(0)) {
    const decrease = quantity.abs().toDecimalPlaces(3)
    const unreservedDecrease = decrease.minus(reservedToConsume).toDecimalPlaces(3)
    if (input.line.usePOSValuePool && currentReserved.gt(0)) {
      const [schema] = await tx.$queryRaw<{ installed: boolean }[]>`SELECT to_regclass('delivery_tracked_picks') IS NOT NULL AS installed`
      if (schema.installed) {
        const held = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM delivery_tracked_picks WHERE "organizationId"=${input.organizationId}
            AND "itemId"=${input.line.itemId} AND "locationId"=${input.line.locationId} AND state='RESERVED' LIMIT 1`
        if (held.length) throw new BusinessRuleError(
          `A trade order has reserved identities for ${loaded.item.sku}. Scan and issue through the trade delivery workflow.`,
          "REVIEW_REQUIRED",
        )
      }
    }
    const availableForIssue = custody ? currentOnHand : currentAvailable
    if (currentOnHand.lt(decrease) || availableForIssue.lt(unreservedDecrease)) {
      // Both in-transit and physically quarantined units remain unavailable to a stale cart.
      const protectedCustody = allowNegative && input.line.usePOSValuePool
        && (await tx.$queryRaw<{id: string}[]>`
          SELECT a.id FROM stock_transfer_allocations a
          JOIN stock_transfers t ON t.id = a."transferId" AND t."organizationId" = a."organizationId"
          WHERE a."organizationId" = ${input.organizationId} AND a."itemId" = ${input.line.itemId}
            AND (t."fromLocationId" = ${input.line.locationId} OR t."toLocationId" = ${input.line.locationId})
            AND a."dispatchedQuantity" > a."receivedQuantity" + a."disposedQuantity"
          UNION ALL
          SELECT v.id FROM inventory_levels v
          JOIN locations l ON l.id=v."locationId" AND l."organizationId"=${input.organizationId}
          WHERE v."itemId"=${input.line.itemId} AND v."locationId"=${input.line.locationId}
            AND COALESCE((to_jsonb(v)->>'quantityQuarantined')::numeric,0)>0
          LIMIT 1
        `).length > 0
      if (!allowNegative || protectedCustody) {
        throw new InsufficientStockError(
          `Insufficient inventory for item ${loaded.item.sku}. Available: ${availableForIssue.toFixed(3)}, Required: ${decrease.toFixed(3)}`,
          {
            itemId: input.line.itemId,
            locationId: input.line.locationId,
            available: availableForIssue.toFixed(3),
            required: decrease.toFixed(3),
          },
        )
      }
    }
  }

  const nextOnHand = currentOnHand.plus(quantity).toDecimalPlaces(3)
  const nextReserved = currentReserved.minus(reservedToConsume).toDecimalPlaces(3)
  const nextAvailable = custody ? currentAvailable : currentAvailable.plus(quantity).plus(reservedToConsume).toDecimalPlaces(3)
  const allocatedValue = input.line.receiptValuation ? money(input.line.receiptValuation.allocatedValue) : null
  // The rounded display average cannot allocate the final cent of a value pool.
  // Preserve the existing negative-stock policy until that policy is reviewed.
  const posIssueValue = input.line.usePOSValuePool && quantity.lt(0) && currentOnHand.gt(0) && nextOnHand.gte(0) && currentTotalValue.gte(0)
    ? nextOnHand.eq(0) ? currentTotalValue : currentTotalValue.times(quantity.abs()).div(currentOnHand).toDecimalPlaces(2)
    : null
  const posReturnValue = input.line.posReturnValuation && currentOnHand.gte(0)
    ? input.line.posReturnValuation.totalCost : null
  const valueDelta = allocatedValue !== null ? quantity.lt(0) ? allocatedValue.negated() : allocatedValue
    : input.line.deliveryIssueValue !== undefined ? money(input.line.deliveryIssueValue).negated()
    : input.line.acquisitionValue !== undefined ? money(input.line.acquisitionValue)
    : posIssueValue !== null ? posIssueValue.negated()
    : posReturnValue !== null ? posReturnValue
    : unitCost.times(quantity).toDecimalPlaces(2)
  const retainedValue = currentTotalValue.plus(valueDelta).toDecimalPlaces(2)
  const exactRemoval = quantity.lt(0) && (input.line.acquisitionValue !== undefined || input.line.deliveryIssueValue !== undefined)
  if ((allocatedValue !== null || exactRemoval) && (allocatedValue?.lt(0) || retainedValue.lt(0) || nextOnHand.lt(0) || nextOnHand.eq(0) && !retainedValue.eq(0) || exactRemoval && (nextAvailable.lt(0) || valueDelta.gt(0)))) {
    if (input.line.deliveryIssueValue !== undefined) throw new BusinessRuleError("The reserved trade pick does not reconcile with the site's carrying value or quantity.", "REVIEW_REQUIRED")
    throw new BusinessRuleError(exactRemoval
      ? "The receipt correction does not reconcile with available value and quantity. Review the original movements."
      : "The retained return value does not reconcile with available inventory. Review the source movements before recording this return.", "REVIEW_REQUIRED")
  }
  const nextTotalValue = allocatedValue !== null || exactRemoval ? retainedValue : nextOnHand.eq(0)
    ? new Prisma.Decimal(0)
    : maxZero(currentTotalValue.plus(valueDelta).toDecimalPlaces(2))
  const nextAverageCost = nextOnHand.gt(0)
    ? nextTotalValue.div(nextOnHand).toDecimalPlaces(2)
    : new Prisma.Decimal(0)

  if (level) {
    const guard: Prisma.InventoryLevelWhereInput = {
      id: level.id,
      version: level.version,
    }

    if (quantity.lt(0) && !allowNegative) {
      const decrease = quantity.abs().toDecimalPlaces(3)
      guard.quantityOnHand = { gte: decrease.plus(nextReserved) }
      guard.quantityAvailable = custody ? 0 : { gte: decrease.minus(reservedToConsume).toDecimalPlaces(3) }
      if (reservedToConsume.gt(0)) guard.quantityReserved = { gte: reservedToConsume }
    }

    const update = await tx.inventoryLevel.updateMany({
      where: guard,
      data: {
        quantityOnHand: nextOnHand,
        quantityReserved: nextReserved,
        quantityAvailable: nextAvailable,
        averageCost: nextAverageCost,
        totalValue: nextTotalValue,
        lastTransactionAt: input.now,
        version: { increment: 1 },
      },
    })

    if (update.count !== 1) {
      throw new ConcurrentStockUpdateError(`Inventory changed while posting item ${loaded.item.sku}.`)
    }
  } else {
    await tx.inventoryLevel.create({
      data: {
        itemId: input.line.itemId,
        locationId: input.line.locationId,
        quantityOnHand: nextOnHand,
        quantityReserved: currentReserved,
        quantityAvailable: nextAvailable,
        quantityInTransit: new Prisma.Decimal(0),
        quantityOnOrder: new Prisma.Decimal(0),
        reorderPoint: new Prisma.Decimal(0),
        averageCost: nextAverageCost,
        totalValue: nextTotalValue,
        lastTransactionAt: input.now,
      },
    })
  }

  const totalCost = valueDelta.abs().toDecimalPlaces(2)
  const movement = await tx.inventoryTransaction.create({
    data: {
      itemId: input.line.itemId,
      locationId: input.line.locationId,
      organizationId: input.organizationId,
      createdById: input.actorId ?? null,
      type: input.line.movementType,
      quantity,
      unitCost,
      totalCost,
      balanceAfter: nextOnHand,
      referenceType: input.line.referenceType ?? null,
      referenceId: input.line.referenceId ?? null,
      referenceNumber: input.line.referenceNumber ?? null,
      notes: input.line.notes ?? null,
      batchNumber: input.line.batchNumber ?? null,
      serialNumbers: input.line.serialNumbers ?? [],
      expiryDate: input.line.expiryDate ?? null,
      reversalOfTransactionId: input.line.posReturnValuation?.movementId ?? input.line.reversalOfTransactionId ?? null,
      effectiveAt: input.effectiveAt,
      recordedAt: input.recordedAt,
      timeProvenance: InventoryTransactionTimeProvenance.EXPLICIT_SOURCE_TIME,
    },
  })

  return {
    movementId: movement.id,
    totalCost,
  }
}

function stockEventPayload(input: StockEventInput, postingBatchId?: string) {
  return {
    eventType: input.eventType,
    sourceType: input.sourceType ?? null,
    sourceId: input.sourceId ?? null,
    documentHash: input.documentHash ?? null,
    postingBatchId: postingBatchId ?? null,
    valuationMethod: input.valuationMethod ?? "WEIGHTED_AVERAGE",
    lines: input.lines.map((line) => ({
      itemId: line.itemId,
      locationId: line.locationId,
      quantity: decimal3(line.quantity).toFixed(3),
      unitCost: line.unitCost === null || line.unitCost === undefined ? null : money(line.unitCost).toFixed(2),
      movementType: line.movementType,
      reservedQuantityToConsume:
        line.reservedQuantityToConsume === undefined
          ? null
          : decimal3(line.reservedQuantityToConsume).toFixed(3),
      referenceType: line.referenceType ?? null,
      referenceId: line.referenceId ?? null,
      referenceNumber: line.referenceNumber ?? null,
      reversalOfTransactionId: line.reversalOfTransactionId ?? null,
      ...(line.replacement ? { replacement: line.replacement } : {}),
      batchNumber: line.batchNumber ?? null,
      serialNumbers: line.serialNumbers ?? [],
      expiryDate: line.expiryDate?.toISOString() ?? null,
      ...(line.receiptValuation ? { receiptValuation: line.receiptValuation } : {}),
      ...(line.acquisitionValue !== undefined ? { acquisitionValue: line.acquisitionValue } : {}),
      ...(line.deliveryIssueValue !== undefined ? { deliveryIssueValue: line.deliveryIssueValue } : {}),
    })),
    metadata: input.metadata ?? {},
  }
}

async function postInventoryStockEvent(
  input: StockEventInput,
  client: DbClient = db,
): Promise<InventoryStockEventResult> {
  const runnableLines = input.lines.filter((line) => !decimal3(line.quantity).eq(0))
  const documentHash = input.documentHash ?? defaultDocumentHash({
    eventType: input.eventType,
    sourceType: input.sourceType ?? null,
    sourceId: input.sourceId ?? null,
    idempotencyKey: input.idempotencyKey,
    lines: runnableLines.map((line) => ({
      itemId: line.itemId,
      locationId: line.locationId,
      quantity: decimal3(line.quantity).toFixed(3),
      unitCost: line.unitCost === null || line.unitCost === undefined ? null : money(line.unitCost).toFixed(2),
      movementType: line.movementType,
      reservedQuantityToConsume:
        line.reservedQuantityToConsume === undefined
          ? null
          : decimal3(line.reservedQuantityToConsume).toFixed(3),
      referenceType: line.referenceType ?? null,
      referenceId: line.referenceId ?? null,
      referenceNumber: line.referenceNumber ?? null,
      reversalOfTransactionId: line.reversalOfTransactionId ?? null,
      ...(line.replacement ? { replacement: line.replacement } : {}),
      // Preserve retained hashes for quantity-only openings and all other stock producers.
      ...(line.movementType === TransactionType.INITIAL_STOCK && (line.batchNumber || line.expiryDate) ? {
        batchNumber: line.batchNumber ?? null,
        expiryDate: line.expiryDate?.toISOString() ?? null,
        occurredAt: input.occurredAt?.toISOString() ?? null,
      } : {}),
    })),
  })

  if (runnableLines.length === 0) {
    return {
      idempotencyKey: input.idempotencyKey,
      documentHash,
      movementTransactionIds: [],
      totalCost: new Prisma.Decimal(0),
      replayed: false,
    }
  }

  const run = async (tx: Prisma.TransactionClient): Promise<InventoryStockEventResult> => {
    const occurredAt = input.occurredAt ?? new Date()
    const period = input.requiresOpenPeriod === false
      ? null
      : await assertOpenInventoryPeriod(tx, input.organizationId, occurredAt)
    if (input.closeInvalidationControl && (!period || !input.closeInvalidationControl.affectedPeriodIds.includes(period.id))) {
      throw new BusinessRuleError("Purchase return stock evidence scope does not include its posting period.")
    }
    // Serialize with receipt accounting before inspecting the retained batch.
    if (input.ledgerBlocker) {
      await tx.$queryRaw`SELECT id FROM ledger_posting_batches WHERE "organizationId" = ${input.organizationId} AND "sourceType"::text = ${input.ledgerBlocker.sourceType} AND "sourceId" = ${input.ledgerBlocker.sourceId} AND "postingPurpose"::text = ${input.ledgerBlocker.postingPurpose} FOR UPDATE`
    }
    const ledgerBatch = input.ledgerBlocker
      ? await createLedgerPostingBatch({
          organizationId: input.organizationId,
          periodId: period?.id ?? null,
          sourceType: input.ledgerBlocker.sourceType,
          sourceId: input.ledgerBlocker.sourceId,
          postingPurpose: input.ledgerBlocker.postingPurpose,
          idempotencyKey: `${input.ledgerBlocker.sourceType}:${input.ledgerBlocker.sourceId}:${input.ledgerBlocker.postingPurpose}:blocked`,
          metadata: { blockerCode: input.ledgerBlocker.blockerCode, documentHash },
        }, tx)
      : null
    // A blocked opening already applied its stock. A new key must not apply it a second time.
    const blockedOpening = input.sourceType === AccountingSourceType.OPENING_BALANCE && ledgerBatch?.status === LedgerPostingBatchStatus.FAILED
    if (blockedOpening || ledgerBatch?.status === LedgerPostingBatchStatus.POSTED || ledgerBatch?.status === LedgerPostingBatchStatus.REVERSED) {
      const retainedEvent = await tx.businessEvent.findUnique({
        where: {
          organizationId_eventSource_idempotencyKey: {
            organizationId: input.organizationId,
            eventSource: input.eventSource ?? "INTERNAL",
            idempotencyKey: input.idempotencyKey,
          },
        },
        select: { id: true },
      })
      if (!retainedEvent) {
        if (blockedOpening) throw new IdempotencyConflictError("Opening stock already exists. Retry with its original idempotency key.")
        throw new IdempotencyConflictError("A finalized receipt or stock posting cannot accept new stock events. Review the original posting before changing its source.")
      }
    }
    const postingBatchId = ledgerBatch?.id ?? input.accountingPostingBatchId ?? undefined
    const payload = stockEventPayload({ ...input, lines: runnableLines, documentHash }, postingBatchId)
    if (input.claim?.kind === "GRANT") {
      // Two simultaneous retries must see the same retained receipt.
      const key = JSON.stringify([input.organizationId, input.idempotencyKey])
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`
    }
    const eventResult = await recordBusinessEventInTx(tx, {
      organizationId: input.organizationId,
      eventType: input.eventType,
      eventSource: input.eventSource ?? "INTERNAL",
      idempotencyKey: input.idempotencyKey,
      actorId: input.actorId ?? undefined,
      locationId: runnableLines[0]?.locationId,
      occurredAt,
      sourceType: input.sourceType,
      sourceId: input.sourceId ?? undefined,
      postingBatchId,
      documentHash,
      payload,
      metadata: {
        ...input.metadata,
        valuationMethod: input.valuationMethod ?? "WEIGHTED_AVERAGE",
        ledgerStatus: ledgerBatch ? "BLOCKED" : input.sourceType === "GOODS_RECEIPT_CORRECTION" && postingBatchId ? "POSTED" : "NOT_REQUIRED",
      },
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: input.outboxEventName ?? input.eventType,
          payload: {
            eventType: input.eventType,
            sourceType: input.sourceType ?? null,
            sourceId: input.sourceId ?? null,
            documentHash,
            postingBatchId: postingBatchId ?? null,
            lineCount: runnableLines.length,
          },
        },
        ...(ledgerBatch
          ? [
              {
                channel: "NOTIFICATION" as const,
                eventName: "inventory.stock_event.ledger_blocked",
                payload: {
                  eventType: input.eventType,
                  postingBatchId: ledgerBatch.id,
                  blockerCode: input.ledgerBlocker?.blockerCode,
                  message: input.ledgerBlocker?.message,
                },
              },
            ]
          : []),
      ],
    })

    if (!eventResult.created) {
      if (!("status" in eventResult.event) || eventResult.event.status !== "APPLIED") {
        throw new BusinessRuleError("The retained stock event is not applied. Review its original processing before retrying.")
      }
      if (input.claim) {
        const audit = await tx.auditLog.findFirst({
          where: { organizationId: input.organizationId, entityType: "InventoryStockEvent", entityId: eventResult.event.id,
            action: "POST_INVENTORY_STOCK_EVENT", userId: input.actorId },
          select: { changes: true },
        })
        const after = (audit?.changes as { after?: { movementTransactionIds?: string[]; totalCost?: string; documentHash?: string } } | null)?.after
        if (after?.documentHash !== documentHash || !Array.isArray(after?.movementTransactionIds) || !after.totalCost) {
          throw new ConflictError("The original stock claim receipt requires review.")
        }
        return { eventId: eventResult.event.id, idempotencyKey: input.idempotencyKey, documentHash,
          movementTransactionIds: after.movementTransactionIds, totalCost: money(after.totalCost), postingBatchId, replayed: true }
      }
      return {
        eventId: eventResult.event.id,
        idempotencyKey: input.idempotencyKey,
        documentHash,
        movementTransactionIds: [],
        totalCost: new Prisma.Decimal(0),
        postingBatchId,
        replayed: true,
      }
    }

    if (ledgerBatch && input.ledgerBlocker) {
      await createLedgerBlocker(tx, {
        organizationId: input.organizationId,
        postingBatchId: ledgerBatch.id,
        actorId: input.actorId,
        documentHash,
        blocker: input.ledgerBlocker,
      })
    }

    const movementTransactionIds: string[] = []
    let totalCost = new Prisma.Decimal(0)
    const now = new Date()

    const applyClaim = input.claim ? await prepareStockClaimsInTx(tx, input.organizationId, input.claim, runnableLines) : null
    for (const line of runnableLines) {
      if (applyClaim) await applyClaim(line)
      const movement = await postStockLine(tx, {
        organizationId: input.organizationId,
        actorId: input.actorId,
        effectiveAt: occurredAt,
        recordedAt: now,
        now,
        line,
      })

      if (!movement && applyClaim) throw new ConflictError("The stock claim has no matching inventory movement.")
      if (!movement) continue
      movementTransactionIds.push(movement.movementId)
      totalCost = totalCost.plus(movement.totalCost).toDecimalPlaces(2)
    }

    await tx.auditLog.create({
      data: {
        organizationId: input.organizationId,
        userId: input.actorId ?? null,
        entityType: "InventoryStockEvent",
        entityId: eventResult.event.id,
        action: "POST_INVENTORY_STOCK_EVENT",
        changes: {
          after: {
            eventType: input.eventType,
            idempotencyKey: input.idempotencyKey,
            documentHash,
            postingBatchId: postingBatchId ?? null,
            movementTransactionIds,
            totalCost: totalCost.toFixed(2),
          },
        },
      },
    })

    await markBusinessEventAppliedInTx(tx, input.organizationId, eventResult.event.id)

    if (input.eventType !== "stock.reservation.posted" && input.claim?.kind !== "GRANT" && !input.closeInvalidationControl?.deferCloseInvalidation) {
      await recordInventoryValuationCloseInvalidationInTx(tx, {
        organizationId: input.organizationId,
        sourceId: input.sourceId ?? eventResult.event.id,
        periodId: period?.id ?? null,
        occurredAt,
        actorId: input.actorId ?? null,
        documentHash,
        affectedPeriodIds: input.closeInvalidationControl?.affectedPeriodIds,
        correlationId: typeof input.metadata?.correlationId === "string" ? input.metadata.correlationId : null,
      })
    }

    return {
      eventId: eventResult.event.id,
      idempotencyKey: input.idempotencyKey,
      documentHash,
      movementTransactionIds,
      totalCost,
      postingBatchId,
      replayed: false,
    }
  }

  if (hasTransaction(client)) return client.$transaction(run)
  return run(client)
}

type CommercialAgentStockEventInput = {
  organizationId: string
  actorId: string
  documentId: string
  idempotencyKey: string
  documentHash: string
  operation: "dispatch" | "settlement"
  custodyLocationId: string
  quarantineLocationId?: string
  siteLocationId: string
  occurredAt: Date
  lines: Array<{
    itemId: string
    locationId: string
    quantity: Prisma.Decimal
    carryingValue: Prisma.Decimal
    movementType: "TRANSFER_OUT" | "TRANSFER_IN" | "SALE"
    batchNumber: string | null
    expiryDate: Date | null
    serialNumber: string | null
  }>
}

/** Stock-only adapter. The module supplies valued moves from its retained dispatch or settlement. */
export async function postCommercialAgentStockEventInTx(
  tx: Prisma.TransactionClient,
  input: CommercialAgentStockEventInput,
): Promise<InventoryStockEventResult> {
  const { organizationId, custodyLocationId, quarantineLocationId, siteLocationId } = input
  const agent = await tx.commercialAgent.findFirst({
    where: { organizationId, custodyLocationId, ...(quarantineLocationId ? { quarantineLocationId } : {}) },
    select: { id: true },
  })
  if (!agent || siteLocationId === custodyLocationId || siteLocationId === quarantineLocationId || custodyLocationId === quarantineLocationId) {
    throw new ConflictError("The commercial agent custody locations could not be verified.")
  }

  const isDispatch = input.operation === "dispatch"
  const lines = input.lines.map((line): StockEventLineInput => {
    const isOutbound = line.quantity.lt(0)
    const inCustody = line.locationId === custodyLocationId
    const inQuarantine = Boolean(quarantineLocationId && line.locationId === quarantineLocationId)
    const atSite = line.locationId === siteLocationId
    const validMove = isDispatch
      ? (atSite && isOutbound && line.movementType === "TRANSFER_OUT") ||
        (inCustody && !isOutbound && line.movementType === "TRANSFER_IN")
      : (inCustody && isOutbound && (line.movementType === "SALE" || line.movementType === "TRANSFER_OUT")) ||
        ((atSite || inQuarantine) && !isOutbound && line.movementType === "TRANSFER_IN")
    if (!validMove || line.quantity.eq(0) || line.carryingValue.lt(0)) {
      throw new BusinessRuleError("Invalid movement in the commercial agent stock event.")
    }

    return {
      itemId: line.itemId,
      locationId: line.locationId,
      quantity: line.quantity,
      unitCost: line.carryingValue.div(line.quantity.abs()).toDecimalPlaces(2),
      acquisitionValue: (isOutbound ? line.carryingValue.negated() : line.carryingValue).toFixed(2),
      movementType: line.movementType,
      referenceId: input.documentId,
      referenceNumber: input.idempotencyKey,
      batchNumber: line.batchNumber,
      expiryDate: line.expiryDate,
      serialNumbers: line.serialNumber ? [line.serialNumber] : [],
      commercialAgentCustody: inCustody ? "VIRTUAL" : inQuarantine ? "QUARANTINE" : undefined,
    }
  })

  return postInventoryStockEvent({
    organizationId,
    actorId: input.actorId,
    occurredAt: input.occurredAt,
    eventType: `stock.commercial_agent.${input.operation}`,
    sourceId: input.documentId,
    idempotencyKey: input.idempotencyKey,
    documentHash: input.documentHash,
    metadata: { commercialAgentId: agent.id, custodyLocationId, siteLocationId, quarantineLocationId: quarantineLocationId ?? null },
    lines,
  }, tx)
}

/** The disposition owner validates the original inbound movement under lock.
 * Only a release has a second leg. A shortage is removed from virtual custody, never from quarantine. */
export async function postCommercialAgentDispositionEventInTx(tx: Prisma.TransactionClient, input: {
  organizationId: string
  actorId: string
  occurredAt: Date
  documentHash: string
  metadata: Record<string, unknown>
  itemId: string
  quantity: Prisma.Decimal
  carryingValue: Prisma.Decimal
  batchNumber: string | null
  expiryDate: Date | null
  serialNumber: string | null
} & (
  | { operation: "RELEASE"; changeId: string; quarantineLocationId: string; siteLocationId: string }
  | { operation: "DISPOSE"; changeId: string; quarantineLocationId: string; adjustmentId: string; periodId: string }
  | { operation: "SHORTAGE"; shortageId: string; custodyLocationId: string; adjustmentId: string; periodId: string }
)) {
  const { organizationId, quantity, carryingValue } = input
  if (!quantity.isFinite() || !quantity.gt(0) || quantity.decimalPlaces() > 3 || !carryingValue.isFinite() ||
    carryingValue.lt(0) || carryingValue.decimalPlaces() > 2 || (input.serialNumber && !quantity.eq(1))) {
    throw new BusinessRuleError("Invalid quantity or value for a stock disposition.")
  }
  const operation = input.operation.toLowerCase()
  const decisionId = input.operation === "SHORTAGE" ? input.shortageId : input.changeId
  const idempotencyKey = `commercial-agent-${operation}-stock:${decisionId}`
  const sourceId = input.operation === "RELEASE" ? input.changeId : input.adjustmentId
  const identity = {
    itemId: input.itemId, batchNumber: input.batchNumber, expiryDate: input.expiryDate,
    serialNumbers: input.serialNumber ? [input.serialNumber] : [],
    unitCost: carryingValue.div(quantity).toDecimalPlaces(2), referenceId: sourceId, referenceNumber: idempotencyKey,
  }
  const lines: StockEventLineInput[] = [{
    ...identity, locationId: input.operation === "SHORTAGE" ? input.custodyLocationId : input.quarantineLocationId,
    commercialAgentCustody: input.operation === "SHORTAGE" ? "VIRTUAL" : "QUARANTINE",
    quantity: quantity.negated(), acquisitionValue: carryingValue.negated().toFixed(2),
    movementType: input.operation === "RELEASE" ? "TRANSFER_OUT" : "ADJUSTMENT_OUT",
    referenceType: input.operation === "RELEASE" ? null : "STOCK_ADJUSTMENT",
  }]
  if (input.operation === "RELEASE") lines.push({
    ...identity, locationId: input.siteLocationId, movementType: "TRANSFER_IN",
    quantity, acquisitionValue: carryingValue.toFixed(2),
  })
  return postInventoryStockEvent({
    organizationId, actorId: input.actorId, occurredAt: input.occurredAt, sourceId,
    eventType: `stock.commercial_agent.${operation}`, idempotencyKey,
    documentHash: input.documentHash, metadata: input.metadata, lines,
    // The loss posting owner invalidates this and all later periods in the same transaction.
    ...(input.operation !== "RELEASE" ? {
      sourceType: AccountingSourceType.STOCK_ADJUSTMENT,
      closeInvalidationControl: { transaction: tx, organizationId, affectedPeriodIds: [input.periodId], deferCloseInvalidation: true },
    } : {}),
  }, tx)
}

/** The reversal owner locks and reconciles both original legs. Undo each in
 * reverse order at its historical value, even when the average cost changed. */
export async function postCommercialAgentReversalEventInTx(tx: Prisma.TransactionClient, input: {
  organizationId: string
  actorId: string
  occurredAt: Date
  reversalId: string
  metadata: Record<string, unknown>
  documentHash: string
  quarantineLocationId: string
  custodyLocationId: string
  debit: InventoryTransaction
  credit?: InventoryTransaction
}) {
  const { organizationId, actorId, occurredAt, reversalId, custodyLocationId, quarantineLocationId, debit, credit } = input
  const idempotencyKey = `commercial-agent-reversal-stock:${reversalId}`
  if (debit.organizationId !== organizationId || !debit.quantity.lt(0) || !debit.totalCost.gte(0) ||
    debit.reversalOfTransactionId || (debit.locationId !== custodyLocationId && debit.locationId !== quarantineLocationId) ||
    (credit ? debit.type !== "TRANSFER_OUT" || credit.type !== "TRANSFER_IN" || credit.reversalOfTransactionId ||
      credit.organizationId !== organizationId || credit.locationId === debit.locationId || credit.locationId === custodyLocationId ||
      credit.itemId !== debit.itemId || !credit.quantity.eq(debit.quantity.negated()) || !credit.totalCost.eq(debit.totalCost)
      : debit.type !== "ADJUSTMENT_OUT")) {
    throw new ConflictError("The original agent movements cannot be reversed together.")
  }
  const lines = (credit ? [credit, debit] : [debit]).map((original): StockEventLineInput => ({
    itemId: original.itemId, locationId: original.locationId,
    commercialAgentCustody: original.locationId === custodyLocationId ? "VIRTUAL"
      : original.locationId === quarantineLocationId ? "QUARANTINE" : undefined,
    quantity: original.quantity.negated(), unitCost: original.unitCost,
    acquisitionValue: (original.quantity.gt(0) ? original.totalCost.negated() : original.totalCost).toFixed(2),
    movementType: original.quantity.gt(0) ? "TRANSFER_OUT" : credit ? "TRANSFER_IN" : "ADJUSTMENT_IN",
    batchNumber: original.batchNumber, expiryDate: original.expiryDate, serialNumbers: original.serialNumbers,
    referenceId: reversalId, referenceNumber: idempotencyKey, reversalOfTransactionId: original.id,
  }))
  return postInventoryStockEvent({
    organizationId, actorId, occurredAt, sourceId: reversalId, idempotencyKey,
    eventType: "stock.commercial_agent.reversal", metadata: input.metadata, documentHash: input.documentHash, lines,
  }, tx)
}

/** AF10 derives stock from approved evidence and verifies the single owning GL
 * batch before using the existing valuation/event writer without a duplicate GL. */
export async function postControlledOpeningStockInTx(tx: Prisma.TransactionClient, organizationId: string, executionId: string, sourceId: string, postingBatchId: string) {
  const { approvedOpeningSourceInTx, openingMoney, retainOpeningOperationInTx } = await import("@/services/onboarding/opening-domain-source")
  const { execution, source, target, at } = await approvedOpeningSourceInTx(tx, organizationId, executionId)
  const row = source.stock.find(item => item.sourceId === sourceId)
  if (!row) throw new BusinessRuleError("The approved opening stock source is unavailable.")
  const batch = await tx.ledgerPostingBatch.findFirst({ where: { id: postingBatchId, organizationId, sourceId: executionId,
    sourceType: "OPENING_BALANCE", postingPurpose: "OPENING_BALANCE", sourceVersion: execution.revision.revision, status: "POSTED" } })
  const coverage = source.ledger.filter(line => line.domain === "STOCK" && line.side === "DEBIT" && line.account === row.account && line.covers.includes(sourceId))
  if (!batch || coverage.length !== 1) throw new BusinessRuleError("Opening stock requires its approved, posted opening journal.")
  const itemId = target("items", row.item), locationId = target("locations", row.location)
  const result = await postInventoryStockEvent({
    organizationId, eventType: "stock.opening_balance.posted", idempotencyKey: `opening:${executionId}:stock:${sourceId}`,
    actorId: execution.approvedById, occurredAt: at, sourceType: "OPENING_BALANCE", sourceId: `${executionId}:${sourceId}`,
    accountingPostingBatchId: postingBatchId, outboxEventName: "inventory.opening_stock.posted",
    metadata: { openingExecutionId: executionId, openingSourceId: sourceId, manifestDigest: execution.manifestDigest },
    lines: [{ itemId, locationId, quantity: row.quantity, unitCost: row.unitCost, movementType: "INITIAL_STOCK",
      referenceType: "MANUAL", referenceId: `${executionId}:${sourceId}`, referenceNumber: `OPEN-${execution.revision.revision}`,
      notes: `Approved opening source ${sourceId}` }],
  }, tx)
  if (result.replayed || result.movementTransactionIds.length !== 1 || !result.totalCost.eq(openingMoney(row.value))) {
    throw new BusinessRuleError("Opening stock valuation did not match its approved source.")
  }
  const receipt = { movementId: result.movementTransactionIds[0], eventId: result.eventId, postingBatchId, itemId, locationId, totalCost: result.totalCost.toFixed(2) }
  await retainOpeningOperationInTx(tx, { organizationId, executionId, domain: "STOCK", sourceId, source: row, receipt })
  return receipt
}

export async function postOpeningStock(input: OpeningStockInput, client: DbClient = db) {
  const quantity = decimal3(input.quantity)
  const { batchNumber, expiryDate } = input
  if (batchNumber != null || expiryDate != null) {
    if (!quantity.isFinite() || !quantity.gt(0)) {
      throw new BusinessRuleError("Tracked opening stock requires a positive quantity.")
    }
    if (input.unitCost != null && (!decimal(input.unitCost).isFinite() || decimal(input.unitCost).lt(0))) {
      throw new BusinessRuleError("Tracked opening stock requires a non-negative unit cost.")
    }
    if (batchNumber != null && (typeof batchNumber !== "string" || !batchNumber || batchNumber.trim() !== batchNumber || batchNumber.length > 200)) {
      throw new BusinessRuleError("Opening stock requires a valid batch number.")
    }
    if (expiryDate != null && (!(expiryDate instanceof Date) || !Number.isFinite(expiryDate.getTime())
      || expiryDate.getTime() % 86400000 !== 0 || expiryDate.toISOString().slice(0, 10) < (input.occurredAt ?? new Date()).toISOString().slice(0, 10))) {
      throw new BusinessRuleError("Opening expiry must be a UTC calendar date on or after the stock date.")
    }
  }
  const sourceId = `${input.itemId}:${input.locationId}`
  const idempotencyKey =
    input.idempotencyKey ?? `stock-opening:${input.organizationId}:${sourceId}`

  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: "stock.opening_balance.posted",
      idempotencyKey,
      actorId: input.createdById,
      occurredAt: input.occurredAt,
      sourceType: AccountingSourceType.OPENING_BALANCE,
      sourceId,
      ledgerBlocker: {
        sourceType: AccountingSourceType.OPENING_BALANCE,
        sourceId,
        postingPurpose: AccountingPostingPurpose.OPENING_BALANCE,
        blockerCode: "OPENING_STOCK_LEDGER_REVIEW",
        message: "Opening stock was posted and requires explicit class 3 opening-balance ledger review.",
      },
      outboxEventName: "inventory.opening_stock.posted",
      lines: [
        {
          itemId: input.itemId,
          locationId: input.locationId,
          quantity,
          unitCost: input.unitCost,
          batchNumber,
          expiryDate,
          movementType: TransactionType.INITIAL_STOCK,
          referenceType: TransactionReferenceType.MANUAL,
          referenceId: sourceId,
          referenceNumber: input.referenceNumber ?? "OPENING_STOCK",
          notes: input.notes ?? "Opening stock",
        },
      ],
    },
    client,
  )
}

export function postManualStockCorrection(input: ManualStockCorrectionInput, client: DbClient = db) {
  const quantityDelta = decimal3(input.quantityDelta)
  if (!input.idempotencyKey) {
    throw new BusinessRuleError(
      "Manual stock corrections require an explicit idempotency key. Use the stock adjustment workflow for user-submitted corrections.",
    )
  }

  const idempotencyKey = input.idempotencyKey
  const sourceId = idempotencyKey

  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: "stock.manual_correction.posted",
      idempotencyKey,
      actorId: input.actorId,
      occurredAt: input.occurredAt,
      sourceType: AccountingSourceType.STOCK_ADJUSTMENT,
      sourceId,
      ledgerBlocker: {
        sourceType: AccountingSourceType.STOCK_ADJUSTMENT,
        sourceId,
        postingPurpose: AccountingPostingPurpose.INVENTORY_ADJUSTMENT,
        blockerCode: "MANUAL_STOCK_CORRECTION_LEDGER_REVIEW",
        message: "Manual stock correction was posted and requires accounting review or conversion to a formal adjustment.",
      },
      outboxEventName: "inventory.manual_stock_correction.posted",
      metadata: {
        reason: input.reason,
        notes: input.notes ?? null,
      },
      lines: [
        {
          itemId: input.itemId,
          locationId: input.locationId,
          quantity: quantityDelta,
          unitCost: input.unitCost,
          movementType: quantityDelta.gt(0) ? TransactionType.ADJUSTMENT_IN : TransactionType.ADJUSTMENT_OUT,
          referenceType: TransactionReferenceType.MANUAL,
          referenceId: sourceId,
          referenceNumber: "MANUAL_STOCK_CORRECTION",
          notes: input.notes ?? input.reason,
        },
      ],
    },
    client,
  )
}

export async function postGoodsReceiptStock(input: GoodsReceiptStockInput, client: DbClient = db) {
  if (input.receiptRecognitionNotRequired || input.lines.some(line => line.acquisitionValue !== undefined)) {
    const source = await readReceiptRecognitionSource(client, input.organizationId, input.receiptId)
    if (!source || Boolean(input.receiptRecognitionNotRequired) !== source.inventoryValue.eq(0) || source.sourceHash !== input.documentHash || source.manifest.effectiveAt !== input.occurredAt?.toISOString() || source.manifest.acceptance.actorId !== input.receivedById || input.lines.some(line => {
      const retained = source.manifest.lines.find(candidate => candidate.receiptLineId === line.goodsReceiptLineId)
      return !retained?.stockTracked || retained.itemId !== line.itemId || source.manifest.locationId !== line.locationId || !decimal3(retained.quantity).eq(line.quantity) || !money(retained.unitCost).eq(line.unitCost) || retained.commercialBasis?.net !== line.acquisitionValue || retained.batchNumber !== (line.batchNumber ?? null) || retained.expiryDate !== (line.expiryDate?.toISOString() ?? null) || hashBusinessPayload(retained.serialNumbers) !== hashBusinessPayload([...(line.serialNumbers ?? [])].sort())
    })) {
      throw new BusinessRuleError("The stock receipt must retain its verified acceptance and valuation source.")
    }
  }
  const idempotencyKey =
    input.idempotencyKey ?? `goods-receipt-stock:${input.organizationId}:${input.receiptId}`

  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: "purchase.goods_receipt.stock_posted",
      idempotencyKey,
      actorId: input.receivedById,
      occurredAt: input.occurredAt,
      documentHash: input.documentHash,
      sourceType: AccountingSourceType.GOODS_RECEIPT,
      sourceId: input.receiptId,
      ledgerBlocker: input.receiptRecognitionNotRequired ? undefined : {
        sourceType: AccountingSourceType.GOODS_RECEIPT,
        sourceId: input.receiptId,
        postingPurpose: AccountingPostingPurpose.GOODS_RECEIPT,
        blockerCode: "GOODS_RECEIPT_LEDGER_REVIEW",
        message: "Goods receipt stock was posted and requires AP/stock ledger posting configuration.",
      },
      outboxEventName: "inventory.goods_receipt.stock_posted",
      metadata: {
        receiptNumber: input.receiptNumber,
      },
      lines: input.lines.map((line) => ({
        itemId: line.itemId,
        locationId: line.locationId,
        quantity: line.quantity,
        unitCost: line.unitCost,
        acquisitionValue: line.acquisitionValue,
        movementType: TransactionType.PURCHASE_RECEIPT,
        referenceType: TransactionReferenceType.GOODS_RECEIPT,
        referenceId: input.receiptId,
        referenceNumber: input.receiptNumber,
        notes: line.notes ?? "Goods received via purchase order",
        batchNumber: line.batchNumber ?? null,
        serialNumbers: line.serialNumbers ?? [],
        expiryDate: line.expiryDate ?? null,
      })),
    },
    client,
  )
}

export async function prepareGoodsReceiptStockCorrectionInTx(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; receiptId: string; locationId: string; stockLineCount: number },
) {
  const { organizationId, receiptId, locationId, stockLineCount } = input
  const movements = await tx.inventoryTransaction.findMany({
    where: { organizationId, locationId, referenceType: "GOODS_RECEIPT", referenceId: receiptId, type: "PURCHASE_RECEIPT" },
    orderBy: { id: "asc" },
    select: { id: true, itemId: true, quantity: true, unitCost: true, totalCost: true, effectiveAt: true, recordedAt: true,
      batchNumber: true, serialNumbers: true, expiryDate: true, reversalOfTransactionId: true, reversedByTransaction: { select: { id: true } },
      item: { select: { isActive: true, deletedAt: true, trackInventory: true, trackBatches: true, trackSerialNumbers: true, trackExpiry: true } },
    },
  })
  if (movements.length !== stockLineCount || movements.some(row => row.quantity.lte(0) || row.totalCost.lt(0) || row.reversalOfTransactionId || row.reversedByTransaction)) {
    throw new BusinessRuleError("The original stock movements require review before correction.", "RECEIPT_EVIDENCE_REQUIRED")
  }
  if (movements.some(({ item, batchNumber, serialNumbers, expiryDate }) => !item.isActive || item.deletedAt || !item.trackInventory || item.trackBatches || item.trackSerialNumbers || item.trackExpiry || batchNumber || serialNumbers.length || expiryDate)) {
    throw new BusinessRuleError("This correction requires an active item without lot, serial, or expiry tracking. Review the original stock movements.", "REVIEW_REQUIRED")
  }
  const itemIds = [...new Set(movements.map(row => row.itemId))].sort()
  if (itemIds.length) await tx.$queryRaw(Prisma.sql`SELECT l.id FROM inventory_levels l JOIN items i ON i.id = l."itemId" JOIN locations x ON x.id = l."locationId" WHERE i."organizationId" = ${organizationId} AND x."organizationId" = ${organizationId} AND l."locationId" = ${locationId} AND l."itemId" IN (${Prisma.join(itemIds)}) ORDER BY l."itemId" FOR UPDATE OF l`)
  const levels = await tx.inventoryLevel.findMany({
    where: { locationId, itemId: { in: itemIds } }, orderBy: { itemId: "asc" },
    select: { itemId: true, version: true, quantityAvailable: true, quantityOnHand: true, totalValue: true },
  })
  for (const itemId of itemIds) {
    const rows = movements.filter(row => row.itemId === itemId)
    const level = levels.find(row => row.itemId === itemId)
    const quantity = rows.reduce((sum, row) => sum.plus(row.quantity), new Prisma.Decimal(0))
    const value = rows.reduce((sum, row) => sum.plus(row.totalCost), new Prisma.Decimal(0))
    if (!level || level.quantityAvailable.lt(quantity) || level.quantityOnHand.lt(quantity) || level.totalValue.lt(value) || level.quantityOnHand.eq(quantity) && !level.totalValue.eq(value)) {
      throw new BusinessRuleError("The original stock and value are no longer fully available for correction.", "REVIEW_REQUIRED")
    }
    const laterOut = await tx.inventoryTransaction.findFirst({
      where: { organizationId, itemId, locationId, quantity: { lt: 0 }, type: { notIn: ["RESERVATION", "RESERVATION_RELEASE"] },
        OR: rows.flatMap(row => [{ effectiveAt: { gte: row.effectiveAt } }, { recordedAt: { gte: row.recordedAt } }]) },
      select: { id: true },
    })
    if (laterOut) throw new BusinessRuleError("Stock moved out after receiving. Review its downstream stock history before correcting this receipt.", "REVIEW_REQUIRED")
  }
  return { transaction: tx, organizationId, receiptId, locationId, movements, levels }
}

export async function postGoodsReceiptStockCorrectionInTx(
  tx: Prisma.TransactionClient,
  prepared: Awaited<ReturnType<typeof prepareGoodsReceiptStockCorrectionInTx>>,
  input: { correctionId: string; receiptNumber: string; actorId: string; occurredAt: Date; documentHash: string; accountingPostingBatchId?: string; affectedPeriodIds: readonly string[] },
) {
  if (prepared.transaction !== tx) throw new ConflictError("The stock correction is outside its prepared transaction.")
  const { organizationId, receiptId, locationId } = prepared
  return postInventoryStockEvent({
    organizationId, sourceType: "GOODS_RECEIPT_CORRECTION", sourceId: input.correctionId,
    eventType: "purchase.goods_receipt.stock_corrected", idempotencyKey: `goods-receipt-stock-correction:${input.correctionId}`,
    actorId: input.actorId, occurredAt: input.occurredAt, documentHash: input.documentHash, accountingPostingBatchId: input.accountingPostingBatchId,
    metadata: { originalGoodsReceiptId: receiptId },
    closeInvalidationControl: { transaction: tx, organizationId, affectedPeriodIds: input.affectedPeriodIds, deferCloseInvalidation: true },
    lines: prepared.movements.map(original => ({
      locationId, itemId: original.itemId, quantity: original.quantity.negated(), unitCost: original.unitCost,
      acquisitionValue: original.totalCost.negated().toFixed(2), movementType: "ADJUSTMENT_OUT",
      referenceType: "GOODS_RECEIPT_CORRECTION", referenceId: input.correctionId, referenceNumber: input.receiptNumber,
      reversalOfTransactionId: original.id,
    })),
  }, tx)
}

export function postPurchaseReturnStock(input: PurchaseReturnStockInput, client: DbClient = db, control?: PurchaseReturnStockControl) {
  if (control && (control.transaction !== client || hasTransaction(client) || control.organizationId !== input.organizationId || !control.affectedPeriodIds.length || input.direction !== PurchaseCorrectionDirection.REVERSAL)) {
    throw new BusinessRuleError("Purchase return stock requires its prepared evidence scope in the same transaction.")
  }
  const isReversal = input.direction === PurchaseCorrectionDirection.REVERSAL

  if (isReversal && input.lines.some((line) => !line.sourceInventoryTransactionId)) {
    throw new BusinessRuleError("Purchase return reversals must reference every original inventory movement.")
  }
  if (!input.valuation && input.lines.some(line => line.allocatedValue !== undefined || line.sourceGoodsReceiptLineId !== undefined)) {
    throw new BusinessRuleError("Explicit return valuation requires its retained source allocation.", "REVIEW_REQUIRED")
  }
  if (input.valuation && (input.valuation.version !== 2 || !(input.occurredAt instanceof Date) || !Number.isFinite(input.occurredAt.getTime()))) {
    throw new BusinessRuleError("Unsupported return valuation contract or source date.", "REVIEW_REQUIRED")
  }
  const run = async (tx: Prisma.TransactionClient) => {
    const allocations = input.valuation ? await validateReceiptReturnStockAllocationInTx(tx, {
      organizationId: input.organizationId, goodsReceiptId: input.goodsReceiptId, purchaseReturnId: input.purchaseReturnId,
      direction: input.direction, occurredAt: input.occurredAt!, recognition: input.valuation.recognition, lines: input.lines,
    }) : null
    return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: isReversal
        ? "purchase.return.stock_reversed"
        : "purchase.return.stock_posted",
      idempotencyKey: input.idempotencyKey,
      actorId: input.postedById,
      occurredAt: input.occurredAt,
      sourceType: AccountingSourceType.PURCHASE_RETURN,
      sourceId: input.purchaseReturnId,
      documentHash: input.documentHash,
      accountingPostingBatchId: input.accountingPostingBatchId,
      closeInvalidationControl: control,
      ...(input.valuation ? { valuationMethod: "RECEIPT_REMAINING_POOL_V2" as const } : {}),
      outboxEventName: isReversal
        ? "inventory.purchase_return.reversed"
        : "inventory.purchase_return.posted",
      metadata: {
        returnNumber: input.returnNumber,
        purchaseOrderId: input.purchaseOrderId,
        goodsReceiptId: input.goodsReceiptId,
        correctionDirection: input.direction,
      },
      lines: input.lines.map((line) => {
        const allocatedValue = allocations?.get(line.sourceGoodsReceiptLineId ?? "")
        if (allocations && allocatedValue === undefined) throw new BusinessRuleError("The return line has no verified source allocation.", "REVIEW_REQUIRED")
        return ({
        itemId: line.itemId,
        locationId: line.locationId,
        quantity: isReversal ? decimal3(line.quantity) : decimal3(line.quantity).negated(),
        unitCost: line.unitCost,
        movementType: isReversal
          ? TransactionType.PURCHASE_RETURN_REVERSAL
          : TransactionType.PURCHASE_RETURN,
        referenceType: TransactionReferenceType.RETURN,
        referenceId: input.purchaseReturnId,
        referenceNumber: input.returnNumber,
        reversalOfTransactionId: line.sourceInventoryTransactionId ?? null,
        ...(allocatedValue !== undefined ? { receiptValuation: { version: 2 as const, sourceGoodsReceiptLineId: line.sourceGoodsReceiptLineId!, allocatedValue, recognitionHash: hashBusinessPayload(input.valuation!.recognition) } } : {}),
        notes: isReversal
          ? "Reversal of purchase return"
          : "Goods returned against source purchase receipt",
      }) }),
    },
    tx,
  )
  }
  return hasTransaction(client) ? client.$transaction(run) : run(client as Prisma.TransactionClient)
}

export function postPOSStockIssue(input: POSStockIssueInput, client: DbClient = db) {
  const idempotencyKey =
    input.idempotencyKey ?? `pos-sale-stock:${input.organizationId}:${input.saleId}`

  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: "pos.sale.stock_issued",
      eventSource: "POS",
      idempotencyKey,
      actorId: input.actorId,
      occurredAt: input.occurredAt,
      sourceType: AccountingSourceType.POS_SALE,
      sourceId: input.saleId,
      outboxEventName: "inventory.pos_sale.stock_issued",
      metadata: {
        orderNumber: input.orderNumber,
      },
      lines: input.lines.map((line) => ({
        itemId: line.itemId,
        locationId: input.locationId,
        quantity: decimal3(line.quantity).times(-1),
        usePOSValuePool: true,
        unitCost: line.unitCost,
        movementType: TransactionType.SALE,
        referenceType: TransactionReferenceType.SALES_ORDER,
        referenceId: input.saleId,
        referenceNumber: input.orderNumber,
        notes: line.notes ?? `POS sale ${input.orderNumber}`,
      })),
    },
    client,
  )
}

export function postPOSStockReturn(input: POSStockReturnInput, client: DbClient = db) {
  const sourceType =
    input.correctionType === "VOID" ? AccountingSourceType.POS_VOID : AccountingSourceType.POS_REFUND
  const idempotencyKey =
    input.idempotencyKey ??
    `pos-${input.correctionType.toLowerCase()}-stock:${input.organizationId}:${input.saleId}`

  const run = async (tx: Prisma.TransactionClient) => {
    const originals = await tx.inventoryTransaction.findMany({
      where: { organizationId: input.organizationId, locationId: input.locationId,
        referenceType: TransactionReferenceType.SALES_ORDER, referenceId: input.saleId, type: TransactionType.SALE },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
    const remaining = [...originals]
    const lines = input.lines.map(line => {
      const quantity = decimal3(line.quantity)
      const index = remaining.findIndex(movement => movement.itemId === line.itemId && decimal3(movement.quantity).negated().eq(quantity))
      const movement = index >= 0 ? remaining.splice(index, 1)[0] : null
      if (!quantity.gt(0) || !movement || money(movement.totalCost).lt(0)) {
        throw new BusinessRuleError("The original sale stock allocation requires review before restoration.", "REVIEW_REQUIRED")
      }
      return { ...line, posReturnValuation: { movementId: movement.id, totalCost: money(movement.totalCost) } }
    })
    if (remaining.length) throw new BusinessRuleError("The full sale stock allocation requires review before restoration.", "REVIEW_REQUIRED")
    return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: input.correctionType === "VOID" ? "pos.void.stock_returned" : "pos.refund.stock_returned",
      eventSource: "POS",
      idempotencyKey,
      actorId: input.actorId,
      occurredAt: input.occurredAt,
      sourceType,
      sourceId: input.saleId,
      outboxEventName:
        input.correctionType === "VOID"
          ? "inventory.pos_void.stock_returned"
          : "inventory.pos_refund.stock_returned",
      metadata: {
        orderNumber: input.orderNumber,
        reason: input.reason,
      },
      lines: lines.map((line) => ({
        itemId: line.itemId,
        locationId: input.locationId,
        quantity: line.quantity,
        unitCost: line.unitCost,
        posReturnValuation: line.posReturnValuation,
        movementType: TransactionType.SALES_RETURN,
        referenceType: TransactionReferenceType.SALES_ORDER,
        referenceId: input.saleId,
        referenceNumber: input.orderNumber,
        notes: line.notes ?? input.reason,
      })),
    },
    tx,
  )
  }
  return hasTransaction(client) ? client.$transaction(run) : run(client)
}

/** Internal stock leg only. The caller must authorize and retain the grant or
 * certified surrender in this transaction. Expiry is never a release proof. */
export function postOfflineGrantHoldInTx(tx: Prisma.TransactionClient, input: {
  organizationId: string
  actorId: string
  locationId: string
  itemId: string
  grantLineId: string
  approvalId: string
  quantity: Prisma.Decimal.Value
  operation: "RESERVE" | "RELEASE"
}) {
  const quantity = decimal(input.quantity)
  if (!input.actorId?.trim() || !input.locationId || !input.itemId || !["RESERVE", "RELEASE"].includes(input.operation)
    || ![input.grantLineId, input.approvalId].every(id => id?.trim() && id === id.trim() && id.length <= 128)
    || !quantity.isFinite() || !quantity.gt(0) || quantity.dp() > 3) {
    throw new BusinessRuleError("A grant requires a source, approval and exact positive quantity.")
  }
  const release = input.operation === "RELEASE"
  return postInventoryStockEvent({
    organizationId: input.organizationId,
    actorId: input.actorId,
    claim: { kind: "GRANT", operation: input.operation },
    eventType: release ? "stock.grant.released" : "stock.grant.reserved",
    sourceId: input.grantLineId,
    idempotencyKey: `stock-grant:${input.operation}:${input.grantLineId}`,
    metadata: { actorId: input.actorId, approvalId: input.approvalId },
    requiresOpenPeriod: false,
    lines: [{
      locationId: input.locationId, itemId: input.itemId, quantity,
      movementType: release ? TransactionType.RESERVATION_RELEASE : TransactionType.RESERVATION,
      referenceType: TransactionReferenceType.MANUAL, referenceId: input.grantLineId, referenceNumber: "OFFLINE_GRANT",
    }],
  }, tx)
}

function changeDeliveryOrderReservation(
  input: DeliveryOrderReservationInput,
  client: DbClient,
  release: boolean,
) {
  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: release ? "delivery.order.inventory_released" : "delivery.order.inventory_reserved",
      claim: { kind: "ORDER", operation: release ? "RELEASE" : "RESERVE", salesOrderId: input.salesOrderId, actorId: input.actorId },
      idempotencyKey: input.idempotencyKey,
      actorId: input.actorId,
      occurredAt: input.occurredAt,
      sourceType: AccountingSourceType.DELIVERY_ORDER,
      sourceId: input.salesOrderId,
      requiresOpenPeriod: false,
      outboxEventName: release ? "inventory.delivery_order.released" : "inventory.delivery_order.reserved",
      metadata: {
        salesOrderId: input.salesOrderId,
        orderNumber: input.orderNumber,
        locationId: input.locationId,
      },
      lines: input.lines.map((line) => ({
        itemId: line.itemId,
        locationId: input.locationId,
        quantity: line.quantity,
        unitCost: line.unitCost,
        movementType: release ? TransactionType.RESERVATION_RELEASE : TransactionType.RESERVATION,
        referenceType: TransactionReferenceType.SALES_ORDER,
        referenceId: line.salesOrderLineId,
        replacement: line.replacement,
        referenceNumber: input.orderNumber,
        notes: `Delivery order ${input.orderNumber} ${release ? "reservation release":"reservation"}`,
      })),
    },
    client,
  )
}

export function postDeliveryOrderReservation(input: DeliveryOrderReservationInput, client: DbClient = db) {
  return changeDeliveryOrderReservation(input,client,false)
}

export function releaseDeliveryOrderReservation(input: DeliveryOrderReservationInput, client: DbClient = db) {
  return changeDeliveryOrderReservation(input,client,true)
}

/** Only the shipment inspection owner may supply the retained refused unit value. */
export async function postInspectedDeliveryStockReturn(input: {
  organizationId: string; salesOrderId: string; salesOrderLineId: string; inspectionId: string; shipmentLineId: string;
  itemId: string; locationId: string; actorId: string; occurredAt: Date; quantity: Prisma.Decimal; cost: Prisma.Decimal;
  batchNumber: string | null; serialNumber: string | null; expiryDate: string | null; idempotencyKey: string;
}, tx: Prisma.TransactionClient) {
  if (input.quantity.lte(0) || input.cost.lt(0)) throw new BusinessRuleError("An inspected return requires a retained positive quantity and nonnegative value.")
  const [inspection] = await tx.$queryRaw<{id:string}[]>`
    SELECT command.id FROM delivery_shipment_commands command
    JOIN delivery_shipments shipment ON shipment."organizationId"=command."organizationId" AND shipment."salesOrderId"=command."salesOrderId"
    JOIN delivery_shipment_commands dispatch ON dispatch.id=shipment."eventId"
    JOIN delivery_shipment_lines issued ON issued."shipmentId"=shipment.id
    JOIN delivery_shipment_proof_lines proof ON proof."shipmentLineId"=issued.id
    JOIN delivery_shipment_proofs document ON document.id=proof."proofId"
    JOIN delivery_shipment_commands receipt ON receipt.id=document."eventId"
    JOIN inventory_transactions original ON original.id=issued."inventoryTransactionId"
    WHERE command."organizationId"=${input.organizationId} AND command."salesOrderId"=${input.salesOrderId}
    AND command.operation='RESTOCK' AND command."resultId"=${input.inspectionId} AND command."actorId"=${input.actorId}
    AND command."actorId" NOT IN(dispatch."actorId",receipt."actorId") AND issued.id=${input.shipmentLineId}
    AND issued."salesOrderLineId"=${input.salesOrderLineId} AND issued."itemId"=${input.itemId} AND shipment."locationId"=${input.locationId}
    AND original."batchNumber" IS NOT DISTINCT FROM ${input.batchNumber}::text
    AND original."expiryDate"::date IS NOT DISTINCT FROM ${input.expiryDate}::date
    AND original."serialNumbers"=CASE WHEN ${input.serialNumber}::text IS NULL THEN ARRAY[]::text[] ELSE ARRAY[${input.serialNumber}::text] END
    AND proof."refusedQuantity">=${input.quantity}+(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=issued.id)
    AND ${input.cost}+(SELECT coalesce(sum(cost),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=issued.id)=
      round(proof."refusedCost"*(${input.quantity}+(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=issued.id))/nullif(proof."refusedQuantity",0),2)
    FOR UPDATE OF issued`
  if (!inspection || input.idempotencyKey !== "refused-restock:" + inspection.id) {
    throw new ConflictError("The returned identity and value require a matching independent inspection.")
  }
  return postInventoryStockEvent({
    organizationId: input.organizationId, actorId: input.actorId, occurredAt: input.occurredAt, idempotencyKey: input.idempotencyKey,
    eventType: "delivery.shipment.refusal_restocked", sourceType: AccountingSourceType.DELIVERY_GOODS_ISSUE, sourceId: input.inspectionId,
    outboxEventName: "inventory.delivery.refusal_restocked", metadata: { salesOrderId: input.salesOrderId, shipmentLineId: input.shipmentLineId },
    lines: [{ itemId: input.itemId, locationId: input.locationId, quantity: input.quantity,
      unitCost: input.cost.div(input.quantity).toDecimalPlaces(2), acquisitionValue: input.cost.toFixed(2),
      movementType: TransactionType.SALES_RETURN, referenceType: TransactionReferenceType.SALES_ORDER,
      referenceId: input.salesOrderLineId, referenceNumber: input.inspectionId, notes: "Inspected stock returned after recipient refusal",
      batchNumber: input.batchNumber, serialNumbers: input.serialNumber ? [input.serialNumber] : [],
      expiryDate: input.expiryDate ? new Date(input.expiryDate + "T00:00:00Z") : null }],
  }, tx)
}

/** Internal adapter for an inspected unit previously accepted and billed. Derive the entire movement from the retained return. */
export async function postBilledCustomerReturnStockInTx(tx: Prisma.TransactionClient, organizationId: string, returnId: string) {
  const [source] = await tx.$queryRaw<{
    id: string; receivedById: string; receivedAt: Date; salesOrderId: string; itemId: string; locationId: string; salesOrderLineId: string;
    quantity: Prisma.Decimal; stockCost: Prisma.Decimal; serialNumbers: string[]; batchNumber: string | null; expiryDate: Date | null
  }[]>`SELECT r.id,r."receivedById",r."receivedAt",r."salesOrderId",s."itemId",r."locationId",s."salesOrderLineId",
      r.quantity,r."stockCost",m."serialNumbers",m."batchNumber",m."expiryDate"
    FROM delivery_customer_returns r JOIN delivery_shipment_lines s ON s.id=r."shipmentLineId"
    JOIN inventory_transactions m ON m.id=r."inventoryTransactionId" AND m.id=s."inventoryTransactionId"
      AND m."organizationId"=r."organizationId" AND m."itemId"=s."itemId" AND m."locationId"=r."locationId" AND m.type='SALE'
    WHERE r.id=${returnId} AND r."organizationId"=${organizationId} AND r.disposition='RESTOCK' FOR UPDATE OF r`
  if (!source) throw new ConflictError("An inspected, accepted and billed customer return is required before restoring stock.")
  return postInventoryStockEvent({
    organizationId, actorId: source.receivedById, occurredAt: source.receivedAt, idempotencyKey: "billed-return-stock:" + source.id,
    eventType: "delivery.return.stock_received", sourceType: AccountingSourceType.DELIVERY_GOODS_ISSUE, sourceId: source.id,
    outboxEventName: "inventory.delivery.return_received", metadata: { salesOrderId: source.salesOrderId },
    lines: [{ itemId: source.itemId, locationId: source.locationId, quantity: source.quantity,
      unitCost: source.stockCost.div(source.quantity).toDecimalPlaces(2), acquisitionValue: source.stockCost.toFixed(2),
      movementType: TransactionType.SALES_RETURN, referenceType: TransactionReferenceType.SALES_ORDER,
      referenceId: source.salesOrderLineId, referenceNumber: source.id, notes: "Inspected customer return against original invoice",
      batchNumber: source.batchNumber, serialNumbers: source.serialNumbers, expiryDate: source.expiryDate }],
  }, tx)
}

export function postDeliveryOrderStockIssue(
  input: DeliveryOrderStockIssueInput,
  client: DbClient = db,
) {
  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: "delivery.order.goods_issued",
      claim: { kind: "ORDER", operation: "CONSUME", salesOrderId: input.salesOrderId, actorId: input.actorId, goodsIssueId: input.goodsIssueId },
      idempotencyKey: input.idempotencyKey,
      actorId: input.actorId,
      occurredAt: input.occurredAt,
      sourceType: AccountingSourceType.DELIVERY_GOODS_ISSUE,
      sourceId: input.goodsIssueId,
      outboxEventName: "inventory.delivery_order.goods_issued",
      metadata: {
        salesOrderId: input.salesOrderId,
        issueNumber: input.issueNumber,
        locationId: input.locationId,
      },
      lines: input.lines.map((line) => ({
        itemId: line.itemId,
        locationId: input.locationId,
        quantity: decimal3(line.quantity).times(-1),
        reservedQuantityToConsume: line.quantity,
        unitCost: line.unitCost,
        deliveryIssueValue: line.deliveryIssueValue,
        serialNumbers: line.serialNumbers,
        batchNumber: line.batchNumber,
        expiryDate: line.expiryDate,
        movementType: TransactionType.SALE,
        referenceType: TransactionReferenceType.SALES_ORDER,
        referenceId: line.salesOrderLineId,
        replacement: line.replacement,
        referenceNumber: input.issueNumber,
        notes: `Delivery goods issue ${input.issueNumber}`,
      })),
    },
    client,
  )
}

export async function postInventoryReservation(input: InventoryReservationInput, client: DbClient = db) {
  return postInventoryReservationBatch({ ...input, lines: [{ itemId: input.itemId, locationId: input.locationId, quantity: input.quantity }] }, client)
}

export async function postInventoryReservationBatch(input: InventoryReservationBatchInput, client: DbClient = db) {
  if (typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,190}$/.test(input.idempotencyKey)) {
    throw new BusinessRuleError("A retained reservation request identity is required before reserving stock.", "REVIEW_REQUIRED")
  }
  if (!input.actorId || !Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 100) {
    throw new BusinessRuleError("A reservation requires an actor and between 1 and 100 stock lines.")
  }
  for (const line of input.lines) {
    const quantity = new Prisma.Decimal(line.quantity)
    if (!line.itemId || !line.locationId || !quantity.isFinite() || !quantity.gt(0) || !quantity.eq(decimal3(quantity))) {
      throw new BusinessRuleError("Reservation lines require an item, location and positive quantity with at most three decimal places.")
    }
  }
  // One event owns the entire intent; all lines share its transaction and replay hash.
  const lines = [...input.lines].sort((a, b) => a.locationId.localeCompare(b.locationId) || a.itemId.localeCompare(b.itemId))

  return postInventoryStockEvent(
    {
      organizationId: input.organizationId,
      eventType: "stock.reservation.posted",
      idempotencyKey: input.idempotencyKey,
      actorId: input.actorId,
      occurredAt: input.occurredAt,
      requiresOpenPeriod: false,
      outboxEventName: "inventory.reservation.posted",
      metadata: {
        actorId: input.actorId,
        reason: input.reason,
        expiresAt: input.expiresAt?.toISOString() ?? null,
      },
      lines: lines.map(line => (
        {
          itemId: line.itemId,
          locationId: line.locationId,
          quantity: line.quantity,
          movementType: TransactionType.RESERVATION,
          referenceType: TransactionReferenceType.MANUAL,
          referenceNumber: "INVENTORY_RESERVATION",
          notes: input.reason,
        }
      )),
    },
    client,
  )
}
