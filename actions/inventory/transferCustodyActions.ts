"use server"

import { requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import type { ServerActionResult } from "@/lib/error-handling/types"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import type { CustodyScope } from "@/services/inventory/transfer-custody-authority"
import {
  custodyDetailInput,
  custodyListInput,
  custodyRequestInput,
  custodyCompletionInput,
  readTransferCustody,
  listTransferCustody,
  recordTransferCustody,
} from "@/services/inventory/transfer-custody.service"

async function run<T>(
  permission: string,
  execute: (scope: CustodyScope) => Promise<T>,
): Promise<ServerActionResult<T>> {
  try {
    const actor = await requirePermission(permission, { resource: "StockTransfer", auditAllowed: true })
    const { claims } = await requireSession()
    if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId)
      throw new ForbiddenError("Current inventory authority is required.")
    return {
      success: true,
      data: await execute({
        organizationId: actor.orgId,
        actorId: actor.userId,
        sessionId: claims.sessionId,
        sessionToken: claims.sessionToken,
      }),
    }
  } catch (error) {
    return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
  }
}

export async function getTransferCustodyReview(input: unknown) {
  return run("inventory.levels.read", (scope) => readTransferCustody(custodyDetailInput.parse(input), scope))
}
export async function listTransferCustodyReviews(input: unknown) {
  return run("inventory.levels.read", (scope) => listTransferCustody(custodyListInput.parse(input), scope))
}
export async function requestTransferCustodyReview(input: unknown) {
  return run("inventory.stock.transfer", async (scope) => {
    const command = custodyRequestInput.parse(input)
    const result = await recordTransferCustody("request", command, scope)
    revalidateAfterCommit({ tags: [`transfers-${scope.organizationId}`, `transfer-${command.transferId}`] })
    return result
  })
}
export async function completeVerifiedTransferReceipt(input: unknown) {
  return run("inventory.transfer.approve", async (scope) => {
    const command = custodyCompletionInput.parse(input)
    const result = await recordTransferCustody("complete", command, scope)
    revalidateAfterCommit({
      tags: [
        `transfers-${scope.organizationId}`,
        `transfer-${command.transferId}`,
        `inventory-${scope.organizationId}`,
      ],
      paths: [{ path: "/[locale]/dashboard/inventory/transfers", type: "layout" }, "/[locale]/dashboard/inventory"],
    })
    return result
  })
}

export async function recordTransferCustodyFinding(input: unknown) {
  return run("inventory.transfer.approve", async (scope) => {
    const command = custodyCompletionInput.parse(input)
    const result = await recordTransferCustody("finding", command, scope)
    revalidateAfterCommit({ tags: [`transfers-${scope.organizationId}`, `transfer-${command.transferId}`] })
    return result
  })
}
