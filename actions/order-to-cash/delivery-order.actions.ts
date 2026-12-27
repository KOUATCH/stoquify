"use server"

import { deliveryActor, revalidateDeliveryTags } from "./delivery-action-support"

import type { DeliveryCreditHold } from "@/services/order-to-cash/delivery-credit.service"
import { protect } from "@/services/_shared/protect"
import {
  cancelDeliveryOrder,
  confirmDeliveryOrder,
  createDeliveryBillingOutcome,
  createDeliveryOrder,
  postDeliveryGoodsIssue,
} from "@/services/order-to-cash/delivery-order.service"
import {
  cancelDeliveryOrderSchema,
  confirmDeliveryOrderSchema,
  createDeliveryBillingOutcomeSchema,
  createDeliveryOrderSchema,
  postDeliveryGoodsIssueSchema,
} from "@/services/order-to-cash/delivery-order.schemas"

const DELIVERY_ACTION_MODULE = {
  moduleSlug: "sales" as const,
  surfaceType: "action" as const,
  accessIntent: "write" as const,
  mode: "enforce" as const,
  audit: true,
}

function deliveryAcknowledgement(result: {
  order: { id: string; orderNumber: string; locationId: string; version: number; status: string }
  replayed: boolean
  creditHold?: DeliveryCreditHold | null
  mayViewCreditDetails?: boolean
}) {
  const { id, orderNumber, locationId, version, status } = result.order,
    hold = result.creditHold
  const showFinancials = result.mayViewCreditDetails === true
  return {
    order: { id, orderNumber, locationId, version, status },
    replayed: result.replayed,
    creditHold: hold
      ? {
          reason: hold.reason,
          amount: hold.amount,
          currency: hold.currency,
          ...(showFinancials
            ? { creditLimit: hold.creditLimit, currentBalance: hold.currentBalance, otherExposure: hold.otherExposure }
            : {}),
        }
      : null,
  }
}

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {}
}

export const createDeliveryOrderAction = protect(
  {
    permission: "sales.orders.create",
    auditResource: "DeliveryOrder",
    auditAllowed: true,
    tenantGuard: "handler-derived",
    module: {
      ...DELIVERY_ACTION_MODULE,
      surface: "actions/order-to-cash/delivery-order.actions.ts:createDeliveryOrderAction",
    },
  },
  async (input: unknown, ctx) => {
    const raw = record(input)
    const parsed = createDeliveryOrderSchema.parse({
      commandId: raw.commandId,
      customerId: raw.customerId,
      locationId: raw.locationId,
      dueDate: raw.dueDate,
      deliveryAddress: raw.deliveryAddress,
      notes: raw.notes,
      externalReference: raw.externalReference,
      lines: raw.lines,
    })
    const result = await createDeliveryOrder({
      ...parsed,
      ...await deliveryActor(ctx),
    })
    revalidateDeliveryTags(parsed.locationId)
    return deliveryAcknowledgement(result)
  },
)

export const confirmDeliveryOrderAction = protect(
  {
    permission: "sales.orders.update",
    auditResource: "DeliveryOrderConfirmation",
    auditAllowed: true,
    tenantGuard: "handler-derived",
    module: {
      ...DELIVERY_ACTION_MODULE,
      surface: "actions/order-to-cash/delivery-order.actions.ts:confirmDeliveryOrderAction",
    },
  },
  async (input: unknown, ctx) => {
    const raw = record(input)
    const parsed = confirmDeliveryOrderSchema.parse({
      approvedChargePlanId: raw.approvedChargePlanId,
      commandId: raw.commandId,
      salesOrderId: raw.salesOrderId,
      expectedVersion: raw.expectedVersion,
      picks: raw.picks,
    })
    const result = await confirmDeliveryOrder({
      ...parsed,
      ...await deliveryActor(ctx),
    })
    revalidateDeliveryTags(result.order.locationId)
    return deliveryAcknowledgement(result)
  },
)

export const postDeliveryGoodsIssueAction = protect(
  {
    permission: "inventory.levels.adjust",
    auditResource: "DeliveryGoodsIssue",
    auditAllowed: true,
    tenantGuard: "handler-derived",
    module: {
      ...DELIVERY_ACTION_MODULE,
      surface: "actions/order-to-cash/delivery-order.actions.ts:postDeliveryGoodsIssueAction",
    },
  },
  async (input: unknown, ctx) => {
    const raw = record(input)
    const parsed = postDeliveryGoodsIssueSchema.parse({
      commandId: raw.commandId,
      salesOrderId: raw.salesOrderId,
      expectedVersion: raw.expectedVersion,
      occurredAt: raw.occurredAt,
      picks: raw.picks,
    })
    const result = await postDeliveryGoodsIssue({
      ...parsed,
      ...await deliveryActor(ctx),
    })
    revalidateDeliveryTags(result.order.locationId)
    return deliveryAcknowledgement(result)
  },
)

export const createDeliveryBillingOutcomeAction = protect(
  {
    permission: "accounting.journal.post",
    auditResource: "DeliveryBillingOutcome",
    auditAllowed: true,
    freshAuth: { maxAgeSeconds: 300 },
    tenantGuard: "handler-derived",
    module: {
      ...DELIVERY_ACTION_MODULE,
      surface: "actions/order-to-cash/delivery-order.actions.ts:createDeliveryBillingOutcomeAction",
    },
  },
  async (input: unknown, ctx) => {
    const raw = record(input)
    const parsed = createDeliveryBillingOutcomeSchema.parse({
      commandId: raw.commandId,
      salesOrderId: raw.salesOrderId,
      expectedVersion: raw.expectedVersion,
      issuedAt: raw.issuedAt,
    })
    const result = await createDeliveryBillingOutcome({
      ...parsed,
      ...await deliveryActor(ctx),
    })
    revalidateDeliveryTags(result.order.locationId)
    return deliveryAcknowledgement(result)
  },
)

export const cancelDeliveryOrderAction = protect(
  {
    permission: "sales.orders.update",
    auditResource: "DeliveryOrderCancellation",
    auditAllowed: true,
    tenantGuard: "handler-derived",
    module: {
      ...DELIVERY_ACTION_MODULE,
      surface: "actions/order-to-cash/delivery-order.actions.ts:cancelDeliveryOrderAction",
    },
  },
  async (input: unknown, ctx) => {
    const raw = record(input)
    const parsed = cancelDeliveryOrderSchema.parse({
      commandId: raw.commandId,
      salesOrderId: raw.salesOrderId,
      expectedVersion: raw.expectedVersion,
      reason: raw.reason,
    })
    const result = await cancelDeliveryOrder({ ...parsed, ...(await deliveryActor(ctx)) })
    revalidateDeliveryTags(result.order.locationId)
    return deliveryAcknowledgement(result)
  },
)
