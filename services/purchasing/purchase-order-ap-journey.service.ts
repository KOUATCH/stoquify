import "server-only"

import type { Prisma } from "@prisma/client"
import { requirePermission } from "@/lib/security/rbac"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"

export type PurchaseOrderAPJourney = {
  checkedAt: string
  invoices: Array<{
    id: string; number: string; status: string; mismatch: boolean
    reviewRequested: boolean; reviewApproved: boolean; canRequestReview: boolean; canReview: boolean
  }>
  payments: Array<{ id: string; number: string; status: string }>
  moreInvoices: boolean
  morePayments: boolean
}

const stageLimit = 8

/** Called from the guarded purchase order route. AP eligibility is checked independently. */
export async function readPurchaseOrderAPJourney(orderId: string, scope: { orgId: string; userId: string }): Promise<PurchaseOrderAPJourney | null> {
  const actor = await requirePermission("purchasing.ap.invoice.view", { resource: "APWorkbench", auditAllowed: false })
  if (actor.orgId !== scope.orgId || actor.userId !== scope.userId || !hasRbacPermission(actor.permissions, "purchases.orders.read")) return null

  return db.$transaction(async (tx) => {
    const organizationId = actor.orgId
    const moduleAccess = await evaluateModuleAccessInTx(tx, {
      organizationId,
      userId: actor.userId,
      moduleSlug: "purchasing",
      surfaceType: "page",
      surface: "/dashboard/purchases/payables",
      accessIntent: "read",
      mode: "enforce",
    })
    if (!moduleAccess.allowed) return null
    const order = await tx.purchaseOrder.findFirst({
      where: { id: orderId, organizationId, deletedAt: null, supplier: { organizationId }, location: { organizationId } },
      select: { supplierId: true },
    })
    if (!order) return null

    const checkedAt = new Date()
    const orderInvoices = {
      organizationId,
      supplierId: order.supplierId,
      deletedAt: null,
      OR: [
        { purchaseOrderId: orderId },
        { lines: { some: { purchaseOrderLine: { purchaseOrderId: orderId } } } },
      ],
    } satisfies Prisma.SupplierInvoiceWhereInput

    const [invoices, payments] = await Promise.all([
      tx.supplierInvoice.findMany({
        where: orderInvoices,
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          createdById: true,
          threeWayMatches: {
            where: { organizationId, status: { in: ["EXCEPTION", "REJECTED"] } },
            select: { id: true },
            take: 1,
          },
          matchExceptions: {
            where: { organizationId, status: { in: ["OPEN", "APPROVED"] }, expiresAt: { gt: checkedAt } },
            select: { status: true, requestedById: true },
            orderBy: [{ expiresAt: "desc" }, { id: "desc" }],
            take: 1,
          },
        },
        orderBy: [{ invoiceDate: "desc" }, { id: "desc" }],
        take: stageLimit + 1,
      }),
      tx.supplierPayment.findMany({
        where: {
          organizationId,
          supplierId: order.supplierId,
          deletedAt: null,
          allocations: { some: { organizationId, supplierInvoice: orderInvoices } },
        },
        select: { id: true, paymentNumber: true, status: true },
        orderBy: [{ paymentDate: "desc" }, { id: "desc" }],
        take: stageLimit + 1,
      }),
    ])

    return {
      checkedAt: checkedAt.toISOString(),
      invoices: invoices.slice(0, stageLimit).map(invoice => {
        const activeException = invoice.matchExceptions[0]
        const reviewRequested = activeException?.status === "OPEN"
        const isMaker = invoice.createdById === actor.userId
        return {
          id: invoice.id,
          number: invoice.invoiceNumber,
          status: invoice.status,
          mismatch: ["DRAFT", "MATCHED", "DISPUTED"].includes(invoice.status) && invoice.threeWayMatches.length > 0,
          reviewRequested,
          reviewApproved: activeException?.status === "APPROVED",
          canRequestReview: invoice.status === "DISPUTED" && isMaker && !activeException,
          canReview: reviewRequested && !isMaker && activeException.requestedById !== actor.userId,
        }
      }),
      payments: payments.slice(0, stageLimit).map(payment => ({ id: payment.id, number: payment.paymentNumber, status: payment.status })),
      moreInvoices: invoices.length > stageLimit,
      morePayments: payments.length > stageLimit,
    }
  }, { isolationLevel: "RepeatableRead" })
}
