"use server"

import { z } from "zod"
import { protect } from "@/services/_shared/protect"
import { runQuotePublicationInTx } from "@/services/order-to-cash/trade-quote-publication.service"
import { withQuoteTransaction } from "@/services/order-to-cash/trade-quote-workbench.service"
import { deliveryActor } from "./delivery-action-support"

const target = z.object({
  locationId: z.string().min(1).max(128), quoteId: z.string().regex(/^[\w.-]{1,128}$/),
  version: z.number().int().positive(),
}).strict()
const operation = z.union([
  target.extend({ operation: z.enum(["ISSUE", "REVOKE", "PDF_EN", "PDF_FR"]) }),
  target.extend({ operation: z.literal("VERIFY"), confirmed: z.literal(true),
    evidence: z.string().regex(/^[A-Za-z0-9_-]{6,64}$/) }),
])

export const runQuotePublicationAction = protect(
  {
    auditAllowed: true, tenantGuard: "handler-derived", auditResource: "TradeQuote", permission: "sales.orders.update",
    module: { moduleSlug: "sales", surfaceType: "action", mode: "enforce", audit: true, accessIntent: "write",
      surface: "actions/order-to-cash/trade-quote-publication.actions.ts:runQuotePublicationAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = operation.parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => runQuotePublicationInTx(tx, { ...prepared, ...actor }))
  },
)
