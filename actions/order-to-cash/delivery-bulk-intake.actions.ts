"use server"

import { protect } from "@/services/_shared/protect"
import { deliveryBulkDraftInput } from "@/services/order-to-cash/delivery-bulk-intake.contracts"
import { createReviewedDeliveryBulkDraft, previewDeliveryBulkIntake, recoverReviewedDeliveryBulkDraft } from "@/services/order-to-cash/delivery-bulk-intake.service"
import { deliveryActor, revalidateDeliveryTags } from "./delivery-action-support"

export const previewDeliveryBulkIntakeAction = protect({
  permission: "sales.orders.create",
  auditResource: "DeliveryBulkIntakePreview",
  auditAllowed: false,
  tenantGuard: "handler-derived",
  module: { moduleSlug: "sales", surfaceType: "action", surface: "sales.delivery-bulk.preview", accessIntent: "read", mode: "enforce", audit: false },
}, async (input: unknown, context) => previewDeliveryBulkIntake(input, await deliveryActor(context)))

export const createReviewedDeliveryBulkDraftAction = protect({
  permission: "sales.orders.create",
  auditResource: "DeliveryOrder",
  auditAllowed: true,
  tenantGuard: "handler-derived",
  module: { moduleSlug: "sales", surfaceType: "action", surface: "sales.delivery-bulk.draft", accessIntent: "write", mode: "enforce" },
}, async (input: unknown, context) => {
  const parsed = deliveryBulkDraftInput.parse(input)
  const result = await createReviewedDeliveryBulkDraft(parsed, await deliveryActor(context))
  revalidateDeliveryTags(parsed.locationId)
  return result
})

export const recoverReviewedDeliveryBulkDraftAction = protect({
  permission: "sales.orders.create",
  auditResource: "DeliveryBulkIntakeReceipt",
  auditAllowed: false,
  tenantGuard: "handler-derived",
  module: { moduleSlug: "sales", surfaceType: "action", surface: "sales.delivery-bulk.recover", accessIntent: "read", mode: "enforce", audit: false },
}, async (input: unknown, context) => recoverReviewedDeliveryBulkDraft(input, await deliveryActor(context)))
