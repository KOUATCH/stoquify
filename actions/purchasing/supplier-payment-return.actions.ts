"use server";

import { toSafeActionError } from "@/services/_shared/action-errors";
import {
  loadSupplierPaymentReturnReview,
  listSupplierPaymentReturnReviews,
  queueSupplierPaymentReturn,
} from "@/services/purchasing/supplier-payment-return.service";
import type { SupplierPaymentReturnCommand } from "@/services/purchasing/supplier-payment-return.contracts";
import { supplierReconciliationScope } from "./supplier-reconciliation-session";

function failure(error: unknown) {
  const safe = toSafeActionError(error);
  return { success: false as const, code: safe.code, data: null };
}
export async function getSupplierReturnReview(paymentId: string) {
  try {
    const actor = await supplierReconciliationScope("read");
    const view = await loadSupplierPaymentReturnReview(paymentId, actor);
    return {
      success: true as const,
      data: view,
      organizationId: actor.organizationId,
      viewerId: actor.actorId,
    };
  } catch (error) {
    return failure(error);
  }
}
export async function getSupplierReturnQueue(after?: string) {
  try {
    const actor = await supplierReconciliationScope("read");
    const rows = await listSupplierPaymentReturnReviews({ after }, actor);
    return {
      success: true as const,
      data: rows,
      organizationId: actor.organizationId,
      viewerId: actor.actorId,
    };
  } catch (error) {
    return failure(error);
  }
}
export async function sendSupplierReturnToFinance(
  command: SupplierPaymentReturnCommand,
) {
  try {
    const actor = await supplierReconciliationScope("propose");
    const result = await queueSupplierPaymentReturn(command, actor);
    return {
      success: true as const,
      data: result,
      organizationId: actor.organizationId,
      viewerId: actor.actorId,
    };
  } catch (error) {
    return failure(error);
  }
}
