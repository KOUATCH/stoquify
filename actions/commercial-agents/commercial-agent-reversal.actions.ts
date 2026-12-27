"use server"

import { protect, type ProtectedActionContext } from "@/services/_shared/protect"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { canUsePermission } from "@/lib/security/rbac"
import { commercialAgentActor, commercialAgentPermissions as permissions, getCommercialAgentHistoryAccess } from "@/services/commercial-agents/commercial-agent-access"
import { listAgentReversals, requestAgentReversal, reviewAgentReversal } from "@/services/commercial-agents/commercial-agent-reversal"
import { reversalFilterSchema, reversalReviewSchema, reversalRequestSchema } from "@/services/commercial-agents/commercial-agent.schemas"

async function verifiedActor(ctx: ProtectedActionContext) {
  const actor = await commercialAgentActor(ctx)
  const proof = ctx.freshAuth?.claims
  if (!proof || proof.sessionId !== actor.sessionId || proof.sessionToken !== actor.sessionToken) {
    throw new ForbiddenError("Confirm your identity in the current session.")
  }
  return actor
}

function options(permission: string, surface: string, accessIntent: "read" | "write") {
  return { permission, auditResource: surface, module: { moduleSlug: "commercial_agents" as const, surface, accessIntent, mode: "enforce" as const } }
}

const list = protect(options(permissions.read, "commercial-agents.reversals", "read"), async (input: unknown, ctx) => {
  const access = await getCommercialAgentHistoryAccess(ctx)
  return listAgentReversals(access, ctx.permissions, reversalFilterSchema.parse(input))
})
const request = protect({ ...options(permissions.read, "commercial-agents.reversals.request", "write"),
  freshAuth: { maxAgeSeconds: 300 } }, async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.review) && !(canUsePermission(ctx, permissions.intake) && canUsePermission(ctx, "pos.use"))) {
    throw new ForbiddenError("Settlement or review authority is required.")
  }
  return requestAgentReversal(await verifiedActor(ctx), reversalRequestSchema.parse(input))
})
const review = protect({ ...options(permissions.review, "commercial-agents.reversals.review", "write"),
  freshAuth: { maxAgeSeconds: 300 } }, async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.read)) throw new ForbiddenError("Commercial agent access is required.")
  return reviewAgentReversal(await verifiedActor(ctx), reversalReviewSchema.parse(input))
})

export async function listCommercialAgentReversals(input: unknown) { return list(input) }
export async function requestCommercialAgentReversal(input: unknown) { return request(input) }
export async function reviewCommercialAgentReversal(input: unknown) { return review(input) }
