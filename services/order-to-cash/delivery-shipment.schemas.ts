import { z } from "zod"
import type { DeliveryActor } from "./delivery-authority"
import { transferSelectionLine } from "@/services/inventory/transfer-tracking-selection"

const id = z.string().trim().min(1).max(191)
const quantity = z
  .string()
  .trim()
  .regex(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/)
const positive = quantity.refine((value) => Number(value) > 0, "Quantity must be positive")
const reference = z.string().trim().min(3).max(160)
const command = z
  .object({ salesOrderId: id, expectedVersion: z.number().int().nonnegative(), commandId: id })
  .strict()

export const dispatchDeliveryShipmentSchema = command.extend({
  lines: z
    .array(
      z
        .object({
          salesOrderLineId: id,
          quantity: positive,
          picks: z
            .array(z.object({ pickId: id, quantity: positive }).strict())
            .min(1)
            .max(500)
            .optional(),
          replacementForLineId: id.optional(),
          replacementAllocations: transferSelectionLine.shape.allocations,
        })
        .strict(),
    )
    .min(1)
    .max(500),
})
export const recordDeliveryProofSchema = command.extend({
  shipmentId: id,
  recipientName: reference,
  proofReference: reference,
  lines: z
    .array(
      z
        .object({
          shipmentLineId: id,
          acceptedQuantity: quantity,
          refusedQuantity: quantity,
          refusalReason: reference.optional(),
        })
        .strict(),
    )
    .min(1)
    .max(500),
})
export const receiveRefusedDeliverySchema = command.extend({
  shipmentLineId: id,
  quantity: positive,
  inspectionReference: reference,
})
export const cancelDeliveryBackorderSchema = command.extend({
  reason: reference,
  lines: z
    .array(
      z
        .object({
          salesOrderLineId: id,
          quantity: positive,
          replacementForLineId: id.optional(),
          picks: z
            .array(z.object({ pickId: id, quantity: positive }).strict())
            .min(1)
            .max(500)
            .optional(),
        })
        .strict(),
    )
    .min(1)
    .max(500),
})

export type DispatchDeliveryShipment = z.infer<typeof dispatchDeliveryShipmentSchema> & DeliveryActor
export type RecordDeliveryProof = z.infer<typeof recordDeliveryProofSchema> & DeliveryActor
export type ReceiveRefusedDelivery = z.infer<typeof receiveRefusedDeliverySchema> & DeliveryActor
export type CancelDeliveryBackorder = z.infer<typeof cancelDeliveryBackorderSchema> & DeliveryActor

export type DeliveryShipmentReadRow = {
  id: string
  shipmentId: string
  salesOrderLineId: string
  itemId: string
  inventoryTransactionId: string
  trackedPickId: string | null
  serialNumber: string | null
  batchNumber: string | null
  expiryDate: string | null
  quantity: string
  cost: string | null
  proofId: string | null
  accepted: string
  refused: string
  returned: string
  replacementDue: string
  returnDue: string
  returnDueValue: { amount: string; currency: string } | null
  refusalReason: string | null
  recipientName: string | null
  proofReference: string | null
  dispatchedAt: string
  proofAt: string | null
  replacementForLineId: string | null
  billingOutcomeId: string | null
  canInspect: boolean
}
export type DeliveryShipmentBalance = {
  salesOrderLineId: string
  ordered: string
  unshipped: string
  awaitingProof: string
  accepted: string
  billed: string
  replacementDue: string
  returnDue: string
  cancelledUnshipped: string
  cancelledReplacement: string
}
export type DeliveryShipmentWorkbench = {
  enabled: boolean
  isSplit: boolean
  version: number
  salesOrderId: string
  locationId: string
  lines: DeliveryShipmentBalance[]
  shipments: DeliveryShipmentReadRow[]
  reservedPicks: {
    id: string
    salesOrderLineId: string
    quantity: string
    serialNumber: string | null
    batchNumber: string | null
    expiryDate: string | null
  }[]
  permissions: { dispatch: boolean; recordProof: boolean; inspect: boolean; cancel: boolean }
}
