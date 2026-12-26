import "server-only"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { expandPermissions, hasAllRbacPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { commercialAgentSettlementScope, managedCommercialAgentSitesInTx, type CommercialAgentActor } from "./commercial-agent-access"
import { commercialAgentFinancePermissions as finance } from "./commercial-agent-finance.contracts"
import type { ControlTarget, FinanceOperation } from "./commercial-agent-control.contracts"

const id = z.string().trim().min(1).max(128)
const money = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/)
const evidence = { reason: z.string().trim().min(3).max(500), evidenceReference: z.string().trim().min(1).max(160) }
const reference = z.string().trim().min(1).max(100).toUpperCase()
const base = { ...evidence, reference, version: z.string().regex(/^[a-f0-9]{64}$/) }
const sale = { ...base, settlementId: id }
const statement = { ...base, statementId: id }
export const controlTarget = z.union([z.object({ settlementId: id }).strict(), z.object({ statementId: id }).strict()])
export const controlRequest = z.discriminatedUnion("operation", [
  z.object({ ...sale, operation: z.literal("CORRECT_SALE"), gross: money, tax: money,
    taxEvidenceReference: evidence.evidenceReference, outputTaxAccountId: id.optional() }).strict(),
  z.object({ ...sale, operation: z.literal("REVERSE_SALE") }).strict(),
  z.object({ ...sale, operation: z.literal("REVERSE_DEPOSIT"), allocationId: id }).strict(),
  z.object({ ...statement, operation: z.literal("REVISE"), ratePercent: z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/) }).strict(),
  z.object({ ...statement, operation: z.literal("ACCRUE"), expenseAccountId: id, payableAccountId: id }).strict(),
  z.object({ ...statement, operation: z.literal("PAY"), amount: money, cashAccountId: id, paymentReference: reference }).strict(),
  z.object({ ...statement, operation: z.literal("REVERSE_PAYMENT"), paymentId: id }).strict(),
  z.object({ ...statement, operation: z.literal("REVERSE_ACCRUAL") }).strict(),
])
export const controlReview = z.object({ ...evidence, controlId: id, decision: z.enum(["APPROVED", "REJECTED"]) }).strict()
export const mayRequest = (grants: string[], op: FinanceOperation) => hasRbacPermission(grants,
  op === "REVERSE_DEPOSIT" ? finance.reconcile : op === "CORRECT_SALE" || op === "REVERSE_SALE" ? finance.post : finance.commission)
export function mayReview(grants: string[], op: FinanceOperation) {
  return hasAllRbacPermissions(grants, ["accounting.journal.post",
    ...(op.startsWith("REVERSE_") || op === "CORRECT_SALE" ? ["accounting.journal.reverse"] : []),
    ...(["REVISE","ACCRUE","PAY","REVERSE_PAYMENT","REVERSE_ACCRUAL"].includes(op) ? [finance.commission] : [])])
}

export const denied = () => new ForbiddenError("Current independent agent finance authority is required.")

// The workspace, its pagination and individually loaded controls must refer to the same access scope.
export function financeView(organizationId: string, userId: string, siteIds: string[] | null, grants: readonly string[]) {
  const capabilities = {
    post: hasRbacPermission(grants, finance.post),
    reconcile: hasRbacPermission(grants, finance.reconcile),
    commission: !siteIds && hasRbacPermission(grants, finance.commission),
  }
  const scope = hashBusinessPayload({ organizationId, userId, siteIds: siteIds?.slice().sort() ?? null, capabilities })
  return { scope, capabilities }
}

export async function financeAuthority(
  tx: Prisma.TransactionClient, actor: CommercialAgentActor, write: boolean, surface = "commercial-agents.finance.controls",
) {
  const { orgId: organizationId, userId, sessionId, sessionToken } = actor
  if (!organizationId || !userId || !sessionId || !sessionToken) throw denied()
  if (write) {
    await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} AND "organizationId"=${organizationId} FOR SHARE`
    await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" u ON u."A"=r.id
      WHERE u."B"=${userId} AND r."organizationId"=${organizationId} ORDER BY r.id FOR SHARE OF r,u`
    await tx.$queryRaw`SELECT id FROM sessions WHERE id=${sessionId} AND "userId"=${userId} FOR SHARE`
  }
  const now = new Date()
  const user = await tx.user.findFirst({ where: { organizationId, id: userId, organization: { isActive: true, deletedAt: null } }, select: {
    isActive: true, emailVerified: true, isVerified: true, isLocked: true, lockedUntil: true,
    roles: { where: { organizationId }, select: { code: true, permissions: true } },
    sessions: { where: { id: sessionId, token: sessionToken, expiresAt: { gt: now } }, select: { assuranceVerifiedAt: true } },
  } })
  if (!user || !isUsableAccount(user, now) || !user.sessions.length) throw denied()
  const auth = user.sessions[0].assuranceVerifiedAt
  if (write && (!auth || auth > now || now.getTime() - auth.getTime() > 300000)) throw new ForbiddenError("Confirm your identity before continuing.")
  const grants = expandPermissions(user.roles.flatMap(r => r.permissions))
  if (!hasRbacPermission(grants, finance.read)) throw denied()
  for (const moduleSlug of ["commercial_agents", "accounting"] as const) {
    if (!(await evaluateModuleAccessInTx(tx, { organizationId, userId, actorPermissions: grants, moduleSlug,
      surfaceType: "action", surface, mode: "enforce", accessIntent: write ? "write" : "read" })).allowed) throw denied()
  }
  const siteIds = await managedCommercialAgentSitesInTx(tx, organizationId, userId, user.roles, grants)
  return { grants, siteIds }
}

/** Commission statements cover the whole agent-month, including sales made outside a single branch. */
export async function assertFinanceTarget(
  tx: Prisma.TransactionClient, organizationId: string, siteIds: string[] | null, target: ControlTarget,
) {
  if (!siteIds) return
  if (!("settlementId" in target)) throw denied()
  const settlement = await tx.commercialAgentSettlement.findFirst({
    where: { organizationId, id: target.settlementId, status: "APPROVED", isCancelled: false, ...commercialAgentSettlementScope(siteIds) },
    select: { id: true },
  })
  if (!settlement) throw denied()
}
