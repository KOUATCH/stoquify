"use server"
import { requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import type { ServerActionResult } from "@/lib/error-handling/types"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { readSiteProjectedSupply } from "@/services/inventory/site-projected-supply.service"
import type { SiteProjectedSupply, SiteProjectedSupplyInput } from "@/types/siteProjectedSupply"

export async function getSiteProjectedSupply(input: SiteProjectedSupplyInput): Promise<ServerActionResult<SiteProjectedSupply>> {
  try {
    const actor = await requirePermission("inventory.levels.read", { resource: "InventoryLevel", resourceId: input.locationId })
    const { claims } = await requireSession()
    if (actor.orgId !== input.organizationId || claims.userId !== actor.userId || claims.tenantId !== actor.orgId) {
      throw new ForbiddenError("Current inventory access is required.")
    }
    const data = await readSiteProjectedSupply(input, {
      organizationId: actor.orgId, actorId: actor.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken,
    })
    return { success: true, data }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}
