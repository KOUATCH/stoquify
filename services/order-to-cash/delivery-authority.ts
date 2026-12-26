import "server-only"
import type { Prisma } from "@prisma/client"
import { hasRbacPermission, expandPermissions } from "@/lib/security/rbac-permissions"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { transferSiteWhere } from "@/services/inventory/transfer-site-authority"
import { BusinessRuleError, ForbiddenError } from "@/services/_shared/action-errors"

export type DeliveryActor = { organizationId: string; actorId: string; sessionId: string; sessionToken: string }
const deny = () => new ForbiddenError("Current authority for this delivery site and operation is required.")

export async function readDeliveryActorInTx(tx: Prisma.TransactionClient, scope: DeliveryActor) {
  if (!scope.sessionId || !scope.sessionToken) throw deny()
  const org = scope.organizationId,
    actor = scope.actorId
  await tx.$queryRaw`SELECT id FROM organizations WHERE id=${org} AND "isActive" AND "deletedAt" IS NULL FOR SHARE`
  await tx.$queryRaw`SELECT id FROM users WHERE id=${actor} AND "organizationId"=${org} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" ur ON ur."A"=r.id WHERE ur."B"=${actor} AND r."organizationId"=${org} ORDER BY r.id FOR SHARE OF r,ur`
  await tx.$queryRaw`SELECT id FROM sessions WHERE id=${scope.sessionId} AND "userId"=${actor} FOR SHARE`
  const now = new Date()
  const user = await tx.user.findFirst({
    where: { id: actor, organizationId: org, organization: { isActive: true, deletedAt: null } },
    select: {
      isActive: true,
      isVerified: true,
      emailVerified: true,
      isLocked: true,
      lockedUntil: true,
      roles: { where: { organizationId: org }, select: { code: true, permissions: true } },
      sessions: {
        where: { id: scope.sessionId, token: scope.sessionToken, expiresAt: { gt: now } },
        select: {
          assuranceOrganizationId: true,
          assuranceMethod: true,
          assuranceLevel: true,
          assuranceVerifiedAt: true,
          assuranceLockedUntil: true,
        },
      },
    },
  })
  const permissions = expandPermissions(user?.roles.flatMap((r) => r.permissions) ?? [])
  if (!user || !isUsableAccount(user, now) || !user.sessions[0]) throw deny()
  const siteScope = transferSiteWhere({
    userId: actor,
    isSuperUser: hasRbacPermission(permissions, "*"),
    roles: user.roles,
  })
  return { permissions, siteScope, session: user.sessions[0] }
}

export async function hasDeliveryModuleAccessInTx(
  tx: Prisma.TransactionClient,
  scope: DeliveryActor,
  permissions: readonly string[],
  permission: string,
  intent: "read" | "write",
) {
  const moduleSlug = permission === "inventory.levels.adjust" ? "inventory"
    : permission === "accounting.journal.post" ? "accounting" : "sales"
  const admission = await evaluateModuleAccessInTx(tx, {
    organizationId: scope.organizationId,
    userId: scope.actorId,
    actorPermissions: permissions,
    moduleSlug,
    surfaceType: "action",
    surface: "sales.delivery-order",
    accessIntent: intent,
    mode: "enforce",
  })
  return admission.allowed
}

export async function authorizeDeliveryInTx(
  tx: Prisma.TransactionClient,
  scope: DeliveryActor,
  permission: string,
  locationId: string,
  intent: "read" | "write" = "write",
) {
  const { permissions, siteScope: site, session } = await readDeliveryActorInTx(tx, scope)
  if (!hasRbacPermission(permissions, permission)) throw deny()
  const org = scope.organizationId,
    actor = scope.actorId
  const siteRows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM locations WHERE "organizationId"=${org} AND id=${locationId} AND "deletedAt" IS NULL AND "isActive"
    AND (${site?.managerId ?? null}::text IS NULL OR "managerId"=${site?.managerId ?? null}::text) FOR SHARE`
  if (!siteRows.length) throw deny()
  if (!await hasDeliveryModuleAccessInTx(tx, scope, permissions, permission, intent)) throw deny()
  if (intent === "write" && permission === "accounting.journal.post") {
    const checkedAt = new Date()
    if (
      session.assuranceOrganizationId !== org ||
      session.assuranceMethod !== "password" ||
      session.assuranceLevel < 1 ||
      !session.assuranceVerifiedAt ||
      session.assuranceVerifiedAt > checkedAt ||
      checkedAt.getTime() - session.assuranceVerifiedAt.getTime() > 300000 ||
      (session.assuranceLockedUntil && session.assuranceLockedUntil > checkedAt)
    )
      throw new BusinessRuleError("Verify your password before posting the delivery invoice.", "FRESH_AUTH_REQUIRED")
  }
  return { permissions, siteScope: site }
}
