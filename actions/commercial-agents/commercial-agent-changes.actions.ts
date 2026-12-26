"use server"

import { protect } from "@/services/_shared/protect"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { canUsePermission } from "@/lib/security/rbac"
import { commercialAgentActor, commercialAgentPermissions as permissions, getCommercialAgentHistoryAccess } from "@/services/commercial-agents/commercial-agent-access"
import { listAgentChanges, requestAgentChange, reviewAgentChange } from "@/services/commercial-agents/commercial-agent-changes"
import { commercialChangeFilterSchema, commercialChangeReviewSchema, commercialChangeSchema } from "@/services/commercial-agents/commercial-agent.schemas"

function options(permission: string, surface: string, accessIntent: "read" | "write") {
  return { permission, auditResource: surface, module: { moduleSlug: "commercial_agents" as const, surface, accessIntent, mode: "enforce" as const } }
}

const list = protect(options(permissions.read, "commercial-agents.changes", "read"), async (input: unknown, ctx) => {
  const access = await getCommercialAgentHistoryAccess(ctx)
  return listAgentChanges(access, ctx.permissions, commercialChangeFilterSchema.parse(input))
})
const request = protect(options(permissions.read, "commercial-agents.changes.request", "write"), async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.review) && !(canUsePermission(ctx, permissions.intake) && canUsePermission(ctx, "pos.use"))) {
    throw new ForbiddenError("Settlement or review authority is required.")
  }
  return requestAgentChange(await commercialAgentActor(ctx), commercialChangeSchema.parse(input))
})
const review = protect({ ...options(permissions.review, "commercial-agents.changes.review", "write"),
  freshAuth: { maxAgeSeconds: 300 } }, async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.read)) throw new ForbiddenError("Commercial agent access is required.")
  return reviewAgentChange(await commercialAgentActor(ctx), commercialChangeReviewSchema.parse(input))
})

export async function listCommercialAgentChanges(input: unknown) { return list(input) }
export async function requestCommercialAgentChange(input: unknown) { return request(input) }
export async function reviewCommercialAgentChange(input: unknown) { return review(input) }
