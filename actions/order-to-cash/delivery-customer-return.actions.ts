"use server"

import { protect } from "@/services/_shared/protect"
import {
  prepareDeliveryChargePlan, prepareDeliveryChargePlanSchema,
  approveDeliveryChargePlan, approveDeliveryChargePlanSchema,
} from "@/services/order-to-cash/delivery-charge-plan.service"
import {
  receiveBilledDeliveryReturn, receiveBilledDeliveryReturnSchema,
  approveBilledDeliveryReturnCredit, approveBilledDeliveryReturnCreditSchema,
} from "@/services/order-to-cash/delivery-customer-return.service"
import { deliveryActor, revalidateDeliveryTags } from "./delivery-action-support"

function policy(surface: string, permission: string, financeApproval = false): Parameters<typeof protect>[0] {
  return {
    permission, tenantGuard: "handler-derived", auditResource: surface, auditAllowed: true,
    ...(financeApproval ? { freshAuth: { maxAgeSeconds: 300 } } : {}),
    module: { moduleSlug: "sales", surfaceType: "action", accessIntent: "write",
      mode: "enforce", audit: true, surface: "actions/order-to-cash/delivery-customer-return.actions.ts:" + surface },
  }
}

export const prepareDeliveryChargePlanAction = protect(policy("prepareDeliveryChargePlanAction", "sales.orders.update"),
  async (input: unknown, ctx) => {
    const result = await prepareDeliveryChargePlan(await deliveryActor(ctx), prepareDeliveryChargePlanSchema.parse(input))
    revalidateDeliveryTags()
    return result
  })

export const approveDeliveryChargePlanAction = protect(policy("approveDeliveryChargePlanAction", "accounting.journal.post", true),
  async (input: unknown, ctx) => {
    const result = await approveDeliveryChargePlan(await deliveryActor(ctx), approveDeliveryChargePlanSchema.parse(input))
    revalidateDeliveryTags()
    return result
  })

export const receiveBilledDeliveryReturnAction = protect(policy("receiveBilledDeliveryReturnAction", "inventory.levels.adjust"),
  async (input: unknown, ctx) => {
    const data = receiveBilledDeliveryReturnSchema.parse(input)
    const result = await receiveBilledDeliveryReturn(await deliveryActor(ctx), data)
    revalidateDeliveryTags(data.locationId)
    return result
  })

export const approveBilledDeliveryReturnCreditAction = protect(policy("approveBilledDeliveryReturnCreditAction", "accounting.journal.post", true),
  async (input: unknown, ctx) => {
    const data = approveBilledDeliveryReturnCreditSchema.parse(input)
    const result = await approveBilledDeliveryReturnCredit(await deliveryActor(ctx), data)
    revalidateDeliveryTags(data.locationId)
    return result
  })
