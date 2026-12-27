"use server"

import { z } from "zod"
import { protect } from "@/services/_shared/protect"
import { convertTradeQuoteInTx } from "@/services/order-to-cash/delivery-order.service"
import { withQuoteTransaction } from "@/services/order-to-cash/trade-quote-workbench.service"
import { deliveryActor, revalidateDeliveryTags } from "./delivery-action-support"

const target = z.object({
  quoteId: z.string().regex(/^[\w.-]{1,128}$/),
  locationId: z.string().min(1).max(128),
  version: z.number().int().positive(),
}).strict()

export const convertTradeQuoteAction = protect(
  {
    permission: "sales.orders.create", auditAllowed: true, tenantGuard: "handler-derived", auditResource: "TradeQuote",
    module: { moduleSlug: "sales", surfaceType: "action", mode: "enforce", audit: true, accessIntent: "write",
      surface: "actions/order-to-cash/trade-quote-conversion.actions.ts:convertTradeQuoteAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = target.parse(input)
    const actor = await deliveryActor(ctx)
    const result = await withQuoteTransaction(tx => convertTradeQuoteInTx(tx, { ...actor, ...prepared }))
    revalidateDeliveryTags(prepared.locationId)
    return result
  },
)
