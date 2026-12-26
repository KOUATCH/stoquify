"use server"
import { confirmPaymentRequestApproval } from "@/services/purchasing/payment-request.service"
import { paymentRequestApprovalSchema } from "@/services/purchasing/payment-request-contracts"
import { confirmPaymentRelease } from "@/services/purchasing/payment-release.service"
import { paymentReleaseCommandSchema } from "@/services/purchasing/payment-release-contracts"

import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import { ForbiddenError, toSafeActionError } from "@/services/_shared/action-errors"
import { requireSession, type AuthSessionClaims } from "@/lib/security/auth-session"
import { requireAnyPermission } from "@/lib/security/rbac"

import { protect } from "@/services/_shared/protect"
import {
  getAPWorkbenchData,
  type APWorkbenchData,
} from "@/services/purchasing/ap-control.service"
import { decideSupplierBankChange, loadSupplierBankWorkbench, submitSupplierBankChange } from "@/services/purchasing/supplier-bank-workbench.service"
import type { SupplierBankChangeListItem } from "@/services/purchasing/supplier-bank-workbench.contracts"
import {
  approveSupplierBankChangeInputSchema,
  approveSupplierInvoiceInputSchema,
  postSupplierInvoiceInputSchema,
  requestSupplierInvoiceMatchExceptionInputSchema,
  requestSupplierBankChangeInputSchema,
  reviewSupplierInvoiceMatchExceptionInputSchema,
} from "@/services/purchasing/ap-control.schemas"

export type { APWorkbenchData }

function asRecord(input: unknown) {
  return input && typeof input === "object" && !Array.isArray(input) ? input : {}
}

function revalidateAPPaths() {
  revalidateAfterCommit({ paths: ["/dashboard/purchases/payables", "/dashboard/finance/payables", "/[locale]/dashboard/purchases/payables", "/[locale]/dashboard/finance/payables"] })
}

const getWorkbench = protect<unknown, APWorkbenchData>(
  {
    permission: "purchasing.ap.invoice.view",
    auditResource: "APWorkbench",
    auditAllowed: false,
  },
  async (input, ctx) => {
    const raw = asRecord(input) as { limit?: unknown }
    const limit = typeof raw.limit === "number" ? raw.limit : undefined
    return getAPWorkbenchData({ organizationId: ctx.orgId, limit })
  },
)

export async function getAPWorkbenchAction(input: unknown = {}) {
  return getWorkbench(input)
}

const prepareInvoice = protect<unknown, null>(
  {
    permission: "purchasing.ap.invoice.prepare",
    auditResource: "SupplierInvoice",
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    postSupplierInvoiceInputSchema.parse({
      ...asRecord(input),
      organizationId: ctx.orgId,
      createdById: ctx.userId,
      approvedById: undefined,
    })
    // Legacy clients must use the reviewed, session-bound preparation command.
    // Parsing still rejects malformed calls; it never creates an unreviewed invoice.
    return null
  },
)

export async function prepareSupplierInvoiceAction(input: unknown) {
  const checked = await prepareInvoice(input)
  if (!checked.success) return checked
  return { success: false as const, data: null, error: "Open invoice preparation and review this invoice before saving.", code: "REVIEW_REQUIRED" as const, status: 422 as const }
}

const approveAndPostInvoice = protect<unknown, null>(
  {
    permission: "purchasing.ap.invoice.approve",
    auditResource: "SupplierInvoice",
    freshAuth: true,
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    const raw = asRecord(input) as { supplierInvoiceId?: unknown }
    approveSupplierInvoiceInputSchema.parse({
      organizationId: ctx.orgId,
      supplierInvoiceId: raw.supplierInvoiceId,
      approvedById: ctx.userId,
    })
    // Original callers must review the current source and submit its exact revision.
    return null
  },
)

export async function postSupplierInvoiceAction(input: unknown) {
  const checked = await approveAndPostInvoice(input)
  if (!checked.success) return checked
  return { success: false as const, data: null, error: "Review the current invoice before submitting its approval.", code: "REVIEW_REQUIRED" as const, status: 422 as const }
}

const requestMatchException = protect<unknown, null>(
  {
    permission: "purchasing.ap.invoice.prepare",
    auditResource: "SupplierInvoiceMatchException",
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    requestSupplierInvoiceMatchExceptionInputSchema.parse({
      ...asRecord(input),
      organizationId: ctx.orgId,
      requestedById: ctx.userId,
    })
    return null
  },
)

export async function requestSupplierInvoiceMatchExceptionAction(input: unknown) {
  const checked = await requestMatchException(input)
  if (!checked.success) return checked
  return { success: false as const, data: null, error: "Review the current exception request before submitting.", code: "REVIEW_REQUIRED" as const, status: 422 as const }
}

const reviewMatchException = protect<unknown, null>(
  {
    permission: "purchasing.ap.match.review",
    auditResource: "SupplierInvoiceMatchException",
    freshAuth: true,
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    reviewSupplierInvoiceMatchExceptionInputSchema.parse({
      ...asRecord(input),
      organizationId: ctx.orgId,
      reviewedById: ctx.userId,
    })
    return null
  },
)

export async function reviewSupplierInvoiceMatchExceptionAction(input: unknown) {
  const checked = await reviewMatchException(input)
  if (!checked.success) return checked
  return { success: false as const, data: null, error: "Review the current exception evidence before deciding.", code: "REVIEW_REQUIRED" as const, status: 422 as const }
}

function bankScope(ctx: { orgId: string; userId: string }, claims: AuthSessionClaims) {
  if (claims.userId !== ctx.userId || claims.tenantId !== ctx.orgId) throw new ForbiddenError()
  return { organizationId: ctx.orgId, actorId: ctx.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

function revalidateSupplierBankPaths() {
  revalidateAPPaths()
  revalidateAfterCommit({
    paths: ["/[locale]/dashboard/suppliersSystem/[id]/bank", "/[locale]/dashboard/purchases/payables/payments/request"],
  })
}

export async function loadSupplierBankWorkbenchAction(supplierId: string) {
  try {
    const ctx = await requireAnyPermission(["purchasing.supplier.bank.request", "purchasing.supplier.bank.approve"], {
      resource: "SupplierBankChangeRequest",
    })
    const { claims } = await requireSession()
    return { success: true as const, data: await loadSupplierBankWorkbench(supplierId, bankScope(ctx, claims)), error: null, status: 200 as const }
  } catch (error) {
    const safe = toSafeActionError(error)
    return { success: false as const, data: null, error: safe.error, code: safe.code, status: safe.status }
  }
}

const requestBankChange = protect<unknown, SupplierBankChangeListItem>(
  {
    permission: "purchasing.supplier.bank.request",
    auditResource: "SupplierBankChangeRequest",
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    const parsed = requestSupplierBankChangeInputSchema.parse({
      ...asRecord(input),
      organizationId: ctx.orgId,
      requestedById: ctx.userId,
      metadata: undefined,
    })
    const { claims } = await requireSession()
    const result = await submitSupplierBankChange(parsed, bankScope(ctx, claims))
    revalidateSupplierBankPaths()
    return result
  },
)

export async function requestSupplierBankChangeAction(input: unknown) {
  return requestBankChange(input)
}

function supplierBankDecision(decision: "approve" | "reject") {
  return protect<unknown, SupplierBankChangeListItem>(
    {
      permission: "purchasing.supplier.bank.approve",
      auditResource: "SupplierBankChangeRequest",
      freshAuth: true,
      tenantGuard: "handler-derived",
    },
    async (input, ctx) => {
      const raw = asRecord(input) as { changeRequestId?: unknown; documentHash?: unknown }
      const parsed = approveSupplierBankChangeInputSchema.parse({
        changeRequestId: raw.changeRequestId, organizationId: ctx.orgId, approvedById: ctx.userId,
        documentHash: decision === "approve" ? raw.documentHash : undefined,
      })
      if (!ctx.freshAuth) throw new ForbiddenError()
      const result = await decideSupplierBankChange(parsed.changeRequestId, decision, bankScope(ctx, ctx.freshAuth.claims), parsed.documentHash)
      revalidateSupplierBankPaths()
      return result
    },
  )
}

const approveBankChange = supplierBankDecision("approve")
const rejectBankChange = supplierBankDecision("reject")

export async function approveSupplierBankChangeAction(input: unknown) {
  return approveBankChange(input)
}

export async function rejectSupplierBankChangeAction(input: unknown) {
  return rejectBankChange(input)
}

const approvePayment = protect<unknown, Awaited<ReturnType<typeof confirmPaymentRequestApproval>>>({ permission: "purchasing.ap.payment.approve", auditResource: "SupplierPayment", freshAuth: true, tenantGuard: "handler-derived" }, async (input, ctx) => {
  const parsed = paymentRequestApprovalSchema.parse(input)
  if (!ctx.freshAuth) throw new Error("Fresh payment approval context is unavailable.")
  const result = await confirmPaymentRequestApproval(parsed, { organizationId: ctx.orgId, actorId: ctx.userId, sessionId: ctx.freshAuth.claims.sessionId, sessionToken: ctx.freshAuth.claims.sessionToken })
  revalidateAPPaths()
  return result
})

export async function approveSupplierPaymentAction(input: unknown) { return approvePayment(input) }

const releasePayment = protect<unknown, Awaited<ReturnType<typeof confirmPaymentRelease>>>(
  {
    permission: "purchasing.ap.payment.release",
    auditResource: "SupplierPayment",
    freshAuth: true,
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    const parsed = paymentReleaseCommandSchema.parse(input)
    if (!ctx.freshAuth) throw new Error("Fresh payment recording context is unavailable.")
    const result = await confirmPaymentRelease(parsed, { organizationId: ctx.orgId, actorId: ctx.userId, sessionId: ctx.freshAuth.claims.sessionId, sessionToken: ctx.freshAuth.claims.sessionToken })
    revalidateAPPaths()
    return result
  },
)

export async function releaseSupplierPaymentAction(input: unknown) {
  return releasePayment(input)
}
