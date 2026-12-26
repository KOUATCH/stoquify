import { z } from "zod"
import type { DeliveryActor } from "./delivery-authority"
import { transferSelectionLine } from "@/services/inventory/transfer-tracking-selection"

const idSchema = z.string().trim().min(1).max(191)
export const deliveryExternalReference = z.string().trim().min(1).max(100).refine(value =>
  ![...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127),
  "Enter a reference without control characters.")
const quantitySchema = z
  .union([z.string(), z.number()])
  .transform((value) => String(value).trim())
  .refine((value) => /^\d+(?:\.\d{1,3})?$/.test(value), {
    message: "Quantity must be positive with at most three decimal places",
  })
  .refine((value) => Number(value) > 0, { message: "Quantity must be greater than zero" })

export const createDeliveryOrderSchema = z
  .object({
    commandId: idSchema,
    customerId: idSchema,
    locationId: idSchema,
    dueDate: z.coerce.date().optional().nullable(),
    deliveryAddress: z.record(z.unknown()).optional().nullable(),
    notes: z.string().trim().max(2000).optional().nullable(),
    externalReference: deliveryExternalReference.optional(),
    lines: z
      .array(
        z
          .object({
            itemId: idSchema,
            quantity: quantitySchema,
          })
          .strict(),
      )
      .min(1),
  })
  .strict()

const transitionSchema = z
  .object({
    commandId: idSchema,
    salesOrderId: idSchema,
    expectedVersion: z.coerce.number().int().nonnegative(),
  })
  .strict()

const picks = z.array(transferSelectionLine).min(1).max(500).optional()
export const confirmDeliveryOrderSchema = transitionSchema.extend({ picks, approvedChargePlanId: idSchema.optional() })
export const cancelDeliveryOrderSchema = transitionSchema.extend({ reason: z.string().trim().min(3).max(500) })
export type CancelDeliveryOrderInput = z.infer<typeof cancelDeliveryOrderSchema> & DeliveryActor
export const postDeliveryGoodsIssueSchema = transitionSchema.extend({
  occurredAt: z.coerce.date().optional(),
  picks,
})
export const createDeliveryBillingOutcomeSchema = transitionSchema.extend({
  issuedAt: z.coerce.date().optional(),
})

export type CreateDeliveryOrderInput = z.infer<typeof createDeliveryOrderSchema> & DeliveryActor
export type ConfirmDeliveryOrderInput = z.infer<typeof confirmDeliveryOrderSchema> & DeliveryActor
export type PostDeliveryGoodsIssueInput = z.infer<typeof postDeliveryGoodsIssueSchema> & DeliveryActor
export type CreateDeliveryBillingOutcomeInput = z.infer<
  typeof createDeliveryBillingOutcomeSchema
> & DeliveryActor
