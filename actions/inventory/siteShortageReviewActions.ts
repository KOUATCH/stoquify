"use server"
import { requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import type { ServerActionResult } from "@/lib/error-handling/types"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { reviewSiteShortage } from "@/services/inventory/site-shortage-review.service"
import { getSiteShortageFirming, firmSiteShortage, firmSiteShortageGroup } from "@/services/inventory/site-shortage-firming.service"
import type { SiteShortageReview, SiteShortageReviewInput } from "@/types/siteShortageReview"
import type { SiteShortageFirmCommand, SiteShortageFirmingInput, SiteShortageFirmingView, SiteShortageFirmResult, SiteShortageGroupCommand, SiteShortageGroupResult } from "@/types/siteShortageFirming"

async function currentPlanner(input: Pick<SiteShortageReviewInput, "organizationId" | "locationId">) {
  const actor = await requirePermission("inventory.replenishment.manage", { resource: "InventoryLevel", resourceId: input.locationId })
  const { claims } = await requireSession()
  if (actor.orgId !== input.organizationId || claims.userId !== actor.userId || claims.tenantId !== actor.orgId)
    throw new ForbiddenError("Current replenishment planning access is required.")
  return { organizationId: actor.orgId, actorId: actor.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

export async function createReviewedShortageGroup(input: SiteShortageGroupCommand): Promise<ServerActionResult<SiteShortageGroupResult>> {
  try {
    return { success: true, data: await firmSiteShortageGroup(input, await currentPlanner(input)) }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}

export async function getSiteShortageReview(input: SiteShortageReviewInput): Promise<ServerActionResult<SiteShortageReview>> {
  try {
    const data = await reviewSiteShortage(input, await currentPlanner(input))
    return { success: true, data }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}

export async function getShortageDraftOptions(input: SiteShortageFirmingInput): Promise<ServerActionResult<SiteShortageFirmingView>> {
  try {
    return { success: true, data: await getSiteShortageFirming(input, await currentPlanner(input)) }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}

export async function createReviewedShortageDraft(input: SiteShortageFirmCommand): Promise<ServerActionResult<SiteShortageFirmResult>> {
  try {
    return { success: true, data: await firmSiteShortage(input, await currentPlanner(input)) }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}
