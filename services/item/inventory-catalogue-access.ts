import "server-only"
import { RbacError, requirePermission } from "@/lib/security/rbac"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"

export async function inventoryCatalogueAccess(surface: string) {
  const ctx = await requirePermission("inventory.items.read", { resource: "Item", auditAllowed: false })
  const decision = await observeModuleAccess({
    organizationId: ctx.orgId, userId: ctx.userId, actorPermissions: ctx.permissions,
    moduleSlug: "inventory", surfaceType: "action", surface,
    mode: "enforce", accessIntent: "read", audit: true,
  })
  if (!decision.allowed) throw new RbacError("Forbidden: inventory module is not available", "FORBIDDEN", 403)
  return ctx
}
