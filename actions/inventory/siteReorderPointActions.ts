"use server"

import { requirePermission, hasRbacPermission } from "@/lib/security/rbac"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import type { ServerActionResult } from "@/lib/error-handling/types"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { setSiteReorderPointInOrganization, type SiteReorderPointInput } from "@/services/inventory/site-reorder-point.service"

export async function setSiteReorderPoint(
  input: SiteReorderPointInput,
): Promise<ServerActionResult<Awaited<ReturnType<typeof setSiteReorderPointInOrganization>>>> {
  try {
    const actor = await requirePermission("inventory.replenishment.manage", { resource: "InventoryLevel", auditAllowed: true })
    if (actor.orgId !== input.organizationId || !hasRbacPermission(actor.permissions, "inventory.levels.read")) {
      throw new ForbiddenError("Current inventory planning access is required.")
    }
    const access = await observeModuleAccess({ organizationId: actor.orgId, userId: actor.userId,
      actorPermissions: actor.permissions, moduleSlug: "inventory", surfaceType: "action",
      surface: "inventory.replenishment.threshold", accessIntent: "write", mode: "enforce", audit: true })
    if (!access.allowed) throw new ForbiddenError("Inventory is unavailable for this organization.")
    const result = await setSiteReorderPointInOrganization({ ...input, organizationId: actor.orgId, actorId: actor.userId })
    revalidateAfterCommit({
      tags: ["inventory", `inventory-${actor.orgId}`, "items", `item-${result.itemId}`, `org-${actor.orgId}-items`],
      paths: ["/[locale]/dashboard/inventory", "/[locale]/dashboard/items", "/[locale]/dashboard/inventory/items",
        "/[locale]/dashboard/inventory/items/[id]"],
    })
    return { success: true, data: result }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}
