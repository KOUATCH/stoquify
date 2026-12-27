/** @jest-environment node */
import { randomUUID } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { requireSession } from "@/lib/security/auth-session"
import { requirePermission } from "@/lib/security/rbac"
import { db } from "@/prisma/db"
import { assertCommercialAgentAuthorityInTx } from "@/services/commercial-agents/commercial-agent-access"
import { readAgentHistory } from "@/services/commercial-agents/commercial-agent-history"
import { readAgentRegister } from "@/services/commercial-agents/commercial-agent-register"
import { readCommercialAgentTraceOptions } from "@/services/commercial-agents/commercial-agent-trace"
import { dispatchAgentStock, registerAgentRecall, saveAgentAssignment, submitAgentSettlement } from "@/services/commercial-agents/commercial-agent.service"
import { evaluateModuleAccessInTx, observeModuleAccess } from "@/services/modules/module-entitlement.service"
import {
  dispatchCommercialAgentStock, loadCommercialAgentArchive, loadCommercialAgentRegister,
  loadCommercialAgentTraceOptions, loadCommercialAgentWorkspace, registerCommercialAgentRecall,
  saveCommercialAgentAssignment, submitCommercialAgentSettlement,
} from "../commercial-agent.actions"

jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/security/auth-session", () => ({
  FreshAuthRequiredError: class FreshAuthRequiredError extends Error {}, requireSession: jest.fn(),
}))
jest.mock("@/lib/security/rbac", () => ({
  isRbacError: () => false, requirePermission: jest.fn(), assertCanUseOrganization: jest.fn(),
  canUsePermission: (ctx: { permissions: string[] }, permission: string) => ctx.permissions.includes(permission),
}))
jest.mock("@/prisma/db", () => ({ db: {
  location: { findMany: jest.fn() }, organization: { findUniqueOrThrow: jest.fn() },
  commercialAgent: { findMany: jest.fn() }, user: { findMany: jest.fn() }, item: { findMany: jest.fn() }, pOSSession: { findMany: jest.fn() },
} }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn(), evaluateModuleAccessInTx: jest.fn() }))
jest.mock("@/services/commercial-agents/commercial-agent.service", () => ({
  dispatchAgentStock: jest.fn(), submitAgentSettlement: jest.fn(), organizationBusinessDate: () => "2026-12-16",
  registerAgentRecall: jest.fn(), saveAgentAssignment: jest.fn(), commercialDispatchLocationFilter: { type: { in: ["WAREHOUSE"] } },
}))
jest.mock("@/services/commercial-agents/commercial-agent-history", () => ({ readAgentHistory: jest.fn() }))
jest.mock("@/services/commercial-agents/commercial-agent-register", () => ({ readAgentRegister: jest.fn() }))
jest.mock("@/services/commercial-agents/commercial-agent-trace", () => ({ readCommercialAgentTraceOptions: jest.fn() }))

const orgId = "org"
const userId = "staff"
const actor = { orgId, userId, sessionId: randomUUID(), sessionToken: randomUUID() }
const claims = { userId, tenantId: orgId, sessionId: actor.sessionId, sessionToken: actor.sessionToken }
const permissions = ["COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_CREATE", "AGENT_SETTLEMENTS_CREATE", "pos.use"]
const ctx = { orgId, userId, isSuperUser: false, roles: [{ code: "CASHIER" }], permissions }
const context = requirePermission as jest.Mock
const session = requireSession as jest.Mock
const authorize = evaluateModuleAccessInTx as jest.Mock
const sites = db.location.findMany as jest.Mock
const request = { agentId: "agent", sourceLocationId: "factory", businessDate: "2026-12-16", reference: "ISSUE-01",
  lines: [{ itemId: "product", quantity: "2" }] }

beforeEach(() => {
  jest.resetAllMocks()
  context.mockResolvedValue(ctx)
  session.mockResolvedValue({ claims })
  authorize.mockResolvedValue({ allowed: true })
  sites.mockResolvedValue([{ id: "factory" }])
  jest.mocked(observeModuleAccess).mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof observeModuleAccess>>)
  jest.mocked(dispatchAgentStock).mockResolvedValue({ id: "dispatch" })
})

test("binds the stock command to authenticated staff and retains the server session only inside the service", async () => {
  const result = await dispatchCommercialAgentStock(request)
  expect(result).toMatchObject({ success: true, data: { id: "dispatch" } })
  expect(context).toHaveBeenCalledWith("AGENT_TRANSACTIONS_CREATE", expect.anything())
  expect(observeModuleAccess).toHaveBeenCalledWith(expect.objectContaining({
    organizationId: orgId, userId, moduleSlug: "commercial_agents", accessIntent: "write", mode: "enforce",
  }))
  expect(dispatchAgentStock).toHaveBeenCalledWith(actor, request)
  expect(JSON.stringify(result)).not.toContain(actor.sessionToken)
})

test("refuses forged staff claims, missing workspace permissions and a switched or stale session", async () => {
  expect(await dispatchCommercialAgentStock({ ...request, userId: "other", sessionId: randomUUID() })).toMatchObject({ success: false })
  context.mockResolvedValueOnce({ ...ctx, permissions: ["AGENT_TRANSACTIONS_CREATE"] })
  expect(await dispatchCommercialAgentStock(request)).toMatchObject({ success: false, status: 403 })
  session.mockResolvedValueOnce({ claims: { ...claims, tenantId: "other" } })
  expect(await dispatchCommercialAgentStock(request)).toMatchObject({ success: false, status: 403 })
  session.mockResolvedValueOnce({ claims: { ...claims, userId: "other" } })
  expect(await dispatchCommercialAgentStock(request)).toMatchObject({ success: false, status: 403 })
  expect(dispatchAgentStock).not.toHaveBeenCalled()
})

test("blocks an intake operator without POS authority and limits settlement oversight", async () => {
  context.mockResolvedValueOnce({ ...ctx, permissions: permissions.filter(p => p !== "pos.use") })
  expect(await submitCommercialAgentSettlement({})).toMatchObject({ success: false, status: 403 })
  expect(submitAgentSettlement).not.toHaveBeenCalled()
  expect(await loadCommercialAgentRegister({ businessDate: request.businessDate })).toMatchObject({ success: false, status: 403 })
  expect(await loadCommercialAgentArchive({ page: 0 })).toMatchObject({ success: true })
  expect(readAgentHistory).toHaveBeenCalledWith(expect.objectContaining({
    userId, organizationId: orgId, readAllSettlements: false, readSettlements: true, siteIds: null,
  }), expect.anything())
})

test.each(["BRANCH_MANAGER", "location_manager"])("restricts %s archive and trace lookup to managed sites", async code => {
  context.mockResolvedValue({ ...ctx, roles: [{ code }] })
  expect(await loadCommercialAgentArchive({ page: 0 })).toMatchObject({ success: true })
  expect(sites).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId: orgId, managerId: userId, isActive: true, deletedAt: null },
  }))
  expect(readAgentHistory).toHaveBeenCalledWith(expect.objectContaining({ siteIds: ["factory"] }), expect.anything())
  expect(await loadCommercialAgentTraceOptions({ locationId: "outside", itemId: "product" })).toMatchObject({ success: false, status: 403 })
  expect(readCommercialAgentTraceOptions).not.toHaveBeenCalled()
  sites.mockResolvedValue([])
  expect(await loadCommercialAgentArchive({ page: 0 })).toMatchObject({ success: false, status: 403 })
  expect(readAgentHistory).toHaveBeenCalledTimes(1)
})

test("derives the trace and register company, sites and current business date on the server", async () => {
  context.mockResolvedValue({ ...ctx, roles: [{ code: "LOCATION_MANAGER" }],
    permissions: [...permissions, "AGENT_SETTLEMENTS_READ"] })
  ;(db.organization.findUniqueOrThrow as jest.Mock).mockResolvedValue({ timezone: "UTC", currency: "XAF" })
  const query = { locationId: "factory", itemId: "product" }
  expect(await loadCommercialAgentTraceOptions(query)).toMatchObject({ success: true })
  expect(readCommercialAgentTraceOptions).toHaveBeenCalledWith(db, {
    ...query, organizationId: orgId, currentBusinessDate: request.businessDate,
  })
  expect(await loadCommercialAgentTraceOptions({ ...query, organizationId: "other" })).toMatchObject({ success: false })
  expect(readCommercialAgentTraceOptions).toHaveBeenCalledTimes(1)
  expect(await loadCommercialAgentRegister({ businessDate: "2026-12-15" })).toMatchObject({ success: true })
  expect(readAgentRegister).toHaveBeenCalledWith(expect.objectContaining({
    organizationId: orgId, userId, siteIds: ["factory"], readAllSettlements: true,
  }), "2026-12-15", request.businessDate)
})

test("company administrators retain company scope even with a second site role", async () => {
  context.mockResolvedValue({ ...ctx, roles: [{ code: "ADMIN" }, { code: "LOCATION_MANAGER" }] })
  expect(await loadCommercialAgentArchive({ page: 0 })).toMatchObject({ success: true })
  expect(readAgentHistory).toHaveBeenCalledWith(expect.objectContaining({ organizationId: orgId, siteIds: null }), expect.anything())
  expect(sites).not.toHaveBeenCalled()
})

test("only returns the cashier's opening and carry quantities, with contact details and supervisory records redacted", async () => {
  const assignment = { id: "assignment", sourceLocationId: "factory", locationId: "sales",
    effectiveAt: new Date(), contact: "Confidential phone", supervisorId: "supervisor" }
  const agents = [{ id: "agent", code: "01", name: "Agent", isActive: true, assignments: [assignment] }]
  const data = {
    organization: db.organization.findUniqueOrThrow as jest.Mock, agents: db.commercialAgent.findMany as jest.Mock,
    history: readAgentHistory as jest.Mock, register: readAgentRegister as jest.Mock, items: db.item.findMany as jest.Mock,
    sessions: db.pOSSession.findMany as jest.Mock, users: db.user.findMany as jest.Mock,
  }
  data.organization.mockResolvedValue({ currency: "XAF", timezone: "UTC" })
  data.agents.mockResolvedValue(agents)
  data.items.mockResolvedValue([])
  data.sessions.mockResolvedValue([])
  data.history.mockResolvedValue({ dispatches: [{ agentId: "agent", lines: [{ id: "line" }] }], settlements: [] })
  data.register.mockResolvedValue([{ lines: [{ dispatchLineId: "line", opening: "3", issued: "0", authorized: "3", missing: "2" }] }])
  const loaded = await loadCommercialAgentWorkspace()
  expect(loaded).toMatchObject({ success: true, data: {
    agents: [{ assignments: [{ contact: null, supervisorId: null, locationId: "sales" }] }],
    dispatches: [{ lines: [{ id: "line", opening: "3", issued: "0", authorizedCarryover: "3" }] }],
    register: [], supervisors: [],
  } })
  expect(JSON.stringify(loaded)).not.toMatch(/Confidential phone|missing/)
  expect(data.users).not.toHaveBeenCalled()
  const review = { id: "r", name: "Reviewer", emailVerified: true, isActive: true, isLocked: false,
    roles: [{ permissions: ["COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_RECONCILE"] }] }
  data.users.mockResolvedValue([review, { ...review, id: "unverified", emailVerified: false }, { ...review, id: "unqualified", roles: [] }])
  context.mockResolvedValue({ ...ctx, permissions: [...permissions, "COMMERCIAL_AGENTS_UPDATE"] })
  sites.mockResolvedValueOnce([
    { id: "factory", isActive: true, type: "WAREHOUSE", posStations: [] },
    { id: "sales", isActive: true, type: "STORE", posStations: [{ id: "station" }] },
  ])
  expect(await loadCommercialAgentWorkspace()).toMatchObject({ success: true, data: {
    agents: [{ assignments: [{ contact: assignment.contact }] }], supervisors: [{ id: "r", name: review.name }],
    locations: [{ id: "factory", canSettle: false }, { id: "sales", canSettle: true }],
  } })
  context.mockResolvedValue({ ...ctx, roles: [{ code: "BRANCH_MANAGER" }], permissions: [...permissions, "COMMERCIAL_AGENTS_UPDATE"] })
  data.agents.mockResolvedValue([...agents, { ...agents[0], id: "outside", name: "Other site",
    assignments: [{ ...assignment, sourceLocationId: null, locationId: "other" }] }])
  expect(await loadCommercialAgentWorkspace()).toMatchObject({ success: true, data: {
    agents: [{ assignments: [{ contact: null, supervisorId: null, locationId: null }] }],
  } })
})

test("keeps assignment and recall permissions separate and rejects a forged decision maker", async () => {
  const update = { agentId: request.agentId, previousAssignmentId: null, locationId: "sales" }
  const recall = { dispatchLineId: "line", reason: "Quality hold", reference: "QA-01" }
  context.mockResolvedValue({ ...ctx, permissions: [...permissions, "COMMERCIAL_AGENTS_UPDATE", "AGENT_TRANSACTIONS_RECONCILE"] })
  await saveCommercialAgentAssignment(update)
  expect(context).toHaveBeenCalledWith("COMMERCIAL_AGENTS_UPDATE", expect.anything())
  expect(saveAgentAssignment).toHaveBeenCalledWith(actor, update)
  await registerCommercialAgentRecall(recall)
  expect(context).toHaveBeenCalledWith("AGENT_TRANSACTIONS_RECONCILE", expect.anything())
  expect(registerAgentRecall).toHaveBeenCalledWith(actor, recall)
  expect(await registerCommercialAgentRecall({ ...recall, createdById: "other" })).toMatchObject({ success: false })
  expect(registerAgentRecall).toHaveBeenCalledTimes(1)
})

test("transactional guard denies a revoked module, unusable account or removed POS grant", async () => {
  const account = { isActive: true, isVerified: true, emailVerified: true, isLocked: false, lockedUntil: null,
    roles: [{ code: "CASHIER", permissions }] }
  const findFirst = jest.fn().mockResolvedValue(account)
  const tx = { $queryRaw: jest.fn(), user: { findFirst } } as unknown as Prisma.TransactionClient
  const check = () => assertCommercialAgentAuthorityInTx(tx, actor, "intake", "sales")
  findFirst.mockResolvedValueOnce({ ...account, isLocked: true })
  await expect(check()).rejects.toMatchObject({ code: "FORBIDDEN" })
  findFirst.mockResolvedValueOnce({ ...account, roles: [{ code: "CASHIER", permissions: permissions.filter(p => p !== "pos.use") }] })
  await expect(check()).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(authorize).not.toHaveBeenCalled()
  authorize.mockResolvedValue({ allowed: false })
  await expect(check()).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(authorize).toHaveBeenCalledWith(tx, expect.objectContaining({
    moduleSlug: "commercial_agents", organizationId: orgId, userId, mode: "enforce", accessIntent: "write",
  }))
})
