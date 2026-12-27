import "server-only"
import { stableIdentityOrder, priorityExplanation } from "@/lib/dashboard/command-center-context"
import { presentDailyAction, presentDailySignal } from "@/services/daily-habit/daily-habit-signal-presentation"
import { presentManagerData } from "./manager-action-center-presentation"
import { presentOwnerForecastMessage } from "@/services/owner-war-room/owner-signal-copy"
import { presentSnapshotBlocker } from "@/lib/dashboard/snapshot-blocker-presentation"

import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError } from "@/services/_shared/action-errors"
import {
  createActionLinkFromActionItem,
  createSignalInsight,
  createSnapshotKpi,
  normalizeSnapshotFreshness,
} from "@/services/bi/bi-evidence-adapter.service"
import type {
  BICommandBrief,
  BIKpiCard,
  BIKpiState,
} from "@/services/bi/bi-contracts"
import { evidenceGradeToBITrustState } from "@/services/bi/bi-contracts"
import { getAssuranceControlTowerData } from "@/services/assurance/assurance-control-tower.service"
import type { AssuranceControlTowerIncident } from "@/services/assurance/assurance-control-tower-contracts"
import type { EvidenceGrade } from "@/services/evidence/evidence-contracts"
import {
  CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE,
  type ClientMissingCloseEvidenceRequest,
  type ClientMissingCloseEvidenceRequestQueueBlocker,
} from "@/services/accounting/missing-close-evidence-request-queue-contracts"
import { getClientMissingCloseEvidenceRequestQueue } from "@/services/accounting/missing-close-evidence-request-queue.service"
import type { CommercialModuleSlug } from "@/services/modules/module-control-contracts"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import type { AllowedOperatingAccessScope } from "@/services/operating-access/operating-access-scope-contracts"
import { resolveOperatingAccessScope } from "@/services/operating-access/operating-access-scope.service"
import { PAYMENT_RECONCILIATION_SIGN_OFF_COMMAND_STATE } from "@/services/reconciliation/payment-reconciliation-sign-off-command-state-contracts"
import { getPaymentReconciliationSignOffCommandState } from "@/services/reconciliation/payment-reconciliation-sign-off-command-state.service"
import { buildActionQueue } from "@/services/signals/action-queue.service"
import type {
  ActionItem,
  ActionQueueResult,
  BusinessSignalSeverity,
} from "@/services/signals/business-signal-contracts"
import { buildBusinessSignalsFromSnapshots } from "@/services/signals/business-signal-rules.service"
import { getCloseReadinessSnapshot } from "@/services/snapshots/close-readiness-snapshot.service"
import { getInventoryCashSnapshot } from "@/services/snapshots/inventory-cash-snapshot.service"
import { getInventoryLossSnapshot } from "@/services/snapshots/inventory-loss-snapshot.service"
import { getPaymentTruthSnapshot } from "@/services/snapshots/payment-truth-snapshot.service"
import type {
  SnapshotResult,
  SnapshotScopeInput,
  TenantOperatingMetrics,
} from "@/services/snapshots/snapshot-contracts"
import { getTenantOperatingSnapshotFromRelated } from "@/services/snapshots/tenant-operating-snapshot.service"

import type {
  ClientMissingProofActionCenterSource,
  ComposeManagerActionCenterInput,
  ManagerActionCenterAction,
  ManagerActionCenterData,
  ManagerActionCenterSummary,
  ManagerActionDueState,
  ManagerActionRunSheetGroup,
  ManagerActionRunSheetGroupId,
} from "./manager-action-center-contracts"
import type { ManagerActionCenterQueryInput } from "./manager-action-center-query-contracts"

const SEVERITY_RANK: Record<BusinessSignalSeverity, number> = {
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
}

const RUN_SHEET_GROUPS: Array<{
  id: ManagerActionRunSheetGroupId
  title: string
  detail: string
}> = [
  {
    id: "overdue",
    title: "Overdue now",
    detail:
      "Actions already past their due time. Handle these before routine work.",
  },
  {
    id: "critical",
    title: "Critical pressure",
    detail:
      "Critical or high-risk actions that can block cash, stock, close, or control trust.",
  },
  {
    id: "due_today",
    title: "Due today",
    detail: "Visible work that should be cleared before the day closes.",
  },
  {
    id: "blocked",
    title: "Blocked",
    detail:
      "Actions with evidence, workflow, or source-data blockers that need manager routing.",
  },
  {
    id: "waiting",
    title: "Waiting soon",
    detail:
      "Actions approaching their due window or waiting on another operating role.",
  },
  {
    id: "assigned",
    title: "Assigned",
    detail:
      "Actions already routed to a responsible role and waiting for completion.",
  },
  {
    id: "routine",
    title: "Routine watch",
    detail:
      "Lower-pressure actions that remain visible after urgent work is handled.",
  },
]

export async function getManagerActionCenterData(
  input: ManagerActionCenterQueryInput,
): Promise<ManagerActionCenterData> {
  const access = await resolveOperatingAccessScope(input.accessContext)
  if (!access.allowed) {
    throw new ForbiddenError(
      "Manager Action Center is not available for this account.",
    )
  }

  return getManagerActionCenterDataFromResolvedAccess(input, access)
}

export async function getManagerActionCenterDataFromResolvedAccess(
  input: ManagerActionCenterQueryInput,
  access: AllowedOperatingAccessScope,
): Promise<ManagerActionCenterData> {
  if (
    access.organizationId !== input.accessContext.orgId ||
    access.actorId !== input.accessContext.userId
  ) {
    throw new ForbiddenError(
      "Manager Action Center operating scope evidence is inconsistent.",
    )
  }
  if (
    access.scope.kind !== "TENANT" ||
    access.authority.kind !== "TENANT_WIDE"
  ) {
    throw new ForbiddenError(
      "Manager Action Center tenant truth is not available for location-scoped operating access.",
    )
  }

  // All source reads and generated signals share the same clock across awaits.
  input = {...input, now: input.now ?? new Date()}
  const organizationId = access.organizationId
  const actorPermissions = input.accessContext.permissions
  const scope = {
    organizationId,
    periodStart: input.periodStart ?? null,
    periodEnd: input.periodEnd ?? null,
    maxAgeMinutes: input.maxAgeMinutes ?? null,
    now: input.now ?? null,
  }

  const [
    paymentTruth,
    inventoryCash,
    closeReadiness,
    assuranceControlTower,
    paymentReconciliationSignOff,
    inventoryLoss,
    clientMissingProofSource,
  ] = await Promise.all([
    getPaymentTruthSnapshot(scope),
    getInventoryCashSnapshot(scope),
    getCloseReadinessSnapshot(scope),
    getSafeAssuranceControlTowerData({
      organizationId,
      actorPermissions,
      now: input.now ?? null,
    }),
    getSafePaymentReconciliationSignOffCommandState({
      accessContext: input.accessContext,
      now: input.now ?? null,
    }),
    getAuthorizedInventoryLossSnapshot({
      scope,
      actorId: access.actorId,
      actorPermissions,
    }),
    getClientMissingProofActionCenterSource({
      organizationId,
      actorId: access.actorId,
      actorPermissions,
      now: input.now ?? null,
    }),
  ])
  const tenantOperating = await getTenantOperatingSnapshotFromRelated(scope, {
    paymentTruth,
    inventoryCash,
    closeReadiness,
  })

  const signals = buildBusinessSignalsFromSnapshots({
    organizationId,
    now: input.now,
    snapshots: [
      tenantOperating,
      paymentTruth,
      inventoryCash,
      closeReadiness,
      ...(inventoryLoss ? [inventoryLoss] : []),
    ],
  })
  const actionQueue = buildActionQueue({
    organizationId,
    signals,
    actorPermissions,
    now: input.now ?? null,
  })

  return composeManagerActionCenterData({
    locale: input.locale,
    organizationId,
    generatedAt: normalizeNow(input.now).toISOString(),
    snapshots: {
      tenantOperating,
      paymentTruth,
      inventoryCash,
      closeReadiness,
    },
    actionQueue,
    assuranceIncidents: assuranceControlTower.incidents,
    assuranceCoverage: assuranceControlTower.coverage,
    paymentReconciliationSignOff,
    clientMissingProofSource,
    assuranceHiddenByPermission: assuranceControlTower.hiddenByPermission,
  })
}

async function getAuthorizedInventoryLossSnapshot(input: {
  scope: SnapshotScopeInput
  actorId: string
  actorPermissions: readonly string[]
}) {
  if (!hasRbacPermission(input.actorPermissions, "inventory.levels.read"))
    return null

  const access = await observeModuleAccess({
    organizationId: input.scope.organizationId,
    userId: input.actorId,
    actorPermissions: input.actorPermissions,
    moduleSlug: "inventory",
    surfaceType: "page",
    surface: "manager-action-center.inventory-loss",
    accessIntent: "read",
    mode: "enforce",
    audit: true,
    now: input.scope.now,
  })

  if (!access.allowed) return null

  return getInventoryLossSnapshot(input.scope)
}

export function composeManagerActionCenterData(
  input: ComposeManagerActionCenterInput,
): ManagerActionCenterData {
  const { tenantOperating, paymentTruth, inventoryCash, closeReadiness } =
    input.snapshots
  const now = new Date(input.generatedAt)
  const assuranceActions = (input.assuranceIncidents ?? []).map((incident) =>
    managerActionFromAssuranceIncident(incident, now),
  )
  const sourceCommandActions = managerActionsFromPaymentReconciliationSignOff(
    input.paymentReconciliationSignOff ?? null,
    now,
  )
  const clientMissingProofActions = managerActionsFromClientMissingProof(
    input.clientMissingProofSource ?? null,
    now,
    input.organizationId,
  )
  const additionalActions = [
    ...assuranceActions,
    ...sourceCommandActions,
    ...clientMissingProofActions,
  ]
  const summary = summarizeManagerActions(
    input.actionQueue,
    now,
    additionalActions,
    input.assuranceHiddenByPermission ?? 0,
  )
  const signalModuleById = new Map(
    input.actionQueue.signals.map((signal) => [signal.id, signal.moduleSlug]),
  )
  const actionItems = input.actionQueue.actionItems
    .slice()
    .sort(sortActionItems)
    .map(item => presentDailyAction(item, input.locale ?? "en"))
    .map((item) =>
      managerActionFromItem(
        item,
        signalModuleById.get(item.signalId) ?? "dashboard",
        now,
        input.actionQueue.signals.find(signal => signal.id === item.signalId)?.expiresAt,
      ),
    )
    .concat(additionalActions)
    .sort(sortManagerActions)
  const commandBrief = buildManagerCommandBrief({
    input,
    summary,
    actionItems,
  })
  const runSheetGroups = buildRunSheetGroups(actionItems)

  return presentManagerData({
    organizationId: input.organizationId,
    generatedAt: input.generatedAt,
    periodStart: tenantOperating.periodStart,
    periodEnd: tenantOperating.periodEnd,
    commandBrief,
    runSheetGroups,
    kpis: [
      managerKpi({
        id: "manager-open-actions",
        title: "Open manager actions",
        detail:
          "Permission-filtered work from trusted business signals and source-owned workflows.",
        value: summary.total,
        unit: "actions",
        snapshot: tenantOperating,
        href: "/dashboard/manager-action-center",
        evidenceGrade: strongestEvidenceGrade(
          actionItems.map((item) => item.evidenceGrade),
        ),
        state: queueState(summary),
        blockers: actionItems.flatMap((item) => item.blockers),
        redactions: actionItems.flatMap((item) => item.redactions),
      }),
      managerKpi({
        id: "manager-critical-actions",
        title: "Critical pressure",
        detail:
          "Critical or high-severity actions that should be handled before routine work.",
        value: summary.critical + summary.high,
        unit: "actions",
        snapshot: paymentTruth,
        href: "/dashboard/finance/payments",
        evidenceGrade: strongestEvidenceGrade(
          actionItems
            .filter(
              (item) =>
                item.severity === "critical" || item.severity === "high",
            )
            .map((item) => item.evidenceGrade),
        ),
        state:
          summary.critical > 0
            ? "blocked"
            : summary.high > 0
              ? "partial"
              : summary.total > 0
                ? "ready"
                : "empty",
        blockers: paymentTruth.blockers,
        redactions: paymentTruth.redactions,
        moduleSlug: "payment_reconciliation",
        requiredPermission: "payments.reconciliation.read",
      }),
      managerKpi({
        id: "manager-stock-work",
        title: "Stock and supplier work",
        detail:
          "Inventory, purchase order, stockout, and supplier actions visible to this manager.",
        value: countRoleActions(input.actionQueue, [
          "stockkeeper",
          "purchasing",
        ]),
        unit: "actions",
        snapshot: inventoryCash,
        href: "/dashboard/inventory/stock",
        state: inventoryCash.blockers.length
          ? "blocked"
          : inventoryCash.freshness.stale
            ? "stale"
            : "ready",
        moduleSlug: "inventory",
        requiredPermission: "inventory.read",
      }),
      managerPayrollForecastKpi(tenantOperating, input.locale ?? "en"),
      managerKpi({
        id: "manager-hidden-actions",
        title: "Hidden by permission",
        detail:
          "Signals the server withheld because this user lacks the required role permission.",
        value: summary.hiddenByPermission,
        unit: "actions",
        snapshot: closeReadiness,
        href: "/dashboard/settings/roles",
        evidenceGrade:
          summary.hiddenByPermission > 0
            ? "operational"
            : closeReadiness.evidenceGrade,
        state: summary.hiddenByPermission > 0 ? "permission_denied" : "ready",
        moduleSlug: "administration",
        requiredPermission: "users.read",
      }),
    ],
    insights: input.actionQueue.signals
      .slice(0, 8)
      .map((signal) => createSignalInsight({ signal: presentDailySignal(signal, input.locale ?? "en") })),
    actionItems,
    actionQueue: input.actionQueue,
    summary,
    clientMissingProofSource: input.clientMissingProofSource ?? null,
    assuranceIncidents: input.assuranceIncidents ?? [],
    assuranceCoverage: input.assuranceCoverage,
  }, input.locale ?? "en")
}

async function getSafePaymentReconciliationSignOffCommandState(
  input: Parameters<typeof getPaymentReconciliationSignOffCommandState>[0],
) {
  try {
    return await getPaymentReconciliationSignOffCommandState(input)
  } catch {
    return null
  }
}

async function getSafeAssuranceControlTowerData(input: {
  organizationId: string
  actorPermissions: readonly string[]
  now: Date | string | null
}) {
  try {
    const data = await getAssuranceControlTowerData({
      organizationId: input.organizationId,
      actorPermissions: input.actorPermissions,
      now: input.now ?? null,
      limit: 25,
    })

    return {
      incidents: data.incidents,
      hiddenByPermission: data.summary.hiddenByPermission,
      coverage: {
        state: "AVAILABLE" as const,
        loaded: data.incidents.length,
        limit: 25,
        // The source limits rows before permission filtering; visible count alone cannot establish coverage.
        possiblyTruncated: data.incidents.length + data.summary.hiddenByPermission >= 25,
      },
    }
  } catch {
    return {
      incidents: [],
      hiddenByPermission: 0,
      coverage: { state: "UNAVAILABLE" as const },
    }
  }
}

function buildManagerCommandBrief(input: {
  input: ComposeManagerActionCenterInput
  summary: ManagerActionCenterSummary
  actionItems: ManagerActionCenterAction[]
}): BICommandBrief {
  const { tenantOperating } = input.input.snapshots
  const state = queueState(input.summary)
  const evidenceGrade = strongestEvidenceGrade([
    tenantOperating.evidenceGrade,
    ...input.actionItems.map((item) => item.evidenceGrade),
  ])
  const freshness = normalizeSnapshotFreshness(
    tenantOperating.freshness,
    tenantOperating.status,
  )
  const blockers = input.actionItems.flatMap((item) => item.blockers)
  const redactions = input.actionItems.flatMap((item) => item.redactions)

  return {
    id: `manager-daily-run-sheet:${input.input.organizationId}`,
    organizationId: input.input.organizationId,
    title: "Manager daily run sheet",
    summary: buildManagerBriefSummary(input.summary),
    conclusion: priorityExplanation(input.actionItems[0], "severity_deadline_score", input.input.locale),
    mode: "brief",
    generatedAt: input.input.generatedAt,
    periodStart: tenantOperating.periodStart,
    periodEnd: tenantOperating.periodEnd,
    state,
    evidenceGrade,
    trustState: evidenceGradeToBITrustState(evidenceGrade),
    freshness,
    provenance: {
      organizationId: tenantOperating.organizationId,
      locationId: tenantOperating.locationId,
      sourceKind: tenantOperating.kind,
      sourceHash: tenantOperating.sourceHash,
      sourceModules: tenantOperating.sourceModules,
      generatedAt: tenantOperating.generatedAt,
      periodStart: tenantOperating.periodStart,
      periodEnd: tenantOperating.periodEnd,
    },
    sourceModules: tenantOperating.sourceModules,
    blockers,
    redactions,
    primaryAction: input.actionItems[0]?.actionLink ?? null,
    drillThrough: null,
    reviewState: {
      organizationId: input.input.organizationId,
      reviewerId: null,
      reviewerRole: "manager",
      state:
        state === "blocked"
          ? "blocked"
          : state === "stale" || state === "partial"
            ? "stale"
            : "not_started",
      reviewedAt: null,
      previousReviewedAt: null,
      nextReviewDueAt: null,
      freshness,
      blockers,
    },
  }
}

function buildManagerBriefSummary(summary: ManagerActionCenterSummary) {
  return `${summary.total} visible action${summary.total === 1 ? "" : "s"}: ${summary.overdue} overdue, ${summary.critical + summary.high} critical or high, ${summary.blocked} blocked, and ${summary.hiddenByPermission} hidden by permission.`
}

function buildManagerBriefConclusion(summary: ManagerActionCenterSummary) {
  if (summary.overdue > 0)
    return "Start with overdue work before the operating day drifts further out of control."
  if (summary.critical > 0 || summary.high > 0)
    return "Handle critical pressure before scanning routine KPIs."
  if (summary.blocked > 0)
    return "Clear blockers first so assigned teams can complete their work."
  if (summary.hiddenByPermission > 0)
    return "Some work is withheld by server-side permissions; use visible actions only."
  if (summary.total > 0)
    return "Work the run sheet from top to bottom, then review routine signals."
  return "No manager action is visible for this tenant and permission set right now."
}

function buildRunSheetGroups(
  actionItems: ManagerActionCenterAction[],
): ManagerActionRunSheetGroup[] {
  return RUN_SHEET_GROUPS.map((group) => {
    const actions = actionItems.filter(
      (item) => runSheetGroupForAction(item) === group.id,
    )
    return {
      ...group,
      count: actions.length,
      state: runSheetGroupState(group.id, actions),
      actions,
    }
  })
}

function runSheetGroupForAction(
  item: ManagerActionCenterAction,
): ManagerActionRunSheetGroupId {
  if (item.waitingOn === "ACCOUNTANT_REVIEW") return "waiting"
  if (item.dueState === "overdue") return "overdue"
  if (item.blockers.length > 0) return "blocked"
  if (item.severity === "critical" || item.severity === "high")
    return "critical"
  if (item.dueState === "due_today") return "due_today"
  if (item.status === "assigned") return "assigned"
  if (item.dueState === "due_soon") return "waiting"
  return "routine"
}

function runSheetGroupState(
  id: ManagerActionRunSheetGroupId,
  actions: readonly ManagerActionCenterAction[],
): BIKpiState {
  if (actions.length === 0) return "empty"
  if (id === "overdue" || id === "critical" || id === "blocked")
    return "blocked"
  if (id === "waiting" || id === "assigned") return "partial"
  return "ready"
}

function managerKpi(input: {
  id: string
  title: string
  detail: string
  value: number | null
  unit: string
  snapshot: SnapshotResult<unknown>
  href: string
  moduleSlug?: CommercialModuleSlug
  requiredPermission?: string
  evidenceGrade?: EvidenceGrade
  state?: BIKpiState
  blockers?: BIKpiCard["blockers"]
  redactions?: BIKpiCard["redactions"]
}): BIKpiCard {
  const card = createSnapshotKpi({
    id: input.id,
    title: input.title,
    detail: input.detail,
    value: input.value,
    unit: input.unit,
    moduleSlug: input.moduleSlug ?? "dashboard",
    requiredPermission: input.requiredPermission ?? "dashboard.read",
    snapshot: input.snapshot,
    href: input.href,
  })
  const evidenceGrade = input.evidenceGrade ?? card.evidenceGrade

  return {
    ...card,
    state: input.state ?? card.state,
    evidenceGrade,
    trustState: evidenceGradeToBITrustState(evidenceGrade),
    blockers: input.blockers ?? card.blockers,
    redactions: input.redactions ?? card.redactions,
  }
}

function managerPayrollForecastKpi(
  snapshot: SnapshotResult<TenantOperatingMetrics>,
  locale: "en" | "fr",
): BIKpiCard {
  const forecast = snapshot.metrics.payrollFinanceForecast
  const blocked = !forecast.authoritative || forecast.blockerCodes.length > 0
  const blockers = payrollForecastBlockers(snapshot).map(blocker => presentSnapshotBlocker(blocker, locale))
  const route = payrollForecastRouteFor(forecast.blockerCodes)
  const nextAction = blockers.find((blocker) => blocker.nextAction)?.nextAction

  return managerKpi({
    id: "manager-payroll-forecast-proof",
    title: "Payroll forecast proof",
    detail: blocked
      ? `${presentOwnerForecastMessage(forecast, locale)}${nextAction ? ` ${nextAction}` : ""}`
      : locale === "fr" ? `Les engagements de paie à venir totalisent ${forecast.totalUpcomingAmount} ; les montants individuels restent dans la paie.`
        : `Upcoming aggregate payroll obligations total ${forecast.totalUpcomingAmount}; person-level amounts stay inside payroll.`,
    value: forecast.totalUpcomingAmount,
    unit: "value",
    snapshot,
    href: route.href,
    evidenceGrade: blocked ? "blocked" : "posted",
    state: blocked ? "blocked" : snapshot.freshness.stale ? "stale" : "ready",
    blockers,
    redactions: uniqueById([
      ...snapshot.redactions,
      {
        id: "manager-payroll-forecast-person-level-redacted",
        field: "payroll.personLevelAmounts",
        reason:
          "Manager action center exposes aggregate payroll forecast obligations only; person-level payroll values stay inside payroll.",
        policy: "KONTAVA_SENSITIVE_PAYROLL_EVIDENCE",
      },
    ]),
    moduleSlug: "payroll",
    requiredPermission: route.requiredPermission,
  })
}

function payrollForecastBlockers(
  snapshot: SnapshotResult<TenantOperatingMetrics>,
): BIKpiCard["blockers"] {
  return snapshot.blockers.filter(
    (blocker) => blocker.gate === "payroll_finance_forecast",
  )
}

function payrollForecastRouteFor(blockerCodes: readonly string[]) {
  if (blockerCodes.some((code) => code.includes("DECLARATION"))) {
    return {
      href: "/dashboard/payroll/declarations",
      requiredPermission: "payroll.declarations.manage",
    }
  }

  if (
    blockerCodes.some(
      (code) => code.includes("PAYMENT") || code.includes("PROVIDER"),
    )
  ) {
    return {
      href: "/dashboard/payroll/payments",
      requiredPermission: "payroll.payments.reconcile",
    }
  }

  return {
    href: "/dashboard/payroll/register",
    requiredPermission: "payroll.runs.review",
  }
}

function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

function managerActionFromItem(
  item: ActionItem,
  moduleSlug: CommercialModuleSlug,
  now: Date,
  evidenceExpiry?: string,
): ManagerActionCenterAction {
  return {
    origin: "SIGNAL",
    kind: "LINK",
    sourceCommand: null,
    id: item.id,
    signalId: item.signalId,
    title: item.title,
    nextStep: item.nextStep,
    actionPath: item.actionPath,
    requiredPermission: item.requiredPermission,
    status: item.status,
    severity: item.severity,
    severityScore: item.severityScore,
    assignedRole: item.assignedRole,
    dueAt: evidenceExpiry ?? "",
    dateKind: "evidence_expiry",
    dueState: "scheduled",
    evidenceGrade: item.evidenceGrade,
    trustState: evidenceGradeToBITrustState(item.evidenceGrade),
    state: actionState(item),
    blockers: item.blockers,
    redactions: item.redactions,
    actionLink: createActionLinkFromActionItem({ item, moduleSlug }),
  }
}

function managerActionFromAssuranceIncident(
  incident: AssuranceControlTowerIncident,
  now: Date,
): ManagerActionCenterAction {
  const severity = assuranceSeverityToBusinessSeverity(incident.severity)
  const dueAt = incident.dueAt ?? incident.lastDetectedAt

  return {
    origin: "ASSURANCE",
    kind: "LINK",
    sourceCommand: null,
    id: `assurance-${incident.id}`,
    signalId: incident.id,
    title: incident.title,
    nextStep: incident.proofSummary.blockerReason ?? incident.actionLabel,
    actionPath: incident.detailRoute,
    requiredPermission: incident.requiredPermission,
    status: incident.status === "assigned" ? "assigned" : "open",
    severity,
    severityScore: assuranceSeverityScore(incident.severity),
    assignedRole: ownerRoleToSignalRole(incident.ownerRole),
    dueAt,
    dateKind: incident.dueAt ? "deadline" : "detected",
    dueState: incident.dueAt ? dueState(dueAt, now) : "scheduled",
    evidenceGrade: incident.evidenceGrade,
    trustState: evidenceGradeToBITrustState(incident.evidenceGrade),
    state:
      incident.redactions.length > 0
        ? "redacted"
        : incident.blockers.length > 0
          ? "blocked"
          : "ready",
    blockers: incident.blockers,
    redactions: incident.redactions,
    actionLink: {
      id: `assurance-action-${incident.id}`,
      label: "Open assurance incident",
      href: incident.detailRoute,
      requiredPermission: incident.requiredPermission,
      moduleSlug: incident.moduleSlugNormalized,
      disabled: false,
      disabledReason: null,
    },
  }
}

function managerActionsFromClientMissingProof(
  source: ClientMissingProofActionCenterSource | null,
  now: Date,
  organizationId: string,
): ManagerActionCenterAction[] {
  if (!source || source.state === "HIDDEN") return []
  if (source.state === "UNAVAILABLE") {
    return [managerActionFromUnavailableClientMissingProof(now, organizationId)]
  }

  return [
    ...source.queue.requests.map((request) =>
      managerActionFromClientMissingProofRequest(request, now),
    ),
    ...source.queue.blockers.map((blocker) =>
      managerActionFromClientMissingProofBlocker(
        blocker,
        source.queue.generatedAt,
        source.queue.source.sourceTables,
        now,
      ),
    ),
  ]
}

function managerActionFromClientMissingProofRequest(
  request: ClientMissingCloseEvidenceRequest,
  now: Date,
): ManagerActionCenterAction {
  const severity = missingProofSeverity(request.finding.severity)
  if (request.workflowState === "RESPONSE_SUBMITTED" && request.response) {
    return {
      origin: "ACCOUNTANT_REQUEST",
      kind: "LINK",
      sourceCommand: null,
      id: `accountant-missing-proof:${request.requestId}`,
      signalId: `accountant-missing-proof:${request.findingId}`,
      title: `Proof response submitted: ${request.finding.title}`,
      nextStep: "Response submitted; awaiting accountant review.",
      actionPath: request.actionPath,
      requiredPermission: request.requiredPermission,
      status: "assigned",
      severity,
      severityScore: missingProofSeverityScore(request.finding.severity),
      assignedRole: "accountant",
      dueAt: request.response.submittedAt,
      dateKind: "submitted",
      waitingOn: "ACCOUNTANT_REVIEW",
      dueState: "scheduled",
      evidenceGrade: "operational",
      trustState: evidenceGradeToBITrustState("operational"),
      state: "partial",
      blockers: [],
      redactions: [missingProofMetadataRedaction(request.requestId)],
      actionLink: {
        id: `accountant-missing-proof:${request.requestId}:open`,
        label: "Open submitted proof response",
        href: request.actionPath,
        requiredPermission: request.requiredPermission,
        moduleSlug: "close_assurance",
        disabled: false,
        disabledReason: null,
      },
    }
  }

  return {
    origin: "ACCOUNTANT_REQUEST",
    kind: "LINK",
    sourceCommand: null,
    id: `accountant-missing-proof:${request.requestId}`,
    signalId: `accountant-missing-proof:${request.findingId}`,
    title: `Missing proof: ${request.finding.title}`,
    nextStep: request.requestText,
    actionPath: request.actionPath,
    requiredPermission: request.requiredPermission,
    status: "assigned",
    severity,
    severityScore: missingProofSeverityScore(request.finding.severity),
    assignedRole: "manager",
    dueAt: request.dueAt,
    dateKind: "deadline",
    dueState: dueState(request.dueAt, now),
    evidenceGrade: "operational",
    trustState: evidenceGradeToBITrustState("operational"),
    state: "redacted",
    blockers: [],
    redactions: [missingProofMetadataRedaction(request.requestId)],
    actionLink: {
      id: `accountant-missing-proof:${request.requestId}:open`,
      label: "Open close evidence request",
      href: request.actionPath,
      requiredPermission: request.requiredPermission,
      moduleSlug: "close_assurance",
      disabled: false,
      disabledReason: null,
    },
  }
}
function managerActionFromClientMissingProofBlocker(
  blocker: ClientMissingCloseEvidenceRequestQueueBlocker,
  generatedAt: string,
  sourceTables: readonly string[],
  now: Date,
): ManagerActionCenterAction {
  const actionPath =
    CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.actionPathPrefix
  const isResponseEvidence = blocker.reason === "INVALID_RESPONSE_EVIDENCE"
  const title = isResponseEvidence
    ? "Missing-proof response evidence needs review"
    : "Missing-proof request evidence needs review"
  const gate = isResponseEvidence
    ? "client_missing_proof_response"
    : "client_missing_proof_request"

  return {
    origin: "ACCOUNTANT_REQUEST",
    kind: "LINK",
    sourceCommand: null,
    id: `accountant-missing-proof-blocker:${blocker.requestId}`,
    signalId: blocker.id,
    title,
    nextStep: blocker.detail,
    actionPath,
    requiredPermission:
      CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.readPermission,
    status: "open",
    severity: "high",
    severityScore: 80,
    assignedRole: "accountant",
    dueAt: generatedAt,
    dateKind: "generated",
    dueState: "scheduled",
    evidenceGrade: "blocked",
    trustState: evidenceGradeToBITrustState("blocked"),
    state: "blocked",
    blockers: [
      {
        id: blocker.id,
        severity: "high",
        gate,
        title: isResponseEvidence
          ? "Missing-proof response evidence is invalid"
          : "Missing-proof request evidence is invalid",
        detail: blocker.detail,
        sourceTables: [...sourceTables],
        nextAction: isResponseEvidence
          ? "Open Close & Assurance and review the stored response evidence."
          : "Open Close & Assurance and repair the stored request evidence.",
      },
    ],
    redactions: [missingProofMetadataRedaction(blocker.requestId)],
    actionLink: {
      id: `accountant-missing-proof-blocker:${blocker.requestId}:open`,
      label: "Open close evidence requests",
      href: actionPath,
      requiredPermission:
        CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.readPermission,
      moduleSlug: "close_assurance",
      disabled: false,
      disabledReason: null,
    },
  }
}
function managerActionFromUnavailableClientMissingProof(
  now: Date,
  organizationId: string,
): ManagerActionCenterAction {
  const actionPath =
    CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.actionPathPrefix

  return {
    origin: "ACCOUNTANT_REQUEST",
    kind: "LINK",
    sourceCommand: null,
    id: `accountant-missing-proof-source:${organizationId}`,
    signalId: `accountant-missing-proof-source:${organizationId}`,
    title: "Missing-proof request source unavailable",
    nextStep:
      "Retry the action center. If unavailable state persists, review the Close & Assurance Center.",
    actionPath,
    requiredPermission:
      CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.readPermission,
    status: "open",
    severity: "high",
    severityScore: 80,
    assignedRole: "manager",
    dueAt: now.toISOString(),
    dateKind: "generated",
    dueState: "scheduled",
    evidenceGrade: "blocked",
    trustState: evidenceGradeToBITrustState("blocked"),
    state: "blocked",
    blockers: [
      {
        id: `accountant-missing-proof-source:${organizationId}:unavailable`,
        severity: "high",
        gate: "client_missing_proof_request",
        title: "Missing-proof request source unavailable",
        detail: "The source-owned missing-proof queue could not be read.",
        sourceTables: [
          ...CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.sourceTables,
        ],
        nextAction: "Retry the action center, then inspect Close & Assurance.",
      },
    ],
    redactions: [],
    actionLink: {
      id: `accountant-missing-proof-source:${organizationId}:open`,
      label: "Open Close & Assurance Center",
      href: actionPath,
      requiredPermission:
        CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.readPermission,
      moduleSlug: "close_assurance",
      disabled: false,
      disabledReason: null,
    },
  }
}

function missingProofMetadataRedaction(requestId: string) {
  return {
    id: `accountant-missing-proof:${requestId}:metadata-redaction`,
    field: "accountantComment.metadata",
    reason: "Raw missing-proof request metadata remains server-side.",
    policy: CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.redaction,
  }
}

function missingProofSeverity(
  value: ClientMissingCloseEvidenceRequest["finding"]["severity"],
): BusinessSignalSeverity {
  if (value === "CRITICAL") return "critical"
  if (value === "HIGH") return "high"
  if (value === "MEDIUM") return "medium"
  if (value === "LOW") return "low"
  return "info"
}

function missingProofSeverityScore(
  value: ClientMissingCloseEvidenceRequest["finding"]["severity"],
) {
  if (value === "CRITICAL") return 100
  if (value === "HIGH") return 80
  if (value === "MEDIUM") return 60
  if (value === "LOW") return 40
  return 20
}
function managerActionsFromPaymentReconciliationSignOff(
  state: ComposeManagerActionCenterInput["paymentReconciliationSignOff"],
  now: Date,
): ManagerActionCenterAction[] {
  if (!state || (state.state !== "AVAILABLE" && state.state !== "READ_ONLY")) {
    return []
  }

  const candidate = state.candidate
  const isAvailable = state.state === "AVAILABLE"
  const evidenceGrade = "reconciled" as const
  const blockers = isAvailable
    ? []
    : [
        {
          id: `payment-reconciliation-sign-off:${candidate.source.id}:read-only`,
          severity: "medium" as const,
          gate: "payment_reconciliation_sign_off",
          title: "Reconciliation sign-off is read-only",
          detail: paymentReconciliationReadOnlyDetail(state.reason),
          sourceTables: ["reconciliation_runs"],
          nextAction:
            "Open payment reconciliation to review current evidence and access.",
        },
      ]
  const base = {
    id: candidate.commandId,
    signalId: candidate.source.id,
    origin: "SOURCE_COMMAND" as const,
    title: "Sign payment reconciliation",
    nextStep: isAvailable
      ? "Verify the provider totals and apply independent sign-off with fresh authentication."
      : "Review the ready reconciliation evidence. Signing is unavailable for this actor.",
    actionPath: candidate.actionPath,
    requiredPermission: isAvailable
      ? candidate.requiredPermission
      : PAYMENT_RECONCILIATION_SIGN_OFF_COMMAND_STATE.readPermission,
    status: "open" as const,
    severity: "high" as const,
    severityScore: 88,
    assignedRole: "finance" as const,
    dueAt: candidate.periodEnd,
    dateKind: "period_end" as const,
    dueState: "scheduled" as const,
    evidenceGrade,
    trustState: evidenceGradeToBITrustState(evidenceGrade),
    state: isAvailable ? ("ready" as const) : ("permission_denied" as const),
    blockers,
    redactions: [],
    actionLink: {
      id: `${candidate.commandId}:open`,
      label: "Open reconciliation",
      href: candidate.actionPath,
      requiredPermission:
        PAYMENT_RECONCILIATION_SIGN_OFF_COMMAND_STATE.readPermission,
      moduleSlug: PAYMENT_RECONCILIATION_SIGN_OFF_COMMAND_STATE.moduleSlug,
      disabled: false,
      disabledReason: null,
    },
  }

  if (isAvailable) {
    return [
      {
        ...base,
        kind: "PAYMENT_RECONCILIATION_SIGN_OFF",
        sourceCommand: candidate,
      },
    ]
  }

  return [{ ...base, kind: "LINK", sourceCommand: null }]
}

function paymentReconciliationReadOnlyDetail(
  reason: Extract<
    NonNullable<
      ComposeManagerActionCenterInput["paymentReconciliationSignOff"]
    >,
    { state: "READ_ONLY" }
  >["reason"],
) {
  if (reason === "MAKER_CHECKER_REQUIRED") {
    return "The reconciliation maker cannot sign their own run."
  }
  if (reason === "PREPARER_CHECKER_REQUIRED") {
    return "The reconciliation preparer cannot sign their own prepared run. An independent signer is required."
  }
  if (reason === "MODULE_WRITE_UNAVAILABLE") {
    return "Payment reconciliation write access is unavailable for this tenant."
  }
  return "The actor does not hold the critical reconciliation sign permission."
}
function summarizeManagerActions(
  actionQueue: ActionQueueResult,
  now: Date,
  additionalActions: readonly ManagerActionCenterAction[] = [],
  assuranceHiddenByPermission = 0,
): ManagerActionCenterSummary {
  const actionItems = [
    ...actionQueue.actionItems.map((item) =>
      managerActionFromItem(item, "dashboard", now),
    ),
    ...additionalActions,
  ]

  return {
    total: actionItems.length,
    dueToday: actionItems.filter((item) => item.dueState === "due_today")
      .length,
    open: actionItems.filter((item) => item.status === "open").length,
    assigned: actionItems.filter((item) => item.status === "assigned").length,
    stale: actionQueue.summary.stale,
    expired: actionQueue.summary.expired,
    critical: actionItems.filter((item) => item.severity === "critical").length,
    high: actionItems.filter((item) => item.severity === "high").length,
    redacted: actionItems.filter((item) => item.redactions.length > 0).length,
    blocked: actionItems.filter((item) => item.blockers.length > 0).length,
    overdue: actionItems.filter((item) => item.dueState === "overdue").length,
    hiddenByPermission:
      actionQueue.filteredOutCount + assuranceHiddenByPermission,
  }
}

function sortActionItems(left: ActionItem, right: ActionItem) {
  const severityDelta =
    SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
  if (severityDelta !== 0) return severityDelta
  const dueDelta =
    new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime()
  if (dueDelta !== 0) return dueDelta
  return right.severityScore - left.severityScore || stableIdentityOrder(left, right)
}

function sortManagerActions(
  left: ManagerActionCenterAction,
  right: ManagerActionCenterAction,
) {
  const severityDelta =
    SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
  if (severityDelta !== 0) return severityDelta
  const dueDelta =
    deadlineRank(left) - deadlineRank(right)
  if (!Number.isNaN(dueDelta) && dueDelta !== 0) return dueDelta
  return right.severityScore - left.severityScore || stableIdentityOrder(left, right)
}

function deadlineRank(item: ManagerActionCenterAction) {
  if (item.dateKind && item.dateKind !== "deadline") return Infinity
  const time = new Date(item.dueAt).getTime()
  return Number.isFinite(time) ? time : Infinity
}

function actionState(item: ActionItem): BIKpiState {
  if (item.status === "expired") return "stale"
  if (item.blockers.length > 0) return "blocked"
  if (item.redactions.length > 0) return "redacted"
  return "ready"
}

function queueState(summary: ManagerActionCenterSummary): BIKpiState {
  if (summary.total === 0 && summary.hiddenByPermission > 0)
    return "permission_denied"
  if (summary.total === 0) return "empty"
  if (summary.blocked > 0 || summary.critical > 0) return "blocked"
  if (
    summary.stale > 0 ||
    summary.expired > 0 ||
    summary.hiddenByPermission > 0
  )
    return "partial"
  return "ready"
}

function countRoleActions(
  actionQueue: ActionQueueResult,
  roles: readonly string[],
) {
  return actionQueue.actionItems.filter((item) =>
    roles.includes(item.assignedRole),
  ).length
}

function assuranceSeverityToBusinessSeverity(
  value: AssuranceControlTowerIncident["severity"],
): BusinessSignalSeverity {
  if (value === "blocking" || value === "compliance_critical") return "critical"
  if (value === "high") return "high"
  if (value === "warning") return "medium"
  return "low"
}

function assuranceSeverityScore(
  value: AssuranceControlTowerIncident["severity"],
) {
  if (value === "compliance_critical") return 100
  if (value === "blocking") return 96
  if (value === "high") return 84
  if (value === "warning") return 62
  return 38
}

function ownerRoleToSignalRole(
  value: string,
): ManagerActionCenterAction["assignedRole"] {
  if (/accountant/i.test(value)) return "accountant"
  if (/finance/i.test(value)) return "finance"
  if (/inventory|stock/i.test(value)) return "stockkeeper"
  if (/purchas|supplier/i.test(value)) return "purchasing"
  if (/payroll/i.test(value)) return "payroll"
  if (/owner/i.test(value)) return "owner"
  return "manager"
}

function strongestEvidenceGrade(grades: EvidenceGrade[]): EvidenceGrade {
  if (grades.includes("blocked")) return "blocked"
  if (grades.includes("certified")) return "certified"
  if (grades.includes("reconciled")) return "reconciled"
  if (grades.includes("posted")) return "posted"
  if (grades.includes("operational")) return "operational"
  return "raw"
}

function dueState(value: string, now: Date): ManagerActionDueState {
  const due = new Date(value)
  if (Number.isNaN(due.getTime())) return "scheduled"
  if (due.getTime() < now.getTime()) return "overdue"
  if (sameUtcDay(due, now)) return "due_today"
  if (due.getTime() <= now.getTime() + 72 * 3_600_000) return "due_soon"
  return "scheduled"
}

function sameUtcDay(left: Date, right: Date) {
  return (
    left.getUTCFullYear() === right.getUTCFullYear() &&
    left.getUTCMonth() === right.getUTCMonth() &&
    left.getUTCDate() === right.getUTCDate()
  )
}

function normalizeNow(value: Date | string | null | undefined) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value
  if (typeof value === "string") {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

async function getClientMissingProofActionCenterSource(input: {
  organizationId: string
  actorId: string
  actorPermissions: readonly string[]
  now: Date | string | null
}): Promise<ClientMissingProofActionCenterSource> {
  if (
    !hasRbacPermission(
      input.actorPermissions,
      CLIENT_MISSING_CLOSE_EVIDENCE_REQUEST_QUEUE.readPermission,
    )
  ) {
    return { state: "HIDDEN", queue: null, reason: "RBAC_REQUIRED" }
  }

  try {
    const access = await observeModuleAccess({
      organizationId: input.organizationId,
      userId: input.actorId,
      actorPermissions: input.actorPermissions,
      moduleSlug: "close_assurance",
      surfaceType: "page",
      surface: "manager-action-center.client-missing-proof",
      accessIntent: "read",
      mode: "enforce",
      audit: true,
      now: input.now,
    })

    if (!access.allowed) {
      return { state: "HIDDEN", queue: null, reason: "MODULE_UNAVAILABLE" }
    }

    const queue = await getClientMissingCloseEvidenceRequestQueue({
      organizationId: input.organizationId,
      actorId: input.actorId,
      actorPermissions: input.actorPermissions,
    })

    return { state: "AVAILABLE", queue, reason: null }
  } catch {
    return { state: "UNAVAILABLE", queue: null, reason: "SOURCE_READ_FAILED" }
  }
}
