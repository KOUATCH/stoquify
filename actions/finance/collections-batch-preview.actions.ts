"use server"

import { requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { ForbiddenError, toSafeActionError } from "@/services/_shared/action-errors"
import { previewCollectionsBatchEligibility, readCollectionsBatchOptions } from "@/services/finance/collections-batch-preview.service"

async function collectionsBatchScope() {
  const ctx = await requirePermission("finance.receivables.update", { resource: "CollectionsBatchPreview" })
  const { claims } = await requireSession()
  if (claims.userId !== ctx.userId || claims.tenantId !== ctx.orgId) throw new ForbiddenError("The Finance workspace changed.")
  return { organizationId: ctx.orgId, actorId: ctx.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

export async function readCollectionsBatchOptionsAction(input?: { locationId: string; search: string }) {
  try {
    const data = await readCollectionsBatchOptions(input, await collectionsBatchScope())
    return { success: true as const, data }
  } catch (error) {
    const safe = toSafeActionError(error)
    return { success: false as const, error: safe.error, code: safe.code }
  }
}

export async function previewCollectionsBatchEligibilityAction(input: unknown) {
  try {
    const data = await previewCollectionsBatchEligibility(input, await collectionsBatchScope())
    return { success: true as const, data }
  } catch (error) {
    const safe = toSafeActionError(error)
    return { success: false as const, error: safe.error, code: safe.code }
  }
}
