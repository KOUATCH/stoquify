import "server-only"
import { Prisma } from "@prisma/client"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { transferSiteWhere } from "./transfer-site-authority"
import { ForbiddenError } from "@/services/_shared/action-errors"

export type CustodyScope = { organizationId: string; actorId: string; sessionId: string; sessionToken: string }
export async function custodyAuthority(tx: Prisma.TransactionClient, scope: CustodyScope, write: boolean) {
  const { actorId, organizationId } = scope
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${actorId} AND "organizationId" = ${organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" ur ON ur."A" = r.id WHERE ur."B" = ${actorId} AND r."organizationId" = ${organizationId} ORDER BY r.id FOR SHARE OF r, ur`
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${scope.sessionId} AND "userId" = ${actorId} FOR SHARE`
  const actor = await tx.user.findFirst({
    where: {
      id: actorId,
      organizationId,
      organization: { isActive: true, deletedAt: null },
      sessions: { some: { id: scope.sessionId, token: scope.sessionToken, expiresAt: { gt: new Date() } } },
    },
    select: {
      firstName: true,
      lastName: true,
      isActive: true,
      isVerified: true,
      emailVerified: true,
      isLocked: true,
      lockedUntil: true,
      roles: { where: { organizationId }, select: { code: true, permissions: true } },
    },
  })
  const permissions = expandPermissions(actor?.roles.flatMap((r) => r.permissions) ?? [])
  if (!actor || !isUsableAccount(actor, new Date()) || !hasRbacPermission(permissions, "inventory.levels.read"))
    throw new ForbiddenError("Current inventory access is required.")
  const access = await evaluateModuleAccessInTx(tx, {
    organizationId,
    userId: actorId,
    actorPermissions: permissions,
    moduleSlug: "inventory",
    surfaceType: "action",
    surface: "inventory.transfer.custody",
    accessIntent: write ? "write" : "read",
    mode: "enforce",
  })
  if (!access.allowed) throw new ForbiddenError("Current inventory access is required.")
  const canRequest = hasRbacPermission(permissions, "inventory.stock.transfer")
  const site = transferSiteWhere({
    userId: actorId,
    roles: actor.roles,
    isSuperUser: hasRbacPermission(permissions, "*"),
  })
  return {
    actorId,
    permissions,
    site,
    name: [actor.firstName, actor.lastName].filter(Boolean).join(" "),
    canRequest,
    canApprove: canRequest && hasRbacPermission(permissions, "inventory.transfer.approve"),
  }
}
