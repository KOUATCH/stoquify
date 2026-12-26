"use server"

import { canUsePermission, type RbacContext } from "@/lib/security/rbac"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { protect } from "@/services/_shared/protect"
import {
  assertCommercialAgentSite, commercialAgentActor, commercialAgentPermissions as permissions, getCommercialAgentHistoryAccess,
} from "@/services/commercial-agents/commercial-agent-access"
import { readCommercialAgentDailyRegister, readCommercialAgentWorkspace, readCommercialAgentWorkspaceTraces } from "@/services/commercial-agents/commercial-agent-workspace"
import { readAgentHistory } from "@/services/commercial-agents/commercial-agent-history"
import {
  commercialAgentActivitySchema, commercialAgentAssignmentSchema, commercialAgentCarryoverSchema, commercialAgentRecallSchema,
  commercialAgentResolutionSchema, commercialArchiveSchema, commercialRegisterSchema, commercialTraceOptionsSchema,
  commercialAgentSchema, commercialDispatchSchema, commercialReviewSchema, commercialSettlementSchema,
} from "@/services/commercial-agents/commercial-agent.schemas"
import {
  createAgent, dispatchAgentStock, approveAgentCarryover,
  resolveAgentException, setAgentActivity, reviewAgentSettlement, submitAgentSettlement,
  saveAgentAssignment, registerAgentRecall,
} from "@/services/commercial-agents/commercial-agent.service"

function options(permission: string, surface: string, accessIntent: "read" | "write" = "write") {
  return { permission, auditResource: surface, module: { moduleSlug: "commercial_agents" as const, surface, accessIntent } }
}

function requireWorkspacePermission(ctx: RbacContext) {
  if (!canUsePermission(ctx, permissions.read)) throw new ForbiddenError("Commercial Agents access is required.")
}

const load = protect(options(permissions.read, "commercial-agents.workspace", "read"),
  async (_input: undefined, ctx) => readCommercialAgentWorkspace(ctx))

const archive = protect(options(permissions.read, "commercial-agents.archive", "read"), async (input: unknown, ctx) => {
  const access = await getCommercialAgentHistoryAccess(ctx)
  const filters = commercialArchiveSchema.parse(input)
  if (filters.locationId) assertCommercialAgentSite(access.siteIds, filters.locationId)
  return readAgentHistory(access, filters)
})

const register = protect(options(permissions.read, "commercial-agents.register", "read"), async (input: unknown, ctx) => {
  return readCommercialAgentDailyRegister(ctx, commercialRegisterSchema.parse(input).businessDate)
})

const traces = protect(options(permissions.dispatch, "commercial-agents.traces", "read"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return readCommercialAgentWorkspaceTraces(ctx, commercialTraceOptionsSchema.parse(input))
})

const activity = protect(options(permissions.updateAgent, "commercial-agents.activity"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return setAgentActivity(await commercialAgentActor(ctx), commercialAgentActivitySchema.parse(input))
})
const assign = protect(options(permissions.updateAgent, "commercial-agents.assignment"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return saveAgentAssignment(await commercialAgentActor(ctx), commercialAgentAssignmentSchema.parse(input))
})
const recall = protect(options(permissions.review, "commercial-agents.recall"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return registerAgentRecall(await commercialAgentActor(ctx), commercialAgentRecallSchema.parse(input))
})
const carry = protect(options(permissions.review, "commercial-agents.carryover"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return approveAgentCarryover(await commercialAgentActor(ctx), commercialAgentCarryoverSchema.parse(input))
})
const resolveException = protect(options(permissions.review, "commercial-agents.exception"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return resolveAgentException(await commercialAgentActor(ctx), commercialAgentResolutionSchema.parse(input))
})

const create = protect(options(permissions.createAgent, "commercial-agents.create"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return createAgent(await commercialAgentActor(ctx), commercialAgentSchema.parse(input))
})
const dispatch = protect(options(permissions.dispatch, "commercial-agents.dispatch"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return dispatchAgentStock(await commercialAgentActor(ctx), commercialDispatchSchema.parse(input))
})
const submit = protect(options(permissions.intake, "commercial-agents.settlement.submit"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  if (!canUsePermission(ctx, "pos.use")) throw new ForbiddenError("Sales-point operation permission is required.")
  return submitAgentSettlement(await commercialAgentActor(ctx), commercialSettlementSchema.parse(input))
})
const review = protect(options(permissions.review, "commercial-agents.settlement.review"), async (input: unknown, ctx) => {
  requireWorkspacePermission(ctx)
  return reviewAgentSettlement(await commercialAgentActor(ctx), commercialReviewSchema.parse(input))
})

export async function loadCommercialAgentWorkspace() { return load(undefined) }
export async function createCommercialAgent(input: unknown) { return create(input) }
export async function dispatchCommercialAgentStock(input: unknown) { return dispatch(input) }
export async function submitCommercialAgentSettlement(input: unknown) { return submit(input) }
export async function reviewCommercialAgentSettlement(input: unknown) { return review(input) }
export async function loadCommercialAgentArchive(input: unknown) { return archive(input) }
export async function loadCommercialAgentRegister(input: unknown) { return register(input) }
export async function loadCommercialAgentTraceOptions(input: unknown) { return traces(input) }
export async function updateCommercialAgentActivity(input: unknown) { return activity(input) }
export async function saveCommercialAgentAssignment(input: unknown) { return assign(input) }
export async function registerCommercialAgentRecall(input: unknown) { return recall(input) }
export async function approveCommercialAgentCarryover(input: unknown) { return carry(input) }
export async function resolveCommercialAgentException(input: unknown) { return resolveException(input) }
