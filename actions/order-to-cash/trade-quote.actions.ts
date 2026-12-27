"use server"

import { z } from "zod"
import { protect } from "@/services/_shared/protect"
import {
  approveWorkbenchQuoteInTx, getTradeQuoteWorkbenchInTx, loseTradeQuoteInTx, previewWorkbenchQuoteInTx,
  reviewWorkbenchQuoteInTx, saveWorkbenchQuoteInTx, withQuoteTransaction,
} from "@/services/order-to-cash/trade-quote-workbench.service"
import { deliveryActor } from "./delivery-action-support"

const id = z.string().min(1).max(128)
const command = id.regex(/^[\w.-]+$/)
const pricingHash = z.string().regex(/^[a-f0-9]{64}$/)
const target = z.object({ locationId: id, quoteId: command, version: z.number().int().positive() }).strict()
const draft = z.object({
  locationId: id, quoteId: command, commandId: command, expectedVersion: z.number().int().nonnegative(),
  customerId: id, currency: z.string().regex(/^[A-Z]{3}$/), reason: z.string().max(256).optional(),
  lines: z.array(z.object({
    itemId: id, quantity: z.string().max(13), unitPrice: z.string().max(15), tax: z.string().max(15),
  }).strict()).min(1).max(200),
}).strict()

const sales = {
  moduleSlug: "sales" as const, surfaceType: "action" as const, mode: "enforce" as const, audit: true,
}
const base = {
  auditAllowed: true, tenantGuard: "handler-derived" as const,
  auditResource: "TradeQuote", permission: "sales.orders.read",
}

export const getTradeQuoteWorkbenchAction = protect(
  {
    ...base,
    module: { ...sales, accessIntent: "read", surface: "actions/order-to-cash/trade-quote.actions.ts:getTradeQuoteWorkbenchAction" },
  },
  async (input: unknown, ctx) => {
    const site = z.object({ locationId: id.optional() }).strict().parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => getTradeQuoteWorkbenchInTx(tx, { ...site, ...actor }))
  },
)

// Create and update permissions depend on the requested revision. D02 checks
// them against current staff, grant, site and tenant in the transaction.
export const previewTradeQuoteAction = protect(
  {
    ...base,
    module: { ...sales, accessIntent: "write", surface: "actions/order-to-cash/trade-quote.actions.ts:previewTradeQuoteAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = draft.parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => previewWorkbenchQuoteInTx(tx, { ...prepared, ...actor }))
  },
)

export const saveTradeQuoteAction = protect(
  {
    ...base,
    module: { ...sales, accessIntent: "write", surface: "actions/order-to-cash/trade-quote.actions.ts:saveTradeQuoteAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = draft.extend({ pricingHash }).parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => saveWorkbenchQuoteInTx(tx, { ...prepared, ...actor }))
  },
)

export const reviewTradeQuoteAction = protect(
  {
    ...base, permission: "sales.orders.update",
    module: { ...sales, accessIntent: "read", surface: "actions/order-to-cash/trade-quote.actions.ts:reviewTradeQuoteAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = target.parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => reviewWorkbenchQuoteInTx(tx, { ...prepared, ...actor }))
  },
)

export const approveTradeQuoteAction = protect(
  {
    ...base, permission: "sales.orders.update",
    module: { ...sales, accessIntent: "write", surface: "actions/order-to-cash/trade-quote.actions.ts:approveTradeQuoteAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = target.extend({ commandId: command, pricingHash, expiresAt: z.string().datetime({ offset: true }) }).parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => approveWorkbenchQuoteInTx(tx, { ...prepared, ...actor, expiresAt: new Date(prepared.expiresAt) }))
  },
)

export const loseTradeQuoteAction = protect(
  {
    ...base, permission: "sales.orders.update",
    module: { ...sales, accessIntent: "write", surface: "actions/order-to-cash/trade-quote.actions.ts:loseTradeQuoteAction" },
  },
  async (input: unknown, ctx) => {
    const prepared = target.extend({
      commandId: command, reason: z.enum(["PRICE", "TIMING", "COMPETITOR", "NO_RESPONSE", "OTHER"]),
    }).parse(input)
    const actor = await deliveryActor(ctx)
    return withQuoteTransaction(tx => loseTradeQuoteInTx(tx, { ...prepared, ...actor }))
  },
)
