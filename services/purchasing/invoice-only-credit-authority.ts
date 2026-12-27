import "server-only"

import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import type { Prisma } from "@prisma/client"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { BusinessRuleError, ForbiddenError } from "@/services/_shared/action-errors"
import type { InvoicePreparationScope } from "./invoice-preparation-authority"
import type { InvoiceOnlyCreditStage } from "./invoice-only-credit-contracts"

export const invoiceOnlyCreditPermissions = {
  prepare: "purchasing.ap.invoice.post",
  approve: "purchasing.ap.credit.post",
} as const

export async function invoiceOnlyCreditAuthority(
  tx: Prisma.TransactionClient,
  scope: InvoicePreparationScope,
  stage: InvoiceOnlyCreditStage,
  operation: "load" | "review" | "submit",
) {
  const access = await evaluateModuleAccessInTx(tx, {
    organizationId: scope.organizationId, userId: scope.actorId, moduleSlug: "purchasing",
    surfaceType: "action", surface: `actions/purchasing/invoice-only-credit.actions.ts:${stage}-${operation}`,
    accessIntent: operation === "submit" ? "write" : "read", mode: "enforce",
  })
  if (!access.allowed) throw new ForbiddenError("Current purchasing access is required.")
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${scope.organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${scope.actorId} AND "organizationId" = ${scope.organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" membership ON membership."A" = r.id WHERE membership."B" = ${scope.actorId} AND r."organizationId" = ${scope.organizationId} ORDER BY r.id FOR SHARE OF r, membership`
  const actor = await tx.user.findFirst({
    where: { id: scope.actorId, organizationId: scope.organizationId, organization: { isActive: true, deletedAt: null } },
    select: { isActive: true, isVerified: true, emailVerified: true, isLocked: true, lockedUntil: true, roles: { where: { organizationId: scope.organizationId }, select: { permissions: true } } },
  })
  const now = new Date()
  const permissions = expandPermissions(actor?.roles.flatMap(role => role.permissions) ?? [])
  if (!actor || !isUsableAccount(actor, now) || !hasRbacPermission(permissions, invoiceOnlyCreditPermissions[stage])) {
    throw new ForbiddenError("Current invoice credit authority is required.")
  }
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${scope.sessionId} AND "userId" = ${scope.actorId} FOR SHARE`
  const session = await tx.session.findFirst({
    where: { id: scope.sessionId, token: scope.sessionToken, userId: scope.actorId, expiresAt: { gt: now } },
    select: { assuranceOrganizationId: true, assuranceVerifiedAt: true, assuranceLevel: true, assuranceMethod: true, assuranceLockedUntil: true },
  })
  if (!session) throw new ForbiddenError("Your session expired or was revoked. Sign in again.")
  const fresh = session.assuranceOrganizationId === scope.organizationId && session.assuranceMethod === "password" &&
    session.assuranceLevel >= 1 && !!session.assuranceVerifiedAt && session.assuranceVerifiedAt <= now &&
    now.getTime() - session.assuranceVerifiedAt.getTime() <= 300000 &&
    (!session.assuranceLockedUntil || session.assuranceLockedUntil <= now)
  if (operation === "submit" && !fresh) throw new BusinessRuleError("Verify your password before confirming this invoice credit.", "FRESH_AUTH_REQUIRED")
  return { fresh }
}
