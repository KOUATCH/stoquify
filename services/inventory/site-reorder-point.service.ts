import "server-only"
import { Prisma, type SiteReorderPointMode } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { siteShortagePolicyEnabled } from "./site-shortage-feature"
import { stockSiteAccess } from "./site-shortage-scope"

export type SiteReorderPointInput = {
  organizationId: string
  levelId: string
  expectedRevision: number
  requestId: string
  mode: "INHERIT" | "OVERRIDE"
  reorderPoint?: string
}

const identifier = z.string().trim().min(1).max(128)
const base = z.object({
  organizationId: identifier, actorId: identifier, levelId: identifier,
  expectedRevision: z.number().int().min(0).max(2147483646), requestId: identifier,
})
const commandSchema = z.discriminatedUnion("mode", [
  base.extend({ mode: z.literal("INHERIT") }).strict(),
  base.extend({
    mode: z.literal("OVERRIDE"),
    reorderPoint: z.string().regex(/^\d{1,9}(?:\.\d{1,3})?$/, "Enter a nonnegative threshold with up to three decimal places."),
  }).strict(),
])

type LockedLevel = {
  id: string; itemId: string; managerId: string | null; reorderPoint: Prisma.Decimal
  reorderPointMode: SiteReorderPointMode | null; reorderPointRevision: number
}

async function planningScope(tx: Prisma.TransactionClient, organizationId: string, actorId: string) {
  // Order account deactivation and changes to an existing role or assignment with this command.
  await tx.$queryRaw`SELECT u.id FROM users u JOIN organizations o ON o.id = u."organizationId"
    WHERE u.id = ${actorId} AND o.id = ${organizationId} AND o."isActive" AND o."deletedAt" IS NULL
    FOR SHARE OF u, o`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" ur ON ur."A" = r.id
    WHERE ur."B" = ${actorId} AND r."organizationId" = ${organizationId} ORDER BY r.id FOR SHARE OF r, ur`
  const actor = await tx.user.findFirst({
    where: { id: actorId, organizationId, organization: { isActive: true, deletedAt: null } },
    select: { isActive: true, isVerified: true, emailVerified: true, isLocked: true, lockedUntil: true,
      roles: { where: { organizationId }, select: { code: true, permissions: true } } },
  })
  const permissions = actor?.roles.flatMap(role => role.permissions) ?? []
  if (!actor || !isUsableAccount(actor, new Date()) || !hasRbacPermission(permissions, "inventory.replenishment.manage")) {
    throw new ForbiddenError("Permission to manage site reorder thresholds is required.")
  }
  const scope = stockSiteAccess({
    userId: actorId, permissions, isSuperUser: hasRbacPermission(permissions, "*"), roles: actor.roles,
  })
  if (!scope.visible) throw new ForbiddenError("Permission to view inventory levels is required.")
  return scope
}

export async function setSiteReorderPointInOrganization(input: SiteReorderPointInput & { actorId: string }) {
  if (!siteShortagePolicyEnabled()) throw new BusinessRuleError("Site reorder threshold changes are paused.")
  const command = commandSchema.parse(input)
  const { organizationId, actorId, levelId, requestId, expectedRevision, mode } = command
  const point = new Prisma.Decimal(command.mode === "OVERRIDE" ? command.reorderPoint : 0)

  return db.$transaction(async tx => {
    const scope = await planningScope(tx, organizationId, actorId)
    // The same request key may arrive concurrently, including against two different levels.
    const key = JSON.stringify(["site-reorder-point", organizationId, requestId])
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
    const [level] = await tx.$queryRaw<LockedLevel[]>`
      SELECT lvl.id, lvl."itemId", s."managerId", lvl."reorderPoint", lvl."reorderPointMode", lvl."reorderPointRevision"
      FROM inventory_levels lvl JOIN items i ON i.id = lvl."itemId" JOIN locations s ON s.id = lvl."locationId"
      WHERE lvl.id = ${levelId} AND i."organizationId" = ${organizationId} AND s."organizationId" = ${organizationId}
        AND i."isActive" AND NOT i."isDiscontinued" AND i."trackInventory" AND i."deletedAt" IS NULL
        AND s."isActive" AND s."deletedAt" IS NULL
      FOR UPDATE OF lvl FOR SHARE OF i, s
    `
    if (!level) throw new NotFoundError("Inventory site level unavailable.")
    if (scope.managerId !== null && level.managerId !== scope.managerId) throw new ForbiddenError("This site is outside your assigned responsibility.")

    const previous = await tx.siteReorderPointChange.findUnique({ where: { organizationId_requestId: { organizationId, requestId } } })
    if (previous) {
      if (previous.actorId !== actorId || previous.levelId !== levelId || previous.previousRevision !== expectedRevision
        || previous.newMode !== mode || !previous.newPoint.equals(point)) throw new IdempotencyConflictError()
      return { levelId, itemId: level.itemId, revision: previous.newRevision, mode, reorderPoint: previous.newPoint.toFixed(3), replayed: true }
    }
    if (level.reorderPointRevision !== expectedRevision) throw new ConflictError("The site threshold changed. Refresh it before saving.")
    const revision = expectedRevision + 1
    await tx.inventoryLevel.update({
      where: { id: levelId }, data: { reorderPoint: point, reorderPointMode: mode, reorderPointRevision: revision },
    })
    await tx.siteReorderPointChange.create({ data: {
      organizationId, actorId, levelId, requestId, previousRevision: expectedRevision, newRevision: revision,
      previousPoint: level.reorderPoint, previousMode: level.reorderPointMode, newMode: mode, newPoint: point,
    } })
    return { levelId, itemId: level.itemId, revision, mode, reorderPoint: point.toFixed(3), replayed: false }
  })
}
