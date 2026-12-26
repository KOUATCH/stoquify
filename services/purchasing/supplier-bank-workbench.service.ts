import "server-only"

import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import {
  approveSupplierBankChangeWithControls,
  rejectSupplierBankChangeWithControls,
  requestSupplierBankChange,
} from "./ap-control.service"
import { paymentRequestScopeSchema, type PaymentRequestScope } from "./payment-request-contracts"
import type { SupplierBankChangeListItem, SupplierBankWorkbench } from "./supplier-bank-workbench.contracts"
import { supplierBankDocumentHashSchema, type RequestSupplierBankChangeInput } from "./ap-control.schemas"

const bankId = z.string().trim().min(1).max(191)
const requestPermission = "purchasing.supplier.bank.request"
const approvalPermission = "purchasing.supplier.bank.approve"
const changeSelect = {
  id: true, status: true, bankAccountId: true, requestedById: true,
  requestedAt: true, approvedAt: true, rejectedAt: true,
  newBankName: true, newAccountNumberMasked: true, newMobileMoneyProvider: true,
  newMobileMoneyPhoneMasked: true, documentHash: true, changeHash: true,
} satisfies Prisma.SupplierBankChangeRequestSelect

function changeSummary(change: Prisma.SupplierBankChangeRequestGetPayload<{ select: typeof changeSelect }>, actorId: string): SupplierBankChangeListItem {
  const document = supplierBankDocumentHashSchema.safeParse(change.documentHash ?? undefined)
  return {
    id: change.id,
    status: change.status,
    bankAccountId: change.bankAccountId,
    requestedAt: change.requestedAt.toISOString(),
    decidedAt: (change.approvedAt ?? change.rejectedAt)?.toISOString() ?? null,
    requestedByCurrentActor: change.requestedById === actorId,
    bankName: change.newBankName,
    accountNumberMasked: change.newAccountNumberMasked,
    mobileMoneyProvider: change.newMobileMoneyProvider,
    mobileMoneyPhoneMasked: change.newMobileMoneyPhoneMasked,
    supportingDocumentHash: document.success && document.data !== change.changeHash ? document.data ?? null : null,
  }
}

async function authority(tx: Prisma.TransactionClient, scope: PaymentRequestScope, operation: "read" | "request" | "approve" | "reject") {
  const access = await evaluateModuleAccessInTx(tx, {
    organizationId: scope.organizationId, userId: scope.actorId, moduleSlug: "purchasing",
    surfaceType: "action", surface: `actions/purchasing/ap-control.actions.ts:supplierBank.${operation}`,
    accessIntent: operation === "read" ? "read" : "write", mode: "enforce",
  })
  if (!access.allowed) throw new ForbiddenError("Current purchasing access is required.")
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${scope.organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${scope.actorId} AND "organizationId" = ${scope.organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" m ON m."A" = r.id WHERE m."B" = ${scope.actorId} AND r."organizationId" = ${scope.organizationId} ORDER BY r.id FOR SHARE OF r, m`
  const actor = await tx.user.findFirst({
    where: { id: scope.actorId, organizationId: scope.organizationId, organization: { isActive: true, deletedAt: null } },
    select: { isActive: true, isVerified: true, emailVerified: true, isLocked: true, lockedUntil: true,
      roles: { where: { organizationId: scope.organizationId }, select: { permissions: true } } },
  })
  const now = new Date()
  const permissions = expandPermissions(actor?.roles.flatMap(role => role.permissions) ?? [])
  const canRequest = hasRbacPermission(permissions, requestPermission)
  const canApprove = hasRbacPermission(permissions, approvalPermission)
  const isDecision = operation === "approve" || operation === "reject"
  if (!actor || !isUsableAccount(actor, now) || (!canRequest && !canApprove) ||
      (operation === "request" && !canRequest) || (isDecision && !canApprove)) throw new ForbiddenError()
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${scope.sessionId} AND "userId" = ${scope.actorId} FOR SHARE`
  const session = await tx.session.findFirst({
    where: { id: scope.sessionId, token: scope.sessionToken, userId: scope.actorId, expiresAt: { gt: now } },
    select: { assuranceOrganizationId: true, assuranceVerifiedAt: true, assuranceLevel: true,
      assuranceMethod: true, assuranceLockedUntil: true },
  })
  if (!session) throw new ForbiddenError("Your session expired or was revoked. Sign in again.")
  const lastAuthAt = session.assuranceVerifiedAt?.getTime() ?? 0
  if (isDecision && !(session.assuranceOrganizationId === scope.organizationId && session.assuranceMethod === "password" &&
    session.assuranceLevel >= 1 && lastAuthAt <= now.getTime() && now.getTime() - lastAuthAt <= 300000 &&
    (!session.assuranceLockedUntil || session.assuranceLockedUntil <= now))) {
    throw new BusinessRuleError("Verify your password before deciding this destination change.", "FRESH_AUTH_REQUIRED")
  }
  return { permissions, canRequest, canApprove, lastAuthAt }
}

export async function loadSupplierBankWorkbench(supplierIdInput: string, scopeInput: PaymentRequestScope): Promise<SupplierBankWorkbench> {
  const scope = paymentRequestScopeSchema.parse(scopeInput)
  const supplierId = bankId.parse(supplierIdInput)
  return db.$transaction(async tx => {
    const { canRequest, canApprove } = await authority(tx, scope, "read")
    const supplier = await tx.supplier.findFirst({
      where: { id: supplierId, organizationId: scope.organizationId, deletedAt: null, isActive: true },
      select: { id: true, name: true },
    })
    if (!supplier) throw new NotFoundError("Supplier unavailable.")
    const where = { organizationId: scope.organizationId, supplierId }
    const accounts = await tx.supplierBankAccount.findMany({
      where: { ...where, status: "APPROVED", deletedAt: null },
      select: { id: true, bankName: true, accountNumberMasked: true, mobileMoneyProvider: true,
        mobileMoneyPhoneMasked: true, isPrimary: true },
      orderBy: [{ isPrimary: "desc" }, { id: "asc" }],
    })
    const requests = await tx.supplierBankChangeRequest.findMany({
      where, select: changeSelect, orderBy: [{ status: "asc" }, { requestedAt: "desc" }, { id: "desc" }], take: 30,
    })
    return { supplier, actorId: scope.actorId, canRequest, canApprove, accounts,
      requests: requests.map(change => changeSummary(change, scope.actorId)) }
  }, { timeout: 15000 })
}

type Request = Omit<RequestSupplierBankChangeInput, "organizationId" | "requestedById" | "metadata">

export async function submitSupplierBankChange(input: Request, scopeInput: PaymentRequestScope) {
  const scope = paymentRequestScopeSchema.parse(scopeInput)
  return db.$transaction(async tx => {
    await authority(tx, scope, "request")
    const { bankChangeRequest } = await requestSupplierBankChange({
      supplierId: input.supplierId, bankAccountId: input.bankAccountId, bankName: input.bankName,
      accountName: input.accountName, accountNumber: input.accountNumber, mobileMoneyProvider: input.mobileMoneyProvider,
      mobileMoneyPhone: input.mobileMoneyPhone, reason: input.reason, documentHash: input.documentHash,
      organizationId: scope.organizationId, requestedById: scope.actorId,
    }, tx)
    return changeSummary(bankChangeRequest, scope.actorId)
  }, { timeout: 15000 })
}

export async function decideSupplierBankChange(changeRequestId: string, decision: "approve" | "reject", scopeInput: PaymentRequestScope, documentHash?: string) {
  const scope = paymentRequestScopeSchema.parse(scopeInput)
  const id = bankId.parse(changeRequestId)
  return db.$transaction(async tx => {
    const { permissions, lastAuthAt } = await authority(tx, scope, decision)
    const input = { organizationId: scope.organizationId, changeRequestId: id, approvedById: scope.actorId, documentHash }
    const control = { organizationId: scope.organizationId, actorId: scope.actorId, actorPermissions: permissions, lastAuthAt }
    const { bankChangeRequest } = decision === "approve"
      ? await approveSupplierBankChangeWithControls(input, control, tx)
      : await rejectSupplierBankChangeWithControls(input, control, tx)
    return changeSummary(bankChangeRequest, scope.actorId)
  }, { timeout: 15000 })
}
