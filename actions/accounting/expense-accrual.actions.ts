"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { requireFreshAuth } from "@/lib/security/auth-session"
import { RbacError, requirePermission } from "@/lib/security/rbac"
import { protect } from "@/services/_shared/protect"
import { approveExpenseAccrual, listExpenseAccruals, previewExpenseAccrual, submitExpenseAccrual } from "@/services/accounting/expense-accrual.service"

const read = protect(
  { permission: "accounting.journal.read", auditResource: "ExpenseAccrual", auditAllowed: false,
    module: { moduleSlug: "accounting", surface: "expense-accruals:read", accessIntent: "read", mode: "enforce" } },
  async (input: unknown, ctx) => {
    const { after } = z.object({ after: z.string().trim().min(1).max(80).optional() }).strict().parse(input)
    return listExpenseAccruals(ctx.orgId, after)
  },
)

const submit = protect(
  { permission: "accounting.journal.create", auditResource: "ExpenseAccrual", auditAllowed: false,
    module: { moduleSlug: "accounting", surface: "expense-accruals:submit", accessIntent: "write", mode: "enforce" } },
  async (input: unknown, ctx) => {
    const result = await submitExpenseAccrual({ organizationId: ctx.orgId, actorId: ctx.userId }, input)
    revalidatePath("/[locale]/dashboard/accounting/expenses", "page")
    return result
  },
)

const preview = protect(
  { permission: "accounting.journal.post", auditResource: "ExpenseAccrual", auditAllowed: false,
    module: { moduleSlug: "accounting", surface: "expense-accruals:preview", accessIntent: "write", mode: "enforce" } },
  async (input: unknown, ctx) => {
    const { draftId } = z.object({ draftId: z.string().trim().min(1).max(80) }).strict().parse(input)
    return previewExpenseAccrual({ organizationId: ctx.orgId, actorId: ctx.userId }, draftId)
  },
)

const approve = protect(
  { permission: "accounting.journal.post", auditResource: "ExpenseAccrual", auditAllowed: false, freshAuth: { maxAgeSeconds: 300 },
    module: { moduleSlug: "accounting", surface: "expense-accruals:approve", accessIntent: "write", mode: "enforce" } },
  async (input: unknown, ctx) => {
    const result = await approveExpenseAccrual({ organizationId: ctx.orgId, actorId: ctx.userId }, input, async () => {
      const fresh = await requireFreshAuth(300)
      const current = await requirePermission("accounting.journal.post", { resource: "ExpenseAccrual", auditAllowed: false })
      if (fresh.claims.userId !== ctx.userId || fresh.claims.tenantId !== ctx.orgId || current.userId !== ctx.userId || current.orgId !== ctx.orgId) {
        throw new RbacError("Session identity changed. Refresh and review the expense again.", "UNAUTHENTICATED", 401)
      }
    })
    revalidatePath("/[locale]/dashboard/accounting/expenses", "page")
    revalidatePath("/[locale]/dashboard/accounting/journals", "page")
    revalidatePath("/[locale]/dashboard/accounting/reports/trial-balance", "page")
    revalidatePath("/[locale]/dashboard/accounting/reports/financial-statements", "page")
    return result
  },
)

export async function listExpenseAccrualsAction(input: unknown = {}) {
  return read(input)
}

export async function submitExpenseAccrualAction(input: unknown) {
  return submit(input)
}

export async function previewExpenseAccrualAction(input: unknown) {
  return preview(input)
}

export async function approveExpenseAccrualAction(input: unknown) {
  return approve(input)
}
