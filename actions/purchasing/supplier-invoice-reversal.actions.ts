"use server"

import { revalidatePath } from "next/cache"
import { requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { ForbiddenError, toSafeActionError } from "@/services/_shared/action-errors"
import {
  approveSupplierInvoiceReversal, loadSupplierInvoiceReversal, requestSupplierInvoiceReversal,
  reviewRequestedSupplierInvoiceReversal, reviewSupplierInvoiceReversal,
} from "@/services/purchasing/supplier-invoice-reversal.service"

async function scope() {
  const actor = await requirePermission("purchasing.ap.invoice.post", { resource: "SupplierInvoice", auditAllowed: false })
  const { claims } = await requireSession()
  if (actor.orgId !== claims.tenantId || actor.userId !== claims.userId) throw new ForbiddenError("Current AP identity is required.")
  return { organizationId: actor.orgId, actorId: actor.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

async function apply<T>(run: (actor: Awaited<ReturnType<typeof scope>>) => Promise<T>, revalidate = false) {
  try {
    const data = await run(await scope())
    if (revalidate) {
      try {
        revalidatePath("/[locale]/dashboard/purchases/payables", "page")
        revalidatePath("/[locale]/dashboard/purchases/payables/history", "page")
        revalidatePath("/[locale]/dashboard/purchases/payables/reverse", "page")
        revalidatePath("/[locale]/dashboard/finance/payables", "page")
      } catch { /* Retained results remain authoritative after cache failure. */ }
    }
    return { success: true as const, data }
  } catch (error) {
    const safe = toSafeActionError(error)
    return { success: false as const, error: safe.error, code: safe.code, data: null }
  }
}

export async function loadSupplierInvoiceReversalSources(input: unknown) {
  return apply(actor => loadSupplierInvoiceReversal(input, actor))
}
export async function reviewSupplierInvoiceReversalSource(input: unknown) {
  return apply(actor => reviewSupplierInvoiceReversal(input, actor))
}
export async function reviewRequestedSupplierInvoiceReversalSource(input: unknown) {
  return apply(actor => reviewRequestedSupplierInvoiceReversal(input, actor))
}
export async function submitSupplierInvoiceReversalRequest(input: unknown) {
  return apply(actor => requestSupplierInvoiceReversal(input, actor), true)
}
export async function submitSupplierInvoiceReversalApproval(input: unknown) {
  return apply(actor => approveSupplierInvoiceReversal(input, actor), true)
}
