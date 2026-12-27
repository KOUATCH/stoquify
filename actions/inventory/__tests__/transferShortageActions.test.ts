/** @jest-environment node */
import { requirePermission } from "@/lib/security/rbac"
import { FreshAuthRequiredError, requireFreshAuth, requireSession } from "@/lib/security/auth-session"
import { readTransferShortages, recordTransferShortage } from "@/services/inventory/transfer-shortage.service"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import { ConflictError } from "@/services/_shared/action-errors"
import { executeTransferShortage, getTransferShortages } from "../transferShortageActions"

jest.mock("@/lib/security/rbac", () => ({requirePermission: jest.fn()}))
jest.mock("@/lib/security/auth-session", () => ({
  FreshAuthRequiredError: class FreshAuthRequiredError extends Error {}, requireFreshAuth: jest.fn(), requireSession: jest.fn(),
}))
jest.mock("@/services/inventory/transfer-shortage.service", () => ({readTransferShortages: jest.fn(), recordTransferShortage: jest.fn()}))
jest.mock("@/services/_shared/cache-revalidation", () => ({ revalidateAfterCommit: jest.fn() }))
const target = { organizationId: "tenant", transferId: "shipped" }
const open = { ...target, allocationId: "unit", requestId: "req", reason: "Seal broken at receiving", expectedUpdatedAt: "2026-11-20T09:00:00Z", operation: "REPORT" as const, quantity: "1" }
const post = { ...target, allocationId: "unit", requestId: "post", reason: "Approved original carrying cost", expectedUpdatedAt: open.expectedUpdatedAt, operation: "WRITE_OFF" as const, caseId: "case" }
const verified = { claims: {userId:"actor", tenantId:"tenant", sessionId:"session", sessionToken:"fixture"} }
beforeEach(() => {
  jest.clearAllMocks()
  ;(requirePermission as jest.Mock).mockResolvedValue({userId:"actor",orgId:"tenant"})
  ;(requireSession as jest.Mock).mockResolvedValue(verified)
  ;(requireFreshAuth as jest.Mock).mockResolvedValue(verified)
  ;(recordTransferShortage as jest.Mock).mockResolvedValue({caseId:"case",status:"REPORTED",replayed:false})
})
it("binds scope to the current session and refreshes only after the accepted report", async () => {
  expect(await executeTransferShortage(open)).toMatchObject({ success:true, data: {caseId:"case"} })
  expect(requirePermission).toHaveBeenCalledWith("inventory.stock.transfer", expect.objectContaining({resourceId:target.transferId}))
  expect(recordTransferShortage).toHaveBeenCalledWith(open,{organizationId:"tenant",actorId:"actor",sessionId:"session",sessionToken:"fixture"})
  expect(revalidateAfterCommit).toHaveBeenCalledTimes(1)
  expect(requireFreshAuth).not.toHaveBeenCalled()
})
it.each(["CONFIRM", "DISMISS"] as const)("requires the independent inventory approval grant for %s", async operation => {
  await executeTransferShortage({...post, operation})
  expect(requirePermission).toHaveBeenCalledWith("inventory.transfer.approve", expect.anything())
  expect(requireFreshAuth).not.toHaveBeenCalled()
})
it("requires the finance posting grant and fresh assurance for write-off", async () => {
  await executeTransferShortage(post)
  expect(requirePermission).toHaveBeenCalledWith("accounting.journal.post", expect.anything())
  expect(requireFreshAuth).toHaveBeenCalledWith(300)
  expect(recordTransferShortage).toHaveBeenCalledTimes(1)
})
it("returns an actionable step-up requirement and performs no effects when finance assurance is missing", async () => {
  ;(requireFreshAuth as jest.Mock).mockRejectedValueOnce(new FreshAuthRequiredError())
  expect(await executeTransferShortage(post)).toMatchObject({success:false,error:{code:"FRESH_AUTH_REQUIRED"}})
  expect(recordTransferShortage).not.toHaveBeenCalled()
  expect(revalidateAfterCommit).not.toHaveBeenCalled()
})
it("rejects foreign tenants and mismatched live identities before reading custody", async () => {
  expect(await getTransferShortages({...target,organizationId:"other"})).toMatchObject({success:false,error:{code:"FORBIDDEN"}})
  ;(requireSession as jest.Mock).mockResolvedValueOnce({claims:{...verified.claims,userId:"former-actor"}})
  expect(await getTransferShortages(target)).toMatchObject({success:false,error:{code:"FORBIDDEN"}})
  expect(readTransferShortages).not.toHaveBeenCalled()
})
it("preserves a stale-decision conflict for recovery without refreshing or repeating effects", async () => {
  ;(recordTransferShortage as jest.Mock).mockRejectedValueOnce(new ConflictError("Refresh the investigation."))
  expect(await executeTransferShortage(post)).toMatchObject({success:false,error:{code:"CONFLICT",userMessage:"Refresh the investigation."}})
  expect(revalidateAfterCommit).not.toHaveBeenCalled()
})
