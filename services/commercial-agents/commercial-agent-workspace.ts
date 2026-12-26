import "server-only"

import type { z } from "zod"
import { canUsePermission, type RbacContext } from "@/lib/security/rbac"
import { hasAllRbacPermissions } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import {
  assertCommercialAgentSite, commercialAgentPermissions as permissions, commercialAgentSites, getCommercialAgentHistoryAccess,
} from "./commercial-agent-access"
import type { CommercialAgentWorkspace } from "./commercial-agent.contracts"
import { readAgentHistory } from "./commercial-agent-history"
import { readAgentRegister } from "./commercial-agent-register"
import { readCommercialAgentTraceOptions } from "./commercial-agent-trace"
import type { commercialTraceOptionsSchema } from "./commercial-agent.schemas"
import { commercialDispatchItemFilter, commercialDispatchLocationFilter, organizationBusinessDate } from "./commercial-agent.service"

async function supervisorChoices(organizationId: string) {
  const candidates = await db.user.findMany({
    where: { organizationId, isActive: true, isLocked: false, roles: { some: { organizationId } } },
    select: { id: true, firstName: true, lastName: true, name: true, isActive: true, emailVerified: true, isVerified: true,
      isLocked: true, lockedUntil: true, roles: { where: { organizationId }, select: { permissions: true } } },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }, { id: "asc" }],
  })
  const now = new Date()
  return candidates.filter(user => isUsableAccount(user, now) &&
    hasAllRbacPermissions(user.roles.flatMap(role => role.permissions), [permissions.read, permissions.review]))
    .map(user => ({ id: user.id, name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.name || user.id }))
}

async function businessDay(organizationId: string) {
  const org = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true, currency: true } })
  return { currency: org.currency, businessDate: organizationBusinessDate(org.timezone) }
}

export async function readCommercialAgentWorkspace(ctx: RbacContext): Promise<CommercialAgentWorkspace> {
  const access = await getCommercialAgentHistoryAccess(ctx)
  const { organizationId, readAllSettlements, readSettlements, siteIds } = access
  const { currency, businessDate } = await businessDay(organizationId)
  const capabilities = {
    createAgent: canUsePermission(ctx, permissions.createAgent),
    updateAgent: canUsePermission(ctx, permissions.updateAgent),
    dispatch: canUsePermission(ctx, permissions.dispatch),
    intake: canUsePermission(ctx, permissions.intake) && canUsePermission(ctx, "pos.use"),
    review: access.review, register: readAllSettlements,
  }
  const settlementScope = readAllSettlements ? { organizationId } : { organizationId, submittedById: ctx.userId }
  const scope = siteIds ? { in: siteIds } : undefined
  const stationScope = { organizationId, isActive: true }
  const [agents, locations, items, sessions, history, register, supervisors] = await Promise.all([
    db.commercialAgent.findMany({ where: { organizationId }, orderBy: [{ isActive: "desc" }, { name: "asc" }],
      select: { id: true, name: true, code: true, isActive: true, assignments: {
        where: { organizationId, effectiveAt: { lte: new Date() } }, orderBy: [{ effectiveAt: "desc" }, { id: "desc" }], take: capabilities.updateAgent ? undefined : 1,
        select: { id: true, effectiveAt: true, sourceLocationId: true, locationId: true,
          contact: capabilities.updateAgent, supervisorId: capabilities.updateAgent },
      }, activity: capabilities.updateAgent && {
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { id: true, actorId: true, reason: true, createdAt: true },
      } } }),
    db.location.findMany({ where: { organizationId, id: scope, OR: [commercialDispatchLocationFilter, { commercialAgentDispatches: { some: { organizationId } } },
      ...(readSettlements ? [{ commercialAgentSettlements: { some: settlementScope } }] : []),
      ...(capabilities.updateAgent ? [{ isActive: true, deletedAt: null, posStations: { some: stationScope } }] : []),
      { posSessions: { some: { organizationId, userId: ctx.userId, status: "ACTIVE" } } },
    ] }, select: { id: true, name: true, code: true, type: true, isActive: true, deletedAt: true,
      posStations: capabilities.updateAgent && { where: stationScope, select: { id: true }, take: 1 } }, orderBy: { name: "asc" } }),
    capabilities.dispatch ? db.item.findMany({ where: { organizationId, ...commercialDispatchItemFilter }, orderBy: { nameEn: "asc" }, select: { id: true, nameEn: true, nameFr: true, sku: true, trackBatches: true, trackSerialNumbers: true, trackExpiry: true, unit: { select: { symbol: true, baseUnit: true, conversionRate: true, organizationId: true } } } }) : [],
    capabilities.intake ? db.pOSSession.findMany({ where: {
      organizationId, userId: ctx.userId, locationId: scope, status: "ACTIVE", terminal: { organizationId, isActive: true },
      stationCurrent: { organizationId, isActive: true }, location: { organizationId, isActive: true, deletedAt: null },
    }, select: { id: true, locationId: true, sessionNumber: true } }) : [],
    readAgentHistory(access),
    readAllSettlements || capabilities.intake ? readAgentRegister(access, businessDate, businessDate) : [],
    capabilities.updateAgent ? supervisorChoices(organizationId) : [],
  ])
  // An intake operator receives opening quantities for visible issue lines only. Oversight includes the full daily register.
  const daily = new Map(register.flatMap(day => day.lines.map(line => [line.dispatchLineId, line] as const)))
  const visibleAgents = new Set([
    ...history.dispatches.map(record => record.agentId), ...history.settlements.map(record => record.agentId),
  ])
  const allowed = (id: string | null) => !id || !siteIds || siteIds.includes(id)
  return {
    businessDate, currency, userId: ctx.userId, capabilities, settlementsVisible: readSettlements,
    supervisors,
    agents: agents.flatMap(({ activity, assignments, ...agent }) => {
      const current = assignments[0]
      const assignedHere = !current || (!current.sourceLocationId && !current.locationId) ||
        (current.sourceLocationId && allowed(current.sourceLocationId)) || (current.locationId && allowed(current.locationId))
      if (!assignedHere && !visibleAgents.has(agent.id)) return []
      const canManage = capabilities.updateAgent && (!current || (allowed(current.sourceLocationId) && allowed(current.locationId)))
      return [{ ...agent, lastActivity: canManage && activity?.[0] ? { ...activity[0], createdAt: activity[0].createdAt.toISOString() } : null,
        assignments: assignments.flatMap((row, index) => {
          const visible = canManage && allowed(row.sourceLocationId) && allowed(row.locationId)
          if (index > 0 && !visible) return []
          return [{ id: row.id, effectiveAt: row.effectiveAt.toISOString(),
            sourceLocationId: allowed(row.sourceLocationId) ? row.sourceLocationId : null,
            locationId: allowed(row.locationId) ? row.locationId : null,
            contact: visible ? row.contact : null, supervisorId: visible ? row.supervisorId : null }]
        }),
      }]
    }),
    sessions, items: items.map(({ unit, ...item }) => unit?.organizationId === organizationId
      ? { ...item, unitLabel: unit.symbol, baseUnit: unit.baseUnit, conversionRate: unit.conversionRate?.toString() ?? null }
      : { ...item, unitLabel: "" }),
    locations: locations.map(({ id, name, code, type, isActive, deletedAt, posStations }) => ({
      id, name, code, canDispatch: isActive && !deletedAt && commercialDispatchLocationFilter.type.in.includes(type),
      canSettle: Boolean(isActive && !deletedAt && posStations?.length),
    })),
    dispatches: history.dispatches.map(dispatch => ({ ...dispatch, lines: dispatch.lines.map(line => {
      const quantities = daily.get(line.id)
      return quantities ? { ...line, opening: quantities.opening, issued: quantities.issued,
        authorizedCarryover: quantities.authorized, recalled: quantities.recalled || line.recalled } : line
    }) })),
    settlements: history.settlements, historyScope: history.historyScope, register: readAllSettlements ? register : [],
  }
}

export async function readCommercialAgentDailyRegister(ctx: RbacContext, businessDate: string) {
  const access = await getCommercialAgentHistoryAccess(ctx)
  if (!access.readAllSettlements) throw new ForbiddenError("Settlement oversight is required.")
  return readAgentRegister(access, businessDate, (await businessDay(ctx.orgId)).businessDate)
}

export async function readCommercialAgentWorkspaceTraces(ctx: RbacContext, query: z.output<typeof commercialTraceOptionsSchema>) {
  assertCommercialAgentSite(await commercialAgentSites(ctx), query.locationId)
  return readCommercialAgentTraceOptions(db, {
    ...query, organizationId: ctx.orgId, currentBusinessDate: (await businessDay(ctx.orgId)).businessDate,
  })
}
