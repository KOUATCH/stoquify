import "server-only"

import type { Prisma } from "@prisma/client"
import type { RbacContext } from "@/lib/security/rbac"
import { expandPermissions, hasAllRbacPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { transferSiteWhere } from "@/services/inventory/transfer-site-authority"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"

export const commercialAgentPermissions = {
  read: "COMMERCIAL_AGENTS_READ",
  updateAgent: "COMMERCIAL_AGENTS_UPDATE",
  createAgent: "COMMERCIAL_AGENTS_CREATE",
  dispatch: "AGENT_TRANSACTIONS_CREATE",
  readSettlements: "AGENT_SETTLEMENTS_READ",
  intake: "AGENT_SETTLEMENTS_CREATE",
  review: "AGENT_TRANSACTIONS_RECONCILE",
} as const

const required = {
  createAgent: [commercialAgentPermissions.createAgent],
  updateAgent: [commercialAgentPermissions.updateAgent],
  dispatch: [commercialAgentPermissions.dispatch],
  intake: [commercialAgentPermissions.intake, "pos.use"],
  review: [commercialAgentPermissions.review],
  carry: [commercialAgentPermissions.review],
  resolve: [commercialAgentPermissions.review],
  requestChange: [],
} as const

export type CommercialAgentActor = { orgId: string; userId: string; sessionId: string; sessionToken: string }
type Context = Pick<RbacContext, "orgId" | "userId" | "roles" | "isSuperUser" | "permissions">
const denied = () => new ForbiddenError("Current Commercial Agents authority is required.")
const outsideSite = () => new ForbiddenError("This location is outside your assigned responsibility.")

/** The action supplies a server-owned session. Never accept this identity from form data or persist its token. */
export async function commercialAgentActor(ctx: Pick<Context, "orgId" | "userId">): Promise<CommercialAgentActor> {
  const { requireSession } = await import("@/lib/security/auth-session")
  const { claims } = await requireSession()
  if (claims.userId !== ctx.userId || claims.tenantId !== ctx.orgId || !claims.sessionId || !claims.sessionToken) throw denied()
  return { orgId: ctx.orgId, userId: ctx.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

/** Match native inventory transfers. Branch/location managers need active, assigned sites.
 * A null filter permits any site in the caller's organization, subject to the operation's own controls. */
export async function commercialAgentSites(ctx: Context): Promise<string[] | null> {
  const where = transferSiteWhere(ctx)
  if (!where) return null
  const rows = await db.location.findMany({
    where: { organizationId: ctx.orgId, ...where }, select: { id: true }, orderBy: { id: "asc" },
  })
  if (!rows.length) throw outsideSite()
  return rows.map(row => row.id)
}

/** A settlement can span several dispatches. Keep the complete document inside the actor's site scope. */
export function commercialAgentSettlementScope(siteIds: string[] | null) {
  if (!siteIds) return {}
  return { locationId: { in: siteIds }, lines: { every: { dispatchLine: { dispatch: { sourceLocationId: { in: siteIds } } } } } }
}

export async function assertCommercialAgentSettlementSite(
  tx: Prisma.TransactionClient, organizationId: string, siteIds: string[] | null, settlementId: string,
) {
  if (!siteIds) return
  const settlement = await tx.commercialAgentSettlement.findFirst({
    where: { organizationId, id: settlementId, ...commercialAgentSettlementScope(siteIds) }, select: { id: true },
  })
  if (!settlement) throw outsideSite()
}

export async function managedCommercialAgentSitesInTx(
  tx: Prisma.TransactionClient, orgId: string, userId: string, roles: { code: string }[], permissions: string[],
) {
  if (!transferSiteWhere({ userId, roles, isSuperUser: hasRbacPermission(permissions, "*") })) return null
  const locations = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM locations
    WHERE "organizationId" = ${orgId} AND "managerId" = ${userId} AND "isActive" AND "deletedAt" IS NULL
    ORDER BY id FOR SHARE`
  if (!locations.length) throw outsideSite()
  return locations.map(row => row.id)
}

export function assertCommercialAgentSite(siteIds: readonly string[] | null, locationId: string) {
  if (!locationId || (siteIds !== null && !siteIds.includes(locationId))) throw outsideSite()
}

export async function getCommercialAgentHistoryAccess(ctx: Context) {
  if (!hasRbacPermission(ctx.permissions, commercialAgentPermissions.read)) throw denied()
  const review = hasRbacPermission(ctx.permissions, commercialAgentPermissions.review)
  const readAllSettlements = review || hasRbacPermission(ctx.permissions, commercialAgentPermissions.readSettlements)
  return {
    userId: ctx.userId, organizationId: ctx.orgId, review, readAllSettlements,
    readSettlements: readAllSettlements || hasAllRbacPermissions(ctx.permissions, required.intake),
    siteIds: await commercialAgentSites(ctx),
  }
}

/** Re-read the actor behind locks in the writing transaction. A cached role, form field or old shift cannot confer authority. */
export async function assertCommercialAgentAuthorityInTx(
  tx: Prisma.TransactionClient, actor: CommercialAgentActor, operation: keyof typeof required, locationId?: string,
): Promise<string[] | null> {
  const { orgId, userId, sessionId, sessionToken } = actor
  if (!orgId || !userId || !sessionId || !sessionToken) throw denied()
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} AND "organizationId" = ${orgId} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" ur ON ur."A" = r.id
    WHERE ur."B" = ${userId} AND r."organizationId" = ${orgId} ORDER BY r.id FOR SHARE OF r, ur`
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${sessionId} AND "userId" = ${userId} FOR SHARE`
  const now = new Date()
  const account = await tx.user.findFirst({
    where: { id: userId, organizationId: orgId, organization: { isActive: true, deletedAt: null },
      sessions: { some: { id: sessionId, token: sessionToken, expiresAt: { gt: now } } } },
    select: { isActive: true, emailVerified: true, isVerified: true, isLocked: true, lockedUntil: true,
      roles: { where: { organizationId: orgId }, select: { code: true, permissions: true } } },
  })
  if (!account || !isUsableAccount(account, now)) throw denied()
  const permissions = expandPermissions(account.roles.flatMap(role => role.permissions))
  if (!hasAllRbacPermissions(permissions, [commercialAgentPermissions.read, ...required[operation]])) throw denied()
  if (operation === "requestChange" && !hasRbacPermission(permissions, commercialAgentPermissions.review) &&
    !hasAllRbacPermissions(permissions, required.intake)) throw denied()
  const decision = await evaluateModuleAccessInTx(tx, {
    organizationId: orgId, userId, actorPermissions: permissions, moduleSlug: "commercial_agents",
    surfaceType: "action", surface: `commercial-agents.${operation}`, accessIntent: "write", mode: "enforce",
  })
  if (!decision.allowed) throw denied()
  const ids = await managedCommercialAgentSitesInTx(tx, orgId, userId, account.roles, permissions)
  if (ids) {
    if (locationId !== undefined) assertCommercialAgentSite(ids, locationId)
    return ids
  }
  if (locationId !== undefined) {
    const locations = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM locations
      WHERE "organizationId" = ${orgId} AND id = ${locationId} AND "isActive" AND "deletedAt" IS NULL FOR SHARE`
    if (locations.length !== 1) throw outsideSite()
  }
  return null
}
