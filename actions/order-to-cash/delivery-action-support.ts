import "server-only"
import { revalidateTag } from "next/cache"
import { requireSession } from "@/lib/security/auth-session"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { logger } from "@/lib/logger"

export async function deliveryActor(ctx: { orgId: string; userId: string }) {
  const { claims } = await requireSession()
  if (claims.userId !== ctx.userId || claims.tenantId !== ctx.orgId)
    throw new ForbiddenError("Current delivery identity is required.")
  return {
    organizationId: ctx.orgId,
    actorId: ctx.userId,
    sessionId: claims.sessionId,
    sessionToken: claims.sessionToken,
  }
}

export function revalidateDeliveryTags(locationId?: string) {
  const tags = [
    "sales-orders",
    "customer-orders",
    "customer-ar",
    "finance-dashboard",
    ...(locationId ? [`inventory-${locationId}`] : []),
  ]
  for (const tag of tags) {
    try {
      revalidateTag(tag)
    } catch (error) {
      logger.warn("Delivery order cache revalidation failed after a committed operation", {
        tag,
        error: error instanceof Error ? error.message : "unknown",
      })
    }
  }
}
