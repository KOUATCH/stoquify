import "server-only"

import {
  AccountingSourceType,
  ComplianceAdapterEnvironment,
  FiscalDocumentType,
  LedgerEntryType,
  PaymentStatus,
  Prisma,
  SalesOrderChannel,
  SalesOrderStatus,
} from "@prisma/client"

import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { retainDeliveryInvoiceOriginInTx } from "./delivery-invoice-origin.service"
import { createCustomerLedgerEntry } from "@/services/accounting/customer-ledger.service"
import {
  CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
  ensurePostedCustomerReceivableDocumentInTx,
} from "@/services/accounting/customer-receivable-document.service"
import {
  postDeliveryGoodsIssueAccounting,
  postDeliveryInvoiceAccounting,
} from "@/services/accounting/postings/post-delivery-order"
import { createFiscalDocumentFromPostedSource } from "@/services/compliance/fiscal-document.service"
import { resolveEInvoicingMetadata } from "@/services/compliance/country-pack-hooks"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import {
  postDeliveryOrderReservation,
  releaseDeliveryOrderReservation,
  postDeliveryOrderStockIssue,
} from "@/services/inventory/inventory-stock-event.service"
import type {
  CancelDeliveryOrderInput,
  ConfirmDeliveryOrderInput,
  CreateDeliveryBillingOutcomeInput,
  CreateDeliveryOrderInput,
  PostDeliveryGoodsIssueInput,
} from "./delivery-order.schemas"
import { deliveryExternalReference } from "./delivery-order.schemas"
import {
  prepareQuoteConversionInTx, quoteDraftLine, retainConversionInTx,
  type ConversionInput, type ReadyConversion,
} from "./trade-quote-conversion.service"
import { requireShipmentProofPathInTx, reviewQuoteOrderInTx } from "./trade-quote-fulfilment.service"

import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { getDeliveryCreditSnapshotInTx, lockCustomerCreditInTx, persistDeliveryCreditInTx, requireIssuedCreditInTx, reviewDeliveryCreditInTx, type DeliveryCreditHold } from "./delivery-credit.service"

import { activateChargePlanForConfirmationInTx } from "./delivery-charged-shipment.service"
import { requireWholeDeliveryModeInTx, tradeDeliveryReleasesPaused, trackedTradeReservationsEnabled } from "./delivery-release-control"
import { resolveTradeSelections, reserveTradePicks, prepareTradeIssue, consumeTradePick, releaseTradePicks, readDeliveryPicks, linkTradePicksToInvoice } from "./delivery-tracked-picks"

function requireTradeDeliveryReleasesOpen() {
  if (tradeDeliveryReleasesPaused()) throw new BusinessRuleError("New trade orders, reservations and goods issues are paused.")
}

const DELIVERY_EVENT_SCHEMA_VERSION = 1

const deliveryOrderInclude = {
  customer: { select: { id: true, name: true, code: true } },
  location: { select: { id: true, name: true, allowNegativeStock: true } },
  organization: { select: { id: true, countryCode: true, currency: true } },
  lines: {
    include: {
      item: {
        select: {
          id: true,
          sku: true,
          nameEn: true,
          nameFr: true,
          costPrice: true,
          sellingPrice: true,
          trackInventory: true,
          trackSerialNumbers: true,
          trackBatches: true,
          trackExpiry: true,
          taxRate: { select: { rate: true } },
          inventoryLevels: {
            select: { locationId: true, averageCost: true },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" as const },
  },
  deliveryReservations: {
    include: { lines: { orderBy: { createdAt: "asc" as const } } },
    orderBy: { createdAt: "desc" as const },
  },
  deliveryGoodsIssues: {
    include: { lines: { orderBy: { createdAt: "asc" as const } } },
    orderBy: { createdAt: "desc" as const },
  },
  deliveryBillingOutcomes: {
    include: { lines: { orderBy: { createdAt: "asc" as const } } },
    orderBy: [{ postedAt: "asc" as const }, { id: "asc" as const }],
  },
} satisfies Prisma.SalesOrderInclude

export type GovernedDeliveryOrder = Prisma.SalesOrderGetPayload<{
  include: typeof deliveryOrderInclude
}>

function decimal3(value: Prisma.Decimal.Value) {
  return new Prisma.Decimal(value).toDecimalPlaces(3)
}

function money(value: Prisma.Decimal.Value) {
  return new Prisma.Decimal(value).toDecimalPlaces(2)
}

function json(value: Record<string, unknown>): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue
}

function commandPayload(
  commandType: string,
  input: Record<string, unknown>,
) {
  return { commandType, schemaVersion: DELIVERY_EVENT_SCHEMA_VERSION, ...input }
}

export async function replayedCommandSource(
  tx: Prisma.TransactionClient,
  organizationId: string,
  commandId: string,
  payload: Record<string, unknown>,
  actorId: string,
) {
  if (commandId.startsWith(externalReferencePrefix)) throw new BusinessRuleError("Invalid delivery command reference.")
  const existing = await lockDeliveryCommandReceiptInTx(tx, organizationId, commandId)
  if (!existing) return null
  if (existing.actorId !== actorId) throw new ConflictError("This delivery command belongs to a different actor.")

  if (existing.payloadHash !== hashBusinessPayload(payload)) {
    await recordBusinessEventInTx(tx, {
      organizationId,
      eventType: existing.eventType,
      eventSource: "INTERNAL",
      schemaVersion: DELIVERY_EVENT_SCHEMA_VERSION,
      idempotencyKey: commandId,
      payload,
      sourceType: AccountingSourceType.DELIVERY_ORDER,
      sourceId: existing.sourceId ?? undefined,
    })
  }
  if (existing.status !== "APPLIED" || !existing.sourceId) {
    throw new ConflictError("Delivery command exists without an applied recoverable result")
  }
  return { sourceId: existing.sourceId, creditHold: retainedCreditHold(existing.metadata) }
}

export async function lockDeliveryCommandReceiptInTx(tx: Prisma.TransactionClient, organizationId: string, commandId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId + ":" + commandId}, 0))::text`
  return tx.businessEvent.findUnique({ where: { organizationId_eventSource_idempotencyKey: {
    organizationId, eventSource: "INTERNAL", idempotencyKey: commandId,
  } } })
}

export async function lockAuthorizedOrder(tx: Prisma.TransactionClient, scope: DeliveryActor, id: string, permission: string) {
  const [row] = await tx.$queryRaw<{ locationId: string }[]>`SELECT "locationId" FROM sales_orders
    WHERE id=${id} AND "organizationId"=${scope.organizationId} AND channel='DELIVERY' AND "deletedAt" IS NULL FOR UPDATE`
  if (!row) throw new NotFoundError("Tenant-scoped delivery order not found")
  return authorizeDeliveryInTx(tx, scope, permission, row.locationId)
}

function retainedCreditHold(metadata: Prisma.JsonValue | null): DeliveryCreditHold | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null
  return (metadata.creditHold as DeliveryCreditHold | undefined) ?? null
}

async function retainHold(
  tx: Prisma.TransactionClient,
  order: GovernedDeliveryOrder,
  scope: DeliveryActor,
  commandId: string,
  payload: Record<string, unknown>,
  hold: DeliveryCreditHold,
  stage: "confirm" | "issue",
) {
  const event = await recordCommandEvent(tx, {
    organizationId: order.organizationId,
    actorId: scope.actorId,
    locationId: order.locationId,
    salesOrderId: order.id,
    commandId,
    payload,
    eventType: "delivery.order.credit_held",
    outboxEventName: "delivery.order.credit_held",
    credit: { creditHold: hold, stage },
  })
  await persistDeliveryCreditInTx(tx, order, stage === "confirm" ? "HELD" : "RESERVED", event.event.id)
  await auditDeliveryCommand(tx, {
    organizationId: order.organizationId,
    actorId: scope.actorId,
    salesOrderId: order.id,
    action: "DELIVERY_ORDER_CREDIT_HELD",
    eventId: event.event.id,
    after: { ...hold, stage },
  })
  await markBusinessEventAppliedInTx(tx, order.organizationId, event.event.id)
  return { order, replayed: false, creditHold: hold }
}

export async function loadDeliveryOrderInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  salesOrderId: string,
) {
  const order = await tx.salesOrder.findFirst({
    where: {
      id: salesOrderId,
      organizationId,
      channel: SalesOrderChannel.DELIVERY,
      deletedAt: null,
    },
    include: deliveryOrderInclude,
  })
  if (!order) throw new NotFoundError("Tenant-scoped delivery order not found")
  return order
}

function assertVersion(order: GovernedDeliveryOrder, expectedVersion: number) {
  if (order.version !== expectedVersion) {
    throw new ConflictError("Delivery order changed; refresh before retrying the command")
  }
}

function assertSupportedInventoryItem(item: {
  trackInventory: boolean
  trackSerialNumbers: boolean
  trackBatches: boolean
  trackExpiry: boolean
}) {
  if (!item.trackInventory) {
    throw new BusinessRuleError("Delivery orders currently require inventory-tracked items")
  }
  if ((item.trackSerialNumbers || item.trackBatches || item.trackExpiry) && !trackedTradeReservationsEnabled()) {
    throw new BusinessRuleError(
      "New reservations for serial-, lot- or expiry-controlled delivery items are paused.",
    )
  }
}

export function deterministicNumber(prefix: string, organizationId: string, commandId: string) {
  return `${prefix}-${hashBusinessPayload({ organizationId, commandId }).slice(0, 14).toUpperCase()}`
}

export async function recordCommandEvent(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    actorId: string
    locationId: string
    salesOrderId: string
    commandId: string
    eventType: string
    payload: Record<string, unknown>
    outboxEventName: string
    credit?: Record<string, unknown>
  },
) {
  if (input.commandId.startsWith(externalReferencePrefix)) throw new BusinessRuleError("Invalid delivery command reference.")
  return recordBusinessEventInTx(tx, {
    organizationId: input.organizationId,
    eventType: input.eventType,
    eventSource: "INTERNAL",
    schemaVersion: DELIVERY_EVENT_SCHEMA_VERSION,
    idempotencyKey: input.commandId,
    actorId: input.actorId,
    locationId: input.locationId,
    occurredAt: new Date(),
    sourceType: AccountingSourceType.DELIVERY_ORDER,
    sourceId: input.salesOrderId,
    payload: input.payload,
    metadata: { governedSlice: "delivery-order-to-cash-v1", ...input.credit },
    outboxMessages: [
      {
        channel: "NOTIFICATION",
        eventName: input.outboxEventName,
        payload: {
          salesOrderId: input.salesOrderId,
          commandId: input.commandId,
          eventType: input.eventType,
        },
      },
    ],
  })
}

export async function auditDeliveryCommand(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    actorId: string
    salesOrderId: string
    action: string
    eventId: string
    after: Record<string, unknown>
  },
) {
  return tx.auditLog.create({
    data: {
      organizationId: input.organizationId,
      userId: input.actorId,
      entityType: "DeliveryOrder",
      entityId: input.salesOrderId,
      action: input.action,
      changes: json({ after: { ...input.after, businessEventId: input.eventId } }),
    },
  })
}

const externalReferencePrefix = "delivery-order:external-reference:"
const externalReferenceEvent = "delivery.order.external-reference.claimed"

export type DeliveryBulkDraftEvidence = {
  requestHash: string
  sourceHash: string
  priceRevision: string
  includedRows: { line: number; itemId: string; quantity: string; unit: string; unitPrice: string; taxRate: string }[]
  excludedRows: { line: number; reason: string; issues: string[] }[]
}

export async function createDeliveryOrder(input: CreateDeliveryOrderInput) {
  return db.$transaction(tx => createDeliveryOrderInTx(tx, input))
}

export async function lockDeliveryCustomerAssignmentInTx(tx: Prisma.TransactionClient, organizationId: string, locationId: string, customerId: string) {
  const assignment = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM customer_locations
    WHERE "organizationId" = ${organizationId} AND "customerId" = ${customerId} AND "locationId" = ${locationId} FOR SHARE`
  if (!assignment.length) throw new NotFoundError("Customer not found at this delivery site.")
}

export async function createDeliveryOrderInTx(tx: Prisma.TransactionClient, input: CreateDeliveryOrderInput, bulkReview?: DeliveryBulkDraftEvidence) {
  return createNativeDraftInTx(tx, input, bulkReview)
}

export async function convertTradeQuoteInTx(tx: Prisma.TransactionClient, input: ConversionInput) {
  const approved = await prepareQuoteConversionInTx(tx, input)
  if (approved.replayed) return approved
  const { organizationId, locationId, actorId, sessionId, sessionToken } = input
  const { terms, evidence } = approved
  // Never forward caller-supplied address, charges, customer, command or line data.
  const created = await createNativeDraftInTx(tx, {
    organizationId, locationId, actorId, sessionId, sessionToken,
    customerId: terms.customerId,
    commandId: "trade-quote:" + hashBusinessPayload(evidence),
    lines: terms.lines.map(({ itemId, quantity }) => ({ itemId, quantity })),
  }, undefined, approved)
  const { order } = created
  if (created.replayed || order.organization.currency !== terms.currency || !order.subtotal.eq(terms.subtotal) ||
      !order.taxAmount.eq(terms.tax) || !order.total.eq(terms.total)) throw new ConflictError("Review the accepted quotation.")
  // A failed review rolls back the draft, command, audit and pending outbox together.
  // Confirmation will still need an independent fresh decision and reservation.
  const credit = await reviewDeliveryCreditInTx(tx, order, "confirm")
  if (credit.hold) throw new BusinessRuleError("Review customer credit before converting the quotation.", "REVIEW_REQUIRED")
  await retainConversionInTx(tx, input, approved, order)
  return { orderId: order.id, orderNumber: order.orderNumber, replayed: false as const }
}

async function createNativeDraftInTx(
  tx: Prisma.TransactionClient, input: CreateDeliveryOrderInput, bulkReview?: DeliveryBulkDraftEvidence,
  approved?: ReadyConversion,
) {
    const externalReference = input.externalReference === undefined ? undefined : deliveryExternalReference.parse(input.externalReference)
    const { siteScope } = await authorizeDeliveryInTx(tx, input, "sales.orders.create", input.locationId)
    if (siteScope) {
      await lockDeliveryCustomerAssignmentInTx(tx, input.organizationId, input.locationId, input.customerId)
    }
    const payload = commandPayload("CREATE_DELIVERY_ORDER", {
      commandId: input.commandId,
      customerId: input.customerId,
      locationId: input.locationId,
      dueDate: input.dueDate?.toISOString() ?? null,
      deliveryAddress: input.deliveryAddress ?? null,
      notes: input.notes ?? null,
      lines: input.lines,
      ...(externalReference === undefined ? {} : { externalReference }),
      ...(bulkReview === undefined ? {} : { bulkReview }),
      ...(approved && { quotation: approved.evidence }),
    })
    const replayedSourceId = await replayedCommandSource(
      tx,
      input.organizationId,
      input.commandId,
      payload,input.actorId,
    )
    if (replayedSourceId) {
      return { order: await loadDeliveryOrderInTx(tx, input.organizationId, replayedSourceId.sourceId), replayed: true, creditHold:replayedSourceId.creditHold }
    }

    requireTradeDeliveryReleasesOpen()
    await assertModuleNewWorkInTx(tx, {
      organizationId: input.organizationId,
      moduleSlug: "sales",
      operation: "sales.delivery-order.create",
    })

    const referenceKey = externalReference === undefined ? null : externalReferencePrefix + hashBusinessPayload({
      customerId: input.customerId, reference: externalReference,
    })
    if (referenceKey && await lockDeliveryCommandReceiptInTx(tx, input.organizationId, referenceKey)) {
      throw new ConflictError("A delivery draft already uses this customer order reference.")
    }

    const itemIds = input.lines.map((line) => line.itemId)
    if (new Set(itemIds).size !== itemIds.length) {
      throw new BusinessRuleError("Each delivery order item may appear only once")
    }
    const [customer, location, items] = await Promise.all([
      tx.customer.findFirst({
        where: { id: input.customerId, organizationId: input.organizationId, deletedAt: null },
        select: { id: true },
      }),
      tx.location.findFirst({
        where: { id: input.locationId, organizationId: input.organizationId, isActive: true, deletedAt: null },
        select: { id: true },
      }),
      tx.item.findMany({
        where: {
          id: { in: itemIds },
          organizationId: input.organizationId,
          isActive: true,
          isDiscontinued: false,
          deletedAt: null,
        },
        include: { taxRate: { select: { rate: true } } },
      }),
    ])
    if (!customer) throw new NotFoundError("Tenant-scoped customer not found")
    if (!location) throw new NotFoundError("Tenant-scoped delivery location not found")
    if (items.length !== itemIds.length) throw new NotFoundError("One or more tenant-scoped items were not found")
    const itemsById = new Map(items.map((item) => [item.id, item]))
    const lineData = input.lines.map((requested, index) => {
      const item = itemsById.get(requested.itemId)
      if (!item) throw new NotFoundError("Tenant-scoped delivery item not found")
      assertSupportedInventoryItem(item)
      if (approved) return quoteDraftLine(approved.terms.lines[index])
      const quantity = decimal3(requested.quantity)
      const unitPrice = money(item.sellingPrice)
      if (unitPrice.lt(0)) throw new BusinessRuleError("A trade delivery unit price cannot be negative.")
      const taxRate = new Prisma.Decimal(item.taxRate?.rate ?? 0).toDecimalPlaces(3)
      const subtotal = unitPrice.mul(quantity).toDecimalPlaces(2)
      const taxAmount = subtotal.mul(taxRate).div(100).toDecimalPlaces(2)
      return {
        itemId: item.id,
        quantity,
        unitPrice,
        discount: new Prisma.Decimal(0),
        taxRate,
        taxAmount,
        lineTotal: subtotal.plus(taxAmount).toDecimalPlaces(2),
      }
    })
    if (bulkReview && (lineData.length !== bulkReview.includedRows.length || lineData.some((line, index) => {
      const checked = bulkReview.includedRows[index]
      return line.itemId !== checked.itemId || line.quantity.toFixed(3) !== checked.quantity ||
        line.unitPrice.toFixed(2) !== checked.unitPrice || line.taxRate.toFixed(3) !== checked.taxRate
    }))) throw new ConflictError("The native draft prices or quantities changed. Review the order again.")
    const subtotal = lineData.reduce((sum, line) => sum.plus(
      approved ? line.lineTotal.minus(line.taxAmount) : line.unitPrice.mul(line.quantity),
    ), new Prisma.Decimal(0)).toDecimalPlaces(2)
    const taxAmount = lineData.reduce((sum, line) => sum.plus(line.taxAmount), new Prisma.Decimal(0)).toDecimalPlaces(2)
    const total = subtotal.plus(taxAmount).toDecimalPlaces(2)
    const snapshotHash = hashBusinessPayload(
      lineData.map((line) => ({
        itemId: line.itemId,
        quantity: line.quantity.toFixed(3),
        unitPrice: line.unitPrice.toFixed(2),
        taxRate: line.taxRate.toFixed(3),
        taxAmount: line.taxAmount.toFixed(2),
        lineTotal: line.lineTotal.toFixed(2),
      })),
    )
    const now = new Date()
    const order = await tx.salesOrder.create({
      data: {
        organizationId: input.organizationId,
        customerId: input.customerId,
        locationId: input.locationId,
        createdById: input.actorId,
        orderNumber: deterministicNumber("DO", input.organizationId, input.commandId),
        channel: SalesOrderChannel.DELIVERY,
        status: SalesOrderStatus.DRAFT,
        paymentStatus: PaymentStatus.PENDING,
        orderDate: now,
        dueDate: input.dueDate ?? null,
        notes: input.notes ?? null,
        deliveryAddress: input.deliveryAddress ? json(input.deliveryAddress) : undefined,
        priceTaxSnapshotHash: snapshotHash,
        subtotal,
        taxAmount,
        shippingCost: new Prisma.Decimal(0),
        discount: new Prisma.Decimal(0),
        total,
        lines: { create: lineData },
      },
      include: deliveryOrderInclude,
    })
    const event = await recordCommandEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      locationId: input.locationId,
      salesOrderId: order.id,
      commandId: input.commandId,
      eventType: "delivery.order.created",
      payload,
      outboxEventName: "delivery.order.created",
    })
    if (referenceKey) {
      const claim = await recordBusinessEventInTx(tx, {
        organizationId: input.organizationId, actorId: input.actorId, locationId: input.locationId,
        eventType: externalReferenceEvent, eventSource: "INTERNAL", schemaVersion: DELIVERY_EVENT_SCHEMA_VERSION,
        idempotencyKey: referenceKey, sourceType: AccountingSourceType.DELIVERY_ORDER, sourceId: order.id,
        payload: { customerId: input.customerId, reference: externalReference, salesOrderId: order.id },
      })
      await markBusinessEventAppliedInTx(tx, input.organizationId, claim.event.id)
    }
    await auditDeliveryCommand(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      salesOrderId: order.id,
      action: "DELIVERY_ORDER_CREATED",
      eventId: event.event.id,
      after: { orderNumber: order.orderNumber, total: total.toFixed(2), snapshotHash, ...(approved && { quotation: approved.evidence }) },
    })
    await markBusinessEventAppliedInTx(tx, input.organizationId, event.event.id)
    return { order, replayed: false }
}

export async function confirmDeliveryOrder(input: ConfirmDeliveryOrderInput) {
  return db.$transaction(async (tx) => {
    const { permissions } = await lockAuthorizedOrder(tx,input,input.salesOrderId,"sales.orders.update")
    const mayViewCreditDetails = hasRbacPermission(permissions,"customers.read") || hasRbacPermission(permissions,"accounting.journal.read")
    const payload = commandPayload("CONFIRM_DELIVERY_ORDER", {
      ...(input.approvedChargePlanId ? { approvedChargePlanId: input.approvedChargePlanId } : {}),
      commandId: input.commandId,
      salesOrderId: input.salesOrderId,
      expectedVersion: input.expectedVersion,
      ...(input.picks ? { picks: input.picks } : {}),
    })
    const replayedSourceId = await replayedCommandSource(tx, input.organizationId, input.commandId, payload,input.actorId)
    if (replayedSourceId) {
      return { order: await loadDeliveryOrderInTx(tx, input.organizationId, replayedSourceId.sourceId), replayed: true, creditHold:replayedSourceId.creditHold, mayViewCreditDetails }
    }
    requireTradeDeliveryReleasesOpen()
    let order = await loadDeliveryOrderInTx(tx, input.organizationId, input.salesOrderId)
    assertVersion(order, input.expectedVersion)
    if (order.status !== SalesOrderStatus.DRAFT) {
      throw new BusinessRuleError("Only a draft delivery order can be confirmed")
    }
    const quotation = await reviewQuoteOrderInTx(tx, order, { actorId: input.actorId, approvedChargePlanId: input.approvedChargePlanId })
    if (input.approvedChargePlanId) {
      const country = normalizeCountryCode(order.organization.countryCode)
      if (country && salesInvoiceAuthority(country, new Date())) throw new BusinessRuleError("Finance must review country-specific freight invoicing before release.", "REVIEW_REQUIRED")
      await activateChargePlanForConfirmationInTx(tx, { organizationId: input.organizationId, salesOrderId: order.id, actorId: input.actorId, planId: input.approvedChargePlanId })
      order = await loadDeliveryOrderInTx(tx, input.organizationId, order.id)
    }
    order.lines.forEach((line) => assertSupportedInventoryItem(line.item))
    const credit = await reviewDeliveryCreditInTx(tx, order, "confirm")
    if (credit.hold) return { ...await retainHold(tx,order,input,input.commandId,payload,credit.hold,"confirm"), mayViewCreditDetails }
    const selected = await resolveTradeSelections(tx, order, input.picks)
    const reservationHash = hashBusinessPayload({
      salesOrderId: order.id,
      locationId: order.locationId,
      ...(selected.length ? { picks: selected } : {}),
      lines: order.lines.map((line) => ({ id: line.id, itemId: line.itemId, quantity: line.quantity.toFixed(3) })),
    })
    const event = await recordCommandEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      locationId: order.locationId,
      salesOrderId: order.id,
      commandId: input.commandId,
      eventType: "delivery.order.confirmed",
      payload,
      outboxEventName: "delivery.order.confirmed",credit:{creditDecision:credit.evidence},
    })
    await persistDeliveryCreditInTx(tx,order,"RESERVED",event.event.id)
    const reservation = await tx.deliveryReservation.create({
      data: {
        organizationId: input.organizationId,
        salesOrderId: order.id,
        locationId: order.locationId,
        documentHash: reservationHash,
        commandEventId: event.event.id,
        createdById: input.actorId,
        lines: {
          create: order.lines.map((line) => ({
            organizationId: input.organizationId,
            salesOrderLineId: line.id,
            itemId: line.itemId,
            locationId: order.locationId,
            quantity: line.quantity,
          })),
        },
      },
    })
    await reserveTradePicks(tx, order, reservation.id, selected)
    await postDeliveryOrderReservation(
      {
        organizationId: input.organizationId,
        salesOrderId: order.id,
        orderNumber: order.orderNumber,
        locationId: order.locationId,
        actorId: input.actorId,
        idempotencyKey: `delivery-reservation:${input.commandId}`,
        lines: order.lines.map((line) => ({
          salesOrderLineId: line.id,
          itemId: line.itemId,
          quantity: line.quantity,
          unitCost: line.item.inventoryLevels.find((level) => level.locationId === order.locationId)?.averageCost ?? line.item.costPrice,
        })),
      },
      tx,
    )
    for (const line of order.lines) {
      await tx.salesOrderLine.update({ where: { id: line.id }, data: { reservedQuantity: line.quantity } })
    }
    const transition = await tx.salesOrder.updateMany({
      where: {
        id: order.id,
        organizationId: input.organizationId,
        channel: SalesOrderChannel.DELIVERY,
        status: SalesOrderStatus.DRAFT,
        version: input.expectedVersion,
      },
      data: {
        status: SalesOrderStatus.CONFIRMED,
        version: { increment: 1 },
        confirmedAt: new Date(),
        confirmedById: input.actorId,
      },
    })
    if (transition.count !== 1) throw new ConflictError("Delivery order changed during confirmation")
    if (quotation?.expiresAt) {
      const [check] = await tx.$queryRaw<{ valid: boolean }[]>`SELECT clock_timestamp()<${quotation.expiresAt} AS valid`
      if (!check.valid) throw new BusinessRuleError("Obtain renewed quotation approval before confirmation.", "REVIEW_REQUIRED")
    }
    await auditDeliveryCommand(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      salesOrderId: order.id,
      action: "DELIVERY_ORDER_CONFIRMED_AND_RESERVED",
      eventId: event.event.id,
      after: { reservationId: reservation.id, reservationHash, accountingImpact: "NONE",
        ...(quotation && { quoteId: quotation.quoteId, version: quotation.version, pricingHash: quotation.pricingHash }) },
    })
    await markBusinessEventAppliedInTx(tx, input.organizationId, event.event.id)
    return { order: await loadDeliveryOrderInTx(tx, input.organizationId, order.id), replayed: false, creditHold:null }
  })
}

export async function postDeliveryGoodsIssue(input: PostDeliveryGoodsIssueInput) {
  return db.$transaction(async (tx) => {
    const occurredAt = input.occurredAt ?? new Date()
    const { permissions } = await lockAuthorizedOrder(tx,input,input.salesOrderId,"inventory.levels.adjust")
    const mayViewCreditDetails = hasRbacPermission(permissions,"customers.read") || hasRbacPermission(permissions,"accounting.journal.read")
    const payload = commandPayload("POST_DELIVERY_GOODS_ISSUE", {
      commandId: input.commandId,
      salesOrderId: input.salesOrderId,
      expectedVersion: input.expectedVersion,
      occurredAt: input.occurredAt?.toISOString() ?? null,
      ...(input.picks ? { picks: input.picks } : {}),
    })
    const replayedSourceId = await replayedCommandSource(tx, input.organizationId, input.commandId, payload,input.actorId)
    if (replayedSourceId) {
      return { order: await loadDeliveryOrderInTx(tx, input.organizationId, replayedSourceId.sourceId), replayed: true, creditHold:replayedSourceId.creditHold, mayViewCreditDetails }
    }
    requireTradeDeliveryReleasesOpen()
    const order = await loadDeliveryOrderInTx(tx, input.organizationId, input.salesOrderId)
    assertVersion(order, input.expectedVersion)
    await requireShipmentProofPathInTx(tx, order)
    await requireWholeDeliveryModeInTx(tx,order)
    if (order.status !== SalesOrderStatus.CONFIRMED) {
      throw new BusinessRuleError("Goods issue requires a confirmed delivery order")
    }
    const reservation = order.deliveryReservations.find((entry) => entry.status === "ACTIVE")
    if (!reservation || reservation.lines.length !== order.lines.length) {
      throw new ConflictError("Active full-order reservation evidence is missing")
    }
    if (order.deliveryGoodsIssues.some((entry) => entry.kind === "ISSUE")) {
      throw new ConflictError("Delivery goods issue already exists")
    }
    const credit = await reviewDeliveryCreditInTx(tx,order,"issue")
    if (credit.hold) return { ...await retainHold(tx,order,input,input.commandId,payload,credit.hold,"issue"), mayViewCreditDetails }
    const issueNumber = deterministicNumber("GI", input.organizationId, input.commandId)
    const picksByLine = await prepareTradeIssue(tx, order, reservation.id, input.picks, occurredAt)
    const issueLines = order.lines.map((line) => {
      const reserved = reservation.lines.find((entry) => entry.salesOrderLineId === line.id)
      if (!reserved || !new Prisma.Decimal(reserved.quantity).eq(line.quantity)) {
        throw new ConflictError("Reservation quantity no longer matches the delivery order")
      }
      const unitCost = money(
        line.item.inventoryLevels.find((level) => level.locationId === order.locationId)?.averageCost ?? line.item.costPrice,
      )
      const picks = picksByLine.get(line.id) ?? []
      const totalCost = picks.length ? picks.reduce((sum,pick) => sum.plus(pick.value),new Prisma.Decimal(0))
        : unitCost.mul(line.quantity).toDecimalPlaces(2)
      return { line, picks, quantity: decimal3(line.quantity), unitCost: picks.length ? totalCost.div(line.quantity).toDecimalPlaces(2) : unitCost, totalCost }
    })
    const totalCost = issueLines.reduce((sum, line) => sum.plus(line.totalCost), new Prisma.Decimal(0)).toDecimalPlaces(2)
    const documentHash = hashBusinessPayload({
      salesOrderId: order.id,
      reservationId: reservation.id,
      issueNumber,
      occurredAt: occurredAt.toISOString(),
      ...(picksByLine.size ? { picks: [...picksByLine.values()].flat().map(p => ({ id: p.id, quantity: p.quantity, value: p.value.toFixed(2) })) } : {}),
      lines: issueLines.map(({ line, quantity, unitCost, totalCost: lineCost }) => ({
        salesOrderLineId: line.id,
        itemId: line.itemId,
        quantity: quantity.toFixed(3),
        unitCost: unitCost.toFixed(2),
        totalCost: lineCost.toFixed(2),
      })),
    })
    const event = await recordCommandEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      locationId: order.locationId,
      salesOrderId: order.id,
      commandId: input.commandId,
      eventType: "delivery.order.goods_issue_posted",
      payload,
      outboxEventName: "delivery.order.goods_issue_posted",credit:{creditDecision:credit.evidence},
    })
    await persistDeliveryCreditInTx(tx,order,"ISSUED",event.event.id)
    const goodsIssue = await tx.deliveryGoodsIssue.create({
      data: {
        organizationId: input.organizationId,
        salesOrderId: order.id,
        locationId: order.locationId,
        issueNumber,
        documentHash,
        commandEventId: event.event.id,
        totalCost,
        issuedAt: occurredAt,
        issuedById: input.actorId,
        lines: {
          create: issueLines.map(({ line, quantity, unitCost, totalCost: lineCost }) => ({
            organizationId: input.organizationId,
            salesOrderLineId: line.id,
            itemId: line.itemId,
            locationId: order.locationId,
            quantity,
            unitCost,
            totalCost: lineCost,
          })),
        },
      },
    })
    type MovementLine = Parameters<typeof postDeliveryOrderStockIssue>[0]["lines"][number] & {
      pick: (typeof issueLines)[number]["picks"][number] | null
    }
    const movementLines = issueLines.flatMap<MovementLine>(({ line, quantity, unitCost, picks }) => {
      const base = { salesOrderLineId: line.id, itemId: line.itemId, quantity, unitCost }
      return picks.length ? picks.map(pick => ({
        ...base, quantity: new Prisma.Decimal(pick.quantity), unitCost: pick.value.div(pick.quantity).toDecimalPlaces(2),
        deliveryIssueValue: pick.value.toFixed(2), batchNumber: pick.batchNumber, serialNumbers: pick.serialNumber ? [pick.serialNumber] : [],
        expiryDate: pick.expiry ? new Date(pick.expiry + "T00:00:00Z") : null, pick,
      })) : [{ ...base, pick: null }]
    })
    const stock = await postDeliveryOrderStockIssue(
      {
        organizationId: input.organizationId,
        salesOrderId: order.id,
        goodsIssueId: goodsIssue.id,
        issueNumber,
        locationId: order.locationId,
        actorId: input.actorId,
        occurredAt,
        idempotencyKey: `delivery-goods-issue:${input.commandId}`,
        lines: movementLines,
      },
      tx,
    )
    if (!money(stock.totalCost).eq(totalCost)) {
      throw new ConflictError("Inventory valuation does not tie to the goods-issue snapshot")
    }
    const accounting = await postDeliveryGoodsIssueAccounting(
      {
        organizationId: input.organizationId,
        salesOrderId: order.id,
        sourceId: goodsIssue.id,
        sourceNumber: issueNumber,
        actorId: input.actorId,
        postingDate: occurredAt,
        costAmount: totalCost,
        idempotencyKey: `delivery-goods-issue-accounting:${input.commandId}`,
      },
      tx,
    )
    await tx.deliveryGoodsIssue.update({
      where: { id: goodsIssue.id },
      data: {
        ledgerPostingBatchId: accounting.postingBatch.id,
        journalEntryId: accounting.journalEntry.id,
      },
    })
    for (const [index, movement] of movementLines.entries()) {
      if (movement.pick) await consumeTradePick(tx, order, movement.pick, stock.movementTransactionIds[index])
    }
    for (const issueLine of issueLines) {
      const index = movementLines.findIndex(movement => movement.salesOrderLineId === issueLine.line.id)
      await tx.deliveryGoodsIssueLine.updateMany({
        where: { goodsIssueId: goodsIssue.id, salesOrderLineId: issueLine.line.id },
        data: { inventoryTransactionId: stock.movementTransactionIds[index] ?? null },
      })
      await tx.salesOrderLine.update({
        where: { id: issueLine.line.id },
        data: { reservedQuantity: new Prisma.Decimal(0), deliveredQuantity: issueLine.quantity },
      })
    }
    for (const line of reservation.lines) {
      await tx.deliveryReservationLine.update({
        where: { id: line.id },
        data: { consumedQuantity: line.quantity },
      })
    }
    await tx.deliveryReservation.update({
      where: { id: reservation.id },
      data: { status: "CONSUMED", consumedAt: occurredAt, version: { increment: 1 } },
    })
    const transition = await tx.salesOrder.updateMany({
      where: {
        id: order.id,
        organizationId: input.organizationId,
        status: SalesOrderStatus.CONFIRMED,
        version: input.expectedVersion,
      },
      data: {
        status: SalesOrderStatus.DELIVERED,
        version: { increment: 1 },
        deliveredAt: occurredAt,
        deliveredById: input.actorId,
      },
    })
    if (transition.count !== 1) throw new ConflictError("Delivery order changed during goods issue")
    await auditDeliveryCommand(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      salesOrderId: order.id,
      action: "DELIVERY_GOODS_ISSUE_POSTED",
      eventId: event.event.id,
      after: {
        goodsIssueId: goodsIssue.id,
        documentHash,
        inventoryTransactionIds: stock.movementTransactionIds,
        totalCost: totalCost.toFixed(2),
        postingBatchId: accounting.postingBatch.id,
        journalEntryId: accounting.journalEntry.id,
      },
    })
    await markBusinessEventAppliedInTx(tx, input.organizationId, event.event.id)
    return { order: await loadDeliveryOrderInTx(tx, input.organizationId, order.id), replayed: false, creditHold:null }
  })
}

function normalizeCountryCode(countryCode?: string | null) {
  const normalized = countryCode?.trim().toUpperCase()
  if (!normalized) return null
  if (/^[A-Z]{2}$/.test(normalized)) return normalized
  return null
}

function salesInvoiceAuthority(countryCode: string, issueDate: Date) {
  try {
    const metadata = resolveEInvoicingMetadata({ countryCode, date: issueDate })
    const supported = Array.isArray(metadata.capability.value.supportedDocumentTypes)
      ? metadata.capability.value.supportedDocumentTypes
      : []
    if (!supported.includes(FiscalDocumentType.SALES_INVOICE)) return null
    for (const raw of metadata.authorityChannels.value) {
      if (!raw || typeof raw !== "object") continue
      const channel = raw as Record<string, unknown>
      if (
        typeof channel.code === "string" &&
        Array.isArray(channel.supportedDocumentTypes) &&
        channel.supportedDocumentTypes.includes(FiscalDocumentType.SALES_INVOICE)
      ) {
        return {
          authorityChannel: channel.code,
          adapterKey: typeof channel.adapterKey === "string" ? channel.adapterKey : null,
        }
      }
    }
  } catch {
    return null
  }
  return null
}

async function createDeliveryFiscalInvoice(
  tx: Prisma.TransactionClient,
  input: {
    order: GovernedDeliveryOrder
    billingOutcomeId: string
    invoiceNumber: string
    actorId: string
    issueDate: Date
    useRetainedLineAmounts?: boolean
  },
) {
  const countryCode = normalizeCountryCode(input.order.organization.countryCode)
  if (!countryCode) return null
  const authority = salesInvoiceAuthority(countryCode, input.issueDate)
  if (!authority) return null
  if (input.order.shippingCost.gt(0)) throw new BusinessRuleError("Finance must review the fiscal treatment of this charged shipment.", "REVIEW_REQUIRED")
  return createFiscalDocumentFromPostedSource(
    {
      organizationId: input.order.organizationId,
      createdById: input.actorId,
      documentType: FiscalDocumentType.SALES_INVOICE,
      sourceType: AccountingSourceType.DELIVERY_INVOICE,
      sourceId: input.billingOutcomeId,
      sourceNumber: input.invoiceNumber,
      sourceDate: input.issueDate,
      issueDate: input.issueDate,
      countryCode,
      currency: input.order.organization.currency || "XAF",
      fiscalPeriodKey: "ANNUAL",
      sequenceScopeKey: `DELIVERY:${input.order.locationId}`,
      idempotencyKey: `delivery-invoice:${input.billingOutcomeId}:fiscal-document`,
      subtotal: money(input.order.subtotal).toFixed(2),
      taxAmount: money(input.order.taxAmount).toFixed(2),
      discountAmount: money(input.order.discount).toFixed(2),
      totalAmount: money(input.order.total).toFixed(2),
      lines: input.order.lines.map((line, index) => ({
        lineNumber: index + 1,
        sourceLineId: line.id,
        itemId: line.itemId,
        description: line.item.nameEn || line.item.nameFr || line.item.sku,
        quantity: decimal3(line.deliveredQuantity).toFixed(3),
        unitPrice: money(line.unitPrice).toFixed(2),
        discountAmount: money(line.discount).toFixed(2),
        taxRateBps: new Prisma.Decimal(line.taxRate).mul(100).toDecimalPlaces(0).toNumber(),
        taxCode: new Prisma.Decimal(line.taxRate).gt(0) ? "VAT" : null,
        taxAmount: money(line.taxAmount).toFixed(2),
        lineSubtotal: (input.useRetainedLineAmounts ? line.lineTotal.minus(line.taxAmount) : money(new Prisma.Decimal(line.unitPrice).mul(line.deliveredQuantity).minus(line.discount))).toFixed(2),
        lineTotal: money(line.lineTotal).toFixed(2),
        linePayload: { salesOrderLineId: line.id, deliveredQuantity: decimal3(line.deliveredQuantity).toFixed(3) },
      })),
      enqueueCertification: true,
      authorityChannel: authority.authorityChannel,
      adapterKey: authority.adapterKey,
      adapterEnvironment: ComplianceAdapterEnvironment.SANDBOX,
      metadata: {
        source: "DELIVERY_BILLING_OUTCOME",
        salesOrderId: input.order.id,
        statutoryEffect: "SANDBOX_ONLY_NO_PRODUCTION_CERTIFICATION",
      },
    },
    tx,
  )
}

/** Posts one native invoice and retains its receivable, original journal, fiscal record and customer debit atomically. */
export async function postDeliveryInvoiceEvidenceInTx(
  tx: Prisma.TransactionClient,
  input: { order: GovernedDeliveryOrder; billingOutcomeId: string; invoiceNumber: string; actorId: string;
    issuedAt: Date; commandId: string; eventId: string; wholeOrder: boolean; freight?: { net: Prisma.Decimal; tax: Prisma.Decimal } },
) {
  const { order, billingOutcomeId, invoiceNumber, actorId, issuedAt, commandId, eventId, wholeOrder } = input
  const accounting = await postDeliveryInvoiceAccounting(
    {
      organizationId: order.organizationId,
      salesOrderId: order.id,
      sourceId: billingOutcomeId,
      sourceNumber: invoiceNumber,
      actorId,
      postingDate: issuedAt,
      grossAmount: order.total,
      netAmount: new Prisma.Decimal(order.total).minus(order.taxAmount).minus(input.freight?.net ?? 0).toDecimalPlaces(2),
      taxAmount: order.taxAmount.minus(input.freight?.tax ?? 0),
      ...(input.freight ? { freight: input.freight } : {}),
      idempotencyKey: `delivery-invoice-accounting:${commandId}`,
    },
    tx,
  )
  const receivable = await ensurePostedCustomerReceivableDocumentInTx(tx, {
    organizationId: order.organizationId,
    customerId: order.customerId,
    salesOrderId: order.id,
    actorId,
    issuedAt,
    initialUnpaidAmount: order.total,
    deliveryBillingOutcomeId: billingOutcomeId,
    sourceEventId: eventId,
    metadata: { source: "DELIVERY_BILLING_OUTCOME", billingOutcomeId },
  })
  const ledgerEntry = await createCustomerLedgerEntry(tx, {
    customerId: order.customerId,
    organizationId: order.organizationId,
    type: LedgerEntryType.SALE,
    debit: order.total,
    // The original credit decision remains binding after the goods have shipped.
    enforceCreditLimit: false,
    description: `Delivery invoice ${invoiceNumber}`,
    referenceType: CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
    referenceId: receivable.document.id,
    entryDate: issuedAt,
  })
  if (wholeOrder) await persistDeliveryCreditInTx(tx,order,"CONVERTED",eventId)
  const fiscalDocument = await createDeliveryFiscalInvoice(tx, {
    order,
    billingOutcomeId,
    invoiceNumber,
    actorId,
    issueDate: issuedAt,
    useRetainedLineAmounts: !wholeOrder,
  })
  await tx.deliveryBillingOutcome.update({
    where: { id: billingOutcomeId },
    data: {
      customerReceivableDocumentId: receivable.document.id,
      customerLedgerEntryId: ledgerEntry.id,
      ledgerPostingBatchId: accounting.postingBatch.id,
      journalEntryId: accounting.journalEntry.id,
      fiscalDocumentId: fiscalDocument?.id ?? null,
    },
  })
  await retainDeliveryInvoiceOriginInTx(tx, { organizationId: order.organizationId, billingOutcomeId })
  return { receivableDocumentId: receivable.document.id, customerLedgerEntryId: ledgerEntry.id,
    postingBatchId: accounting.postingBatch.id, journalEntryId: accounting.journalEntry.id, fiscalDocumentId: fiscalDocument?.id ?? null }
}

export async function createDeliveryBillingOutcome(input: CreateDeliveryBillingOutcomeInput) {
  return db.$transaction(async (tx) => {
    const issuedAt = input.issuedAt ?? new Date()
    await lockAuthorizedOrder(tx,input,input.salesOrderId,"accounting.journal.post")
    const payload = commandPayload("CREATE_DELIVERY_BILLING_OUTCOME", {
      commandId: input.commandId,
      salesOrderId: input.salesOrderId,
      expectedVersion: input.expectedVersion,
      issuedAt: input.issuedAt?.toISOString() ?? null,
    })
    const replayedSourceId = await replayedCommandSource(tx, input.organizationId, input.commandId, payload,input.actorId)
    if (replayedSourceId) {
      return { order: await loadDeliveryOrderInTx(tx, input.organizationId, replayedSourceId.sourceId), replayed: true, creditHold:replayedSourceId.creditHold }
    }
    const order = await loadDeliveryOrderInTx(tx, input.organizationId, input.salesOrderId)
    assertVersion(order, input.expectedVersion)
    await requireShipmentProofPathInTx(tx, order)
    await requireWholeDeliveryModeInTx(tx,order)
    if (order.status !== SalesOrderStatus.DELIVERED) {
      throw new BusinessRuleError("Billing requires a delivered order")
    }
    if (order.deliveryBillingOutcomes.length) throw new ConflictError("Delivery order is already billed")
    if (!money(order.shippingCost).eq(0)) {
      throw new BusinessRuleError("Delivery shipping-charge billing is not supported by this slice")
    }
    for (const line of order.lines) {
      if (!new Prisma.Decimal(line.deliveredQuantity).eq(line.quantity) || !new Prisma.Decimal(line.billedQuantity).eq(0)) {
        throw new ConflictError("Only fully delivered, unbilled quantities are eligible for billing")
      }
    }
    await requireIssuedCreditInTx(tx,order)
    const invoiceNumber = deterministicNumber("INV", input.organizationId, input.commandId)
    const trackedPicks = await readDeliveryPicks(tx, order)
    const documentHash = hashBusinessPayload({
      salesOrderId: order.id,
      invoiceNumber,
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
      ...(trackedPicks.length ? { picks: trackedPicks.map(p => ({ id: p.id, lineId: p.salesOrderLineId, movementId: p.issueMovementId, value: p.issuedValue?.toFixed(2) })) } : {}),
      lines: order.lines.map((line) => ({
        salesOrderLineId: line.id,
        deliveredQuantity: line.deliveredQuantity.toFixed(3),
        unitPrice: line.unitPrice.toFixed(2),
        taxAmount: line.taxAmount.toFixed(2),
        lineTotal: line.lineTotal.toFixed(2),
      })),
      total: order.total.toFixed(2),
    })
    const event = await recordCommandEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      locationId: order.locationId,
      salesOrderId: order.id,
      commandId: input.commandId,
      eventType: "delivery.order.billed",
      payload,
      outboxEventName: "delivery.order.billed",
    })
    const billing = await tx.deliveryBillingOutcome.create({
      data: {
        organizationId: input.organizationId,
        salesOrderId: order.id,
        invoiceNumber,
        currency: order.organization.currency || "XAF",
        subtotal: order.subtotal,
        taxAmount: order.taxAmount,
        discountAmount: order.discount,
        totalAmount: order.total,
        documentHash,
        commandEventId: event.event.id,
        postedAt: issuedAt,
        postedById: input.actorId,
        lines: {
          create: order.lines.map((line) => ({
            organizationId: input.organizationId,
            salesOrderLineId: line.id,
            itemId: line.itemId,
            deliveredQuantity: line.deliveredQuantity,
            billedQuantity: line.deliveredQuantity,
            unitPrice: line.unitPrice,
            discountAmount: line.discount,
            taxRate: line.taxRate,
            taxAmount: line.taxAmount,
            lineTotal: line.lineTotal,
          })),
        },
      },
    })
    await linkTradePicksToInvoice(tx, order, billing.id, trackedPicks)
    const financial = await postDeliveryInvoiceEvidenceInTx(tx, {
      order, billingOutcomeId: billing.id, invoiceNumber, actorId: input.actorId, issuedAt,
      commandId: input.commandId, eventId: event.event.id, wholeOrder: true,
    })
    for (const line of order.lines) {
      await tx.salesOrderLine.update({ where: { id: line.id }, data: { billedQuantity: line.deliveredQuantity } })
    }
    const transition = await tx.salesOrder.updateMany({
      where: {
        id: order.id,
        organizationId: input.organizationId,
        status: SalesOrderStatus.DELIVERED,
        version: input.expectedVersion,
      },
      data: { status: SalesOrderStatus.COMPLETED, version: { increment: 1 }, paymentStatus: PaymentStatus.PENDING },
    })
    if (transition.count !== 1) throw new ConflictError("Delivery order changed during billing")
    await auditDeliveryCommand(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      salesOrderId: order.id,
      action: "DELIVERY_BILLING_OUTCOME_POSTED",
      eventId: event.event.id,
      after: {
        billingOutcomeId: billing.id,
        invoiceNumber,
        documentHash,
        ...financial,
      },
    })
    await markBusinessEventAppliedInTx(tx, input.organizationId, event.event.id)
    return { order: await loadDeliveryOrderInTx(tx, input.organizationId, order.id), replayed: false, creditHold:null }
  })
}

export async function cancelDeliveryOrder(input: CancelDeliveryOrderInput) {
  const reason = input.reason?.trim()
  if (!reason || reason.length < 3 || reason.length > 500) {
    throw new BusinessRuleError("Enter a cancellation reason between 3 and 500 characters.")
  }
  return db.$transaction(async (tx) => {
    await lockAuthorizedOrder(tx, input, input.salesOrderId, "sales.orders.update")
    const payload = commandPayload("CANCEL_DELIVERY_ORDER", {
      commandId: input.commandId,
      salesOrderId: input.salesOrderId,
      expectedVersion: input.expectedVersion,
      reason,
    })
    const replay = await replayedCommandSource(tx, input.organizationId, input.commandId, payload, input.actorId)
    if (replay)
      return {
        order: await loadDeliveryOrderInTx(tx, input.organizationId, replay.sourceId),
        replayed: true,
        creditHold: null,
      }
    const order = await loadDeliveryOrderInTx(tx, input.organizationId, input.salesOrderId)
    assertVersion(order, input.expectedVersion)
    if (
      (order.status !== "DRAFT" && order.status !== "CONFIRMED") ||
      order.deliveryGoodsIssues.length ||
      order.deliveryBillingOutcomes.length
    )
      throw new BusinessRuleError(
        "Issued or billed goods cannot be cancelled. The outstanding exposure must remain until billing or a governed return.",
      )
    await lockCustomerCreditInTx(tx, input.organizationId, order.customerId)
    const exposure = await getDeliveryCreditSnapshotInTx(tx, input.organizationId, order.id)
    const reservation = order.deliveryReservations.find((r) => r.status === "ACTIVE")
    if (
      order.status === "CONFIRMED" &&
      (!reservation || exposure?.state !== "RESERVED" || reservation.lines.length !== order.lines.length)
    )
      throw new ConflictError("The order's credit and stock reservations do not reconcile.")
    if (order.status === "DRAFT" && (reservation || (exposure && exposure.state !== "HELD")))
      throw new ConflictError("The draft's reservation history requires review.")
    const event = await recordCommandEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      locationId: order.locationId,
      salesOrderId: order.id,
      commandId: input.commandId,
      eventType: "delivery.order.cancelled",
      outboxEventName: "delivery.order.cancelled",
      payload,
    })
    if (reservation) {
      const lines = order.lines.map((l) => {
        const r = reservation.lines.find(
          (r) =>
            r.salesOrderLineId === l.id &&
            r.itemId === l.itemId &&
            r.organizationId === order.organizationId &&
            r.locationId === order.locationId,
        )
        if (!r || !r.quantity.eq(l.reservedQuantity) || !r.consumedQuantity.isZero() || !l.deliveredQuantity.isZero())
          throw new ConflictError("Only the original unconsumed order reservation may be released.")
        return {
          salesOrderLineId: l.id,
          itemId: l.itemId,
          quantity: r.quantity,
          unitCost:
            l.item.inventoryLevels.find((x) => x.locationId === order.locationId)?.averageCost ?? l.item.costPrice,
        }
      })
      await releaseTradePicks(tx, order)
      await releaseDeliveryOrderReservation(
        {
          organizationId: order.organizationId,
          salesOrderId: order.id,
          orderNumber: order.orderNumber,
          locationId: order.locationId,
          actorId: input.actorId,
          idempotencyKey: "delivery-release:" + input.commandId,
          lines,
        },
        tx,
      )
      await tx.salesOrderLine.updateMany({ where: { salesOrderId: order.id }, data: { reservedQuantity: 0 } })
      await tx.deliveryReservation.update({
        where: { id: reservation.id },
        data: { status: "RELEASED", releasedAt: new Date(), version: { increment: 1 } },
      })
    }
    if (exposure) await persistDeliveryCreditInTx(tx, order, "RELEASED", event.event.id)
    await tx.salesOrder.update({ where: { id: order.id }, data: { status: "CANCELLED", version: { increment: 1 } } })
    await auditDeliveryCommand(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      salesOrderId: order.id,
      action: "DELIVERY_ORDER_CANCELLED",
      eventId: event.event.id,
      after: {
        reason,
        stockReservationId: reservation?.id ?? null,
        releasedCredit: exposure?.state === "RESERVED" ? exposure.amount : "0.00",
      },
    })
    await markBusinessEventAppliedInTx(tx, input.organizationId, event.event.id)
    return { order: await loadDeliveryOrderInTx(tx, input.organizationId, order.id), replayed: false, creditHold: null }
  })
}

export async function getDeliveryOrder(organizationId: string, salesOrderId: string) {
  return loadDeliveryOrderInTx(db as unknown as Prisma.TransactionClient, organizationId, salesOrderId)
}
