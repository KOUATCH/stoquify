"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { requirePermission } from "@/lib/security/rbac"
import { requireSession } from "@/lib/security/auth-session"
import { ApplicationError, ForbiddenError, toSafeActionError } from "@/services/_shared/action-errors"
import { invoiceOnlyCreditPermissions } from "@/services/purchasing/invoice-only-credit-authority"
import {
  approveInvoiceOnlyCreditSchema, invoiceOnlyCreditDraftSchema, invoiceOnlyCreditRequestId, requestInvoiceOnlyCreditSchema,
  type InvoiceOnlyCreditStage,
} from "@/services/purchasing/invoice-only-credit-contracts"
import {
  approveInvoiceOnlyCredit, loadInvoiceOnlyCreditLines, previewInvoiceOnlyCredit, previewInvoiceOnlyCreditApproval, requestInvoiceOnlyCredit,
} from "@/services/purchasing/invoice-only-credit.service"

async function scope(stage: InvoiceOnlyCreditStage) {
  const actor = await requirePermission(invoiceOnlyCreditPermissions[stage], { resource: "SupplierInvoice", auditAllowed: false })
  const { claims } = await requireSession()
  if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId) throw new ForbiddenError("Current invoice credit identity is required.")
  return { actorId: actor.userId, organizationId: actor.orgId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

async function respond<T>(task: () => Promise<T>) {
  try { return { success: true as const, data: await task() } }
  catch (error) {
    const safe = toSafeActionError(error)
    return { success: false as const, error: safe.error, code: error instanceof ApplicationError ? error.code : safe.code }
  }
}

function refreshPayables() {
  try {
    revalidatePath("/[locale]/dashboard/purchases/payables", "page")
    revalidatePath("/[locale]/dashboard/purchases/payables/credit/invoice", "page")
    revalidatePath("/[locale]/dashboard/finance/payables", "page")
  } catch { /* The committed evidence remains authoritative. */ }
}

export async function loadInvoiceOnlyCreditLinesAction(invoiceId: unknown) {
  return respond(async () => loadInvoiceOnlyCreditLines(await scope("prepare"), z.string().min(1).max(191).parse(invoiceId)))
}

export async function previewInvoiceOnlyCreditAction(input: unknown) {
  return respond(async () => previewInvoiceOnlyCredit(await scope("prepare"), invoiceOnlyCreditDraftSchema.parse(input)))
}

export async function previewInvoiceOnlyCreditApprovalAction(input: unknown) {
  return respond(async () => previewInvoiceOnlyCreditApproval(await scope("approve"), invoiceOnlyCreditRequestId.parse(input).requestEventId))
}

export async function requestInvoiceOnlyCreditAction(input: unknown) {
  return respond(async () => {
    const result = await requestInvoiceOnlyCredit(await scope("prepare"), requestInvoiceOnlyCreditSchema.parse(input))
    refreshPayables()
    return result
  })
}

export async function approveInvoiceOnlyCreditAction(input: unknown) {
  return respond(async () => {
    const result = await approveInvoiceOnlyCredit(await scope("approve"), approveInvoiceOnlyCreditSchema.parse(input))
    refreshPayables()
    return result
  })
}
