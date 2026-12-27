"use server"

import { revalidatePath, revalidateTag } from "next/cache"
import { FreshAuthRequiredError, requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { ForbiddenError, toSafeActionError } from "@/services/_shared/action-errors"
import { protect, type ProtectedActionContext } from "@/services/_shared/protect"
import { approvePostedReceiptCorrection, getPostedReceiptCorrectionReview, requestPostedReceiptCorrection } from "@/services/purchase-order/posted-receipt-correction.service"
import { receiptCorrectionApprovalSchema, receiptCorrectionRequestSchema } from "@/services/purchase-order/posted-receipt-correction.contracts"

const permission = "purchasing.returns.post"
const resource = "GoodsReceipt"

function postingScope(context: ProtectedActionContext) {
  const claims = context.freshAuth?.claims
  if (claims?.userId !== context.userId || claims.tenantId !== context.orgId) throw new FreshAuthRequiredError()
  return { organizationId: context.orgId, actorId: context.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

export async function reviewPostedReceiptCorrectionAction(input: unknown) {
  try {
    const actor = await requirePermission(permission, { resource })
    const { claims } = await requireSession()
    if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId) throw new ForbiddenError("Current receipt correction identity is required.")
    const data = await getPostedReceiptCorrectionReview(input, { organizationId: actor.orgId, actorId: actor.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken })
    return { success: true as const, data }
  } catch (error) {
    const safe = toSafeActionError(error)
    return { success: false as const, error: safe.error }
  }
}

const requestCorrection = protect<unknown, Awaited<ReturnType<typeof requestPostedReceiptCorrection>>>(
  { permission, auditResource: resource, freshAuth: true, tenantGuard: "handler-derived" },
  (input, context) => requestPostedReceiptCorrection(receiptCorrectionRequestSchema.parse(input), postingScope(context)),
)
const approveCorrection = protect<unknown, Awaited<ReturnType<typeof approvePostedReceiptCorrection>>>(
  { permission, auditResource: resource, freshAuth: true, tenantGuard: "handler-derived" },
  async (input, context) => {
    const scope = postingScope(context)
    const result = await approvePostedReceiptCorrection(receiptCorrectionApprovalSchema.parse(input), scope)
    try {
      revalidateTag(`purchaseOrders-${scope.organizationId}`)
      revalidateTag(`purchaseOrder-${result.orderId}`)
      revalidateTag(`inventory-${scope.organizationId}`)
      revalidateTag("inventory")
      revalidatePath("/[locale]/dashboard/purchase-orders", "page")
      revalidatePath("/[locale]/dashboard/purchase-orders/[id]", "page")
      revalidatePath("/[locale]/dashboard/purchases/payables", "layout")
      revalidatePath("/[locale]/dashboard/accounting", "layout")
    } catch { /* A committed correction remains authoritative. */ }
    return result
  },
)

export async function requestPostedReceiptCorrectionAction(input: unknown) { return requestCorrection(input) }
export async function approvePostedReceiptCorrectionAction(input: unknown) { return approveCorrection(input) }
