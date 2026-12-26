"use server"

import { revalidatePath } from "next/cache"
import { requireFreshAuth } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { hasAnyRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { protect } from "@/services/_shared/protect"
import {
  confirmCashDrawerCloseSchema, inspectCashDrawerCloseSchema,
  type CashDrawerCloseReview, type CashDrawerReviewCandidate,
} from "@/services/accounting/postings/cash-drawer-close-posting-contracts"
import {
  listCashDrawerCloseCandidates, postCashDrawerClose, reviewCashDrawerClose,
} from "@/services/accounting/postings/post-cash-drawer-close"

function requireDrawerRead(permissions: readonly string[]) {
  if (!hasAnyRbacPermission(permissions, ["finance.cash-drawer.read", "finance.read"])) {
    throw new ForbiddenError("Cash drawer records are unavailable for this role.")
  }
}

const reviewAuthority = { permission: "accounting.journal.post", auditResource: "CashDrawerClose" }

const list = protect<unknown, CashDrawerReviewCandidate[]>(reviewAuthority, async (_input, ctx) => {
  requireDrawerRead(ctx.permissions)
  return listCashDrawerCloseCandidates({ organizationId: ctx.orgId, actorId: ctx.userId, actorPermissions: ctx.permissions })
})

const inspect = protect<unknown, CashDrawerCloseReview>(reviewAuthority, async (input, ctx) => {
  requireDrawerRead(ctx.permissions)
  const { sessionId } = inspectCashDrawerCloseSchema.parse(input)
  return reviewCashDrawerClose({ organizationId: ctx.orgId, actorId: ctx.userId, actorPermissions: ctx.permissions }, sessionId)
})

const confirm = protect<unknown, CashDrawerCloseReview>({
  ...reviewAuthority, freshAuth: { maxAgeSeconds: 300 }, tenantGuard: "handler-derived",
}, async (input, ctx) => {
  const parsed = confirmCashDrawerCloseSchema.parse(input)
  requireDrawerRead(ctx.permissions)
  if (ctx.freshAuth?.claims.userId !== ctx.userId || ctx.freshAuth.claims.tenantId !== ctx.orgId) {
    throw new ForbiddenError("Session identity changed. Reopen the cash drawer review.")
  }
  const result = await postCashDrawerClose({
    ...parsed, organizationId: ctx.orgId, actorId: ctx.userId, actorPermissions: ctx.permissions,
    lastAuthAt: ctx.freshAuth.lastAuthAt,
    async assertCurrentAuthority() {
      const verified = await requireFreshAuth(300)
      const current = await requirePermission("accounting.journal.post", {
        resource: "CashDrawerClose", resourceId: parsed.sessionId, auditAllowed: false,
      })
      requireDrawerRead(current.permissions)
      if (verified.claims.userId !== ctx.userId || verified.claims.tenantId !== ctx.orgId ||
          current.userId !== ctx.userId || current.orgId !== ctx.orgId) {
        throw new ForbiddenError("Session identity changed. Reopen the cash drawer review.")
      }
      return current.permissions
    },
  })
  if (result.status === "POSTED") {
    for (const locale of ["en", "fr"]) {
      revalidatePath(`/${locale}/dashboard/finance/cash-drawer`)
      revalidatePath(`/${locale}/dashboard/accounting/journals`)
      revalidatePath(`/${locale}/dashboard/accounting/close`)
    }
  }
  return result
})

export async function listCashDrawerCloseCandidatesAction() { return list({}) }
export async function reviewCashDrawerCloseAction(input: unknown) { return inspect(input) }
export async function postCashDrawerCloseAction(input: unknown) { return confirm(input) }
