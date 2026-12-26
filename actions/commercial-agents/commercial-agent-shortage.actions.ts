"use server"

import { protect } from "@/services/_shared/protect"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { canUsePermission } from "@/lib/security/rbac"
import { commercialAgentActor, commercialAgentPermissions as permissions, getCommercialAgentHistoryAccess } from "@/services/commercial-agents/commercial-agent-access"
import { listAgentShortages, requestAgentShortage, reviewAgentShortage } from "@/services/commercial-agents/commercial-agent-shortage"
import { commercialShortageFilterSchema, commercialShortageReviewSchema, commercialShortageSchema } from "@/services/commercial-agents/commercial-agent.schemas"

function options(permission: string, surface: string, accessIntent: "read" | "write") {
  return { permission, auditResource: surface, module: { moduleSlug: "commercial_agents" as const, surface, accessIntent, mode: "enforce" as const } }
}

const list = protect(options(permissions.read, "commercial-agents.shortages", "read"), async (input: unknown, ctx) => {
  const access = await getCommercialAgentHistoryAccess(ctx)
  return listAgentShortages(access, ctx.permissions, commercialShortageFilterSchema.parse(input))
})
const request = protect(options(permissions.read, "commercial-agents.shortages.request", "write"), async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.review) && !(canUsePermission(ctx, permissions.intake) && canUsePermission(ctx, "pos.use"))) {
    throw new ForbiddenError("Settlement or review authority is required.")
  }
  return requestAgentShortage(await commercialAgentActor(ctx), commercialShortageSchema.parse(input))
})
const review = protect({ ...options(permissions.review, "commercial-agents.shortages.review", "write"),
  freshAuth: { maxAgeSeconds: 300 } }, async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.read)) throw new ForbiddenError("Commercial agent access is required.")
  return reviewAgentShortage(await commercialAgentActor(ctx), commercialShortageReviewSchema.parse(input))
})

export async function listCommercialAgentShortages(input: unknown) { return list(input) }
export async function requestCommercialAgentShortage(input: unknown) { return request(input) }
export async function reviewCommercialAgentShortage(input: unknown) { return review(input) }
