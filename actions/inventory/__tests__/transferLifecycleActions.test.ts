/** @jest-environment node */
import { executeTransferCommand, getTransferDetail } from "../transferLifecycleActions"
import { requirePermission } from "@/lib/security/rbac"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { transitionStockTransfer, loadTransferDetail, transferWorkflowAvailability } from "@/services/inventory/inventory-transfer-lifecycle.service"
import { readRetainedTransferItemIds } from "@/services/inventory/transfer-item-custody-policy"
import { readTransferTracking } from "@/services/inventory/transfer-tracking-read.service"
import { transferSiteAccess } from "@/services/inventory/transfer-site-authority"
import { errorHandler } from "@/lib/error-handling/error-handler"
import { BusinessRuleError, ConflictError, ForbiddenError, ApplicationError } from "@/services/_shared/action-errors"
import { revalidateTag } from "next/cache"
jest.mock("@/services/inventory/transfer-tracking-read.service", () => ({
  ...jest.requireActual("@/services/inventory/transfer-tracking-read.service"), readTransferTracking: jest.fn(),
}))
jest.mock("@/prisma/db", () => ({ db: {} }))
jest.mock("@/services/inventory/transfer-item-custody-policy", () => ({ readRetainedTransferItemIds: jest.fn() }))
jest.mock("@/services/inventory/transfer-site-authority", () => ({ transferSiteAccess: jest.fn() }))
jest.mock("@/lib/error-handling", () => jest.requireActual("@/lib/error-handling/server-action-wrapper"))
jest.mock("@/lib/security/rbac", () => ({
  requirePermission: jest.fn(), hasRbacPermission: jest.requireActual("@/lib/security/rbac-permissions").hasRbacPermission,
}))
jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn() }))
jest.mock("@/services/inventory/inventory-transfer-lifecycle.service", () => ({ transitionStockTransfer: jest.fn(), loadTransferDetail: jest.fn(), transferWorkflowAvailability: jest.fn() }))
jest.mock("@/services/inventory/inventory-read.service", () => ({ toLocationTransferDTO: (value: unknown) => value }))
jest.mock("@/services/inventory/inventory-transfer-activity.service", () => ({ readTransferActivity: async () => [] }))
jest.mock("next/cache", () => ({ revalidateTag: jest.fn(), revalidatePath: jest.fn() }))
const input = { organizationId: "org", transferId: "transfer", operation: "SUBMIT" as const, requestId: "request", expectedUpdatedAt: "2026-09-12T10:00:00.000Z" }
beforeEach(() => {
  jest.clearAllMocks()
  ;(readTransferTracking as jest.Mock).mockResolvedValue([])
  ;(readRetainedTransferItemIds as jest.Mock).mockResolvedValue(new Set())
  ;(transferSiteAccess as jest.Mock).mockResolvedValue({ source: true, destination: true })
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["SUBMIT"] })
  jest.spyOn(errorHandler, "handle").mockResolvedValue({ handled: true } as any)
  ;(requirePermission as jest.Mock).mockResolvedValue({ orgId: "org", userId: "real-actor", permissions: ["inventory.stock.transfer"] })
  ;(observeModuleAccess as jest.Mock).mockResolvedValue({ allowed: true })
  ;(transitionStockTransfer as jest.Mock).mockResolvedValue({ transfer: { id: "transfer" }, replayed: false })
  ;(loadTransferDetail as jest.Mock).mockResolvedValue({ id: "transfer", lines: [] })
})
it("uses fresh server identity and enforced module write access", async () => {
  await executeTransferCommand({ ...input, actorId: "forged" } as any)
  expect(transitionStockTransfer).toHaveBeenCalledWith({ ...input, actorId: "real-actor" })
  expect(requirePermission).toHaveBeenCalledWith("inventory.stock.transfer", expect.objectContaining({ resourceId: "transfer" }))
  expect(observeModuleAccess).toHaveBeenCalledWith(expect.objectContaining({ mode: "enforce", accessIntent: "write", organizationId: "org" }))
  expect(revalidateTag).toHaveBeenCalledWith("inventory")
})
it("rejects a foreign organization before effects", async () => {
  expect(await executeTransferCommand({ ...input, organizationId: "foreign" })).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  expect(transitionStockTransfer).not.toHaveBeenCalled()
})
it("rejects revoked permissions before effects", async () => {
  ;(requirePermission as jest.Mock).mockRejectedValue(new ForbiddenError("Forbidden"))
  expect(await executeTransferCommand(input)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  expect(transitionStockTransfer).not.toHaveBeenCalled()
})
it.each(["APPROVE", "REJECT"] as const)("requires an explicit approval grant before %s enters the writer", async operation => {
  expect(await executeTransferCommand({ ...input, operation })).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  expect(transitionStockTransfer).not.toHaveBeenCalled()
  ;(requirePermission as jest.Mock).mockResolvedValue({
    orgId: "org", userId: "supervisor", permissions: ["inventory.stock.transfer", "inventory.transfer.approve"],
  })
  expect(await executeTransferCommand({ ...input, operation })).toMatchObject({ success: true })
  expect(transitionStockTransfer).toHaveBeenCalledWith({ ...input, operation, actorId: "supervisor" })
})
it("shows approval and rejection only to a source-site actor with both grants", async () => {
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["APPROVE", "REJECT", "CANCEL"] })
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual(["CANCEL"])
  ;(requirePermission as jest.Mock).mockResolvedValue({
    orgId: "org", userId: "supervisor", permissions: ["inventory.stock.transfer", "inventory.transfer.approve"],
  })
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual(["APPROVE", "REJECT", "CANCEL"])
  ;(transferSiteAccess as jest.Mock).mockResolvedValue({ source: false, destination: true })
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual([])
})
it("rejects module denial before effects", async () => {
  ;(observeModuleAccess as jest.Mock).mockResolvedValue({ allowed: false })
  expect(await executeTransferCommand(input)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  expect(transitionStockTransfer).not.toHaveBeenCalled()
})
it("fetches a scoped transfer directly rather than scanning the first history page", async () => {
  await getTransferDetail({ organizationId: "org", transferId: "older-transfer" })
  expect(loadTransferDetail).toHaveBeenCalledWith("org", "older-transfer")
})

it.each([
  new BusinessRuleError("This transfer already contains stock movement quantities and requires reconciliation."),
  new BusinessRuleError("Insufficient available stock for SKU."),
  new BusinessRuleError("An open accounting period is required for this stock movement."),
  new ConflictError("This transfer has changed. Refresh it before continuing."),
])("preserves the actionable dispatch failure through the real inventory wrapper: %s", async error => {
  ;(transitionStockTransfer as jest.Mock).mockRejectedValue(error)
  const result = await executeTransferCommand({ ...input, operation: "DISPATCH" })
  expect(result).toMatchObject({ success: false, error: { code: error.code, userMessage: error.message } })
  expect(revalidateTag).not.toHaveBeenCalled()
})
it("does not expose private application-error details", async () => {
  ;(transitionStockTransfer as jest.Mock).mockRejectedValue(new ApplicationError("INTERNAL_ERROR", "private database detail", 500, false))
  const result = await executeTransferCommand(input)
  expect(result.success).toBe(false)
  expect(JSON.stringify(result.error)).not.toContain("private database detail")
})
it("keeps unexpected failures private", async () => {
  ;(transitionStockTransfer as jest.Mock).mockRejectedValue(new Error("private database detail"))
  const result = await executeTransferCommand(input)
  expect(result.success).toBe(false)
  expect(JSON.stringify(result.error)).not.toContain("private database detail")
})

it.each([false, true])("preserves a committed transfer result when cache refresh fails (replayed=%s)", async replayed => {
  ;(transitionStockTransfer as jest.Mock).mockResolvedValue({ transfer: { id: "transfer" }, replayed })
  ;(revalidateTag as jest.Mock).mockImplementationOnce(() => { throw new Error("private cache failure") })
  expect(await executeTransferCommand(input)).toMatchObject({ success: true, data: { transfer: { id: "transfer" }, replayed } })
  expect(transitionStockTransfer).toHaveBeenCalledTimes(1)
})

it("withholds dispatch for an entire transfer when a single line requires tracking", async () => {
  ;(loadTransferDetail as jest.Mock).mockResolvedValue({ id: "transfer", lines: [
    { id: "ordinary", item: {} }, { id: "tracked", item: { trackBatches: true } },
  ] })
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["DISPATCH", "CANCEL"] })
  const result = await getTransferDetail({ organizationId: "org", transferId: "transfer" })
  expect(result.data?.allowedOperations).toEqual(["CANCEL"])
})

it("offers receipt on a mixed transfer only while an ordinary line remains outstanding", async () => {
  const lines = [
    { id: "ordinary", item: {}, shippedQuantity: 1, receivedQuantity: 0 },
    { id: "tracked", item: { trackExpiry: true }, shippedQuantity: 5, receivedQuantity: 0 },
  ]
  ;(loadTransferDetail as jest.Mock).mockResolvedValue({ id: "transfer", lines })
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["RECEIVE"] })
  ;(transferSiteAccess as jest.Mock).mockResolvedValue({ source: false, destination: true })
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual(["RECEIVE"])
  lines[0].receivedQuantity = 1
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual([])
})

it("denies detail when neither endpoint belongs to a scoped actor", async () => {
  ;(transferSiteAccess as jest.Mock).mockResolvedValue({ source: false, destination: false })
  expect(await getTransferDetail(input)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  expect(transferWorkflowAvailability).not.toHaveBeenCalled()
  expect(readTransferTracking).not.toHaveBeenCalled()
})

it("scopes current site balances and enables native receipt only for eligible outstanding allocations", async () => {
  const site = { source: false, destination: true }
  const line = { id: "native", itemId: "item", item: {}, shippedQuantity: 2, receivedQuantity: 0 }
  ;(loadTransferDetail as jest.Mock).mockResolvedValue({ id: input.transferId, status: "IN_TRANSIT", lines: [line] })
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["RECEIVE"] })
  ;(transferSiteAccess as jest.Mock).mockResolvedValue(site)
  const held = { lineId: line.id, allocationId: "past", inTransitQuantity: 1, receiptHold: "EXPIRED" }
  ;(readTransferTracking as jest.Mock).mockResolvedValue([held, { ...held, allocationId: "mismatch", receiptHold: "CURRENCY_CHANGED" }])
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual([])
  expect(readTransferTracking).toHaveBeenCalledWith(input.organizationId, input.transferId, site)
  ;(readTransferTracking as jest.Mock).mockResolvedValue([held, { lineId: line.id, allocationId: "usable", inTransitQuantity: 1 }])
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual(["RECEIVE"])
})

it("retains the dispatch hold and identifies the line after its tracking policy is removed", async () => {
  const line = {
    id: "line-id", itemId: "item-id", shippedQuantity: 2, receivedQuantity: 0,
    item: { trackSerialNumbers: false, trackBatches: false, trackExpiry: false },
  }
  ;(loadTransferDetail as jest.Mock).mockResolvedValue({ id: "transfer", lines: [line] })
  ;(readRetainedTransferItemIds as jest.Mock).mockResolvedValue(new Set([line.itemId]))
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["DISPATCH", "CANCEL"] })
  expect((await getTransferDetail(input)).data).toMatchObject({
    retainedCustodyLineIds: [line.id], allowedOperations: ["CANCEL"],
  })
  ;(transferWorkflowAvailability as jest.Mock).mockResolvedValue({ allowedOperations: ["RECEIVE"] })
  expect((await getTransferDetail(input)).data?.allowedOperations).toEqual([])
  expect(readRetainedTransferItemIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "transfer" }), [line.itemId])
})
