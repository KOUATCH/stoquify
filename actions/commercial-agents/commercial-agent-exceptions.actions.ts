"use server"

import { protect } from "@/services/_shared/protect"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { canUsePermission } from "@/lib/security/rbac"
import { commercialAgentActor, commercialAgentPermissions as permissions, getCommercialAgentHistoryAccess } from "@/services/commercial-agents/commercial-agent-access"
import { listAgentExceptions, openAgentCase, reviewAgentCase } from "@/services/commercial-agents/commercial-agent-exceptions"
import { agentCaseReviewSchema, agentCaseSchema, agentExceptionFilter } from "@/services/commercial-agents/commercial-agent-exceptions.schemas"

function options(permission: string, surface: string, accessIntent: "read" | "write") {
  return { permission, auditResource: surface, module: { moduleSlug: "commercial_agents" as const, surface, accessIntent, mode: "enforce" as const } }
}

const list = protect(options(permissions.read, "commercial-agents.exceptions", "read"), async (input: unknown, ctx) => {
  const access = await getCommercialAgentHistoryAccess(ctx)
  if (!access.readSettlements) throw new ForbiddenError("Settlement access is required.")
  return listAgentExceptions(access, agentExceptionFilter.parse(input))
})
const open = protect(options(permissions.intake, "commercial-agents.exceptions.open", "write"), async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.read) || !canUsePermission(ctx, "pos.use")) throw new ForbiddenError("Sales-point access is required.")
  return openAgentCase(await commercialAgentActor(ctx), agentCaseSchema.parse(input))
})
const review = protect(options(permissions.review, "commercial-agents.exceptions.review", "write"), async (input: unknown, ctx) => {
  if (!canUsePermission(ctx, permissions.read)) throw new ForbiddenError("Commercial Agents access is required.")
  return reviewAgentCase(await commercialAgentActor(ctx), agentCaseReviewSchema.parse(input))
})

export async function loadCommercialAgentExceptions(input: unknown) { return list(input) }
export async function openCommercialAgentCase(input: unknown) { return open(input) }
export async function reviewCommercialAgentCase(input: unknown) { return review(input) }
