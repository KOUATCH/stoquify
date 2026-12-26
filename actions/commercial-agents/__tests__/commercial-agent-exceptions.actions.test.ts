/** @jest-environment node */
import { randomUUID } from "node:crypto"
import { listCommercialAgentReversals, requestCommercialAgentReversal, reviewCommercialAgentReversal } from "../commercial-agent-reversal.actions"
import { listAgentReversals, requestAgentReversal, reviewAgentReversal } from "@/services/commercial-agents/commercial-agent-reversal"
import { listCommercialAgentShortages, requestCommercialAgentShortage, reviewCommercialAgentShortage } from "../commercial-agent-shortage.actions"
import { listAgentShortages, requestAgentShortage, reviewAgentShortage } from "@/services/commercial-agents/commercial-agent-shortage"
import { requireSession, requireFreshAuth, FreshAuthRequiredError } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { listAgentExceptions, openAgentCase, reviewAgentCase } from "@/services/commercial-agents/commercial-agent-exceptions"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { loadCommercialAgentExceptions, openCommercialAgentCase, reviewCommercialAgentCase } from "../commercial-agent-exceptions.actions"
import { listCommercialAgentChanges, requestCommercialAgentChange, reviewCommercialAgentChange } from "../commercial-agent-changes.actions"
import { listAgentChanges, requestAgentChange, reviewAgentChange } from "@/services/commercial-agents/commercial-agent-changes"

jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/security/auth-session", () => ({
  FreshAuthRequiredError: class FreshAuthRequiredError extends Error {}, requireSession: jest.fn(), requireFreshAuth: jest.fn(),
}))
jest.mock("@/lib/security/rbac", () => ({
  isRbacError: () => false, requirePermission: jest.fn(), assertCanUseOrganization: jest.fn(),
  canUsePermission: (ctx: { permissions: string[] }, permission: string) => ctx.permissions.includes(permission),
}))
jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn() }))
jest.mock("@/services/commercial-agents/commercial-agent-exceptions", () => ({
  listAgentExceptions: jest.fn(), openAgentCase: jest.fn(), reviewAgentCase: jest.fn(),
}))
jest.mock("@/services/commercial-agents/commercial-agent-changes", () => ({
  listAgentChanges: jest.fn(), requestAgentChange: jest.fn(), reviewAgentChange: jest.fn(),
}))
jest.mock("@/services/commercial-agents/commercial-agent-reversal", () => ({
  listAgentReversals: jest.fn(), requestAgentReversal: jest.fn(), reviewAgentReversal: jest.fn(),
}))
jest.mock("@/services/commercial-agents/commercial-agent-shortage", () => ({
  listAgentShortages: jest.fn(), requestAgentShortage: jest.fn(), reviewAgentShortage: jest.fn(),
}))

const actor = { orgId: "org", userId: "user", sessionId: randomUUID(), sessionToken: randomUUID() }
const claims = { tenantId: actor.orgId, userId: actor.userId, sessionId: actor.sessionId, sessionToken: actor.sessionToken }
const permissions = ["COMMERCIAL_AGENTS_READ", "AGENT_SETTLEMENTS_CREATE", "pos.use"]
const context = { orgId: actor.orgId, userId: actor.userId, permissions, roles: [], isSuperUser: false }
const input = { reference: "INC-1", category: "UNKNOWN_BATCH", agentId: "agent", posSessionId: "shift", dispatchId: "trip",
  description: "Unreadable batch identifier", evidenceReference: "LABEL-9", itemId: "item", quantity: "2", businessDate: "2026-06-09" }

beforeEach(() => {
  jest.resetAllMocks()
  ;(requirePermission as jest.Mock).mockResolvedValue(context)
  ;(requireSession as jest.Mock).mockResolvedValue({ claims })
  ;(requireFreshAuth as jest.Mock).mockResolvedValue({ claims: { ...claims, lastAuthAt: Date.now() } })
  jest.mocked(observeModuleAccess).mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof observeModuleAccess>>)
  jest.mocked(openAgentCase).mockResolvedValue({ id: "incident" })
})

test("limits the cashier register to self and binds a report to the server session", async () => {
  expect(await loadCommercialAgentExceptions({ page: 0 })).toMatchObject({ success: true })
  expect(listAgentExceptions).toHaveBeenCalledWith(expect.objectContaining({
    organizationId: "org", userId: "user", readAllSettlements: false, readSettlements: true,
  }), { page: 0 })
  expect(await openCommercialAgentCase(input)).toMatchObject({ success: true, data: { id: "incident" } })
  expect(requirePermission).toHaveBeenLastCalledWith("AGENT_SETTLEMENTS_CREATE", expect.anything())
  expect(observeModuleAccess).toHaveBeenCalledWith(expect.objectContaining({ moduleSlug: "commercial_agents", mode: "enforce", accessIntent: "write" }))
  expect(openAgentCase).toHaveBeenCalledWith(actor, input)
})

test("denies missing POS authority, switched organizations and forged staff or trace evidence", async () => {
  ;(requirePermission as jest.Mock).mockResolvedValueOnce({ ...context, permissions: permissions.slice(0, 2) })
  expect(await openCommercialAgentCase(input)).toMatchObject({ success: false, status: 403 })
  ;(requireSession as jest.Mock).mockResolvedValueOnce({ claims: { ...claims, tenantId: "other" } })
  expect(await openCommercialAgentCase(input)).toMatchObject({ success: false, status: 403 })
  for (const patch of [{ userId: "other" }, { locationId: "other" }, { batchNumber: "guess" }, { quantity: "0" }, { reference: "Auto:fake" }]) {
    expect(await openCommercialAgentCase({ ...input, ...patch })).toMatchObject({ success: false })
  }
  expect(openAgentCase).not.toHaveBeenCalled()
})

test("requires reviewer permission and evidence and refuses a documentary release of quarantined stock", async () => {
  const request = { settlementId: "day", category: "QUARANTINE", reason: "Reviewed", evidenceReference: "LAB-1" }
  expect(await reviewCommercialAgentCase(request)).toMatchObject({ success: false })
  expect(requirePermission).toHaveBeenLastCalledWith("AGENT_TRANSACTIONS_RECONCILE", expect.anything())
  expect(await reviewCommercialAgentCase({ ...request, category: "PRICE", evidenceReference: "" })).toMatchObject({ success: false })
  expect(await reviewCommercialAgentCase({ ...request, category: "PRICE", caseId: "other" })).toMatchObject({ success: false })
  expect(reviewAgentCase).not.toHaveBeenCalled()
})

test("limits approved changes to the trusted actor and refuses invented stock or accounting evidence", async () => {
  const request = { settlementId: "approved", dispatchLineId: "line", reference: "QA-1", operation: "RELEASE", version: "v1",
    condition: "DAMAGED", quantity: "1", reason: "Quality cleared", evidenceReference: "LAB-01" }
  expect(await listCommercialAgentChanges({ page: 0 })).toMatchObject({ success: true })
  expect(listAgentChanges).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org", readAllSettlements: false }),
    permissions, { page: 0 })
  for (const patch of [{ locationId: "other" }, { carryingValue: "5" }, { journalEntryId: "other" },
    { approvedById: "other" }, { quantity: "0" }, { quantity: "0.1234" }, { reason: "" }, { evidenceReference: " " }]) {
    expect(await requestCommercialAgentChange({ ...request, ...patch })).toMatchObject({ success: false })
  }
  ;(requirePermission as jest.Mock).mockResolvedValueOnce({ ...context, permissions: ["COMMERCIAL_AGENTS_READ"] })
  expect(await requestCommercialAgentChange(request)).toMatchObject({ success: false, status: 403 })
  expect(requestAgentChange).not.toHaveBeenCalled()
  expect(await requestCommercialAgentChange(request)).toMatchObject({ success: true })
  expect(requestAgentChange).toHaveBeenCalledWith(actor, request)
})

test("binds shortage requests to the cashier and rejects cross-site inputs, invented journals and unsigned charges", async () => {
  const request = { operation: "RECOVER", settlementId: "day", version: "v1", dispatchLineId: "line",
    quantity: "2", posSessionId: "shift", inspected: true, reference: "FOUND", reason: "Physical inspection", evidenceReference: "QS-3" }
  expect(await listCommercialAgentShortages({ page: 0 })).toMatchObject({ success: true })
  expect(listAgentShortages).toHaveBeenCalledWith(expect.objectContaining({ organizationId: actor.orgId,
    userId: actor.userId, readAllSettlements: false }), permissions, { page: 0 })
  for (const patch of [{ inspected: false }, { locationId: "other" }, { requestedById: "other" }, { journalEntryId: "other" },
    { stockEventId: "other" }, { quantity: "-1" }, { quantity: "0.0001" }, { operation: "REPAY" }, { version: "" }]) {
    expect(await requestCommercialAgentShortage({ ...request, ...patch })).toMatchObject({ success: false })
  }
  const charge = { operation: "CHARGE", settlementId: "day", version: "v1", dispatchLineId: "line", quantity: "2",
    receivableAccountId: "account", reference: "LOSS", reason: "Confirmed liability", evidenceReference: "ACK-7" }
  expect(await requestCommercialAgentShortage({ ...charge, amount: "20" })).toMatchObject({ success: false })
  expect(await requestCommercialAgentShortage({ ...charge, acknowledged: true })).toMatchObject({ success: false })
  ;(requirePermission as jest.Mock).mockResolvedValueOnce({ ...context, permissions: ["COMMERCIAL_AGENTS_READ"] })
  expect(await requestCommercialAgentShortage(request)).toMatchObject({ success: false, status: 403 })
  expect(requestAgentShortage).not.toHaveBeenCalled()
  expect(await requestCommercialAgentShortage(request)).toMatchObject({ success: true })
  expect(requestAgentShortage).toHaveBeenCalledWith(actor, request)
})

test("scopes the reversal queue and forbids choosing inventory or journal effects in a request", async () => {
  expect(await listCommercialAgentReversals({ page: 0, scope: "ALL" })).toMatchObject({ success: true })
  expect(listAgentReversals).toHaveBeenCalledWith(expect.objectContaining({ organizationId: actor.orgId, userId: actor.userId,
    readAllSettlements: false }), permissions, { page: 0, scope: "ALL" })
  const request = { sourceId: "payment", version: "v1", reference: "UNDO-1", operation: "REPAY", confirmed: true,
    reason: "Receipt returned by bank", evidenceReference: "BANK-49" }
  for (const patch of [{ organizationId: "other" }, { requestedById: "other" }, { amount: "20" }, { quantity: "1" },
    { operation: "SALE" }, { operation: "DISPUTE" }, { journalEntryId: "forged" }, { confirmed: false }, { evidenceReference: " " }]) {
    expect(await requestCommercialAgentReversal({ ...request, ...patch })).toMatchObject({ success: false })
  }
  ;(requireFreshAuth as jest.Mock).mockRejectedValueOnce(new FreshAuthRequiredError())
  expect(await requestCommercialAgentReversal(request)).toMatchObject({ success: false })
  expect(requireFreshAuth).toHaveBeenCalledWith(300)
  expect(requestAgentReversal).not.toHaveBeenCalled()
  expect(await requestCommercialAgentReversal(request)).toMatchObject({ success: true })
  expect(requestAgentReversal).toHaveBeenCalledWith(actor, request)
})

test("requires a fresh matching session and explicit confirmation to approve a reversal", async () => {
  const request = { reversalId: "request", decision: "APPROVED", reason: "Original goods still on site", evidenceReference: "COUNT-2" }
  ;(requireFreshAuth as jest.Mock).mockResolvedValueOnce({ claims: { ...claims, sessionId: "other" } })
  expect(await reviewCommercialAgentReversal({ ...request, confirmed: true })).toMatchObject({ success: false })
  expect(await reviewCommercialAgentReversal(request)).toMatchObject({ success: false })
  expect(await reviewCommercialAgentReversal({ ...request, confirmed: true, stockEventId: "other" })).toMatchObject({ success: false })
  expect(reviewAgentReversal).not.toHaveBeenCalled()
  expect(await reviewCommercialAgentReversal({ ...request, confirmed: true })).toMatchObject({ success: true })
  expect(reviewAgentReversal).toHaveBeenCalledWith(actor, { ...request, confirmed: true })
  expect(requirePermission).toHaveBeenLastCalledWith("AGENT_TRANSACTIONS_RECONCILE", expect.anything())
})

test("requires same-session fresh identity and a separate server-controlled shortage decision", async () => {
  const decision = { shortageId: "loss", decision: "APPROVED", reason: "Reviewed evidence", evidenceReference: "PROOF-03" }
  ;(requireFreshAuth as jest.Mock).mockRejectedValueOnce(new FreshAuthRequiredError())
  expect(await reviewCommercialAgentShortage(decision)).toMatchObject({ success: false })
  expect(requireFreshAuth).toHaveBeenCalledWith(300)
  ;(requireFreshAuth as jest.Mock).mockResolvedValueOnce({ claims: { ...claims, userId: "different" } })
  expect(await reviewCommercialAgentShortage(decision)).toMatchObject({ success: false })
  expect(await reviewCommercialAgentShortage({ ...decision, amount: "100" })).toMatchObject({ success: false })
  expect(reviewAgentShortage).not.toHaveBeenCalled()
  expect(await reviewCommercialAgentShortage(decision)).toMatchObject({ success: true })
  expect(reviewAgentShortage).toHaveBeenCalledWith(actor, decision)
  expect(requirePermission).toHaveBeenLastCalledWith("AGENT_TRANSACTIONS_RECONCILE", expect.anything())
})

test("requires current identity, review authority and a strict decision without client-selected effects", async () => {
  const decision = { changeId: "change", decision: "APPROVED", reason: "Verified receipt", evidenceReference: "CHECK-1" }
  ;(requireFreshAuth as jest.Mock).mockRejectedValueOnce(new FreshAuthRequiredError())
  expect(await reviewCommercialAgentChange(decision)).toMatchObject({ success: false })
  expect(requireFreshAuth).toHaveBeenCalledWith(300)
  ;(requireFreshAuth as jest.Mock).mockResolvedValueOnce({ claims: { ...claims, userId: "someone-else" } })
  expect(await reviewCommercialAgentChange(decision)).toMatchObject({ success: false })
  expect(await reviewCommercialAgentChange({ ...decision, operation: "DISPOSE" })).toMatchObject({ success: false })
  expect(await reviewCommercialAgentChange({ ...decision, evidenceReference: "" })).toMatchObject({ success: false })
  expect(reviewAgentChange).not.toHaveBeenCalled()
  expect(await reviewCommercialAgentChange(decision)).toMatchObject({ success: true })
  expect(requirePermission).toHaveBeenLastCalledWith("AGENT_TRANSACTIONS_RECONCILE", expect.anything())
  expect(reviewAgentChange).toHaveBeenCalledWith(actor, decision)
})
