import "server-only"
import { Prisma } from "@prisma/client"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { treasuryQueueKeysInTx } from "./payment-bank-route-binding"
import { blockedPaymentMethod, unsupportedSupplierPaymentMethods } from "./payment-method-eligibility"

export async function historicalPaymentExceptionsInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  search: string,
  after?: string,
) {
  const keys = await treasuryQueueKeysInTx(
    tx,
    organizationId,
    search,
    after,
    "exceptions",
    unsupportedSupplierPaymentMethods,
  )
  const bindingIds = new Set(keys.filter((row) => row.requiresBinding).map((row) => row.id))
  const payments = await tx.supplierPayment.findMany({
    where: {
      organizationId,
      deletedAt: null,
      supplier: { organizationId },
      id: { in: keys.map((row) => row.id) },
    },
    select: {
      id: true,
      paymentNumber: true,
      supplier: { select: { name: true } },
      method: true,
      status: true,
      currency: true,
      amount: true,
      paymentDate: true,
      createdAt: true,
      requestedById: true,
      approvedAt: true,
      approvedById: true,
      releasedAt: true,
      releasedById: true,
      ledgerPostingBatchId: true,
    },
    orderBy: { id: "asc" },
    take: 26,
  })
  const role = "Treasury manager" as const
  const rows = await Promise.all(
    payments.slice(0, 25).map(async (p) => {
      const cases = await tx.paymentException.findMany({
        where: {
          organizationId,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: p.id,
          status: { notIn: ["RESOLVED", "DISMISSED"] },
        },
        select: {
          id: true,
          owner: {
            select: {
              id: true,
              organizationId: true,
              firstName: true,
              lastName: true,
              isActive: true,
              isVerified: true,
              emailVerified: true,
              isLocked: true,
              lockedUntil: true,
              roles: { where: { organizationId }, select: { permissions: true } },
            },
          },
        },
        orderBy: { id: "asc" },
        take: 2,
      })
      const owner = cases.length === 1 ? cases[0].owner : null
      const permissions = expandPermissions(owner?.roles.flatMap((r) => r.permissions) ?? [])
      const named =
        owner?.organizationId === organizationId &&
        isUsableAccount(owner, new Date()) &&
        [
          "payments.reconciliation.read",
          "payments.reconciliation.exception.resolve",
          "accounting.journal.read",
        ].every((permission) => hasRbacPermission(permissions, permission))
          ? owner
          : null
      const decision = blockedPaymentMethod(
        p.method,
        bindingIds.has(p.id) ? "BANK_ROUTE_APPROVAL_REQUIRED" : "UNSUPPORTED_METHOD",
      )
      return {
        id: p.id,
        number: p.paymentNumber,
        supplierName: p.supplier.name,
        method: p.method,
        currency: p.currency,
        total: p.amount.toFixed(2),
        status: p.status,
        paymentDate: p.paymentDate.toISOString().slice(0, 10),
        recordedAt: p.releasedAt?.toISOString() ?? null,
        owner: {
          id: named?.id ?? null,
          name: named ? [named.firstName, named.lastName].filter(Boolean).join(" ") : role,
          role,
        },
        exceptionId: cases.length === 1 ? cases[0].id : null,
        reasonCode: decision.reasonCode!,
        reason: decision.reason!,
        nextActionCode: decision.nextActionCode!,
        nextAction: decision.nextAction!,
        history: {
          createdAt: p.createdAt.toISOString(),
          requestedById: p.requestedById,
          approvedAt: p.approvedAt?.toISOString() ?? null,
          approvedById: p.approvedById,
          recordedAt: p.releasedAt?.toISOString() ?? null,
          recordedById: p.releasedById,
          postingBatchId: p.ledgerPostingBatchId,
        },
      }
    }),
  )
  return { rows, next: payments.length > 25 ? payments[24].id : null }
}
