"use server"

import { inventoryAction, type ServerActionResult } from "@/lib/error-handling"
import { hasRbacPermission, requirePermission } from "@/lib/security/rbac"
import { ZodError } from "zod"
import { canonicalErrorToServerActionError, normalizeToCanonicalError } from "@/lib/error-handling/canonical"
import { ForbiddenError, isApplicationError } from "@/services/_shared/action-errors"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { loadTransferDetail, transferWorkflowAvailability, transitionStockTransfer } from "@/services/inventory/inventory-transfer-lifecycle.service"
import { toLocationTransferDTO } from "@/services/inventory/inventory-read.service"
import { readRetainedTransferCustody, readTransferTracking } from "@/services/inventory/transfer-tracking-read.service"
import { trackedTransferDispatchEnabled } from "@/services/inventory/transfer-tracking-feature"
import { transferSiteAccess } from "@/services/inventory/transfer-site-authority"
import { readTransferActivity } from "@/services/inventory/inventory-transfer-activity.service"
import { canReceiveTransferAllocation, requiresTransferApproval, requiresTransferCustody, type TransferCommand, type TransferDetail } from "@/types/transferLifecycle"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"

// Preserve safe business-rule explanations through the older inventory wrapper.
function withTransferErrors<I, O>(action: (input: I) => Promise<ServerActionResult<O>>) {
  return async (input: I): Promise<ServerActionResult<O>> => {
    try { return await action(input) } catch (error) {
      if (!isApplicationError(error) && !(error instanceof ZodError)) throw error
      return { success: false, error: canonicalErrorToServerActionError(normalizeToCanonicalError(error)) }
    }
  }
}

async function transferAccess(organizationId: string, transferId: string, write: boolean) {
  const ctx = await requirePermission(write ? "inventory.stock.transfer" : "inventory.levels.read", {
    resource: "StockTransfer", resourceId: transferId, auditAllowed: true,
  })
  if (organizationId !== ctx.orgId) throw new ForbiddenError("Organization mismatch")
  const decision = await observeModuleAccess({
    organizationId: ctx.orgId, userId: ctx.userId, actorPermissions: ctx.permissions,
    moduleSlug: "inventory", surfaceType: "action", surface: `inventory.transfer.${write ? "transition" : "detail"}`,
    accessIntent: write ? "write" : "read", mode: "enforce", audit: true,
  })
  if (!decision.allowed) throw new ForbiddenError("Inventory module is not available for this organization")
  return ctx
}

export const getTransferDetail = inventoryAction(withTransferErrors(async (input: {
  organizationId: string; transferId: string
}): Promise<ServerActionResult<TransferDetail>> => {
  const ctx = await transferAccess(input.organizationId, input.transferId, false)
  const transfer = await loadTransferDetail(ctx.orgId, input.transferId)
  const site = await transferSiteAccess(ctx, ctx.orgId, transfer)
  if (!site.source && !site.destination) throw new ForbiddenError("This transfer is outside your assigned sites.")
  const history = await readTransferActivity(ctx.orgId, input.transferId)
  const dto = toLocationTransferDTO(transfer)
  const dispatched = history.find(entry => entry.operation === "DISPATCH")
  if (dispatched) dto.shippedDate = new Date(dispatched.occurredAt)
  const availability = await transferWorkflowAvailability(transfer, ctx.userId)
  const retained = await readRetainedTransferCustody(transfer, dto.lines)
  const retainedCustodyLineIds = dto.lines.filter(line => retained.has(line.itemId)).map(line => line.id)
  const trackedDispatchEnabled = trackedTransferDispatchEnabled()
  const tracking = ["IN_TRANSIT", "PARTIALLY_RECEIVED", "COMPLETED"].includes(transfer.status)
    ? await readTransferTracking(ctx.orgId, transfer.id, site) : []
  const latest = [...history].reverse()
  const submission = latest.find(event => event.operation === "SUBMIT")
  const approvedSelection = !!submission && latest.find(event => event.operation === "APPROVE")?.custodySubmissionId === submission.id
  const allowedOperations = hasRbacPermission(ctx.permissions, "inventory.stock.transfer")
    ? availability.allowedOperations.filter(operation => {
        if (requiresTransferApproval(operation)) return site.source && hasRbacPermission(ctx.permissions, "inventory.transfer.approve")
        if (operation === "DISPATCH") return site.source && dto.lines.every(line =>
          !retained.has(line.itemId) && (!requiresTransferCustody(line.item) || (trackedDispatchEnabled && approvedSelection
            && submission?.lines.some(selected => selected.lineId === line.id && selected.allocations?.length))))
        if (operation === "RECEIVE") return site.destination && dto.lines.some(line =>
          (line.shippedQuantity ?? 0) > (line.receivedQuantity ?? 0) &&
          (tracking.some(row => row.lineId === line.id && canReceiveTransferAllocation(row)) ||
            (!tracking.some(row => row.lineId === line.id) && !requiresTransferCustody(line.item) && !retained.has(line.itemId))))
        return site.source
      })
    : []
  return { success: true, data: { transfer: dto, history, retainedCustodyLineIds, tracking, trackedDispatchEnabled, blockingIssue: availability.blockingIssue,
    allowedOperations,
  } }
}), { actionName: "getTransferDetail", component: "InventoryTransfers" })

export const executeTransferCommand = inventoryAction(withTransferErrors(async (input: TransferCommand) => {
  const ctx = await transferAccess(input.organizationId, input.transferId, true)
  if (requiresTransferApproval(input.operation) && !hasRbacPermission(ctx.permissions, "inventory.transfer.approve")) {
    throw new ForbiddenError("Transfer approval permission is required.")
  }
  const result = await transitionStockTransfer({ ...input, organizationId: ctx.orgId, actorId: ctx.userId })
  revalidateAfterCommit({
    tags: ["transfers", `transfers-${ctx.orgId}`, `transfer-${input.transferId}`, "inventory", `inventory-${ctx.orgId}`],
    paths: [{ path: "/[locale]/dashboard/inventory/transfers", type: "layout" }, "/[locale]/dashboard/inventory"],
  })
  return { success: true, data: { transfer: toLocationTransferDTO(result.transfer), replayed: result.replayed } }
}), { actionName: "executeTransferCommand", component: "InventoryTransfers",
  businessContext: { domain: "inventory", operation: "update", resourceType: "stock_transfer", criticalOperation: true },
})
