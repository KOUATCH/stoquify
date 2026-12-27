"use server"

import { requireSession } from "@/lib/security/auth-session"
import { requireAllPermissions } from "@/lib/security/rbac"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import type { ServerActionResult } from "@/lib/error-handling/types"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { branchReplenishmentQuerySchema, type BranchReplenishmentQuery, type BranchReplenishmentResult } from "@/services/inventory/branch-replenishment.contracts"
import { readBranchReplenishment } from "@/services/inventory/branch-replenishment.service"

export async function getBranchReplenishmentReview(input: BranchReplenishmentQuery): Promise<ServerActionResult<BranchReplenishmentResult>> {
  try {
    const selection = branchReplenishmentQuerySchema.parse(input)
    const actor = await requireAllPermissions(
      ["inventory.items.read", "inventory.levels.read", "inventory.replenishment.manage"],
      { resource: "BranchReplenishmentReview", resourceId: selection.locationId },
    )
    const { claims } = await requireSession()
    if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId) {
      throw new ForbiddenError("Current replenishment planning access is required.")
    }
    const data = await readBranchReplenishment(selection, {
      organizationId: actor.orgId, actorId: actor.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken,
    })
    return { success: true, data }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}
