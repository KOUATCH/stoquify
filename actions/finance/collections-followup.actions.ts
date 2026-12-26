"use server"

import { FreshAuthRequiredError, requireFreshAuth, requireSession } from "@/lib/security/auth-session"
import { z } from "zod"
import { requireAnyPermission } from "@/lib/security/rbac"
import { BusinessRuleError, ForbiddenError, toSafeActionError } from "@/services/_shared/action-errors"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import {
  collectionsFollowupDocumentSchema, collectionsFollowupQueueSchema, collectionsFollowupCommandSchema,
  type CollectionsFollowupScope,
} from "@/services/finance/collections-followup.contract"
import { listCollectionsFollowups, readCollectionsFollowup, saveCollectionsFollowup } from "@/services/finance/collections-followup.service"

async function currentScope(write: boolean): Promise<CollectionsFollowupScope> {
  const ctx = await requireAnyPermission(["finance.receivables.read", "finance.read"], { resource: "CollectionsFollowup" })
  const { claims } = write ? await requireFreshAuth(300) : await requireSession()
  if (claims.userId !== ctx.userId || claims.tenantId !== ctx.orgId) throw new ForbiddenError("The Finance workspace changed.")
  const decision = await observeModuleAccess({ organizationId: ctx.orgId, userId: ctx.userId, actorPermissions: ctx.permissions,
    moduleSlug: "finance", surface: "actions/finance/collections-followup.actions.ts", surfaceType: "action",
    accessIntent: write ? "write" : "read", mode: "enforce", audit: true })
  if (!decision.allowed) throw new ForbiddenError("Collections is unavailable for this workspace.")
  return { organizationId: ctx.orgId, actorId: ctx.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

async function withScope<T>(write: boolean, perform: (scope: CollectionsFollowupScope) => Promise<T>) {
  try {
    const scope = await currentScope(write)
    const data = await perform(scope)
    return { success: true as const, data, organizationId: scope.organizationId, actorId: scope.actorId }
  } catch (cause) {
    const { error, code, retryable, status } = toSafeActionError(cause instanceof FreshAuthRequiredError
      ? new BusinessRuleError("Verify your identity before updating the follow-up.", "FRESH_AUTH_REQUIRED") : cause)
    return { success: false as const, error, code, retryable, status }
  }
}

export async function listCollectionsFollowupsAction(input: unknown = {}) {
  return withScope(false, scope => listCollectionsFollowups(collectionsFollowupQueueSchema.parse(input), scope))
}

export async function readCollectionsFollowupAction(input: unknown) {
  const query = collectionsFollowupDocumentSchema.extend({ collectorSearch: z.string().trim().max(120).optional() })
  return withScope(false, scope => readCollectionsFollowup(query.parse(input), scope))
}

export async function saveCollectionsFollowupAction(input: unknown) {
  return withScope(true, scope => saveCollectionsFollowup(collectionsFollowupCommandSchema.parse(input), scope))
}
