"use server"

import { z } from "zod"
import { protect } from "@/services/_shared/protect"
import {
  dispatchDeliveryShipmentSchema, recordDeliveryProofSchema, receiveRefusedDeliverySchema, cancelDeliveryBackorderSchema,
} from "@/services/order-to-cash/delivery-shipment.schemas"
import {
  dispatchDeliveryShipment, recordDeliveryProof, receiveRefusedDelivery, cancelDeliveryBackorder,
} from "@/services/order-to-cash/delivery-shipment.service"
import { billAcceptedDeliveryProof } from "@/services/order-to-cash/delivery-shipment-billing.service"
import type { DeliveryActor } from "@/services/order-to-cash/delivery-authority"
import { deliveryActor, revalidateDeliveryTags } from "./delivery-action-support"

function shipmentAction<T, R extends { locationId?: string }>(
  name: string, permission: string, schema: z.ZodType<T>, perform: (command: T & DeliveryActor) => Promise<R>,
) {
  return protect({
    permission, tenantGuard: "handler-derived", auditResource: name, auditAllowed: true,
    module: { moduleSlug: "sales", surfaceType: "action", accessIntent: "write", mode: "enforce", audit: true,
      surface: "actions/order-to-cash/delivery-shipment.actions.ts:" + name },
  }, async (input: unknown, ctx) => {
    const command = schema.parse(input)
    const result = await perform({ ...command, ...await deliveryActor(ctx) })
    revalidateDeliveryTags(result.locationId)
    return result
  })
}

export const dispatchDeliveryShipmentAction = shipmentAction(
  "dispatchDeliveryShipmentAction", "inventory.levels.adjust", dispatchDeliveryShipmentSchema, dispatchDeliveryShipment,
)
export const recordDeliveryProofAction = shipmentAction(
  "recordDeliveryProofAction", "sales.orders.update", recordDeliveryProofSchema, recordDeliveryProof,
)
export const receiveRefusedDeliveryAction = shipmentAction(
  "receiveRefusedDeliveryAction", "inventory.adjust.approve", receiveRefusedDeliverySchema, receiveRefusedDelivery,
)
export const cancelDeliveryBackorderAction = shipmentAction(
  "cancelDeliveryBackorderAction", "sales.orders.cancel", cancelDeliveryBackorderSchema, cancelDeliveryBackorder,
)

const id = z.string().trim().min(1).max(191)
const proofBilling = z.object({ commandId: id, salesOrderId: id, proofId: id, expectedVersion: z.number().int().nonnegative() }).strict()
export const billAcceptedDeliveryProofAction = protect({
  permission: "accounting.journal.post", tenantGuard: "handler-derived", auditResource: "DeliveryProofBilling", auditAllowed: true,
  freshAuth: { maxAgeSeconds: 300 },
  module: { moduleSlug: "sales", surfaceType: "action", accessIntent: "write", mode: "enforce", audit: true,
    surface: "actions/order-to-cash/delivery-shipment.actions.ts:billAcceptedDeliveryProofAction" },
}, async (input: unknown, ctx) => {
  const result = await billAcceptedDeliveryProof({ ...proofBilling.parse(input), ...await deliveryActor(ctx) })
  revalidateDeliveryTags()
  return result
})
