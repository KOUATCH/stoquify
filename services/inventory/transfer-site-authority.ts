import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { resolveTenantWideOperatingAuthority } from "@/services/operating-access/operating-access-scope-contracts"

type TransferActor = { userId: string; isSuperUser: boolean; roles: readonly { code: string }[] }
type TransferSites = { fromLocationId: string; toLocationId: string }
type SiteSide = "source" | "destination" | "either" | "both"
type ManagedSite = { managerId: string; isActive: true; deletedAt: null }

export function transferSiteWhere(actor: TransferActor): ManagedSite | null {
  const roleCodes = actor.roles.map(role => role.code.trim().toLowerCase())
  if (resolveTenantWideOperatingAuthority({ isSuperUser: actor.isSuperUser, roleCodes })) return null
  // Branch/location managers exercise their assigned site's authority. The
  // ordinary transfer permission remains tenant-wide for warehouse operators.
  if (!roleCodes.some(code => code === "branch_manager" || code === "location_manager")) return null
  return { managerId: actor.userId, isActive: true, deletedAt: null }
}

export async function transferSiteAccess(actor: TransferActor, organizationId: string, sites: TransferSites) {
  const where = transferSiteWhere(actor)
  if (!where) return { source: true, destination: true }
  const locations = await db.location.findMany({
    where: { ...where, organizationId, id: { in: [sites.fromLocationId, sites.toLocationId] } },
    select: { id: true },
  })
  return {
    source: locations.some(location => location.id === sites.fromLocationId),
    destination: locations.some(location => location.id === sites.toLocationId),
  }
}

export async function assertTransferSiteAuthorityInTx(
  tx: Prisma.TransactionClient, organizationId: string, actorId: string,
  fromLocationId: string, toLocationId: string, side: SiteSide, requiresApproval = false,
) {
  const denied = () => new ForbiddenError("This transfer site is outside your assigned responsibility.")
  // Keep a role reassignment or site change ordered with the stock command.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${actorId} AND "organizationId" = ${organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" ur ON ur."A" = r.id
    WHERE ur."B" = ${actorId} AND r."organizationId" = ${organizationId} ORDER BY r.id FOR SHARE OF r, ur`
  const actor = await tx.user.findFirst({
    where: { id: actorId, organizationId, organization: { isActive: true, deletedAt: null } },
    select: { isActive: true, isVerified: true, emailVerified: true, isLocked: true, lockedUntil: true, roles: { where: { organizationId }, select: { code: true, permissions: true } } },
  })
  const permissions = expandPermissions(actor?.roles.flatMap(role => role.permissions) ?? [])
  if (!actor || !isUsableAccount(actor, new Date())
    || !hasRbacPermission(permissions, side === "either" ? "inventory.levels.read" : "inventory.stock.transfer")) throw denied()
  if (requiresApproval && !hasRbacPermission(permissions, "inventory.transfer.approve")) {
    throw new ForbiddenError("Transfer approval permission is required.")
  }
  const grantedSite = transferSiteWhere({
    userId: actorId, roles: actor.roles, isSuperUser: hasRbacPermission(permissions, "*"),
  })
  if (!grantedSite) return
  const ids = side === "source" ? [fromLocationId] : side === "destination" ? [toLocationId] : [fromLocationId, toLocationId]
  const authorized = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM locations WHERE id IN (${Prisma.join(ids)}) AND "organizationId" = ${organizationId}
    AND "managerId" = ${actorId} AND "isActive" = true AND "deletedAt" IS NULL ORDER BY id FOR SHARE
  `)
  if (!authorized.length || (side === "both" && authorized.length !== ids.length)) throw denied()
}
