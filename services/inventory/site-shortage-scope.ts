import "server-only"
import { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { resolveTenantWideOperatingAuthority, type OperatingAccessContext } from "@/services/operating-access/operating-access-scope-contracts"

export type StockSiteAccess = { visible: boolean; managerId: string | null }

export function stockSiteAccess(ctx: Pick<OperatingAccessContext, "permissions" | "userId" | "isSuperUser"> & { roles: readonly { code: string }[] }): StockSiteAccess {
  const tenantWide = resolveTenantWideOperatingAuthority({ isSuperUser: ctx.isSuperUser, roleCodes: ctx.roles.map(role => role.code) })
  return { visible: hasRbacPermission(ctx.permissions, "inventory.levels.read"), managerId: tenantWide ? null : ctx.userId }
}

export function readableStockLocation(organizationId: string, site?: StockSiteAccess): Prisma.LocationWhereInput {
  return {
    organizationId, deletedAt: null, isActive: true,
    ...(site?.managerId ? { managerId: site.managerId } : {}),
    ...(site && !site.visible ? { id: { in: [] } } : {}),
  }
}
