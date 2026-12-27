import "server-only"
import type { Prisma } from "@prisma/client"
import { ConflictError, getPrismaKnownRequest } from "@/services/_shared/action-errors"

export class DuplicateSupplierDeliveryReferenceError extends ConflictError {
  constructor(readonly receiptNumber?: string) {
    super("This supplier delivery reference is already recorded on this purchase order.")
  }
}

export function isSupplierDeliveryReferenceConstraint(error: unknown) {
  const request = getPrismaKnownRequest(error)
  const target = request?.meta?.target
  return request?.code === "P2002" && (target === "goods_receipts_active_delivery_reference_key" ||
    Array.isArray(target) && target.includes("supplierDeliveryReferenceKey"))
}

export async function assertSupplierDeliveryReferenceAvailable(
  tx: Prisma.TransactionClient,
  organizationId: string,
  purchaseOrderId: string,
  referenceKey: string | undefined,
) {
  if (!referenceKey) return
  const existing = await tx.goodsReceipt.findFirst({
    where: {
      organizationId,
      purchaseOrderId,
      supplierDeliveryReferenceKey: referenceKey,
      supplierDeliveryReferenceReleasedAt: null,
    },
    select: { receiptNumber: true },
  })
  if (existing) throw new DuplicateSupplierDeliveryReferenceError(existing.receiptNumber)
}
