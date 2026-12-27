import "server-only"
import { Prisma } from "@prisma/client"
import {
  expandPermissions,
  hasAnyRbacPermission,
  hasRbacPermission,
  permissionCandidates,
} from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ForbiddenError } from "@/services/_shared/action-errors"
import { readDeliveryActorInTx } from "@/services/order-to-cash/delivery-authority"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { transferSiteWhere } from "@/services/inventory/transfer-site-authority"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import type { CollectionsFollowupScope } from "./collections-followup.contract"

type Tx = Prisma.TransactionClient
export const denyPortfolio = () =>
  new ForbiddenError("Current authority for this collections portfolio is required.")
const canRead = (p: string[]) => hasAnyRbacPermission(p, ["finance.receivables.read", "finance.read"])
export function personName(u: { firstName: string | null; lastName: string | null; name: string | null }) {
  return [u.firstName, u.lastName].filter(Boolean).join(" ") || u.name || "Collections operator"
}
export async function collectionsAuthority(tx: Tx, scope: CollectionsFollowupScope, write = false) {
  const actor = await readDeliveryActorInTx(tx, scope)
  const canManage = hasRbacPermission(actor.permissions, "finance.receivables.update")
  if (
    !canRead(actor.permissions) ||
    (!canManage && !hasRbacPermission(actor.permissions, "finance.receivables.collect"))
  )
    throw denyPortfolio()
  const org = await tx.organization.findFirstOrThrow({
    where: { id: scope.organizationId, isActive: true, deletedAt: null },
    select: { timezone: true },
  })
  const admission = await evaluateModuleAccessInTx(tx, {
    organizationId: scope.organizationId,
    userId: scope.actorId,
    actorPermissions: actor.permissions,
    moduleSlug: "finance",
    surfaceType: "action",
    surface: "finance.receivables.followup",
    accessIntent: write ? "write" : "read",
    mode: "enforce",
  })
  if (!admission.allowed) throw denyPortfolio()
  const s = actor.session,
    now = Date.now()
  if (
    write &&
    (s.assuranceOrganizationId !== scope.organizationId ||
      s.assuranceLevel < 1 ||
      s.assuranceMethod !== "password" ||
      !s.assuranceVerifiedAt ||
      s.assuranceVerifiedAt.getTime() > now ||
      now - s.assuranceVerifiedAt.getTime() > 300000 ||
      (s.assuranceLockedUntil && s.assuranceLockedUntil.getTime() > now))
  )
    throw new BusinessRuleError(
      "Verify your password before changing collections follow-up.",
      "FRESH_AUTH_REQUIRED",
    )
  return { canManage, timezone: org.timezone, siteManager: actor.siteScope?.managerId ?? null }
}
export function collectionSiteSql(managerId: string | null) {
  return managerId
    ? Prisma.sql`AND EXISTS(SELECT FROM sales_orders so JOIN locations site ON site.id=so."locationId" AND site."organizationId"=d."organizationId"
    WHERE so.id=d."sourceSalesOrderId" AND so."organizationId"=d."organizationId" AND site."managerId"=${managerId} AND site."isActive" AND site."deletedAt" IS NULL)`
    : Prisma.empty
}
export async function checkCollectionSite(
  tx: Tx,
  org: string,
  documentId: string,
  siteManager: string | null,
) {
  if (!siteManager) return
  const rows =
    await tx.$queryRaw`SELECT d.id FROM customer_receivable_documents d WHERE d."organizationId"=${org} AND d.id=${documentId} ${collectionSiteSql(siteManager)}`
  if (!Array.isArray(rows) || !rows.length) throw denyPortfolio()
}
export async function collectors(tx: Tx, org: string, documentId: string, ownerId?: string, search?: string) {
  if (ownerId) {
    await tx.$queryRaw`SELECT id FROM users WHERE "organizationId"=${org} AND id=${ownerId} FOR SHARE`
    await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" ur ON ur."A"=r.id WHERE ur."B"=${ownerId} AND r."organizationId"=${org} ORDER BY r.id FOR SHARE OF r,ur`
  }
  const users = await tx.user.findMany({
    where: {
      organizationId: org,
      isActive: true,
      ...(ownerId ? { id: ownerId } : {}),
      roles: {
        some: {
          organizationId: org,
          permissions: { hasSome: permissionCandidates("finance.receivables.collect") },
        },
      },
      ...(search
        ? {
            OR: ["firstName", "lastName", "name"].map((k) => ({
              [k]: { contains: search, mode: "insensitive" as const },
            })),
          }
        : {}),
    },
    select: {
      id: true,
      name: true,
      firstName: true,
      lastName: true,
      isActive: true,
      isVerified: true,
      emailVerified: true,
      isLocked: true,
      lockedUntil: true,
      roles: { where: { organizationId: org }, select: { code: true, permissions: true } },
    },
    orderBy: [{ lastName: "asc" }, { id: "asc" }],
    take: ownerId ? 1 : 50,
  })
  const result: { id: string; name: string }[] = []
  for (const u of users) {
    const p = expandPermissions(u.roles.flatMap((r) => r.permissions))
    if (
      !isUsableAccount(u, new Date()) ||
      !canRead(p) ||
      !hasRbacPermission(p, "finance.receivables.collect")
    )
      continue
    const site = transferSiteWhere({ roles: u.roles, userId: u.id, isSuperUser: hasRbacPermission(p, "*") })
    if (site) {
      const eligible = await tx.$queryRaw<
        { id: string }[]
      >`SELECT d.id FROM customer_receivable_documents d WHERE d."organizationId"=${org} AND d.id=${documentId} ${collectionSiteSql(site.managerId)}`
      if (!eligible.length) continue
    }
    result.push({ id: u.id, name: personName(u) })
  }
  return result
}
