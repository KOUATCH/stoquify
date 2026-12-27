import { requirePermission } from "@/lib/security/rbac"
import { FreshAuthRequiredError, requireFreshAuth, requireSession } from "@/lib/security/auth-session"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import { ApplicationError, ForbiddenError } from "@/services/_shared/action-errors"

export async function transferDecisionScope(permission: string, organizationId: string, transferId: string, finance = false) {
  const actor = await requirePermission(permission, {
    resource: "StockTransfer",
    resourceId: transferId,
    auditAllowed: true,
  })
  if (actor.orgId !== organizationId) throw new ForbiddenError("Organization mismatch.")
  const { claims } = finance ? await requireFreshAuth(300) : await requireSession()
  if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId)
    throw new ForbiddenError("Current inventory authority is required.")
  return {
    organizationId,
    actorId: actor.userId,
    sessionId: claims.sessionId,
    sessionToken: claims.sessionToken,
  }
}

export function transferDecisionFailure(error: unknown) {
  const reason =
    error instanceof FreshAuthRequiredError
      ? new ApplicationError(
          "FRESH_AUTH_REQUIRED",
          "Verify your identity before posting a transfer write-off.",
          403,
        )
      : error
  return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(reason)) }
}

