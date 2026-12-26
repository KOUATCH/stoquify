import "server-only"
import { resolveTargetPeriod } from "./close-period-selection.service"

import {
  AccountantReviewStatus,
  AccountingPeriodStatus,
  CloseChecklistStatus,
  CloseEvidenceType,
  CloseFindingDomain,
  CloseFindingSeverity,
  CloseFindingStatus,
  CloseRunStatus,
  Prisma,
  type CloseAssuranceFinding,
  type CloseChecklistItem,
  type CloseEvidenceItem,
  type CloseRun,
} from "@prisma/client"
import { randomUUID } from "node:crypto"
import { buildCloseEvidenceCollectionReceipt, isCloseEvidenceCollectionEligible } from "./close-evidence-collection"
import { closeEvidenceReplacementSelection, getCloseEvidenceReplacementInTx, parseCloseEvidenceReplacementBinding } from "./close-evidence-replacement.service"
import { lockCloseEvidenceAcceptanceAuthorityInTx, lockCloseEvidenceWorkAuthorityInTx, lockCloseEvidenceRecipientInTx, lockCloseWriteAuthorityInTx } from "./close-evidence-acceptance-authority.service"
import { lockCloseFindingAssigneeInTx, prelockCloseFindingAssigneeOrganizationsInTx } from "./close-finding-assignee-authority.service"
import { CLOSE_RECIPIENT_REPLACED, readCloseEvidenceRecipient } from "./close-evidence-recipient.service"
import { replaceMissingCloseEvidenceRecipientInputSchema } from "./close-assurance.schemas"

import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { deriveCloseCurrentProof, type CloseCurrentProof } from "./close-assurance-current-proof"
import { applyCloseAssessmentSelection, deriveCloseAssessmentSelection, lockCloseAssessmentOrderInTx, readCloseAssessmentOrderInTx, readCloseAssessmentPublicationTimeInTx } from "./close-assessment-order.service"
import { lockCloseSourceRevisionInTx, guardCloseAssessmentPublicationInTx } from "./close-source-revision.service"
import { readResolvedCloseEvidence } from "./close-evidence-resolution-records"
import { recordBusinessEventInTx } from "@/services/events/business-event.service"
import {
  ApplicationError,
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  getPrismaKnownRequest,
  isApplicationError,
  NotFoundError,
} from "@/services/_shared/action-errors"
import { getAccountantPortalData } from "./data-trust.service"
import { resolveAccountantClientAccess } from "./accountant-access.service"
import {
  getPeriodClosePreflight,
  getPeriodClosePreflightFailures,
  type PeriodClosePreflight,
} from "./periods.service"
import {
  reconcileLedger,
  type LedgerReconciliationResult,
} from "./reconciliations.service"
import { getPaymentCloseEvidence } from "@/services/reconciliation/payment-close-evidence.service"
import { createCloseControlScope } from "./close-control-scope"
import {
  reconcileInventoryClass3,
  type InventoryClass3Failure,
  type InventoryClass3ReconciliationResult,
} from "@/services/inventory/inventory-valuation.service"
import { getTenantOperatingSnapshot } from "@/services/snapshots/tenant-operating-snapshot.service"
import type {
  SnapshotResult,
  TenantOperatingMetrics,
} from "@/services/snapshots/snapshot-contracts"
import {
  assertFindingCanReceiveComment,
  CloseAssuranceError,
  type AcceptMissingCloseEvidenceResponseInput,
  type ApproveCloseWaiverInput,
  type AssignCloseFindingInput,
  type CloseAssurancePeriodInput,
  type CloseEvidenceGraphInput,
  type CommentOnCloseFindingInput,
  type RequestMissingCloseEvidenceInput,
  type RespondToMissingCloseEvidenceInput,
  type RequestCloseWaiverInput,
  type UpdateAccountantReviewInput,
} from "./close-assurance.schemas"
import {
  MISSING_CLOSE_EVIDENCE_RESPONSE_TYPE,
  MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY,
  MISSING_CLOSE_EVIDENCE_REQUEST_TYPE,
  MISSING_CLOSE_EVIDENCE_VISIBILITY,
} from "./missing-close-evidence-request-queue-contracts"
import {
  ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE,
  MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_TYPE,
  MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_VISIBILITY,
  type MissingCloseEvidenceResponseAcceptanceDto,
} from "./missing-close-evidence-response-acceptance-contracts"

type DbClient = typeof db | Prisma.TransactionClient

type CloseFreshAuthControl = {
  actorId: string
  organizationId: string
  lastAuthAt: Date | number | string
}

type CloseControlContext = {
  actorId?: string | null
  actorPermissions?: readonly string[]
  now?: Date | number | string | null
  session?: { id: string; token: string } | null
}

type CloseWaiverControlContext = Omit<CloseControlContext, "now"> & {
  freshAuth?: CloseFreshAuthControl | null
}

type MissingCloseEvidenceAcceptanceControlContext = Omit<
  CloseControlContext,
  "now"
> & {
  freshAuth?: CloseFreshAuthControl | null
  session?: { id: string; token: string } | null
  requireWorkDeskAccess?: boolean
}

const CLOSE_WAIVER_FRESH_AUTH_MAX_AGE_MS = 5 * 60 * 1000
const MISSING_CLOSE_EVIDENCE_ACCEPTANCE_FRESH_AUTH_MAX_AGE_MS =
  ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.freshAuthMaxAgeSeconds *
  1000

function requireFreshWaiverControl(
  organizationId: string,
  control: CloseWaiverControlContext,
  now: Date,
) {
  const actorId = control.actorId
  const freshAuth = control.freshAuth
  const rawLastAuthAt = freshAuth?.lastAuthAt
  const lastAuthAt =
    rawLastAuthAt instanceof Date
      ? rawLastAuthAt.getTime()
      : rawLastAuthAt === null || rawLastAuthAt === undefined
        ? Number.NaN
        : new Date(rawLastAuthAt).getTime()
  const nowTime = now.getTime()

  if (
    !actorId ||
    !freshAuth ||
    freshAuth.actorId !== actorId ||
    freshAuth.organizationId !== organizationId ||
    !Number.isFinite(nowTime) ||
    !Number.isFinite(lastAuthAt) ||
    lastAuthAt <= 0 ||
    lastAuthAt > nowTime ||
    nowTime - lastAuthAt > CLOSE_WAIVER_FRESH_AUTH_MAX_AGE_MS
  ) {
    throw new BusinessRuleError(
      "Fresh authentication is required to approve a close waiver.",
      "FRESH_AUTH_REQUIRED",
    )
  }

  return actorId
}

function requireFreshMissingEvidenceAcceptanceControl(
  homeOrganizationId: string,
  control: MissingCloseEvidenceAcceptanceControlContext,
  now: Date,
): string {
  const actorId = control.actorId?.trim()
  const freshAuth = control.freshAuth
  const rawLastAuthAt = freshAuth?.lastAuthAt
  const lastAuthAt =
    rawLastAuthAt instanceof Date
      ? rawLastAuthAt.getTime()
      : rawLastAuthAt === null || rawLastAuthAt === undefined
        ? Number.NaN
        : new Date(rawLastAuthAt).getTime()
  const nowTime = now.getTime()

  if (
    !actorId ||
    !freshAuth ||
    freshAuth.actorId !== actorId ||
    freshAuth.organizationId !== homeOrganizationId ||
    !Number.isFinite(nowTime) ||
    !Number.isFinite(lastAuthAt) ||
    lastAuthAt <= 0 ||
    lastAuthAt > nowTime ||
    nowTime - lastAuthAt >
      MISSING_CLOSE_EVIDENCE_ACCEPTANCE_FRESH_AUTH_MAX_AGE_MS
  ) {
    throw new ApplicationError(
      "FRESH_AUTH_REQUIRED",
      "Fresh authentication is required to accept missing-proof evidence.",
      403,
    )
  }

  return actorId
}

type ClosePeriodSummary = {
  id: string
  name: string
  status: AccountingPeriodStatus
  startDate: string
  endDate: string
}

export type CloseAssuranceChecklistDto = {
  id: string | null
  key: string
  domain: CloseFindingDomain
  status: CloseChecklistStatus
  severity: CloseFindingSeverity
  label: string
  detail: string
  sourceService: string
  evidenceCount: number
  blockerReason: string | null
  nextActionHref: string | null
  ownerId: string | null
  dueAt: string | null
}

export type CloseAssuranceFindingDto = {
  id: string | null
  checklistItemId: string | null
  domain: CloseFindingDomain
  severity: CloseFindingSeverity
  status: CloseFindingStatus
  title: string
  detail: string
  sourceService: string
  sourceType: string | null
  sourceId: string | null
  ownerId: string | null
  assignedById: string | null
  assignedAt: string | null
  dueAt: string | null
  waiverRequestedById: string | null
  waiverApprovedById: string | null
  correlationId: string | null
}

export type CloseEvidenceItemDto = {
  id: string | null
  checklistItemId: string | null
  findingId: string | null
  evidenceType: CloseEvidenceType
  sourceTable: string | null
  sourceType: string | null
  sourceId: string | null
  sourceLabel: string
  sourceDate: string | null
  sourceHash: string | null
  provenance: string
  available: boolean
  unavailableReason: string | null
  correlationId: string | null
  metadata?: Prisma.JsonValue | null
}

export type CloseAssuranceCommentDto = {
  id: string
  findingId: string | null
  evidenceItemId: string | null
  reviewId: string | null
  authorId: string | null
  body: string
  visibility: string
  createdAt: string
}

export type MissingCloseEvidenceRequestDto = {
  id: string
  organizationId: string
  periodId: string
  closeRunId: string
  findingId: string
  requestedById: string
  requestedFromId: string
  requestText: string
  dueAt: string
  status: "OPEN"
  correlationId: string
  createdAt: string
}

export type MissingCloseEvidenceResponseDto = {
  id: string
  requestId: string
  organizationId: string
  periodId: string
  closeRunId: string
  findingId: string
  requestedById: string
  requestedFromId: string
  respondedById: string
  responseText: string
  requestCorrelationId: string
  status: "SUBMITTED"
  correlationId: string
  createdAt: string
}

export type AccountantReviewDto = {
  id: string
  status: AccountantReviewStatus
  reviewerId: string | null
  openedById: string | null
  reviewedAt: string | null
  decisionNotes: string | null
  createdAt: string
}

export type CloseEvidenceGraphDto = {
  source: {
    mode: "CLOSE_ASSURANCE_EVIDENCE_GRAPH"
    asOf: string
    organizationScoped: true
    closeRunId: string | null
    periodId: string | null
  }
  nodes: Array<{
    id: string
    type: string
    label: string
    status?: string
    provenance?: string
    available?: boolean
  }>
  edges: Array<{
    from: string
    to: string
    label: string
  }>
}

export type CloseAssuranceDashboardData = {
  // Absent on historical clients; null for an assessment preview without a retained run.
  currentProof?: CloseCurrentProof | null
  source: {
    mode: "CLOSE_ASSURANCE_CENTER"
    asOf: string
    organizationScoped: true
    persisted: boolean
    trustLevel: string
    provenance: "POSTED" | "UNAVAILABLE" | "MIXED"
    sourceTables: string[]
  }
  period: ClosePeriodSummary | null
  periods: {
    currentOpenPeriod: ClosePeriodSummary | null
    recentPeriods: ClosePeriodSummary[]
  }
  run: {
    id: string | null
    status: CloseRunStatus
    readinessScore: number
    criticalBlockerCount: number
    highBlockerCount: number
    evidenceCoveragePct: number | null
    correlationId: string | null
    runById: string | null
    startedAt: string | null
    completedAt: string | null
    createdAt: string | null
  }
  summary: {
    checklistCount: number
    passedCount: number
    failedCount: number
    warningCount: number
    unavailableCount: number
    findingCount: number
    openFindingCount: number
    evidenceCount: number
    commentCount: number
  }
  provenance: Array<{
    label: string
    provenance: "POSTED" | "OPERATIONAL" | "UNAVAILABLE"
    asOf: string
    periodStatus: string
    sourceTables: string[]
    reason?: string
  }>
  checklist: CloseAssuranceChecklistDto[]
  findings: CloseAssuranceFindingDto[]
  evidenceItems: CloseEvidenceItemDto[]
  comments: CloseAssuranceCommentDto[]
  reviews: AccountantReviewDto[]
  controls: {
    assignmentRequiresPermission: "accounting.close.finding.assign"
    waiverApprovalRequiresFreshAuth: true
    certificationAvailable: boolean
    certificationDisabledReason: string | null
    packExportAvailable: boolean
    packExportDisabledReason: string
  }
}

type AssessmentDraft = Omit<
  CloseAssuranceDashboardData,
  "comments" | "reviews"
> & {
  raw: {
    balanceSheetReconciliation?: Awaited<ReturnType<typeof getAccountantPortalData>>["balanceSheetReconciliation"]
    payableBalances?: Awaited<ReturnType<typeof getAccountantPortalData>>["payableBalances"]
    bankBalanceReconciliation?: Awaited<ReturnType<typeof getAccountantPortalData>>["bankBalanceReconciliation"]
    collectionSucceeded?: Record<string, boolean>
    period: Awaited<ReturnType<typeof resolveTargetPeriod>>
    checklist: Array<Omit<CloseAssuranceChecklistDto, "id">>
    findings: Array<
      Omit<
        CloseAssuranceFindingDto,
        | "id"
        | "checklistItemId"
        | "assignedAt"
        | "waiverRequestedById"
        | "waiverApprovedById"
      > & { checklistKey: string }
    >
    evidenceItems: Array<
      Omit<CloseEvidenceItemDto, "id" | "checklistItemId" | "findingId"> & {
        checklistKey?: string
      }
    >
  }
}

type DraftChecklistItem = AssessmentDraft["raw"]["checklist"][number]
type DraftFinding = AssessmentDraft["raw"]["findings"][number]
type DraftEvidenceItem = AssessmentDraft["raw"]["evidenceItems"][number]
type PayrollForecastSnapshot =
  | SnapshotResult<TenantOperatingMetrics>
  | { error: unknown }

type InventoryValuationAnnexMetadata = {
  organizationId: string
  accountingPeriodId: string
  asOf: string
  valuationMethod: "WEIGHTED_AVERAGE"
  sourceCounts: InventoryClass3ReconciliationResult["sourceCounts"] | null
  class3LedgerBalanceTotal: string | null
  inventorySubledgerValueTotal: string | null
  mismatchAmount: string | null
  sourceHash: string | null
  evidenceHashVersion: 1 | null
  observationHash: string | null
  recordedThrough: string | null
  blockerStatus:
    | "PASSED"
    | "INVENTORY_VALUATION_MISMATCH"
    | "EVIDENCE_UNAVAILABLE"
  failures: Array<{
    type: InventoryClass3Failure["type"] | "INVENTORY_VALUATION_UNAVAILABLE"
    severity: InventoryClass3Failure["severity"]
    message: string
    metadata?: Record<string, unknown>
  }>
}

const CLOSE_SOURCE_TABLES = [
  "accounting_periods",
  "journal_entries",
  "journal_entry_lines",
  "ledger_posting_batches",
  "accounting_source_links",
  "bank_balance_evidence",
  "balance_sheet_evidence",
  "close_source_changes",
  "provider_accounts",
  "payment_rails",
  "chart_of_accounts",
  "settlement_accounts",
  "match_records",
  "payment_transactions",
  "provider_events",
  "statement_files",
  "statement_lines",
  "reconciliation_runs",
  "suspense_items",
  "payment_exceptions",
  "inventory_levels",
  "inventory_transactions",
  "stock_adjustments",
  "stock_count_sessions",
  "payroll_periods",
  "payroll_runs",
  "payroll_run_transitions",
  "payroll_payment_batches",
  "payroll_declarations",
  "payroll_declaration_evidence",
  "business_events",
  "ledger_audit_events",
  "audit_logs",
] as const

const openFindingStatuses = [
  CloseFindingStatus.OPEN,
  CloseFindingStatus.ASSIGNED,
  CloseFindingStatus.IN_REVIEW,
  CloseFindingStatus.REOPENED,
] as const

const missingCloseEvidenceResponseStatuses = new Set<CloseFindingStatus>([
  CloseFindingStatus.OPEN,
  CloseFindingStatus.ASSIGNED,
  CloseFindingStatus.REOPENED,
])

function iso(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : null
}

function jsonObject(value: Record<string, unknown>): Prisma.InputJsonObject {
  return value as Prisma.InputJsonObject
}

type CloseWorkflowEventInput = {
  eventType: string
  idempotencyKey: string
  organizationId: string
  actorId?: string | null
  sourceType: string
  sourceId: string
  message: string
  severity: "INFO" | "MEDIUM" | "HIGH" | "CRITICAL"
  closeRunId?: string | null
  periodId?: string | null
  findingId?: string | null
  ownerId?: string | null
  dueAt?: Date | string | null
  documentHash?: string | null
  correlationId?: string | null
  payload?: Record<string, unknown>
}

const CLOSE_WORKFLOW_ACCOUNTING_SOURCE_TYPE = "MANUAL"

function optionalString(value: string | null | undefined) {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function closeEventPayload(params: CloseWorkflowEventInput) {
  return {
    closeRunId: params.closeRunId ?? null,
    periodId: params.periodId ?? null,
    findingId: params.findingId ?? null,
    ownerId: params.ownerId ?? null,
    severity: params.severity,
    message: params.message,
    dueAt: iso(params.dueAt),
    correlationId: params.correlationId ?? null,
    ...(params.payload ?? {}),
  }
}

async function recordCloseWorkflowEventInTx(
  tx: Prisma.TransactionClient,
  params: CloseWorkflowEventInput,
) {
  const payload = closeEventPayload(params)
  await recordBusinessEventInTx(
    tx as Parameters<typeof recordBusinessEventInTx>[0],
    {
      organizationId: params.organizationId,
      eventType: params.eventType,
      eventSource: "SYSTEM",
      idempotencyKey: params.idempotencyKey,
      payload,
      actorId: optionalString(params.actorId),
      sourceType: CLOSE_WORKFLOW_ACCOUNTING_SOURCE_TYPE,
      sourceId: params.sourceId,
      documentHash: optionalString(params.documentHash),
      metadata: {
        closeRunId: params.closeRunId ?? null,
        periodId: params.periodId ?? null,
        findingId: params.findingId ?? null,
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        severity: params.severity,
        correlationId: params.correlationId ?? null,
      },
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: params.eventType,
          idempotencyKey: `${params.idempotencyKey}:notification`,
          payload: {
            notification: {
              type: params.eventType,
              severity: params.severity,
              ownerId: params.ownerId ?? null,
              dueAt: iso(params.dueAt),
              status: "UNREAD",
            },
            evidenceRef: {
              closeRunId: params.closeRunId ?? null,
              periodId: params.periodId ?? null,
              findingId: params.findingId ?? null,
            },
            message: params.message,
            correlationId: params.correlationId ?? null,
          },
          metadata: {
            sourceType: params.sourceType,
            sourceId: params.sourceId,
            correlationId: params.correlationId ?? null,
          },
        },
      ],
    },
  )
}

function isDueSoon(dueAt: Date | string | null | undefined, now = new Date()) {
  if (!dueAt) return false
  const due = new Date(dueAt).getTime()
  if (!Number.isFinite(due)) return false
  const diffMs = due - now.getTime()
  return diffMs >= 0 && diffMs <= 48 * 60 * 60 * 1000
}

function notificationSeverity(severity: CloseFindingSeverity) {
  switch (severity) {
    case CloseFindingSeverity.CRITICAL:
      return "CRITICAL"
    case CloseFindingSeverity.HIGH:
      return "HIGH"
    case CloseFindingSeverity.MEDIUM:
      return "MEDIUM"
    default:
      return "INFO"
  }
}

function decimalNumber(
  value: Prisma.Decimal | number | string | null | undefined,
) {
  if (value === null || value === undefined) return null
  if (typeof value === "number") return value
  return Number(value)
}

function closeRunStatusFromFindings(
  findings: Array<{
    severity: CloseFindingSeverity
    status: CloseFindingStatus
  }>,
) {
  const blockers = findings.filter(
    (finding) =>
      openFindingStatuses.includes(
        finding.status as (typeof openFindingStatuses)[number],
      ) &&
      (finding.severity === CloseFindingSeverity.CRITICAL ||
        finding.severity === CloseFindingSeverity.HIGH),
  )

  return blockers.length > 0 ? CloseRunStatus.BLOCKED : CloseRunStatus.READY
}

function severityFromStatus(
  status: CloseChecklistStatus,
  fallback: CloseFindingSeverity,
) {
  if (status === CloseChecklistStatus.FAILED) return fallback
  if (status === CloseChecklistStatus.WARNING)
    return CloseFindingSeverity.MEDIUM
  if (status === CloseChecklistStatus.UNAVAILABLE)
    return CloseFindingSeverity.MEDIUM
  return CloseFindingSeverity.INFO
}

const PAYROLL_FORECAST_CHECKLIST_KEY = "payroll-finance-forecast-proof"
const PAYROLL_FORECAST_SOURCE_SERVICE =
  "services/snapshots/tenant-operating-snapshot.service.ts"
const PAYROLL_FORECAST_SOURCE_TABLES = [
  "payroll_periods",
  "payroll_runs",
  "payroll_run_lines",
  "payroll_payment_batches",
  "payroll_declarations",
  "payroll_declaration_evidence",
  "payment_provider_accounts",
  "accounting_source_links",
  "ledger_posting_batches",
] as const

function payrollForecastUnavailable(
  snapshot: PayrollForecastSnapshot,
): snapshot is { error: unknown } {
  return "error" in snapshot
}

function payrollForecastActionHref(blockerCodes: readonly string[]) {
  if (blockerCodes.some((code) => code.includes("DECLARATION")))
    return "/dashboard/payroll/declarations"
  if (
    blockerCodes.some(
      (code) => code.includes("PAYMENT") || code.includes("PROVIDER"),
    )
  )
    return "/dashboard/payroll/payments"
  return "/dashboard/payroll/runs"
}

function uniqueById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
}

function payrollForecastRedactions(snapshot: PayrollForecastSnapshot) {
  return uniqueById([
    ...(payrollForecastUnavailable(snapshot) ? [] : snapshot.redactions),
    {
      id: "close-payroll-forecast-person-level-redacted",
      field: "payroll.personLevelAmounts",
      reason:
        "Close assurance exposes aggregate payroll cash and statutory obligations only; person-level payroll values stay inside payroll.",
      policy: "KONTAVA_SENSITIVE_PAYROLL_EVIDENCE",
    },
  ])
}

function payrollForecastSeverity(snapshot: PayrollForecastSnapshot) {
  if (payrollForecastUnavailable(snapshot)) return CloseFindingSeverity.HIGH
  const blockers = snapshot.blockers.filter(
    (blocker) => blocker.gate === "payroll_finance_forecast",
  )
  if (blockers.some((blocker) => blocker.severity === "critical"))
    return CloseFindingSeverity.CRITICAL
  if (blockers.some((blocker) => blocker.severity === "high"))
    return CloseFindingSeverity.HIGH
  if (
    !snapshot.metrics.payrollFinanceForecast.authoritative ||
    snapshot.metrics.payrollFinanceForecast.blockerCodes.length > 0
  ) {
    return CloseFindingSeverity.HIGH
  }
  return CloseFindingSeverity.INFO
}

function payrollForecastBlocked(snapshot: PayrollForecastSnapshot) {
  if (payrollForecastUnavailable(snapshot)) return true
  const forecast = snapshot.metrics.payrollFinanceForecast
  return (
    !forecast.authoritative ||
    forecast.blockerCodes.length > 0 ||
    snapshot.blockers.some(
      (blocker) => blocker.gate === "payroll_finance_forecast",
    )
  )
}

function payrollForecastMessage(snapshot: PayrollForecastSnapshot) {
  if (payrollForecastUnavailable(snapshot)) {
    return messageFromError(
      snapshot.error,
      "Payroll finance forecast proof could not be loaded.",
    )
  }
  return snapshot.metrics.payrollFinanceForecast.message
}

function payrollForecastChecklist(
  snapshot: PayrollForecastSnapshot,
): DraftChecklistItem {
  const unavailable = payrollForecastUnavailable(snapshot)
  const blocked = payrollForecastBlocked(snapshot)
  const forecast = unavailable ? null : snapshot.metrics.payrollFinanceForecast
  return {
    key: PAYROLL_FORECAST_CHECKLIST_KEY,
    domain: CloseFindingDomain.PAYROLL,
    status: unavailable
      ? CloseChecklistStatus.UNAVAILABLE
      : blocked
        ? CloseChecklistStatus.FAILED
        : CloseChecklistStatus.PASSED,
    severity: payrollForecastSeverity(snapshot),
    label: "Payroll finance forecast proof",
    detail: unavailable
      ? "Payroll forecast proof is unavailable, so close assurance cannot rely on payroll cash or statutory forecast amounts."
      : forecast?.authoritative
        ? `Aggregate payroll forecast is authoritative through ${forecast.horizonEnd}; net pay ${forecast.upcomingNetPayAmount}, statutory liabilities ${forecast.upcomingStatutoryLiabilityAmount}.`
        : (forecast?.message ?? "Payroll forecast proof is incomplete."),
    sourceService: PAYROLL_FORECAST_SOURCE_SERVICE,
    evidenceCount: unavailable ? 0 : 1,
    blockerReason: blocked ? payrollForecastMessage(snapshot) : null,
    nextActionHref: payrollForecastActionHref(forecast?.blockerCodes ?? []),
    ownerId: null,
    dueAt: null,
  }
}

function payrollForecastFindings(
  snapshot: PayrollForecastSnapshot,
): DraftFinding[] {
  if (!payrollForecastBlocked(snapshot)) return []
  if (payrollForecastUnavailable(snapshot)) {
    return [
      {
        checklistKey: PAYROLL_FORECAST_CHECKLIST_KEY,
        domain: CloseFindingDomain.PAYROLL,
        severity: CloseFindingSeverity.HIGH,
        status: CloseFindingStatus.OPEN,
        title: "Payroll forecast proof is unavailable",
        detail: payrollForecastMessage(snapshot),
        sourceService: PAYROLL_FORECAST_SOURCE_SERVICE,
        sourceType: "payroll_finance_forecast",
        sourceId: null,
        ownerId: null,
        assignedById: null,
        dueAt: null,
        correlationId: null,
      },
    ]
  }

  const blockers = snapshot.blockers.filter(
    (blocker) => blocker.gate === "payroll_finance_forecast",
  )
  if (blockers.length === 0) {
    return [
      {
        checklistKey: PAYROLL_FORECAST_CHECKLIST_KEY,
        domain: CloseFindingDomain.PAYROLL,
        severity: payrollForecastSeverity(snapshot),
        status: CloseFindingStatus.OPEN,
        title: "Payroll finance forecast proof is blocked",
        detail: snapshot.metrics.payrollFinanceForecast.message,
        sourceService: PAYROLL_FORECAST_SOURCE_SERVICE,
        sourceType: "payroll_finance_forecast",
        sourceId: snapshot.sourceHash,
        ownerId: null,
        assignedById: null,
        dueAt: null,
        correlationId: null,
      },
    ]
  }

  return blockers.map((blocker) => ({
    checklistKey: PAYROLL_FORECAST_CHECKLIST_KEY,
    domain: CloseFindingDomain.PAYROLL,
    severity:
      blocker.severity === "critical"
        ? CloseFindingSeverity.CRITICAL
        : CloseFindingSeverity.HIGH,
    status: CloseFindingStatus.OPEN,
    title: blocker.title,
    detail: blocker.detail,
    sourceService: PAYROLL_FORECAST_SOURCE_SERVICE,
    sourceType: blocker.gate,
    sourceId: blocker.id,
    ownerId: null,
    assignedById: null,
    dueAt: null,
    correlationId: null,
  }))
}

function payrollForecastEvidence(
  snapshot: PayrollForecastSnapshot,
  now: Date,
): DraftEvidenceItem {
  if (payrollForecastUnavailable(snapshot)) {
    const message = payrollForecastMessage(snapshot)
    return {
      checklistKey: PAYROLL_FORECAST_CHECKLIST_KEY,
      evidenceType: CloseEvidenceType.REPORT_EXPORT,
      sourceTable: "payroll_runs",
      sourceType: "PayrollFinanceForecastProof",
      sourceId: null,
      sourceLabel: "Payroll finance forecast proof unavailable",
      sourceDate: now.toISOString(),
      sourceHash: null,
      provenance: "UNAVAILABLE",
      available: false,
      unavailableReason: message,
      correlationId: null,
      metadata: {
        status: "UNAVAILABLE",
        authoritative: false,
        message,
        blockers: [],
        redactions: payrollForecastRedactions(snapshot),
        personLevelAmounts: "redacted",
        personLevelAmountsRedacted: true,
      } as Prisma.JsonValue,
    }
  }

  const forecast = snapshot.metrics.payrollFinanceForecast
  const blocked = payrollForecastBlocked(snapshot)
  const metadata = {
    status: forecast.status,
    authoritative: forecast.authoritative,
    reasonCode: forecast.reasonCode,
    message: forecast.message,
    horizonStart: forecast.horizonStart,
    horizonEnd: forecast.horizonEnd,
    upcomingNetPayAmount: forecast.upcomingNetPayAmount,
    upcomingStatutoryLiabilityAmount: forecast.upcomingStatutoryLiabilityAmount,
    totalUpcomingAmount: forecast.totalUpcomingAmount,
    payrollPeriodCount: forecast.payrollPeriodCount,
    payrollRunCount: forecast.payrollRunCount,
    paymentBatchCount: forecast.paymentBatchCount,
    declarationCount: forecast.declarationCount,
    sourceLinkCount: forecast.sourceLinkCount,
    evidenceHashCount: forecast.evidenceHashCount,
    certifiedInputRunCount: forecast.certifiedInputRunCount,
    certifiedInputProofHashCount: forecast.certifiedInputProofHashCount,
    registerToLedgerRunCount: forecast.registerToLedgerRunCount,
    nextPayDate: forecast.nextPayDate,
    nextDeclarationDueDate: forecast.nextDeclarationDueDate,
    blockerCodes: forecast.blockerCodes,
    blockers: snapshot.blockers.filter(
      (blocker) => blocker.gate === "payroll_finance_forecast",
    ),
    redactions: payrollForecastRedactions(snapshot),
    sourceHash: snapshot.sourceHash,
    generatedAt: snapshot.generatedAt,
    sourceModules: snapshot.sourceModules,
    personLevelAmounts: "redacted",
    personLevelAmountsRedacted: true,
  }

  return {
    checklistKey: PAYROLL_FORECAST_CHECKLIST_KEY,
    evidenceType: CloseEvidenceType.REPORT_EXPORT,
    sourceTable: "payroll_runs",
    sourceType: "PayrollFinanceForecastProof",
    sourceId: snapshot.sourceHash,
    sourceLabel: `${forecast.authoritative ? "Authoritative" : "Blocked"} payroll forecast proof: total upcoming ${forecast.totalUpcomingAmount ?? "unavailable"}`,
    sourceDate: snapshot.generatedAt,
    sourceHash: snapshot.sourceHash,
    provenance: blocked ? "UNAVAILABLE" : "POSTED",
    available: !blocked,
    unavailableReason: blocked ? payrollForecastMessage(snapshot) : null,
    correlationId: null,
    metadata: metadata as Prisma.JsonValue,
  }
}
function payrollForecastProvenance(
  snapshot: PayrollForecastSnapshot,
  periodStatus: AccountingPeriodStatus,
  now: Date,
): CloseAssuranceDashboardData["provenance"][number] {
  const unavailable = payrollForecastUnavailable(snapshot)
  const blocked = payrollForecastBlocked(snapshot)
  return {
    label: "Payroll finance forecast proof",
    provenance: unavailable || blocked ? "UNAVAILABLE" : "POSTED",
    asOf: unavailable ? now.toISOString() : snapshot.generatedAt,
    periodStatus,
    sourceTables: [...PAYROLL_FORECAST_SOURCE_TABLES],
    reason: blocked ? payrollForecastMessage(snapshot) : undefined,
  }
}

function scoreFromChecklist(
  checklist: Array<{ status: CloseChecklistStatus }>,
) {
  if (checklist.length === 0) return 0
  const score = checklist.reduce((sum, item) => {
    if (item.status === CloseChecklistStatus.PASSED) return sum + 1
    if (item.status === CloseChecklistStatus.WARNING) return sum + 0.5
    if (item.status === CloseChecklistStatus.NOT_APPLICABLE) return sum + 1
    return sum
  }, 0)
  return Math.max(
    0,
    Math.min(100, Math.round((score / checklist.length) * 100)),
  )
}

function coverageFromChecklist(
  checklist: Array<{ status: CloseChecklistStatus; evidenceCount: number }>,
) {
  const applicable = checklist.filter(
    (item) => item.status !== CloseChecklistStatus.NOT_APPLICABLE,
  )
  if (applicable.length === 0) return null
  return Number(
    (
      (applicable.filter((item) => item.evidenceCount > 0).length /
        applicable.length) *
      100
    ).toFixed(2),
  )
}

function periodSummary(
  period: Pick<NonNullable<Awaited<ReturnType<typeof resolveTargetPeriod>>>, "id" | "name" | "status" | "startDate" | "endDate"> | null,
): ClosePeriodSummary | null {
  if (!period) return null
  return {
    id: period.id,
    name: period.name,
    status: period.status,
    startDate: period.startDate.toISOString(),
    endDate: period.endDate.toISOString(),
  }
}

async function listRecentPeriods(
  organizationId: string,
  client: DbClient = db,
  now = new Date(),
) {
  const periods = await client.accountingPeriod.findMany({
    where: { organizationId },
    orderBy: [{ startDate: "desc" }],
    take: 12,
    select: {
      id: true,
      name: true,
      status: true,
      startDate: true,
      endDate: true,
    },
  })
  const currentOpenPeriod =
    periods.find(
      (period) =>
        period.status === AccountingPeriodStatus.OPEN &&
        period.startDate <= now &&
        period.endDate >= now,
    ) ??
    periods.find((period) => period.status === AccountingPeriodStatus.OPEN) ??
    null

  return {
    currentOpenPeriod: periodSummary(currentOpenPeriod),
    recentPeriods: periods.map((period) => periodSummary(period)!),
  }
}

async function getPreflightSafe(
  organizationId: string,
  period: NonNullable<Awaited<ReturnType<typeof resolveTargetPeriod>>>,
) {
  if (period.status !== AccountingPeriodStatus.OPEN) {
    return {
      preflight: null,
      error: `Period ${period.name} is ${period.status}; close readiness can be reviewed but closing gates require an OPEN period.`,
      failures: [`Period ${period.name} is ${period.status}.`],
    }
  }

  try {
    const preflight = await getPeriodClosePreflight(organizationId, period.id)
    return {
      preflight,
      error: null,
      failures: getPeriodClosePreflightFailures(preflight),
    }
  } catch (error) {
    const message = messageFromError(
      error,
      "Period close preflight is unavailable.",
    )
    return { preflight: null, error: message, failures: [message] }
  }
}

function buildPreflightFindings(
  preflight: PeriodClosePreflight | null,
  failures: string[],
): Array<
  Omit<
    CloseAssuranceFindingDto,
    | "id"
    | "checklistItemId"
    | "assignedAt"
    | "waiverRequestedById"
    | "waiverApprovedById"
  > & { checklistKey: string }
> {
  const findings: Array<
    Omit<
      CloseAssuranceFindingDto,
      | "id"
      | "checklistItemId"
      | "assignedAt"
      | "waiverRequestedById"
      | "waiverApprovedById"
    > & { checklistKey: string }
  > = []

  if (!preflight) {
    return failures.map((failure) => ({
      checklistKey: "period-close-preflight",
      domain: CloseFindingDomain.LEDGER,
      severity: CloseFindingSeverity.HIGH,
      status: CloseFindingStatus.OPEN,
      title: "Period close preflight unavailable",
      detail: failure,
      sourceService: "services/accounting/periods.service.ts",
      sourceType: "AccountingPeriod",
      sourceId: null,
      ownerId: null,
      assignedById: null,
      dueAt: null,
      correlationId: null,
    }))
  }

  const entries: Array<
    [number, string, CloseFindingDomain, CloseFindingSeverity]
  > = [
    [
      preflight.draftEntryCount,
      "Draft journal entries remain open",
      CloseFindingDomain.LEDGER,
      CloseFindingSeverity.HIGH,
    ],
    [
      preflight.unresolvedPostingBatchCount,
      "Pending or failed posting batches remain unresolved",
      CloseFindingDomain.LEDGER,
      CloseFindingSeverity.CRITICAL,
    ],
    [
      preflight.unlinkedPostedEntryCount,
      "Posted entries are missing posting batch links",
      CloseFindingDomain.LEDGER,
      CloseFindingSeverity.CRITICAL,
    ],
    [
      preflight.openReconciliationExceptionCount,
      "Open payment reconciliation exceptions block close",
      CloseFindingDomain.PAYMENT_RECONCILIATION,
      CloseFindingSeverity.CRITICAL,
    ],
    [
      preflight.openReconciliationSuspenseCount,
      "Open payment suspense items block close",
      CloseFindingDomain.SUSPENSE,
      CloseFindingSeverity.CRITICAL,
    ],
    [
      preflight.unsignedReconciliationRunCount,
      "Unsigned reconciliation runs block close",
      CloseFindingDomain.PAYMENT_RECONCILIATION,
      CloseFindingSeverity.HIGH,
    ],
  ]

  for (const [count, title, domain, severity] of entries) {
    if (count <= 0) continue
    findings.push({
      checklistKey:
        domain === CloseFindingDomain.SUSPENSE
          ? "suspense-exceptions"
          : "period-close-preflight",
      domain,
      severity,
      status: CloseFindingStatus.OPEN,
      title,
      detail: `${count} close blocker${count === 1 ? "" : "s"} detected by the period close preflight.`,
      sourceService: "services/accounting/periods.service.ts",
      sourceType: "AccountingPeriodClosePreflight",
      sourceId: null,
      ownerId: null,
      assignedById: null,
      dueAt: null,
      correlationId: null,
    })
  }

  for (const issue of preflight.trialBalanceIssues) {
    findings.push({
      checklistKey: "ledger-reconciliation",
      domain: CloseFindingDomain.LEDGER,
      severity: CloseFindingSeverity.CRITICAL,
      status: CloseFindingStatus.OPEN,
      title: "Trial balance is out of balance",
      detail: `Currency ${issue.currency}: debits ${issue.debit.toFixed(2)} credits ${issue.credit.toFixed(2)}.`,
      sourceService: "services/accounting/periods.service.ts",
      sourceType: "TrialBalance",
      sourceId: issue.currency,
      ownerId: null,
      assignedById: null,
      dueAt: null,
      correlationId: null,
    })
  }

  return findings
}

function buildLedgerFindings(
  ledger: LedgerReconciliationResult | null,
  unavailableReason?: string | null,
): Array<
  Omit<
    CloseAssuranceFindingDto,
    | "id"
    | "checklistItemId"
    | "assignedAt"
    | "waiverRequestedById"
    | "waiverApprovedById"
  > & { checklistKey: string }
> {
  if (!ledger) {
    return [
      {
        checklistKey: "ledger-reconciliation",
        domain: CloseFindingDomain.LEDGER,
        severity: CloseFindingSeverity.CRITICAL,
        status: CloseFindingStatus.OPEN,
        title: "Ledger reconciliation unavailable",
        detail:
          unavailableReason ??
          "Ledger reconciliation evidence could not be loaded.",
        sourceService: "services/accounting/reconciliations.service.ts",
        sourceType: "LedgerReconciliation",
        sourceId: null,
        ownerId: null,
        assignedById: null,
        dueAt: null,
        correlationId: null,
      },
    ]
  }

  return ledger.failures.map((failure) => ({
    checklistKey: "ledger-reconciliation",
    domain: CloseFindingDomain.LEDGER,
    severity:
      failure.severity === "critical"
        ? CloseFindingSeverity.CRITICAL
        : CloseFindingSeverity.HIGH,
    status: CloseFindingStatus.OPEN,
    title: failure.type.replaceAll("_", " ").toLowerCase(),
    detail: failure.message,
    sourceService: "services/accounting/reconciliations.service.ts",
    sourceType: failure.type,
    sourceId:
      typeof failure.metadata?.journalEntryId === "string"
        ? failure.metadata.journalEntryId
        : typeof failure.metadata?.postingBatchId === "string"
          ? failure.metadata.postingBatchId
          : typeof failure.metadata?.sourceLinkId === "string"
            ? failure.metadata.sourceLinkId
            : null,
    ownerId: null,
    assignedById: null,
    dueAt: null,
    correlationId: null,
  }))
}

function messageFromError(error: unknown, fallback: string) {
  if (isApplicationError(error) && error.expose && error.message.trim()) {
    return error.message
  }
  return fallback
}

function sourceIdFromInventoryFailure(failure: InventoryClass3Failure) {
  const metadata = failure.metadata ?? {}
  for (const key of [
    "inventoryTransactionId",
    "journalEntryId",
    "entryNumber",
    "referenceId",
  ]) {
    const value = metadata[key]
    if (typeof value === "string" && value.trim()) return value
  }
  return null
}

function buildInventoryValuationAnnex(params: {
  organizationId: string
  periodId: string
  asOf: string
  result?: InventoryClass3ReconciliationResult
  unavailableReason?: string
}): InventoryValuationAnnexMetadata {
  if (!params.result) {
    return {
      organizationId: params.organizationId,
      accountingPeriodId: params.periodId,
      asOf: params.asOf,
      valuationMethod: "WEIGHTED_AVERAGE",
      sourceCounts: null,
      class3LedgerBalanceTotal: null,
      inventorySubledgerValueTotal: null,
      mismatchAmount: null,
      sourceHash: null,
      evidenceHashVersion: null,
      observationHash: null,
      recordedThrough: null,
      blockerStatus: "EVIDENCE_UNAVAILABLE",
      failures: [
        {
          type: "INVENTORY_VALUATION_UNAVAILABLE",
          severity: "high",
          message:
            params.unavailableReason ??
            "Inventory valuation assurance could not be loaded.",
        },
      ],
    }
  }

  return {
    organizationId: params.organizationId,
    accountingPeriodId: params.periodId,
    asOf: params.asOf,
    valuationMethod: "WEIGHTED_AVERAGE",
    sourceCounts: params.result.sourceCounts,
    class3LedgerBalanceTotal: params.result.ledgerClass3Value,
    inventorySubledgerValueTotal: params.result.inventoryValue,
    mismatchAmount: params.result.driftAmount,
    sourceHash: params.result.evidenceHash,
    evidenceHashVersion: params.result.evidenceHashVersion,
    observationHash: params.result.reportHash,
    recordedThrough: params.result.recordedThrough,
    blockerStatus:
      params.result.status === "PASSED"
        ? "PASSED"
        : "INVENTORY_VALUATION_MISMATCH",
    failures: params.result.failures.map((failure) => ({
      type: failure.type,
      severity: failure.severity,
      message: failure.message,
      metadata: failure.metadata,
    })),
  }
}

function buildInventoryValuationFindings(
  annex: InventoryValuationAnnexMetadata,
): Array<
  Omit<
    CloseAssuranceFindingDto,
    | "id"
    | "checklistItemId"
    | "assignedAt"
    | "waiverRequestedById"
    | "waiverApprovedById"
  > & { checklistKey: string }
> {
  return annex.failures.map((failure) => ({
    checklistKey: "inventory-valuation",
    domain: CloseFindingDomain.INVENTORY_VALUATION,
    severity:
      failure.severity === "critical"
        ? CloseFindingSeverity.CRITICAL
        : CloseFindingSeverity.HIGH,
    status: CloseFindingStatus.OPEN,
    title: failure.type.replaceAll("_", " ").toLowerCase(),
    detail: failure.message,
    sourceService: "services/inventory/inventory-valuation.service.ts",
    sourceType: failure.type,
    sourceId:
      failure.type === "INVENTORY_VALUATION_UNAVAILABLE"
        ? annex.accountingPeriodId
        : sourceIdFromInventoryFailure(failure as InventoryClass3Failure),
    ownerId: null,
    assignedById: null,
    dueAt: null,
    correlationId: null,
  }))
}

function unavailableDomainFinding(params: {
  checklistKey: string
  domain: CloseFindingDomain
  title: string
  detail: string
  sourceService: string
  sourceType: string
  periodId: string
  severity?: CloseFindingSeverity
}): DraftFinding {
  return {
    checklistKey: params.checklistKey,
    domain: params.domain,
    severity: params.severity ?? CloseFindingSeverity.HIGH,
    status: CloseFindingStatus.OPEN,
    title: params.title,
    detail: params.detail,
    sourceService: params.sourceService,
    sourceType: params.sourceType,
    sourceId: params.periodId,
    ownerId: null,
    assignedById: null,
    dueAt: null,
    correlationId: null,
  }
}

function statutoryCertificationBlockerMetadata() {
  return {
    systemEvidenceStatus: "SYSTEM_EVIDENCE_ONLY",
    statutoryReadinessStatus: "STATUTORY_BLOCKED",
    statutoryAuthorityStatus: "AUTHORITY_NOT_CONFIGURED",
    blockers: [
      "AUTHORITY_NOT_CONFIGURED",
      "REQUIRES_EXPERT_REVIEW",
      "COUNTRY_PACK_UNVERIFIED",
      "ADAPTER_SANDBOX_ONLY",
    ],
  }
}

async function buildAssessment(
  organizationId: string,
  periodId?: string | null,
  now = new Date(),
): Promise<AssessmentDraft> {
  const period = await resolveTargetPeriod(organizationId, periodId, db, now)
  const periods = await listRecentPeriods(organizationId, db, now)

  if (!period) {
    return {
      source: {
        mode: "CLOSE_ASSURANCE_CENTER",
        asOf: now.toISOString(),
        organizationScoped: true,
        persisted: false,
        trustLevel: "T0",
        provenance: "UNAVAILABLE",
        sourceTables: [...CLOSE_SOURCE_TABLES],
      },
      period: null,
      periods,
      run: {
        id: null,
        status: CloseRunStatus.BLOCKED,
        readinessScore: 0,
        criticalBlockerCount: 1,
        highBlockerCount: 0,
        evidenceCoveragePct: null,
        correlationId: null,
        runById: null,
        startedAt: null,
        completedAt: null,
        createdAt: null,
      },
      summary: {
        checklistCount: 1,
        passedCount: 0,
        failedCount: 0,
        warningCount: 0,
        unavailableCount: 1,
        findingCount: 1,
        openFindingCount: 1,
        evidenceCount: 0,
        commentCount: 0,
      },
      provenance: [
        {
          label: "Accounting period",
          provenance: "UNAVAILABLE",
          asOf: now.toISOString(),
          periodStatus: "UNAVAILABLE",
          sourceTables: ["accounting_periods"],
          reason: "No accounting period is available for this organization.",
        },
      ],
      checklist: [
        {
          id: null,
          key: "period",
          domain: CloseFindingDomain.LEDGER,
          status: CloseChecklistStatus.UNAVAILABLE,
          severity: CloseFindingSeverity.CRITICAL,
          label: "Accounting period",
          detail: "No accounting period is available for close assessment.",
          sourceService: "services/accounting/periods.service.ts",
          evidenceCount: 0,
          blockerReason:
            "Create fiscal periods before running close assurance.",
          nextActionHref: "/dashboard/accounting/setup",
          ownerId: null,
          dueAt: null,
        },
      ],
      findings: [
        {
          id: null,
          checklistItemId: null,
          domain: CloseFindingDomain.LEDGER,
          severity: CloseFindingSeverity.CRITICAL,
          status: CloseFindingStatus.OPEN,
          title: "No accounting period",
          detail:
            "Close readiness requires an organization-scoped accounting period.",
          sourceService: "services/accounting/periods.service.ts",
          sourceType: "AccountingPeriod",
          sourceId: null,
          ownerId: null,
          assignedById: null,
          assignedAt: null,
          dueAt: null,
          waiverRequestedById: null,
          waiverApprovedById: null,
          correlationId: null,
        },
      ],
      evidenceItems: [],
      controls: closeControls(),
      raw: {
        period: null,
        checklist: [],
        findings: [],
        evidenceItems: [],
      },
    }
  }

  const closeScope = createCloseControlScope(organizationId, period, now)
  const [
    preflightResult,
    ledger,
    paymentDashboard,
    dataTrust,
    inventoryValuation,
    payrollForecastSnapshot,
  ] = await Promise.all([
    getPreflightSafe(organizationId, period),
    reconcileLedger(organizationId, { periodId: period.id, recordedThrough: now }).catch((error) => ({ error })) as Promise<LedgerReconciliationResult | { error: unknown }>,
    getPaymentCloseEvidence(closeScope).catch((error) => ({
      error,
    })),
    getAccountantPortalData(
      { organizationId, periodId: period.id, startDate: period.startDate, endDate: period.endDate, limit: 12 },
      db,
      now,
    ).catch((error) => ({ error })),
    reconcileInventoryClass3({ organizationId, periodId: period.id, recordedThrough: now, currency: period.organization?.currency ?? "XAF" }).catch(
      (error) => ({ error }),
    ),
    getTenantOperatingSnapshot({
      organizationId,
      periodStart: period.startDate,
      periodEnd: period.endDate,
      now,
    }).catch((error) => ({ error })),
  ])

  const preflight = preflightResult.preflight
  const ledgerUnavailable = "error" in ledger
  const ledgerResult = ledgerUnavailable ? null : ledger
  const ledgerUnavailableReason = ledgerUnavailable
    ? messageFromError(
        ledger.error,
        "Ledger reconciliation evidence could not be loaded.",
      )
    : null
  const paymentUnavailable = "error" in paymentDashboard
  const paymentUnavailableReason = paymentUnavailable
    ? messageFromError(
        paymentDashboard.error,
        "Payment reconciliation dashboard data is unavailable.",
      )
    : null
  const dataTrustUnavailable = "error" in dataTrust
  const dataTrustUnavailableReason = dataTrustUnavailable
    ? messageFromError(
        dataTrust.error,
        "Accountant data-trust service is unavailable.",
      )
    : null
  const inventoryUnavailable = "error" in inventoryValuation
  const inventoryUnavailableReason = inventoryUnavailable
    ? messageFromError(
        inventoryValuation.error,
        "Inventory valuation assurance could not be loaded.",
      )
    : null
  const inventoryAnnex = buildInventoryValuationAnnex({
    organizationId,
    periodId: period.id,
    asOf: now.toISOString(),
    result: inventoryUnavailable ? undefined : inventoryValuation,
    unavailableReason: inventoryUnavailableReason ?? undefined,
  })
  const dataTrustLevel = dataTrustUnavailable
    ? "T0"
    : dataTrust.certificate.level
  const dataTrustBlockers = dataTrustUnavailable ? [] : dataTrust.blockers
  const dataTrustCritical = dataTrustBlockers.filter(
    (blocker) => blocker.severity === "critical",
  ).length
  const dataTrustHigh = dataTrustBlockers.filter(
    (blocker) => blocker.severity === "high",
  ).length
  const supplierPaymentProofs = dataTrustUnavailable ? [] : (dataTrust.supplierPaymentReconciliationProofs ?? [])
  const reviewedCashPaymentCount = supplierPaymentProofs.filter(proof => proof.status === "CASH_REVIEWED").length
  const accountCoverage = paymentUnavailable ? null : paymentDashboard.accountCoverage
  const blockedPaymentAccounts = accountCoverage?.blockedAccountCount ?? 0
  const blockedBankBalances = dataTrustUnavailable ? 0 : dataTrust.bankBalanceReconciliation?.blockedAccountCount ?? 0
  const paymentEvidenceCount = paymentUnavailable
    ? 0
    : Number(paymentDashboard.source.providerEvidenceAvailable) +
      Number(paymentDashboard.source.statementEvidenceAvailable) +
      paymentDashboard.summary.signedRunCount + reviewedCashPaymentCount + (accountCoverage?.accounts.filter(row => row.status === "NO_ACTIVITY_APPROVED").length ?? 0)
  const paymentOpenSuspense = paymentUnavailable
    ? 0
    : paymentDashboard.summary.openSuspenseCount
  const closeBlockingSuspense = Math.max(preflight?.openReconciliationSuspenseCount ?? 0, paymentOpenSuspense)
  const paymentCriticalExceptions = paymentUnavailable
    ? 0
    : paymentDashboard.summary.criticalExceptionCount
  const paymentUnsignedRuns = Math.max(preflight?.unsignedReconciliationRunCount ?? 0, paymentUnavailable ? 0 : paymentDashboard.summary.pendingRunCount)

  const checklist: Array<Omit<CloseAssuranceChecklistDto, "id">> = [
    {
      key: "period-state",
      domain: CloseFindingDomain.LEDGER,
      status:
        period.status === AccountingPeriodStatus.OPEN
          ? CloseChecklistStatus.PASSED
          : CloseChecklistStatus.WARNING,
      severity:
        period.status === AccountingPeriodStatus.OPEN
          ? CloseFindingSeverity.INFO
          : CloseFindingSeverity.MEDIUM,
      label: "Accounting period state",
      detail:
        period.status === AccountingPeriodStatus.OPEN
          ? `${period.name} is open and available for close readiness.`
          : `${period.name} is ${period.status}; the center can review evidence but close actions require an open period.`,
      sourceService: "services/accounting/periods.service.ts",
      evidenceCount: 1,
      blockerReason:
        period.status === AccountingPeriodStatus.OPEN
          ? null
          : "Period is not OPEN.",
      nextActionHref: "/dashboard/accounting/setup",
      ownerId: null,
      dueAt: null,
    },
    {
      key: "period-close-preflight",
      domain: CloseFindingDomain.LEDGER,
      status: preflightResult.error
        ? CloseChecklistStatus.UNAVAILABLE
        : preflightResult.failures.length > 0
          ? CloseChecklistStatus.FAILED
          : CloseChecklistStatus.PASSED,
      severity:
        preflightResult.failures.length > 0
          ? CloseFindingSeverity.CRITICAL
          : CloseFindingSeverity.INFO,
      label: "Period close preflight",
      detail:
        preflightResult.error ??
        (preflightResult.failures.length
          ? preflightResult.failures.join("; ")
          : "No period close preflight blockers were detected."),
      sourceService: "services/accounting/periods.service.ts",
      evidenceCount: preflight ? 1 : 0,
      blockerReason: preflightResult.failures[0] ?? null,
      nextActionHref: "/dashboard/accounting/control-center",
      ownerId: null,
      dueAt: null,
    },
    {
      key: "ledger-reconciliation",
      domain: CloseFindingDomain.LEDGER,
      status: ledgerUnavailable
        ? CloseChecklistStatus.UNAVAILABLE
        : ledgerResult!.isClean
          ? CloseChecklistStatus.PASSED
          : CloseChecklistStatus.FAILED,
      severity: ledgerUnavailable
        ? CloseFindingSeverity.CRITICAL
        : ledgerResult!.failures.some(
              (failure) => failure.severity === "critical",
            )
          ? CloseFindingSeverity.CRITICAL
          : CloseFindingSeverity.HIGH,
      label: "Ledger balance and traceability",
      detail: ledgerUnavailable
        ? (ledgerUnavailableReason ??
          "Ledger reconciliation evidence could not be loaded.")
        : ledgerResult!.isClean
          ? "Posted ledger entries balance and retain posting/source traceability."
          : ledgerResult!.failures.map((failure) => failure.message).join("; "),
      sourceService: "services/accounting/reconciliations.service.ts",
      evidenceCount: ledgerResult?.totalsByCurrency.length ?? 0,
      blockerReason: ledgerUnavailable
        ? (ledgerUnavailableReason ??
          "Ledger reconciliation evidence could not be loaded.")
        : (ledgerResult!.failures[0]?.message ?? null),
      nextActionHref: "/dashboard/accounting/reports/trial-balance",
      ownerId: null,
      dueAt: null,
    },
    {
      key: "balance-sheet-reconciliation",
      domain: CloseFindingDomain.LEDGER,
      status: dataTrustUnavailable ? CloseChecklistStatus.UNAVAILABLE
        : (dataTrust.balanceSheetReconciliation?.blockedAccountCount ?? 0) > 0 ? CloseChecklistStatus.FAILED : CloseChecklistStatus.PASSED,
      severity: CloseFindingSeverity.HIGH,
      label: "Balance-sheet account reconciliations",
      detail: dataTrustUnavailable ? "Balance-sheet evidence is unavailable."
        : `${dataTrust.balanceSheetReconciliation?.reconciledAccountCount ?? 0} of ${dataTrust.balanceSheetReconciliation?.requiredAccountCount ?? 0} account/currency schedules have current independent approval.`,
      sourceService: "services/accounting/balance-sheet-close.service.ts",
      evidenceCount: dataTrustUnavailable ? 0 : dataTrust.balanceSheetReconciliation?.reconciledAccountCount ?? 0,
      blockerReason: dataTrustUnavailable ? "Balance-sheet evidence could not be collected."
        : (dataTrust.balanceSheetReconciliation?.blockedAccountCount ?? 0) > 0 ? "Reconcile and independently approve each required account/currency schedule." : null,
      nextActionHref: "/dashboard/accounting/accountant-portal", ownerId: null, dueAt: null,
    },
    {
      key: "payment-reconciliation",
      domain: CloseFindingDomain.PAYMENT_RECONCILIATION,
      status: paymentUnavailable
        ? CloseChecklistStatus.UNAVAILABLE
        : blockedBankBalances > 0 || blockedPaymentAccounts > 0 || paymentUnsignedRuns > 0 || paymentCriticalExceptions > 0
          ? CloseChecklistStatus.FAILED
          : paymentDashboard.summary.readyForSignoffCount > 0 ||
              paymentEvidenceCount === 0
            ? CloseChecklistStatus.WARNING
            : CloseChecklistStatus.PASSED,
      severity:
        blockedBankBalances > 0 || blockedPaymentAccounts > 0 || paymentUnsignedRuns > 0 || paymentCriticalExceptions > 0
          ? CloseFindingSeverity.CRITICAL
          : CloseFindingSeverity.MEDIUM,
      label: "Payment reconciliation sign-off",
      detail: paymentUnavailable
        ? (paymentUnavailableReason ?? "Payment reconciliation dashboard data is unavailable.")
        : blockedBankBalances > 0
          ? `${blockedBankBalances} bank account(s) require current independently approved balance reconciliation.`
        : blockedPaymentAccounts > 0
          ? `${blockedPaymentAccounts} provider account(s) lack complete reconciliation coverage or approved no-activity evidence.`
        : paymentUnsignedRuns > 0
          ? `${paymentUnsignedRuns} reconciliation run${paymentUnsignedRuns === 1 ? "" : "s"} must be signed or voided.`
          : paymentCriticalExceptions > 0
            ? `${paymentCriticalExceptions} critical payment exception${paymentCriticalExceptions === 1 ? "" : "s"} remain open.`
            : paymentDashboard.summary.readyForSignoffCount > 0
              ? `${paymentDashboard.summary.readyForSignoffCount} run${paymentDashboard.summary.readyForSignoffCount === 1 ? "" : "s"} await sign-off.`
              : reviewedCashPaymentCount > 0
                ? `${reviewedCashPaymentCount} supplier cash receipt review(s) retained as internal evidence; provider settlement and recipient identity are not certified by these reviews.`
                : paymentEvidenceCount > 0
                  ? "Payment reconciliation evidence is available for close review."
                  : "No payment reconciliation evidence is available for close review.",
      sourceService:
        "services/reconciliation/payment-close-evidence.service.ts",
      evidenceCount: paymentEvidenceCount,
      blockerReason:
        blockedBankBalances > 0 || blockedPaymentAccounts > 0 || paymentUnsignedRuns > 0 || paymentCriticalExceptions > 0
          ? "Payment reconciliation is not fully signed off."
          : null,
      nextActionHref: "/dashboard/finance/reconciliation",
      ownerId: null,
      dueAt: null,
    },
    {
      key: "suspense-exceptions",
      domain: CloseFindingDomain.SUSPENSE,
      status: paymentUnavailable
        ? CloseChecklistStatus.UNAVAILABLE
        : closeBlockingSuspense >
            0
          ? CloseChecklistStatus.FAILED
          : CloseChecklistStatus.PASSED,
      severity:
        closeBlockingSuspense > 0
          ? CloseFindingSeverity.CRITICAL
          : CloseFindingSeverity.INFO,
      label: "Suspense and payment exceptions",
      detail: paymentUnavailable
        ? "Suspense workflow data is unavailable."
        : closeBlockingSuspense >
            0
          ? `${closeBlockingSuspense} open suspense item${closeBlockingSuspense === 1 ? "" : "s"} block close.`
          : "No open close-blocking suspense items were detected.",
      sourceService:
        "services/reconciliation/payment-suspense-workflow.service.ts",
      evidenceCount: paymentUnavailable
        ? 0
        : paymentDashboard.suspenseQueue.length,
      blockerReason:
        closeBlockingSuspense > 0
          ? "Suspense must be resolved or approved through the suspense workflow."
          : null,
      nextActionHref: "/dashboard/finance/reconciliation",
      ownerId: null,
      dueAt: null,
    },
    {
      key: "data-trust-provenance",
      domain: CloseFindingDomain.DATA_TRUST,
      status: dataTrustUnavailable
        ? CloseChecklistStatus.UNAVAILABLE
        : dataTrustCritical > 0
          ? CloseChecklistStatus.FAILED
          : dataTrustHigh > 0 || dataTrustLevel !== "T4"
            ? CloseChecklistStatus.WARNING
            : CloseChecklistStatus.PASSED,
      severity:
        dataTrustCritical > 0
          ? CloseFindingSeverity.CRITICAL
          : dataTrustHigh > 0
            ? CloseFindingSeverity.HIGH
            : CloseFindingSeverity.MEDIUM,
      label: "Data trust and provenance",
      detail: dataTrustUnavailable
        ? (dataTrustUnavailableReason ?? "Accountant data-trust service is unavailable.")
        : `Data-trust level ${dataTrustLevel}; ${dataTrustBlockers.length} blocker${dataTrustBlockers.length === 1 ? "" : "s"} detected.`,
      sourceService: "services/accounting/data-trust.service.ts",
      evidenceCount: dataTrustUnavailable
        ? 0
        : dataTrust.latestSourceLinks.length +
          dataTrust.latestAuditEvents.length +
          1,
      blockerReason: dataTrustBlockers[0]?.detail ?? null,
      nextActionHref: "/dashboard/accounting/accountant-portal",
      ownerId: null,
      dueAt: null,
    },
    {
      key: "inventory-valuation",
      domain: CloseFindingDomain.INVENTORY_VALUATION,
      status: inventoryUnavailable
        ? CloseChecklistStatus.UNAVAILABLE
        : inventoryValuation.status === "PASSED"
          ? CloseChecklistStatus.PASSED
          : CloseChecklistStatus.FAILED,
      severity: inventoryUnavailable
        ? CloseFindingSeverity.HIGH
        : inventoryValuation.failures.some(
              (failure) => failure.severity === "critical",
            )
          ? CloseFindingSeverity.CRITICAL
          : inventoryValuation.failures.length > 0
            ? CloseFindingSeverity.HIGH
            : CloseFindingSeverity.INFO,
      label: "Inventory valuation readiness",
      detail: inventoryUnavailable
        ? (inventoryUnavailableReason ??
          "Inventory valuation assurance could not be loaded.")
        : inventoryValuation.status === "PASSED"
          ? `Inventory subledger value ${inventoryValuation.inventoryValue} reconciles to class 3 ledger value ${inventoryValuation.ledgerClass3Value} ${inventoryValuation.currency}.`
          : inventoryValuation.failures
              .map((failure) => failure.message)
              .join("; "),
      sourceService: "services/inventory/inventory-valuation.service.ts",
      evidenceCount: inventoryUnavailable ? 0 : 1,
      blockerReason:
        inventoryAnnex.blockerStatus === "PASSED"
          ? null
          : (inventoryAnnex.failures[0]?.message ??
            "Inventory valuation assurance blocks close certification."),
      nextActionHref: "/dashboard/inventory",
      ownerId: null,
      dueAt: null,
    },
    payrollForecastChecklist(payrollForecastSnapshot),
    {
      key: "tax-payroll-ap-readiness",
      domain: CloseFindingDomain.TAX,
      status: dataTrustUnavailable
        ? CloseChecklistStatus.UNAVAILABLE
        : dataTrust.moduleEvidence.some(
              (module) =>
                module.status === "blocked" &&
                ["purchasing", "payroll", "compliance"].includes(module.module),
            )
          ? CloseChecklistStatus.FAILED
          : dataTrust.moduleEvidence.some(
                (module) =>
                  module.status === "needs_review" &&
                  ["purchasing", "payroll", "compliance"].includes(
                    module.module,
                  ),
              )
            ? CloseChecklistStatus.WARNING
            : CloseChecklistStatus.PASSED,
      severity: CloseFindingSeverity.HIGH,
      label: "AP, payroll, and compliance exposure",
      detail: dataTrustUnavailable
        ? (dataTrustUnavailableReason ?? "AP/payroll/tax readiness data is unavailable.")
        : dataTrust.moduleEvidence
            .filter((module) =>
              ["purchasing", "payroll", "compliance"].includes(module.module),
            )
            .map((module) => `${module.label}: ${module.status}`)
            .join("; "),
      sourceService: "services/accounting/data-trust.service.ts",
      evidenceCount: dataTrustUnavailable
        ? 0
        : dataTrust.moduleEvidence.filter((module) =>
            ["purchasing", "payroll", "compliance"].includes(module.module),
          ).length,
      blockerReason:
        dataTrustBlockers.find((blocker) =>
          ["purchasing", "payroll", "compliance"].some((gate) =>
            blocker.gate.includes(gate),
          ),
        )?.detail ?? null,
      nextActionHref: "/dashboard/accounting/accountant-portal",
      ownerId: null,
      dueAt: null,
    },
  ].map((item) => ({
    ...item,
    severity: severityFromStatus(item.status, item.severity),
  }))

  const findings = [
    ...buildPreflightFindings(preflight, preflightResult.failures),
    ...buildLedgerFindings(ledgerResult, ledgerUnavailableReason),
    ...(paymentUnavailable
      ? [
          unavailableDomainFinding({
            checklistKey: "payment-reconciliation",
            domain: CloseFindingDomain.PAYMENT_RECONCILIATION,
            title: "Payment reconciliation evidence unavailable",
            detail:
              paymentUnavailableReason ??
              "Payment reconciliation dashboard data is unavailable.",
            sourceService:
              "services/reconciliation/payment-reconciliation-dashboard.service.ts",
            sourceType: "PaymentReconciliationDashboard",
            periodId: period.id,
          }),
        ]
      : []),
    ...(dataTrustUnavailable
      ? [
          unavailableDomainFinding({
            checklistKey: "data-trust-provenance",
            domain: CloseFindingDomain.DATA_TRUST,
            title: "Data-trust evidence unavailable",
            detail:
              dataTrustUnavailableReason ??
              "Accountant data-trust service is unavailable.",
            sourceService: "services/accounting/data-trust.service.ts",
            sourceType: "AccountantPortalDataTrust",
            periodId: period.id,
          }),
        ]
      : []),
    ...buildInventoryValuationFindings(inventoryAnnex),
    ...payrollForecastFindings(payrollForecastSnapshot),
    ...(accountCoverage?.accounts.filter(account => account.status === "BLOCKED").map(account => ({
      checklistKey: "payment-reconciliation", domain: CloseFindingDomain.PAYMENT_RECONCILIATION,
      severity: CloseFindingSeverity.HIGH, status: CloseFindingStatus.OPEN,
      title: "Provider account close coverage is incomplete", detail: `${account.accountName} (${account.currencyCode}): ${account.reasons.join(", ")}.`,
      sourceService: "services/reconciliation/account-close-coverage.service.ts", sourceType: "ProviderAccountCloseCoverage",
      sourceId: account.providerAccountId, ownerId: null, assignedById: null, dueAt: null, correlationId: null,
    })) ?? []),
    ...(!dataTrustUnavailable ? (dataTrust.balanceSheetReconciliation?.accounts ?? [])
      .filter(account => account.status === "BLOCKED").map(account => ({
        checklistKey: "balance-sheet-reconciliation", domain: CloseFindingDomain.LEDGER,
        severity: CloseFindingSeverity.HIGH, status: CloseFindingStatus.OPEN,
        title: "Balance-sheet reconciliation is incomplete", detail: `${account.accountCode} ${account.accountName} (${account.currency}): ${account.reason}`,
        sourceService: "services/accounting/balance-sheet-close.service.ts", sourceType: "BalanceSheetReconciliation",
        sourceId: `${account.ledgerAccountId}:${account.currency}`, ownerId: null, assignedById: null, dueAt: null, correlationId: null,
      })) : []),
    ...(!dataTrustUnavailable ? (dataTrust.bankBalanceReconciliation?.accounts ?? [])
      .filter(account => account.status === "BLOCKED").map(account => ({
        checklistKey: "payment-reconciliation", domain: CloseFindingDomain.PAYMENT_RECONCILIATION,
        severity: CloseFindingSeverity.HIGH, status: CloseFindingStatus.OPEN,
        title: "Bank balance reconciliation is incomplete", detail: `${account.accountName} (${account.currency}): ${account.reason}`,
        sourceService: "services/reconciliation/bank-balance-close.service.ts", sourceType: "BankBalanceReconciliation",
        sourceId: account.providerAccountId, ownerId: null, assignedById: null, dueAt: null, correlationId: null,
      })) : []),
    ...(!dataTrustUnavailable
      ? dataTrustBlockers
          .filter(
            (blocker) =>
              (blocker.severity === "critical" || blocker.severity === "high") &&
              !(accountCoverage && blocker.id.startsWith("provider-account-coverage:")) &&
              !(dataTrust.bankBalanceReconciliation && blocker.gate === "payments.bank-balance") &&
              !(dataTrust.balanceSheetReconciliation && blocker.gate === "ledger.balance-sheet"),
          )
          .map((blocker) => ({
            checklistKey: blocker.gate.includes("payment")
              ? "payment-reconciliation"
              : "data-trust-provenance",
            domain: blocker.gate.includes("payment")
              ? CloseFindingDomain.PAYMENT_RECONCILIATION
              : blocker.gate.includes("payroll")
                ? CloseFindingDomain.PAYROLL
                : blocker.gate.includes("purchasing")
                  ? CloseFindingDomain.AP
                  : blocker.gate.includes("compliance")
                    ? CloseFindingDomain.TAX
                    : CloseFindingDomain.DATA_TRUST,
            severity:
              blocker.severity === "critical"
                ? CloseFindingSeverity.CRITICAL
                : CloseFindingSeverity.HIGH,
            status: CloseFindingStatus.OPEN,
            title: blocker.title,
            detail: `${blocker.scope === "ORGANIZATION" ? "Organization-wide control: " : blocker.scope === "PERIOD_AND_UNASSIGNED" ? "Period and unassigned controls: " : ""}${blocker.detail}`,
            sourceService: "services/accounting/data-trust.service.ts",
            sourceType: blocker.gate,
            sourceId: blocker.id,
            ownerId: null,
            assignedById: null,
            dueAt: null,
            correlationId: null,
          }))
      : []),
  ]

  const evidenceItems: Array<
    Omit<CloseEvidenceItemDto, "id" | "checklistItemId" | "findingId"> & {
      checklistKey?: string
    }
  > = [
    ...(!dataTrustUnavailable ? (dataTrust.balanceSheetReconciliation?.accounts ?? []).map(account => ({
      checklistKey: "balance-sheet-reconciliation", evidenceType: CloseEvidenceType.AUDIT_LOG,
      sourceTable: "balance_sheet_evidence", sourceType: "BalanceSheetReconciliation", sourceId: account.evidenceId ?? `${account.ledgerAccountId}:${account.currency}`,
      sourceLabel: `Balance sheet ${account.accountCode} ${account.accountName} (${account.currency}): ${account.status}`,
      sourceDate: account.approvedAt, sourceHash: account.evidenceHash, provenance: "OPERATIONAL" as const,
      available: account.status === "RECONCILED", unavailableReason: account.reason, correlationId: null,
    })) : []),
    ...(!dataTrustUnavailable && dataTrust.payableBalances ? [{
      checklistKey: "data-trust-provenance",
      evidenceType: CloseEvidenceType.AUDIT_LOG,
      sourceTable: "supplier_invoices", sourceType: "ClosePayableBalanceClassification",
      sourceId: period.id,
      sourceLabel: `${dataTrust.payableBalances.normalUnpaidCount} normal unpaid invoice(s); ${dataTrust.payableBalances.exceptionCount} AP control exception(s).`,
      sourceDate: now.toISOString(), sourceHash: dataTrust.payableBalances.evidenceHash,
      provenance: "OPERATIONAL" as const, available: true, unavailableReason: null, correlationId: null,
    }] : []),
    ...(!dataTrustUnavailable ? (dataTrust.bankBalanceReconciliation?.accounts ?? []).map(account => ({
      checklistKey: "payment-reconciliation", evidenceType: CloseEvidenceType.AUDIT_LOG,
      sourceTable: "bank_balance_evidence", sourceType: "BankBalanceReconciliation", sourceId: account.evidenceId ?? account.providerAccountId,
      sourceLabel: `Bank balance ${account.accountName} (${account.currency}): ${account.status}`,
      sourceDate: account.approvedAt, sourceHash: account.evidenceHash, provenance: "OPERATIONAL" as const,
      available: account.status === "RECONCILED", unavailableReason: account.reason, correlationId: null,
    })) : []),
    ...supplierPaymentProofs.map(proof => ({
      checklistKey: "payment-reconciliation",
      evidenceType: CloseEvidenceType.AUDIT_LOG,
      sourceTable: "business_events",
      sourceType: proof.kind === "CASH_VOUCHER" ? "SupplierCashReceiptReview" : "SupplierPaymentReconciliationReview",
      sourceId: proof.decisionId,
      sourceLabel: proof.kind === "CASH_VOUCHER" ? "Independently reviewed supplier cash receipt (internal attestation)" : "Supplier payment statement reconciliation completion",
      sourceDate: proof.recordedAt,
      sourceHash: proof.decisionHash,
      provenance: "OPERATIONAL",
      available: true,
      unavailableReason: null,
      correlationId: proof.paymentRequestId,
    })),
    ...(ledgerResult
      ? ledgerResult.totalsByCurrency.map((total) => ({
          checklistKey: "ledger-reconciliation",
          evidenceType: CloseEvidenceType.REPORT_EXPORT,
          sourceTable: "journal_entry_lines",
          sourceType: "TrialBalanceCurrency",
          sourceId: total.currency,
          sourceLabel: `Trial balance ${total.currency}: debit ${total.debit} / credit ${total.credit}`,
          sourceDate: now.toISOString(),
          sourceHash: null,
          provenance: "POSTED",
          available: true,
          unavailableReason: null,
          correlationId: null,
        }))
      : [
          {
            checklistKey: "ledger-reconciliation",
            evidenceType: CloseEvidenceType.REPORT_EXPORT,
            sourceTable: "journal_entry_lines",
            sourceType: "LedgerReconciliation",
            sourceId: period.id,
            sourceLabel: "Ledger reconciliation evidence unavailable",
            sourceDate: now.toISOString(),
            sourceHash: null,
            provenance: "UNAVAILABLE",
            available: false,
            unavailableReason:
              ledgerUnavailableReason ??
              "Ledger reconciliation evidence could not be loaded.",
            correlationId: null,
          },
        ]),
    ...(!paymentUnavailable
      ? paymentDashboard.recentRuns.map((run) => ({
          checklistKey: "payment-reconciliation",
          evidenceType: CloseEvidenceType.RECONCILIATION_CERTIFICATE,
          sourceTable: "reconciliation_runs",
          sourceType: "ReconciliationRun",
          sourceId: run.id,
          sourceLabel: `Reconciliation run ${run.businessDate.slice(0, 10)} - ${run.status}`,
          sourceDate: run.businessDate,
          sourceHash: run.certificateHash,
          provenance: run.signedAt ? "POSTED" : "OPERATIONAL",
          available: true,
          unavailableReason: null,
          correlationId: null,
        }))
      : [
          {
            checklistKey: "payment-reconciliation",
            evidenceType: CloseEvidenceType.RECONCILIATION_CERTIFICATE,
            sourceTable: "reconciliation_runs",
            sourceType: "PaymentReconciliationDashboard",
            sourceId: null,
            sourceLabel: "Payment reconciliation evidence unavailable",
            sourceDate: now.toISOString(),
            sourceHash: null,
            provenance: "UNAVAILABLE",
            available: false,
            unavailableReason:
              paymentUnavailableReason ?? "Payment reconciliation dashboard could not be loaded.",
            correlationId: null,
          },
        ]),
    ...(accountCoverage?.accounts.map(account => ({
      checklistKey: "payment-reconciliation", evidenceType: CloseEvidenceType.AUDIT_LOG,
      sourceTable: "provider_accounts", sourceType: "ProviderAccountCloseCoverage", sourceId: account.providerAccountId,
      sourceLabel: `${account.accountName} (${account.currencyCode}) - ${account.status}`, sourceDate: now.toISOString(),
      sourceHash: account.noActivityEvidence?.hash ?? null, provenance: "OPERATIONAL",
      available: account.status !== "BLOCKED", unavailableReason: account.reasons.length ? account.reasons.join(", ") : null,
      correlationId: null, metadata: account,
    })) ?? []),
    ...(!paymentUnavailable
      ? paymentDashboard.suspenseQueue.map((item) => ({
          checklistKey: "suspense-exceptions",
          evidenceType: CloseEvidenceType.SUSPENSE_ITEM,
          sourceTable: "suspense_items",
          sourceType: "SuspenseItem",
          sourceId: item.id,
          sourceLabel: `${item.type} ${item.amount} ${item.currencyCode} - ${item.status}`,
          sourceDate: item.slaDeadline ?? now.toISOString(),
          sourceHash: null,
          provenance: "OPERATIONAL",
          available: true,
          unavailableReason: null,
          correlationId: item.correlationId,
        }))
      : []),
    ...(!dataTrustUnavailable
      ? [
          {
            checklistKey: "data-trust-provenance",
            evidenceType: CloseEvidenceType.DATA_TRUST_CERTIFICATE,
            sourceTable: "ledger_audit_events",
            sourceType: "DataTrustCertificate",
            sourceId: dataTrust.certificate.surface,
            sourceLabel: `Data trust ${dataTrust.certificate.level} - ${dataTrust.certificate.verdict}`,
            sourceDate: dataTrust.certificate.generatedAt,
            sourceHash: dataTrust.source.scopeHash,
            provenance:
              dataTrust.certificate.level === "T0" ? "UNAVAILABLE" : "POSTED",
            available: dataTrust.certificate.level !== "T0",
            unavailableReason:
              dataTrust.certificate.level === "T0"
                ? "Critical data-trust blockers are open."
                : null,
            correlationId: null,
          },
          ...dataTrust.latestSourceLinks.map((link) => ({
            checklistKey: "data-trust-provenance",
            evidenceType: CloseEvidenceType.SOURCE_LINK,
            sourceTable: "accounting_source_links",
            sourceType: link.sourceType,
            sourceId: link.sourceId,
            sourceLabel: `${link.sourceType} ${link.sourceNumber ?? link.sourceId}`,
            sourceDate: link.createdAt,
            sourceHash: null,
            provenance: "POSTED",
            available: true,
            unavailableReason: null,
            correlationId: null,
            metadata: {
              sourceLinkId: link.id,
              sourceNumber: link.sourceNumber,
              journalEntryNumber: link.journalEntryNumber,
              postingBatchId: link.postingBatchId,
              postingStatus: link.postingStatus,
            } as Prisma.JsonValue,
          })),
          ...dataTrust.latestAuditEvents.map((event) => ({
            checklistKey: "data-trust-provenance",
            evidenceType: CloseEvidenceType.AUDIT_LOG,
            sourceTable:
              event.source === "ledger" ? "ledger_audit_events" : "audit_logs",
            sourceType: event.resourceType,
            sourceId: event.resourceId,
            sourceLabel: `${event.action} - ${event.status}`,
            sourceDate: event.createdAt,
            sourceHash: null,
            provenance: "POSTED",
            available: true,
            unavailableReason: null,
            correlationId: null,
          })),
        ]
      : [
          {
            checklistKey: "data-trust-provenance",
            evidenceType: CloseEvidenceType.DATA_TRUST_CERTIFICATE,
            sourceTable: "ledger_audit_events",
            sourceType: "AccountantPortalDataTrust",
            sourceId: period.id,
            sourceLabel: "Data-trust evidence unavailable",
            sourceDate: now.toISOString(),
            sourceHash: null,
            provenance: "UNAVAILABLE",
            available: false,
            unavailableReason:
              dataTrustUnavailableReason ??
              "Accountant data-trust service is unavailable.",
            correlationId: null,
          },
        ]),
    {
      checklistKey: "inventory-valuation",
      evidenceType: CloseEvidenceType.REPORT_EXPORT,
      sourceTable: "inventory_transactions",
      sourceType: "InventoryValuationAnnex",
      sourceId: period.id,
      sourceLabel: inventoryUnavailable
        ? "Inventory valuation annex unavailable"
        : `Inventory valuation annex ${inventoryValuation.status}: inventory ${inventoryValuation.inventoryValue} / class 3 ${inventoryValuation.ledgerClass3Value} ${inventoryValuation.currency}`,
      sourceDate: now.toISOString(),
      sourceHash: inventoryAnnex.sourceHash,
      provenance: inventoryUnavailable ? "UNAVAILABLE" : "POSTED",
      available: !inventoryUnavailable,
      unavailableReason: inventoryUnavailableReason,
      correlationId: null,
      metadata: inventoryAnnex as unknown as Prisma.JsonValue,
    },
    payrollForecastEvidence(payrollForecastSnapshot, now),
  ]

  const checklistWithEvidence = checklist.map((item) => ({
    ...item,
    evidenceCount:
      evidenceItems.filter(
        (evidence) => evidence.checklistKey === item.key && evidence.available,
      ).length || item.evidenceCount,
  }))
  const criticalBlockerCount = findings.filter(
    (finding) => finding.severity === CloseFindingSeverity.CRITICAL,
  ).length
  const highBlockerCount = findings.filter(
    (finding) => finding.severity === CloseFindingSeverity.HIGH,
  ).length
  const status = closeRunStatusFromFindings(findings)
  const readinessScore = scoreFromChecklist(checklistWithEvidence)
  const evidenceCoveragePct = coverageFromChecklist(checklistWithEvidence)

  return {
    source: {
      mode: "CLOSE_ASSURANCE_CENTER",
      asOf: now.toISOString(),
      organizationScoped: true,
      persisted: false,
      trustLevel: dataTrustLevel,
      provenance:
        ledgerUnavailable ||
        paymentUnavailable ||
        dataTrustUnavailable ||
        inventoryUnavailable ||
        payrollForecastUnavailable(payrollForecastSnapshot) ||
        payrollForecastBlocked(payrollForecastSnapshot)
          ? "MIXED"
          : "POSTED",
      sourceTables: [...CLOSE_SOURCE_TABLES],
    },
    period: periodSummary(period),
    periods,
    run: {
      id: null,
      status,
      readinessScore,
      criticalBlockerCount,
      highBlockerCount,
      evidenceCoveragePct,
      correlationId: null,
      runById: null,
      startedAt: now.toISOString(),
      completedAt: now.toISOString(),
      createdAt: null,
    },
    summary: summaryFrom(checklistWithEvidence, findings, evidenceItems, 0),
    provenance: [
      {
        label: "Ledger and period close",
        provenance:
          ledgerUnavailable || preflightResult.error ? "UNAVAILABLE" : "POSTED",
        asOf: now.toISOString(),
        periodStatus: period.status,
        sourceTables: [
          "accounting_periods",
          "journal_entries",
          "journal_entry_lines",
          "ledger_posting_batches",
        ],
        reason:
          ledgerUnavailable || preflightResult.error
            ? (ledgerUnavailableReason ?? preflightResult.error ?? undefined)
            : undefined,
      },
      {
        label: "Payment reconciliation",
        provenance: paymentUnavailable ? "UNAVAILABLE" : "OPERATIONAL",
        asOf: now.toISOString(),
        periodStatus: period.status,
        sourceTables: [
          "reconciliation_runs",
          "suspense_items",
          "payment_exceptions",
          "provider_events",
          "statement_files",
          "statement_lines",
        ],
        reason: paymentUnavailable
          ? (paymentUnavailableReason ?? "Payment reconciliation dashboard failed to load.")
          : `Period evidence through ${closeScope.recordedThrough}; unassigned organization-wide controls: ${paymentDashboard.organizationControls?.unassignedSuspense ?? 0} suspense, ${paymentDashboard.organizationControls?.unassignedExceptions ?? 0} exceptions.`,
      },
      {
        label: "Data trust",
        provenance: dataTrustUnavailable ? "UNAVAILABLE" : "POSTED",
        asOf: now.toISOString(),
        periodStatus: period.status,
        sourceTables: dataTrustUnavailable
          ? ["ledger_audit_events", "audit_logs"]
          : dataTrust.source.sourceTables,
        reason: dataTrustUnavailable
          ? (dataTrustUnavailableReason ?? "Accountant data-trust service failed to load.")
          : undefined,
      },
      {
        label: "Inventory valuation",
        provenance: inventoryUnavailable ? "UNAVAILABLE" : "POSTED",
        asOf: now.toISOString(),
        periodStatus: period.status,
        sourceTables: [
          "inventory_levels",
          "inventory_transactions",
          "stock_adjustments",
          "stock_count_sessions",
          "journal_entry_lines",
          "business_events",
        ],
        reason:
          inventoryAnnex.blockerStatus === "PASSED"
            ? undefined
            : inventoryAnnex.failures[0]?.message,
      },
      payrollForecastProvenance(payrollForecastSnapshot, period.status, now),
    ],
    checklist: checklistWithEvidence.map((item) => ({ id: null, ...item })),
    findings: findings.map((finding) => ({
      id: null,
      checklistItemId: null,
      assignedAt: null,
      waiverRequestedById: null,
      waiverApprovedById: null,
      ...finding,
    })),
    evidenceItems: evidenceItems.map((item) => ({
      id: null,
      checklistItemId: null,
      findingId: null,
      ...item,
    })),
    controls: closeControls(),
    raw: {
      period,
      payableBalances: dataTrustUnavailable ? undefined : dataTrust.payableBalances,
      bankBalanceReconciliation: dataTrustUnavailable ? undefined : dataTrust.bankBalanceReconciliation,
      balanceSheetReconciliation: dataTrustUnavailable ? undefined : dataTrust.balanceSheetReconciliation,
      checklist: checklistWithEvidence,
      findings,
      evidenceItems,
      collectionSucceeded: {
        "period-close-preflight": !preflightResult.error,
        "ledger-reconciliation": !ledgerUnavailable,
        "payment-reconciliation": !paymentUnavailable,
        "suspense-exceptions": !paymentUnavailable,
        "data-trust-provenance": !dataTrustUnavailable,
        "tax-payroll-ap-readiness": !dataTrustUnavailable,
        "inventory-valuation": !inventoryUnavailable,
        [PAYROLL_FORECAST_CHECKLIST_KEY]: !payrollForecastUnavailable(payrollForecastSnapshot),
      },
    },
  }
}

function summaryFrom(
  checklist: Array<{ status: CloseChecklistStatus }>,
  findings: Array<{ status: CloseFindingStatus }>,
  evidenceItems: Array<{ available: boolean }>,
  commentCount: number,
) {
  return {
    checklistCount: checklist.length,
    passedCount: checklist.filter(
      (item) => item.status === CloseChecklistStatus.PASSED,
    ).length,
    failedCount: checklist.filter(
      (item) => item.status === CloseChecklistStatus.FAILED,
    ).length,
    warningCount: checklist.filter(
      (item) => item.status === CloseChecklistStatus.WARNING,
    ).length,
    unavailableCount: checklist.filter(
      (item) => item.status === CloseChecklistStatus.UNAVAILABLE,
    ).length,
    findingCount: findings.length,
    openFindingCount: findings.filter((finding) =>
      openFindingStatuses.includes(
        finding.status as (typeof openFindingStatuses)[number],
      ),
    ).length,
    evidenceCount: evidenceItems.filter((item) => item.available).length,
    commentCount,
  }
}

function closeControls(
  params: {
    persisted?: boolean
    status?: CloseRunStatus
    criticalBlockerCount?: number
    highBlockerCount?: number
    checklist?: Array<{
      status: CloseChecklistStatus
      severity: CloseFindingSeverity
    }>
    findings?: Array<{
      status: CloseFindingStatus
      severity: CloseFindingSeverity
    }>
  } = {},
): CloseAssuranceDashboardData["controls"] {
  const persisted = params.persisted ?? false
  const criticalBlockers = params.criticalBlockerCount ?? 0
  const highBlockers = params.highBlockerCount ?? 0
  const openHighRiskFindings = (params.findings ?? []).filter(
    (finding) =>
      openFindingStatuses.includes(
        finding.status as (typeof openFindingStatuses)[number],
      ) &&
      (finding.severity === CloseFindingSeverity.CRITICAL ||
        finding.severity === CloseFindingSeverity.HIGH),
  ).length
  const unavailableHighRiskChecklist = (params.checklist ?? []).filter(
    (item) =>
      (item.status === CloseChecklistStatus.FAILED ||
        item.status === CloseChecklistStatus.UNAVAILABLE) &&
      (item.severity === CloseFindingSeverity.CRITICAL ||
        item.severity === CloseFindingSeverity.HIGH),
  ).length
  const certificationAvailable =
    persisted &&
    params.status === CloseRunStatus.READY &&
    criticalBlockers === 0 &&
    highBlockers === 0 &&
    openHighRiskFindings === 0 &&
    unavailableHighRiskChecklist === 0

  const certificationDisabledReason = certificationAvailable
    ? null
    : !persisted
      ? "Run and persist close readiness before certification."
      : params.status !== CloseRunStatus.READY
        ? "Close run is not READY."
        : criticalBlockers > 0 || highBlockers > 0 || openHighRiskFindings > 0
          ? "Open high or critical findings block certification."
          : unavailableHighRiskChecklist > 0
            ? "High-risk failed or unavailable checklist evidence blocks certification."
            : "Certification gates are not satisfied."

  return {
    assignmentRequiresPermission: "accounting.close.finding.assign",
    waiverApprovalRequiresFreshAuth: true,
    certificationAvailable,
    certificationDisabledReason,
    packExportAvailable: persisted,
    packExportDisabledReason: persisted
      ? "Draft close pack export is available; certified export still enforces readiness gates."
      : "Run and persist close readiness before exporting a close pack.",
  }
}

export async function runCloseAssurance(
  organizationId: string,
  input: CloseAssurancePeriodInput,
  control: CloseControlContext = {},
): Promise<CloseAssuranceDashboardData> {
  const now = control.now ? new Date(control.now) : new Date()
  const correlationId = input.correlationId ?? randomUUID()
  const period = await resolveTargetPeriod(organizationId, input.periodId, db, now)
  if (!period) {
    throw new CloseAssuranceError(
      "CloseBlocked",
      "An accounting period is required before close assurance can run.",
    )
  }

  // Publish the in-flight assessment before any evidence collectors run, so a
  // concurrent source event has a persisted target to invalidate.
  const started = await db.$transaction(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "assessment")
    await lockCloseAssessmentOrderInTx(tx, organizationId, period.id)
    const sourceRevision = await lockCloseSourceRevisionInTx(tx, organizationId)
    const currentPeriod = await tx.accountingPeriod.findFirst({ where: { id: period.id, organizationId }, select: { id: true } })
    if (!currentPeriod) throw new NotFoundError("Accounting period not found")
    const order = await readCloseAssessmentOrderInTx(tx, organizationId, period.id)
    const createdAt = await readCloseAssessmentPublicationTimeInTx(tx)
    if (order.latest && createdAt.getTime() <= order.latest.createdAt.getTime()) {
      throw new ConflictError("The database clock has not advanced beyond the latest assessment. Wait briefly and retry; contact support if this persists.")
    }
    await authority.revalidate(createdAt)
    const run = await tx.closeRun.create({
      data: {
        organizationId, periodId: period.id, status: CloseRunStatus.RUNNING,
        asOf: now, startedAt: now, createdAt, runById: control.actorId ?? null, correlationId,
        metadata: jsonObject({ sourceRevision }),
      },
    })
    await authority.revalidate()
    return { ...run, sourceRevision }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  try {
  const draft = await buildAssessment(organizationId, period.id, now)
  if (!draft.raw.period) throw new CloseAssuranceError("CloseBlocked", "The accounting period is no longer available.")

  const persisted = await db.$transaction(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "assessment")
    if (!await guardCloseAssessmentPublicationInTx(tx, { organizationId, periodId: period.id, runId: started.id, sourceRevision: started.sourceRevision })) {
      await authority.revalidate()
      return { id: started.id, periodId: period.id }
    }
    await authority.revalidate()
    const completedData = {
        organizationId,
        periodId: draft.raw.period!.id,
        status: draft.run.status,
        readinessScore: draft.run.readinessScore,
        criticalBlockerCount: draft.run.criticalBlockerCount,
        highBlockerCount: draft.run.highBlockerCount,
        evidenceCoveragePct:
          draft.run.evidenceCoveragePct === null
            ? null
            : new Prisma.Decimal(draft.run.evidenceCoveragePct),
        asOf: now,
        startedAt: now,
        completedAt: new Date(),
        runById: control.actorId ?? null,
        correlationId,
        summary: jsonObject(draft.summary),
        provenance: jsonObject({ items: draft.provenance }),
        metadata: jsonObject({
          sourceRevision: started.sourceRevision,
          payableBalances: draft.raw.payableBalances ?? null,
          bankBalanceReconciliation: draft.raw.bankBalanceReconciliation ?? null,
          balanceSheetReconciliation: draft.raw.balanceSheetReconciliation ?? null,
          closeScope: createCloseControlScope(organizationId, draft.raw.period!, now),
          sourceTables: draft.source.sourceTables,
          trustLevel: draft.source.trustLevel,
          controlPermissions: control.actorPermissions ?? [],
          inventoryValuationAnnex:
            draft.raw.evidenceItems.find(
              (item) => item.sourceType === "InventoryValuationAnnex",
            )?.metadata ?? null,
          payrollFinanceForecastProof:
            draft.raw.evidenceItems.find(
              (item) => item.sourceType === "PayrollFinanceForecastProof",
            )?.metadata ?? null,
          statutoryCertification: statutoryCertificationBlockerMetadata(),
        }),
      }
    const finalized = await tx.closeRun.updateMany({
      where: { id: started.id, organizationId, periodId: period.id, status: CloseRunStatus.RUNNING },
      data: completedData,
    })
    // Never overwrite an event's BLOCKED/stale decision with the collector's
    // older snapshot. The dashboard below reads the retained current run.
    if (finalized.count !== 1) {
      await authority.revalidate()
      return { id: started.id, periodId: period.id }
    }
    const closeRun = { ...started, ...completedData }

    const checklistByKey = new Map<string, CloseChecklistItem>()
    for (const item of draft.raw.checklist) {
      const created = await tx.closeChecklistItem.create({
        data: {
          organizationId,
          periodId: closeRun.periodId,
          closeRunId: closeRun.id,
          key: item.key,
          domain: item.domain,
          status: item.status,
          severity: item.severity,
          label: item.label,
          detail: item.detail,
          sourceService: item.sourceService,
          evidenceCount: item.evidenceCount,
          blockerReason: item.blockerReason,
          nextActionHref: item.nextActionHref,
          ownerId: item.ownerId,
          dueAt: item.dueAt ? new Date(item.dueAt) : null,
        },
      })
      checklistByKey.set(item.key, created)
    }

    const findings: CloseAssuranceFinding[] = []
    for (const finding of draft.raw.findings) {
      const checklistItem = checklistByKey.get(finding.checklistKey) ?? null
      findings.push(
        await tx.closeAssuranceFinding.create({
          data: {
            organizationId,
            periodId: closeRun.periodId,
            closeRunId: closeRun.id,
            checklistItemId: checklistItem?.id ?? null,
            domain: finding.domain,
            severity: finding.severity,
            status: finding.status,
            title: finding.title,
            detail: finding.detail,
            sourceService: finding.sourceService,
            sourceType: finding.sourceType,
            sourceId: finding.sourceId,
            ownerId: finding.ownerId,
            assignedById: finding.assignedById,
            dueAt: finding.dueAt ? new Date(finding.dueAt) : null,
            correlationId: finding.correlationId ?? correlationId,
          },
        }),
      )
    }

    const findingsByChecklist = new Map<string, CloseAssuranceFinding>()
    for (const finding of findings) {
      const checklist = draft.raw.findings.find(
        (item) =>
          item.sourceType === finding.sourceType &&
          item.title === finding.title,
      )
      if (checklist) findingsByChecklist.set(checklist.checklistKey, finding)
    }

    const persistedEvidence: CloseEvidenceItem[] = []
    for (const evidence of draft.raw.evidenceItems) {
      const checklistItem = evidence.checklistKey
        ? checklistByKey.get(evidence.checklistKey)
        : null
      const linkedFinding = evidence.checklistKey
        ? findingsByChecklist.get(evidence.checklistKey)
        : null
      persistedEvidence.push(await tx.closeEvidenceItem.create({
        data: {
          organizationId,
          periodId: closeRun.periodId,
          closeRunId: closeRun.id,
          checklistItemId: checklistItem?.id ?? null,
          findingId: linkedFinding?.id ?? null,
          evidenceType: evidence.evidenceType,
          sourceTable: evidence.sourceTable,
          sourceType: evidence.sourceType,
          sourceId: evidence.sourceId,
          sourceLabel: evidence.sourceLabel,
          sourceDate: evidence.sourceDate
            ? new Date(evidence.sourceDate)
            : null,
          sourceHash: evidence.sourceHash,
          provenance: evidence.provenance,
          available: evidence.available,
          unavailableReason: evidence.unavailableReason,
          correlationId: evidence.correlationId ?? correlationId,
          metadata:
            evidence.metadata === undefined || evidence.metadata === null
              ? undefined
              : (evidence.metadata as Prisma.InputJsonValue),
        },
      }))
    }

    // Preserve the exact collector observation without adding a synthetic
    // evidence row or changing source coverage. Failed queries never get a receipt.
    for (const checklist of checklistByKey.values()) {
      const rows = persistedEvidence.filter(row => row.checklistItemId === checklist.id)
      if (draft.raw.collectionSucceeded?.[checklist.key] !== true || !isCloseEvidenceCollectionEligible(checklist, rows)) continue
      await tx.closeChecklistItem.update({
        where: { id: checklist.id },
        data: { metadata: { collectionReceipt: buildCloseEvidenceCollectionReceipt(checklist, rows, true) } },
      })
    }

    await tx.ledgerAuditEvent.create({
      data: {
        organizationId,
        actorId: control.actorId ?? null,
        action: "CLOSE_ASSURANCE_RUN_COMPLETED",
        resourceType: "CloseRun",
        resourceId: closeRun.id,
        message: `Close assurance run completed with ${closeRun.status}`,
        metadata: jsonObject({
          periodId: closeRun.periodId,
          readinessScore: closeRun.readinessScore,
          criticalBlockerCount: closeRun.criticalBlockerCount,
          highBlockerCount: closeRun.highBlockerCount,
          correlationId,
        }),
      },
    })

    const runSeverity = closeRun.criticalBlockerCount > 0
      ? "CRITICAL"
      : closeRun.highBlockerCount > 0
        ? "HIGH"
        : "INFO"
    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId: control.actorId,
      eventType: "close.assurance.run.completed",
      idempotencyKey: `close-assurance-run:${closeRun.id}:completed`,
      sourceType: "CloseRun",
      sourceId: closeRun.id,
      closeRunId: closeRun.id,
      periodId: closeRun.periodId,
      message: `Close assurance run completed with ${closeRun.status}`,
      severity: runSeverity,
      correlationId,
      payload: {
        status: closeRun.status,
        readinessScore: closeRun.readinessScore,
        criticalBlockerCount: closeRun.criticalBlockerCount,
        highBlockerCount: closeRun.highBlockerCount,
      },
    })

    if (closeRun.status === CloseRunStatus.BLOCKED) {
      await recordCloseWorkflowEventInTx(tx, {
        organizationId,
        actorId: control.actorId,
        eventType: "close.assurance.blocked",
        idempotencyKey: `close-assurance-run:${closeRun.id}:blocked`,
        sourceType: "CloseRun",
        sourceId: closeRun.id,
        closeRunId: closeRun.id,
        periodId: closeRun.periodId,
        message: "Close assurance is blocked by open high or critical findings.",
        severity: runSeverity,
        correlationId,
        payload: {
          status: closeRun.status,
          criticalBlockerCount: closeRun.criticalBlockerCount,
          highBlockerCount: closeRun.highBlockerCount,
        },
      })
    }

    for (const finding of findings) {
      if (finding.severity !== CloseFindingSeverity.CRITICAL) continue
      await recordCloseWorkflowEventInTx(tx, {
        organizationId,
        actorId: control.actorId,
        eventType: "close.assurance.critical_finding.created",
        idempotencyKey: `close-assurance-finding:${finding.id}:critical-created`,
        sourceType: "CloseAssuranceFinding",
        sourceId: finding.id,
        closeRunId: closeRun.id,
        periodId: closeRun.periodId,
        findingId: finding.id,
        ownerId: finding.ownerId,
        dueAt: finding.dueAt,
        message: finding.title,
        severity: "CRITICAL",
        correlationId: finding.correlationId ?? correlationId,
        payload: {
          domain: finding.domain,
          sourceService: finding.sourceService,
          sourceType: finding.sourceType,
          sourceId: finding.sourceId,
        },
      })
    }

    await authority.revalidate()
    return closeRun
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })

  return getCloseAssuranceDashboard(
    organizationId,
    persisted.periodId,
    persisted.id,
  )
  } catch (error) {
    // A failed collector or persistence attempt cannot leave a successful run.
    // Preserve any prior source invalidation rather than replacing its reason.
    await db.closeRun.updateMany({
      where: { id: started.id, organizationId, periodId: period.id, runById: control.actorId ?? null, correlationId, status: CloseRunStatus.RUNNING },
      data: { status: CloseRunStatus.BLOCKED, completedAt: new Date(), metadata: jsonObject({ assessmentFailure: "ASSESSMENT_FAILED", correlationId }) },
    })
    throw error
  }
}

async function latestCloseRun(
  organizationId: string,
  periodId: string,
  closeRunId?: string | null,
  client: DbClient = db,
) {
  return client.closeRun.findFirst({
    where: {
      organizationId,
      periodId,
      ...(closeRunId ? { id: closeRunId } : {}),
    },
    include: {
      checklistItems: { where: { organizationId }, orderBy: [{ domain: "asc" }, { key: "asc" }] },
      findings: { where: { organizationId }, orderBy: [{ severity: "desc" }, { createdAt: "asc" }] },
      evidenceItems: {
        where: { organizationId },
        orderBy: [{ evidenceType: "asc" }, { createdAt: "desc" }],
      },
      packExports: { where: { organizationId, isCertified: true }, select: { metadata: true } },
      comments: { orderBy: { createdAt: "desc" }, take: 50 },
      reviews: { orderBy: { createdAt: "desc" }, take: 10 },
    },
    // Keep adverse/in-flight assessments current. The ID only stabilizes display
    // for equal creation times; it does not prove which tied assessment is newer.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  })
}

export async function getCloseAssuranceDashboard(
  organizationId: string,
  periodId?: string | null,
  closeRunId?: string | null,
): Promise<CloseAssuranceDashboardData> {
  const now = new Date()
  const { period, run, periods, assessmentOrder } = await db.$transaction(async (tx) => {
    const period = await resolveTargetPeriod(organizationId, periodId, tx, now)
    const run = period ? await latestCloseRun(organizationId, period.id, closeRunId, tx) : null
    const periods = run ? await listRecentPeriods(organizationId, tx, now) : null
    const assessmentOrder = period && run ? await readCloseAssessmentOrderInTx(tx, organizationId, period.id) : null
    return { period, run, periods, assessmentOrder }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })

  if (!period) {
    const draft = await buildAssessment(organizationId, null, now)
    return { ...draft, currentProof: null, comments: [], reviews: [] }
  }

  if (!run) {
    const draft = await buildAssessment(organizationId, period.id, now)
    return { ...draft, currentProof: null, comments: [], reviews: [] }
  }

  const checklist = run.checklistItems.map(mapChecklistItem)
  const findings = run.findings.map(mapFinding)
  const evidenceItems = run.evidenceItems.map(mapEvidenceItem)
  const currentProof = applyCloseAssessmentSelection(deriveCloseCurrentProof(run, now), deriveCloseAssessmentSelection(assessmentOrder!, run))
  const controls = closeControls({
    persisted: true, status: run.status, criticalBlockerCount: run.criticalBlockerCount,
    highBlockerCount: run.highBlockerCount, checklist, findings,
  })

  return {
    currentProof,
    source: {
      mode: "CLOSE_ASSURANCE_CENTER",
      asOf: run.asOf.toISOString(),
      organizationScoped: true,
      persisted: true,
      trustLevel: metadataString(run.metadata, "trustLevel") ?? "T0",
      provenance: run.provenance ? "MIXED" : "UNAVAILABLE",
      sourceTables: [...CLOSE_SOURCE_TABLES],
    },
    period: periodSummary(period),
    periods: periods!,
    run: {
      id: run.id,
      status: run.status,
      readinessScore: run.readinessScore,
      criticalBlockerCount: run.criticalBlockerCount,
      highBlockerCount: run.highBlockerCount,
      evidenceCoveragePct: decimalNumber(run.evidenceCoveragePct),
      correlationId: run.correlationId,
      runById: run.runById,
      startedAt: iso(run.startedAt),
      completedAt: iso(run.completedAt),
      createdAt: run.createdAt.toISOString(),
    },
    summary: summaryFrom(
      checklist,
      findings,
      evidenceItems,
      run.comments.length,
    ),
    provenance: provenanceFromRun(run, period),
    checklist,
    findings,
    evidenceItems,
    comments: run.comments.map((comment) => ({
      id: comment.id,
      findingId: comment.findingId,
      evidenceItemId: comment.evidenceItemId,
      reviewId: comment.reviewId,
      authorId: comment.authorId,
      body: comment.body,
      visibility: comment.visibility,
      createdAt: comment.createdAt.toISOString(),
    })),
    reviews: run.reviews.map((review) => ({
      id: review.id,
      status: review.status,
      reviewerId: review.reviewerId,
      openedById: review.openedById,
      reviewedAt: iso(review.reviewedAt),
      decisionNotes: review.decisionNotes,
      createdAt: review.createdAt.toISOString(),
    })),
    controls: currentProof.grade === "blocked" ? {
      ...controls, certificationAvailable: false, certificationDisabledReason: "Current close evidence requires review.",
    } : controls,
  }
}

function metadataString(value: Prisma.JsonValue | null, key: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = (value as Record<string, unknown>)[key]
  return typeof raw === "string" ? raw : null
}

function provenanceFromRun(
  run: CloseRun,
  period: NonNullable<Awaited<ReturnType<typeof resolveTargetPeriod>>>,
) {
  const raw = run.provenance
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const items = (raw as Record<string, unknown>).items
    if (Array.isArray(items)) {
      return items.filter(
        (item): item is CloseAssuranceDashboardData["provenance"][number] => {
          return Boolean(item && typeof item === "object" && "label" in item)
        },
      )
    }
  }

  return [
    {
      label: "Close run snapshot",
      provenance: "POSTED" as const,
      asOf: run.asOf.toISOString(),
      periodStatus: period.status,
      sourceTables: [...CLOSE_SOURCE_TABLES],
    },
  ]
}

function mapChecklistItem(
  item: CloseChecklistItem,
): CloseAssuranceChecklistDto {
  return {
    id: item.id,
    key: item.key,
    domain: item.domain,
    status: item.status,
    severity: item.severity,
    label: item.label,
    detail: item.detail,
    sourceService: item.sourceService,
    evidenceCount: item.evidenceCount,
    blockerReason: item.blockerReason,
    nextActionHref: item.nextActionHref,
    ownerId: item.ownerId,
    dueAt: iso(item.dueAt),
  }
}

function mapFinding(item: CloseAssuranceFinding): CloseAssuranceFindingDto {
  return {
    id: item.id,
    checklistItemId: item.checklistItemId,
    domain: item.domain,
    severity: item.severity,
    status: item.status,
    title: item.title,
    detail: item.detail,
    sourceService: item.sourceService,
    sourceType: item.sourceType,
    sourceId: item.sourceId,
    ownerId: item.ownerId,
    assignedById: item.assignedById,
    assignedAt: iso(item.assignedAt),
    dueAt: iso(item.dueAt),
    waiverRequestedById: item.waiverRequestedById,
    waiverApprovedById: item.waiverApprovedById,
    correlationId: item.correlationId,
  }
}

function mapEvidenceItem(item: CloseEvidenceItem): CloseEvidenceItemDto {
  return {
    id: item.id,
    checklistItemId: item.checklistItemId,
    findingId: item.findingId,
    evidenceType: item.evidenceType,
    sourceTable: item.sourceTable,
    sourceType: item.sourceType,
    sourceId: item.sourceId,
    sourceLabel: item.sourceLabel,
    sourceDate: iso(item.sourceDate),
    sourceHash: item.sourceHash,
    provenance: item.provenance,
    available: item.available,
    unavailableReason: item.unavailableReason,
    correlationId: item.correlationId,
    metadata: item.metadata,
  }
}

export async function getCloseEvidenceGraph(
  organizationId: string,
  input: CloseEvidenceGraphInput,
): Promise<CloseEvidenceGraphDto> {
  const dashboard = await getCloseAssuranceDashboard(
    organizationId,
    input.periodId,
    input.closeRunId,
  )
  const evidence = input.findingId
    ? dashboard.evidenceItems.filter(
        (item) => item.findingId === input.findingId,
      )
    : dashboard.evidenceItems
  const rootId = dashboard.run.id ?? `period:${dashboard.period?.id ?? "none"}`

  const nodes: CloseEvidenceGraphDto["nodes"] = [
    {
      id: rootId,
      type: "close-run",
      label: dashboard.run.id
        ? `Close run ${dashboard.run.id}`
        : "Live close readiness preview",
      status: dashboard.run.status,
      provenance: dashboard.source.provenance,
      available: Boolean(dashboard.period),
    },
    ...dashboard.checklist.map((item) => ({
      id: `checklist:${item.key}`,
      type: "checklist",
      label: item.label,
      status: item.status,
      provenance:
        item.status === CloseChecklistStatus.UNAVAILABLE
          ? "UNAVAILABLE"
          : "POSTED",
      available: item.status !== CloseChecklistStatus.UNAVAILABLE,
    })),
    ...evidence.map((item, index) => ({
      id: item.id ?? `evidence:${index}:${item.evidenceType}`,
      type: item.evidenceType,
      label: item.sourceLabel,
      status: item.available ? "available" : "unavailable",
      provenance: item.provenance,
      available: item.available,
    })),
  ]

  const edges: CloseEvidenceGraphDto["edges"] = [
    ...dashboard.checklist.map((item) => ({
      from: rootId,
      to: `checklist:${item.key}`,
      label: "assesses",
    })),
    ...evidence.flatMap((item, index) => {
      const checklist = dashboard.checklist.find(
        (entry) => entry.id && entry.id === item.checklistItemId,
      )
      return [
        {
          from: checklist ? `checklist:${checklist.key}` : rootId,
          to: item.id ?? `evidence:${index}:${item.evidenceType}`,
          label: item.available ? "supported by" : "missing evidence",
        },
      ]
    }),
  ]

  const graphNodeIds = new Set(nodes.map((node) => node.id))
  function addGraphNode(node: CloseEvidenceGraphDto["nodes"][number]) {
    if (graphNodeIds.has(node.id)) return
    graphNodeIds.add(node.id)
    nodes.push(node)
  }

  evidence.forEach((item, index) => {
    if (item.sourceTable !== "accounting_source_links") return
    const evidenceNodeId = item.id ?? `evidence:${index}:${item.evidenceType}`
    const sourceNodeId = item.sourceType && item.sourceId
      ? `source:${item.sourceType}:${item.sourceId}`
      : null
    const sourceNumber = metadataString(item.metadata ?? null, "sourceNumber")
    const postingBatchId = metadataString(item.metadata ?? null, "postingBatchId")
    const journalEntryNumber = metadataString(item.metadata ?? null, "journalEntryNumber")

    if (sourceNodeId) {
      addGraphNode({
        id: sourceNodeId,
        type: item.sourceType ?? "source",
        label: sourceNumber ?? item.sourceLabel,
        provenance: item.provenance,
        available: item.available,
      })
      edges.push({
        from: sourceNodeId,
        to: evidenceNodeId,
        label: "captured by source link",
      })
    }

    if (postingBatchId) {
      const postingBatchNodeId = `posting-batch:${postingBatchId}`
      addGraphNode({
        id: postingBatchNodeId,
        type: "ledger-posting-batch",
        label: `Posting batch ${postingBatchId}`,
        provenance: "POSTED",
        available: true,
      })
      edges.push({
        from: evidenceNodeId,
        to: postingBatchNodeId,
        label: "posts through",
      })

      if (journalEntryNumber) {
        const journalNodeId = `journal-entry:${journalEntryNumber}`
        addGraphNode({
          id: journalNodeId,
          type: "journal-entry",
          label: `Journal entry ${journalEntryNumber}`,
          provenance: "POSTED",
          available: true,
        })
        edges.push({
          from: postingBatchNodeId,
          to: journalNodeId,
          label: "produces",
        })
      }
    } else if (journalEntryNumber) {
      const journalNodeId = `journal-entry:${journalEntryNumber}`
      addGraphNode({
        id: journalNodeId,
        type: "journal-entry",
        label: `Journal entry ${journalEntryNumber}`,
        provenance: "POSTED",
        available: true,
      })
      edges.push({
        from: evidenceNodeId,
        to: journalNodeId,
        label: "links to",
      })
    }
  })

  return {
    source: {
      mode: "CLOSE_ASSURANCE_EVIDENCE_GRAPH",
      asOf: new Date().toISOString(),
      organizationScoped: true,
      closeRunId: dashboard.run.id,
      periodId: dashboard.period?.id ?? null,
    },
    nodes,
    edges,
  }
}

type CloseMutationScope = { organizationId: string; closeRunId: string; periodId: string }

function assertCloseMutationScope(
  row: CloseMutationScope,
  scope: CloseMutationScope,
) {
  if (row.organizationId !== scope.organizationId || row.closeRunId !== scope.closeRunId || row.periodId !== scope.periodId) {
    throw new BusinessRuleError("Close records must belong to the same organization, run and period.")
  }
}

async function validateCloseRunForMutation(
  tx: Prisma.TransactionClient | typeof db,
  organizationId: string,
  run: Pick<CloseRun, "id" | "organizationId" | "periodId"> | null,
  expectedPeriodId?: string,
) {
  if (!run || run.organizationId !== organizationId) throw new NotFoundError("Close run not found")
  if (expectedPeriodId !== undefined && run.periodId !== expectedPeriodId) {
    throw new BusinessRuleError("Close records must belong to the same organization, run and period.")
  }
  const period = await tx.accountingPeriod.findFirst({
    where: { id: run.periodId, organizationId },
    select: { id: true, organizationId: true },
  })
  if (!period || period.id !== run.periodId || period.organizationId !== organizationId) {
    throw new BusinessRuleError("The close run must reference an accounting period in its organization.")
  }
}

async function loadCloseRunForMutation(
  tx: Prisma.TransactionClient | typeof db,
  organizationId: string,
  closeRunId: string,
) {
  const run = await tx.closeRun.findFirst({ where: { id: closeRunId, organizationId } })
  await validateCloseRunForMutation(tx, organizationId, run)
  if (!run || run.id !== closeRunId) throw new NotFoundError("Close run not found")
  return run
}

async function loadFindingForMutation(
  organizationId: string,
  findingId: string,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const finding = await tx.closeAssuranceFinding.findFirst({
    where: { id: findingId, organizationId },
    include: { closeRun: true, checklistItem: true },
  })
  if (!finding || finding.id !== findingId || finding.organizationId !== organizationId) throw new NotFoundError("Close finding not found")
  if (!finding.closeRun || finding.closeRun.id !== finding.closeRunId) throw new NotFoundError("Close run not found")
  await validateCloseRunForMutation(tx, organizationId, finding.closeRun, finding.periodId)
  if (finding.checklistItemId) {
    if (!finding.checklistItem || finding.checklistItem.id !== finding.checklistItemId) throw new NotFoundError("Close checklist item not found")
    assertCloseMutationScope(finding.checklistItem, finding)
  }
  return finding
}

async function auditCloseWorkflow(
  tx: Prisma.TransactionClient,
  params: {
    organizationId: string
    actorId?: string | null
    action: string
    resourceType: string
    resourceId: string
    message: string
    metadata?: Prisma.InputJsonValue
  },
) {
  await tx.ledgerAuditEvent.create({
    data: {
      organizationId: params.organizationId,
      actorId: params.actorId,
      action: params.action,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      message: params.message,
      metadata: params.metadata,
    },
  })
}

export async function assignCloseFinding(
  organizationId: string,
  input: AssignCloseFindingInput,
  control: CloseControlContext = {},
) {
  const assignedToId = input.assignedToId ?? control.actorId
  if (!assignedToId)
    throw new BusinessRuleError("A finding assignee is required.")
  const correlationId = input.correlationId ?? randomUUID()

  return runMissingCloseEvidenceTransaction(async (tx) => {
    if (!control.session?.id || !control.session.token) {
      throw new ApplicationError("AUTH_REQUIRED", "A current authenticated session is required for this close operation.", 401)
    }
    if (!control.actorId) throw new ForbiddenError()
    // Resolve only a home-organization hint before taking sorted organization
    // locks. The exact recipient account is checked again under those locks.
    const assigneeOrganizations = await prelockCloseFindingAssigneeOrganizationsInTx(tx, { organizationId, assigneeId: assignedToId })
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "assign")
    const finding = await loadFindingForMutation(
      organizationId,
      input.findingId,
      tx,
    )
    if (
      finding.status === CloseFindingStatus.RESOLVED ||
      finding.status === CloseFindingStatus.WAIVED_WITH_APPROVAL
    ) {
      throw new BusinessRuleError(
        "Resolved or waived findings cannot be reassigned.",
      )
    }

    // A retained request owns its response assignment. Generic reassignment
    // would strand its recipient or reset a submitted response out of review.
    // The Serializable read/update also excludes a concurrently created request.
    const request = await tx.accountantComment.findFirst({
      where: { organizationId, findingId: finding.id, visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY },
      select: { id: true },
    })
    if (request) {
      throw new ConflictError("This finding has an evidence request. Continue the existing request in the evidence workbench; ordinary assignment cannot change its response owner.")
    }

    const assignee = await lockCloseFindingAssigneeInTx(tx, assigneeOrganizations)
    await authority.revalidate()
    await assignee.revalidate()
    const updated = await tx.closeAssuranceFinding.update({
      where: { id: finding.id },
      data: {
        ownerId: assignedToId,
        assignedById: control.actorId ?? null,
        assignedAt: new Date(),
        status: CloseFindingStatus.ASSIGNED,
        correlationId,
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId: control.actorId,
      action: "CLOSE_FINDING_ASSIGNED",
      resourceType: "CloseAssuranceFinding",
      resourceId: finding.id,
      message: `Close finding ${finding.id} assigned`,
      metadata: jsonObject({ assignedToId, correlationId }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId: control.actorId,
      eventType: "close.assurance.finding.assigned",
      idempotencyKey: `close-assurance-finding:${finding.id}:assigned:${assignedToId}:${correlationId}`,
      sourceType: "CloseAssuranceFinding",
      sourceId: finding.id,
      closeRunId: finding.closeRunId,
      periodId: finding.periodId,
      findingId: finding.id,
      ownerId: assignedToId,
      dueAt: updated.dueAt,
      message: `Close finding ${finding.id} assigned`,
      severity: notificationSeverity(updated.severity),
      correlationId,
      payload: {
        assignedToId,
        status: updated.status,
        domain: updated.domain,
      },
    })

    if (isDueSoon(updated.dueAt)) {
      await recordCloseWorkflowEventInTx(tx, {
        organizationId,
        actorId: control.actorId,
        eventType: "close.assurance.finding.due_soon",
        idempotencyKey: `close-assurance-finding:${finding.id}:due-soon:${correlationId}`,
        sourceType: "CloseAssuranceFinding",
        sourceId: finding.id,
        closeRunId: finding.closeRunId,
        periodId: finding.periodId,
        findingId: finding.id,
        ownerId: assignedToId,
        dueAt: updated.dueAt,
        message: `Close finding ${finding.id} is due soon`,
        severity: notificationSeverity(updated.severity),
        correlationId,
        payload: {
          assignedToId,
          status: updated.status,
          domain: updated.domain,
        },
      })
    }

    await assignee.revalidate()
    await authority.revalidate()
    return mapFinding(updated)
  })
}

export async function commentOnCloseFinding(
  organizationId: string,
  input: CommentOnCloseFindingInput,
  control: CloseControlContext = {},
): Promise<CloseAssuranceCommentDto> {
  const correlationId = input.correlationId ?? randomUUID()

  return db.$transaction(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "comment")
    const findingId = input.findingId ?? null
    const evidenceItemId = input.evidenceItemId ?? null
    const reviewId = input.reviewId ?? null
    const finding = findingId ? await loadFindingForMutation(organizationId, findingId, tx) : null
    if (finding) assertFindingCanReceiveComment(finding.status)
    const evidence = evidenceItemId ? await tx.closeEvidenceItem.findFirst({
      where: { id: evidenceItemId, organizationId }, include: { checklistItem: true },
    }) : null
    if (evidenceItemId && (!evidence || evidence.id !== evidenceItemId || evidence.organizationId !== organizationId)) throw new NotFoundError("Close evidence item not found")
    const review = reviewId ? await tx.accountantReview.findFirst({ where: { id: reviewId, organizationId } }) : null
    if (reviewId && (!review || review.id !== reviewId || review.organizationId !== organizationId)) throw new NotFoundError("Accountant review not found")
    const closeRunId = input.closeRunId ?? finding?.closeRunId ?? evidence?.closeRunId ?? review?.closeRunId
    if (!closeRunId) {
      throw new BusinessRuleError(
        "A close run, finding, evidence item, or review is required for comments.",
      )
    }
    const run = await loadCloseRunForMutation(tx, organizationId, closeRunId)
    const periodId = run.periodId
    const scope = { organizationId, closeRunId, periodId }
    for (const target of [finding, evidence, review]) if (target) assertCloseMutationScope(target, scope)
    if (evidence?.checklistItemId) {
      if (!evidence.checklistItem || evidence.checklistItem.id !== evidence.checklistItemId) throw new NotFoundError("Close checklist item not found")
      assertCloseMutationScope(evidence.checklistItem, scope)
    }
    if (evidence?.findingId) {
      const evidenceFinding = await loadFindingForMutation(organizationId, evidence.findingId, tx)
      assertCloseMutationScope(evidenceFinding, scope)
    }

    await authority.revalidate()
    const comment = await tx.accountantComment.create({
      data: {
        organizationId,
        periodId,
        closeRunId,
        findingId,
        evidenceItemId,
        reviewId,
        authorId: control.actorId ?? null,
        body: input.body,
        correlationId,
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId: control.actorId,
      action: "CLOSE_ACCOUNTANT_COMMENT_ADDED",
      resourceType: findingId ? "CloseAssuranceFinding" : "CloseRun",
      resourceId: findingId ?? closeRunId,
      message: "Close assurance comment added",
      metadata: jsonObject({ commentId: comment.id, correlationId }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId: control.actorId,
      eventType: "close.assurance.accountant_comment.added",
      idempotencyKey: `close-assurance-comment:${comment.id}:added`,
      sourceType: findingId ? "CloseAssuranceFinding" : "CloseRun",
      sourceId: findingId ?? closeRunId,
      closeRunId,
      periodId,
      findingId,
      message: "Close assurance comment added",
      severity: "INFO",
      correlationId,
      payload: {
        commentId: comment.id,
        evidenceItemId,
        reviewId,
      },
    })

    await authority.revalidate()
    return {
      id: comment.id,
      findingId: comment.findingId,
      evidenceItemId: comment.evidenceItemId,
      reviewId: comment.reviewId,
      authorId: comment.authorId,
      body: comment.body,
      visibility: comment.visibility,
      createdAt: comment.createdAt.toISOString(),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

type MissingCloseEvidenceCommentRecord = {
  id: string
  organizationId: string
  periodId: string
  closeRunId: string
  findingId: string | null
  authorId: string | null
  body: string
  visibility: string
  correlationId: string | null
  metadata: Prisma.JsonValue | null
  createdAt: Date
}

export function mapMissingCloseEvidenceRequest(
  comment: MissingCloseEvidenceCommentRecord,
): MissingCloseEvidenceRequestDto {
  const requestType = metadataString(comment.metadata, "requestType")
  const requestedById = metadataString(comment.metadata, "requestedById")
  const requestedFromId = metadataString(comment.metadata, "requestedFromId")
  const dueAt = metadataString(comment.metadata, "dueAt")
  const metadataCorrelationId = metadataString(
    comment.metadata,
    "correlationId",
  )
  const dueAtTime = dueAt ? new Date(dueAt).getTime() : Number.NaN

  if (
    comment.visibility !== MISSING_CLOSE_EVIDENCE_VISIBILITY ||
    requestType !== MISSING_CLOSE_EVIDENCE_REQUEST_TYPE ||
    !comment.findingId ||
    !comment.authorId ||
    !comment.correlationId ||
    requestedById !== comment.authorId ||
    !requestedFromId ||
    metadataCorrelationId !== comment.correlationId ||
    !Number.isFinite(dueAtTime)
  ) {
    throw new BusinessRuleError(
      "Stored missing-proof request evidence is incomplete.",
    )
  }

  return {
    id: comment.id,
    organizationId: comment.organizationId,
    periodId: comment.periodId,
    closeRunId: comment.closeRunId,
    findingId: comment.findingId,
    requestedById,
    requestedFromId,
    requestText: comment.body,
    dueAt: new Date(dueAtTime).toISOString(),
    status: "OPEN",
    correlationId: comment.correlationId,
    createdAt: comment.createdAt.toISOString(),
  }
}

function assertMatchingMissingCloseEvidenceReplay(
  existing: MissingCloseEvidenceCommentRecord,
  input: RequestMissingCloseEvidenceInput,
  actorId: string,
  dueAt: Date,
): MissingCloseEvidenceRequestDto {
  const request = mapMissingCloseEvidenceRequest(existing)
  if (
    request.requestedById !== actorId ||
    request.requestedFromId !== input.requestedFromId ||
    request.requestText !== input.requestText ||
    request.dueAt !== dueAt.toISOString()
  ) {
    throw new ConflictError(
      "Correlation ID already belongs to a different missing-proof request.",
    )
  }
  return request
}

export function mapMissingCloseEvidenceResponse(
  comment: MissingCloseEvidenceCommentRecord,
): MissingCloseEvidenceResponseDto {
  const responseType = metadataString(comment.metadata, "responseType")
  const requestId = metadataString(comment.metadata, "requestId")
  const requestCorrelationId = metadataString(
    comment.metadata,
    "requestCorrelationId",
  )
  const requestedById = metadataString(comment.metadata, "requestedById")
  const requestedFromId = metadataString(comment.metadata, "requestedFromId")
  const respondedById = metadataString(comment.metadata, "respondedById")
  const metadataCorrelationId = metadataString(
    comment.metadata,
    "correlationId",
  )

  if (
    comment.visibility !== MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY ||
    responseType !== MISSING_CLOSE_EVIDENCE_RESPONSE_TYPE ||
    !comment.findingId ||
    !comment.authorId ||
    !comment.correlationId ||
    !requestId ||
    !requestCorrelationId ||
    !requestedById ||
    !requestedFromId ||
    respondedById !== comment.authorId ||
    respondedById !== requestedFromId ||
    metadataCorrelationId !== comment.correlationId
  ) {
    throw new BusinessRuleError(
      "Stored missing-proof response evidence is incomplete.",
    )
  }

  return {
    id: comment.id,
    requestId,
    organizationId: comment.organizationId,
    periodId: comment.periodId,
    closeRunId: comment.closeRunId,
    findingId: comment.findingId,
    requestedById,
    requestedFromId,
    respondedById,
    responseText: comment.body,
    requestCorrelationId,
    status: "SUBMITTED",
    correlationId: comment.correlationId,
    createdAt: comment.createdAt.toISOString(),
  }
}

function assertMatchingMissingCloseEvidenceResponseReplay(
  existing: MissingCloseEvidenceCommentRecord,
  input: RespondToMissingCloseEvidenceInput,
  request: MissingCloseEvidenceRequestDto,
  actorId: string,
): MissingCloseEvidenceResponseDto {
  const response = mapMissingCloseEvidenceResponse(existing)
  if (
    response.requestId !== request.id ||
    response.organizationId !== request.organizationId ||
    response.periodId !== request.periodId ||
    response.closeRunId !== request.closeRunId ||
    response.findingId !== request.findingId ||
    response.requestedById !== request.requestedById ||
    response.requestedFromId !== request.requestedFromId ||
    response.respondedById !== actorId ||
    response.responseText !== input.responseText ||
    response.requestCorrelationId !== request.correlationId
  ) {
    throw new ConflictError(
      "Correlation ID already belongs to a different missing-proof response.",
    )
  }
  return response
}

export function mapMissingCloseEvidenceResponseAcceptance(
  comment: MissingCloseEvidenceCommentRecord,
): MissingCloseEvidenceResponseAcceptanceDto {
  const acceptanceType = metadataString(comment.metadata, "acceptanceType")
  const requestId = metadataString(comment.metadata, "requestId")
  const responseId = metadataString(comment.metadata, "responseId")
  const requestCorrelationId = metadataString(
    comment.metadata,
    "requestCorrelationId",
  )
  const responseCorrelationId = metadataString(
    comment.metadata,
    "responseCorrelationId",
  )
  const findingId = metadataString(comment.metadata, "findingId")
  const periodId = metadataString(comment.metadata, "periodId")
  const closeRunId = metadataString(comment.metadata, "closeRunId")
  const respondedById = metadataString(comment.metadata, "respondedById")
  const acceptedById = metadataString(comment.metadata, "acceptedById")
  const decision = metadataString(comment.metadata, "decision")
  const findingStatus = metadataString(comment.metadata, "findingStatus")
  const resolvedAt = metadataString(comment.metadata, "resolvedAt")
  const metadataCorrelationId = metadataString(
    comment.metadata,
    "correlationId",
  )
  const resolvedAtTime = resolvedAt ? new Date(resolvedAt).getTime() : Number.NaN
  const storedBinding = comment.metadata && typeof comment.metadata === "object" && !Array.isArray(comment.metadata)
    ? comment.metadata.replacementBinding : undefined
  const replacementBinding = parseCloseEvidenceReplacementBinding(storedBinding)
  if (storedBinding !== undefined && !replacementBinding) {
    throw new BusinessRuleError("Stored missing-proof replacement evidence is incomplete.")
  }

  if (
    comment.visibility !==
      MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_VISIBILITY ||
    acceptanceType !== MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_TYPE ||
    !comment.findingId ||
    !comment.authorId ||
    !comment.correlationId ||
    !requestId ||
    !responseId ||
    !requestCorrelationId ||
    !responseCorrelationId ||
    findingId !== comment.findingId ||
    periodId !== comment.periodId ||
    closeRunId !== comment.closeRunId ||
    !respondedById ||
    acceptedById !== comment.authorId ||
    acceptedById === respondedById ||
    decision !==
      ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.decision ||
    findingStatus !==
      ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.findingStatus ||
    !Number.isFinite(resolvedAtTime) ||
    metadataCorrelationId !== comment.correlationId ||
    comment.body.trim().length < 10
  ) {
    throw new BusinessRuleError(
      "Stored missing-proof response acceptance evidence is incomplete.",
    )
  }

  return {
    kind: ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.kind,
    version: ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.version,
    id: comment.id,
    organizationId: comment.organizationId,
    periodId: comment.periodId,
    closeRunId: comment.closeRunId,
    findingId: comment.findingId,
    requestId,
    responseId,
    respondedById,
    acceptedById,
    decision: ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.decision,
    findingStatus:
      ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.findingStatus,
    resolutionNotes: comment.body,
    replacement: replacementBinding ? closeEvidenceReplacementSelection(replacementBinding) : null,
    resolvedAt: new Date(resolvedAtTime).toISOString(),
    correlationId: comment.correlationId,
    createdAt: comment.createdAt.toISOString(),
    controls: {
      serviceClockOwned: true,
      freshAuthRequired: true,
      delegatedReviewRequired: true,
      segregationOfDutiesRequired: true,
      compareAndSetResolution: true,
      rawMetadataExposed: false,
      closeCertificationAuthorized: false,
    },
  }
}

function assertMatchingMissingCloseEvidenceAcceptanceReplay(
  existing: MissingCloseEvidenceCommentRecord,
  input: AcceptMissingCloseEvidenceResponseInput,
  organizationId: string,
  actorId: string,
): MissingCloseEvidenceResponseAcceptanceDto {
  const acceptance = mapMissingCloseEvidenceResponseAcceptance(existing)
  if (
    acceptance.organizationId !== organizationId ||
    acceptance.requestId !== input.requestId.trim() ||
    acceptance.responseId !== input.responseId.trim() ||
    acceptance.acceptedById !== actorId ||
    acceptance.resolutionNotes !== input.resolutionNotes.trim() ||
    acceptance.replacement?.checklistItemId !== input.replacement?.checklistItemId ||
    acceptance.replacement?.bindingHash !== input.replacement?.bindingHash
  ) {
    throw new ConflictError(
      "Correlation ID already belongs to a different missing-proof response acceptance.",
    )
  }
  return acceptance
}

export async function runMissingCloseEvidenceTransaction<T>(
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  isolationLevel: Prisma.TransactionIsolationLevel = Prisma.TransactionIsolationLevel.Serializable,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.$transaction(operation, {
        isolationLevel,
      })
    } catch (error) {
      if (error instanceof ApplicationError) throw error
      const prismaError = getPrismaKnownRequest(error)
      const retryable = prismaError?.code === "P2034" || prismaError?.code === "P2002" ||
        (prismaError?.code === "P2010" && ["40001", "40P01"].includes(String(prismaError.meta?.code)))
      if (attempt === 2 || !retryable) {
        throw new ApplicationError(
          "INTERNAL_ERROR",
          "Missing-proof workflow transaction failed.",
          500,
          false,
        )
      }
    }
  }

  throw new BusinessRuleError("Missing-proof workflow transaction failed.")
}

export async function requestMissingCloseEvidence(
  homeOrganizationId: string,
  input: RequestMissingCloseEvidenceInput,
  control: CloseControlContext = {},
): Promise<MissingCloseEvidenceRequestDto> {
  const actorId = control.actorId?.trim()
  if (!actorId) {
    throw new BusinessRuleError(
      "An authenticated accountant is required to request missing evidence.",
    )
  }

  const now = new Date()
  const dueAt = new Date(input.dueAt.getTime())
  if (!Number.isFinite(dueAt.getTime())) {
    throw new BusinessRuleError(
      "Missing-proof request due date must be in the future.",
    )
  }
  const correlationId = input.correlationId ?? randomUUID()

  return runMissingCloseEvidenceTransaction(async (tx) => {
    const authority = await lockCloseEvidenceWorkAuthorityInTx(tx, {
      homeOrganizationId, organizationId: input.clientOrganizationId || homeOrganizationId,
      actorId, session: control.session, operation: "request",
    })
    const access = await resolveAccountantClientAccess({
      homeOrganizationId,
      clientOrganizationId: input.clientOrganizationId,
      accountantUserId: actorId,
      capability: "REVIEW",
      permission: "accounting.close.evidence.request",
      now,
      client: tx,
    })
    const organizationId = access.organizationId

    const existing = await tx.accountantComment.findFirst({
      where: {
        organizationId,
        findingId: input.findingId,
        correlationId,
        visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY,
      },
    })
    if (existing) {
      await authority.revalidate()
      return assertMatchingMissingCloseEvidenceReplay(
        existing,
        input,
        actorId,
        dueAt,
      )
    }

    // A committed request remains replayable after its due date. Only new
    // requests must still have a future deadline when this attempt executes.
    if (dueAt.getTime() <= Date.now()) {
      throw new BusinessRuleError(
        "Missing-proof request due date must be in the future.",
      )
    }

    const finding = await tx.closeAssuranceFinding.findFirst({
      where: { id: input.findingId, organizationId },
      include: {
        checklistItem: {
          select: { status: true, evidenceCount: true },
        },
        evidenceItems: {
          where: { available: false },
          select: { id: true },
          take: 1,
        },
      },
    })
    if (!finding) throw new NotFoundError("Close finding not found")
    if (
      finding.status === CloseFindingStatus.RESOLVED ||
      finding.status === CloseFindingStatus.WAIVED_WITH_APPROVAL
    ) {
      throw new BusinessRuleError(
        "Resolved or waived findings cannot receive missing-proof requests.",
      )
    }

    // Review evidence admits one retained request per finding. A new correlation
    // key is not a replacement workflow. Keep exact replays above this guard.
    // This predicate and the finding update share the Serializable transaction:
    // concurrent creators retry against the winner's committed request.
    const priorRequest = await tx.accountantComment.findFirst({
      where: { organizationId, findingId: finding.id, visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY },
      select: { id: true },
    })
    if (priorRequest) {
      throw new ConflictError("This finding already has an evidence request. Refresh the workbench and continue the existing request; a new request cannot replace it.")
    }

    const hasMissingEvidence =
      finding.evidenceItems.length > 0 ||
      finding.checklistItem?.status === CloseChecklistStatus.UNAVAILABLE ||
      finding.checklistItem?.evidenceCount === 0
    if (!hasMissingEvidence) {
      throw new BusinessRuleError(
        "This finding has no verified missing-evidence condition.",
      )
    }

    const recipient = await tx.user.findFirst({
      where: {
        id: input.requestedFromId,
        organizationId,
        isActive: true,
      },
      select: { id: true },
    })
    if (!recipient) {
      throw new BusinessRuleError(
        "Missing-proof recipient must be an active user of the client organization.",
      )
    }
    const recipientAuthority = await lockCloseEvidenceRecipientInTx(tx, { organizationId, recipientId: recipient.id })

    await tx.closeAssuranceFinding.update({
      where: { id: finding.id },
      data: {
        ownerId: recipient.id,
        assignedById: actorId,
        assignedAt: now,
        dueAt,
        status: CloseFindingStatus.ASSIGNED,
        correlationId,
      },
    })

    const comment = await tx.accountantComment.create({
      data: {
        organizationId,
        periodId: finding.periodId,
        closeRunId: finding.closeRunId,
        findingId: finding.id,
        authorId: actorId,
        body: input.requestText,
        visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY,
        correlationId,
        metadata: jsonObject({
          requestType: MISSING_CLOSE_EVIDENCE_REQUEST_TYPE,
          requestedById: actorId,
          requestedFromId: recipient.id,
          dueAt: dueAt.toISOString(),
          correlationId,
        }),
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId,
      action: "CLOSE_MISSING_EVIDENCE_REQUESTED",
      resourceType: "AccountantComment",
      resourceId: comment.id,
      message: "Close missing-evidence request created",
      metadata: jsonObject({
        findingId: finding.id,
        requestedFromId: recipient.id,
        dueAt: dueAt.toISOString(),
        correlationId,
      }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId,
      eventType: "close.assurance.missing_evidence.requested",
      idempotencyKey:
        `close-assurance-finding:${finding.id}:missing-evidence-requested:${correlationId}`,
      sourceType: "CloseAssuranceFinding",
      sourceId: finding.id,
      closeRunId: finding.closeRunId,
      periodId: finding.periodId,
      findingId: finding.id,
      ownerId: recipient.id,
      dueAt,
      message: "Close missing-evidence request created",
      severity: notificationSeverity(finding.severity),
      correlationId,
      payload: {
        requestId: comment.id,
        requestType: MISSING_CLOSE_EVIDENCE_REQUEST_TYPE,
        requestedById: actorId,
        requestedFromId: recipient.id,
        status: "OPEN",
      },
    })

    await authority.revalidate()
    recipientAuthority.revalidate()
    return mapMissingCloseEvidenceRequest(comment)
  })
}

export async function replaceMissingCloseEvidenceRecipient(
  organizationId: string,
  inputValue: unknown,
  control: CloseControlContext = {},
) {
  const input = replaceMissingCloseEvidenceRecipientInputSchema.parse(inputValue)
  const actorId = control.actorId?.trim()
  if (!actorId) throw new ForbiddenError()
  return runMissingCloseEvidenceTransaction(async tx => {
    const authority = await lockCloseEvidenceWorkAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId, session: control.session,
      operation: "request", requireFindingAssignment: true,
    })
    const storedRequest = await tx.accountantComment.findFirst({ where: {
      id: input.requestId, organizationId, visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY,
    } })
    if (!storedRequest) throw new NotFoundError("Missing-proof request not found")
    const original = mapMissingCloseEvidenceRequest(storedRequest)
    const replay = await tx.ledgerAuditEvent.findFirst({ where: {
      organizationId, action: CLOSE_RECIPIENT_REPLACED, resourceType: "AccountantComment", resourceId: original.id,
      metadata: { path: ["correlationId"], equals: input.correlationId },
    } })
    if (replay) {
      const metadata = replay.metadata && typeof replay.metadata === "object" && !Array.isArray(replay.metadata) ? replay.metadata : {}
      if (replay.actorId !== actorId || metadata.previousRevision !== input.expectedRevision || metadata.toId !== input.requestedFromId || metadata.reason !== input.reason ||
        metadata.requestId !== original.id || metadata.findingId !== original.findingId || metadata.periodId !== original.periodId || metadata.closeRunId !== original.closeRunId || metadata.version !== 1) {
        throw new ConflictError("This retry reference belongs to a different response-owner change.")
      }
      await authority.revalidate()
      return { requestId: original.id, revision: replay.id, recipientId: input.requestedFromId, recordedAt: replay.createdAt.toISOString() }
    }
    const assignment = await readCloseEvidenceRecipient(tx, storedRequest)
    if (assignment.revision !== input.expectedRevision || assignment.recipientId === input.requestedFromId) throw new ConflictError("The response-owner preview changed. Refresh and review the current assignment.")
    const finding = await loadFindingForMutation(organizationId, original.findingId, tx)
    if (finding.periodId !== original.periodId || finding.closeRunId !== original.closeRunId || finding.ownerId !== assignment.recipientId || !missingCloseEvidenceResponseStatuses.has(finding.status)) {
      throw new ConflictError("Only an unanswered request with a matching current owner can be reassigned.")
    }
    const evidence = (await readResolvedCloseEvidence(tx, organizationId, finding.id))?.records ?? await tx.accountantComment.findMany({ where: { organizationId, findingId: finding.id,
      visibility: { in: [MISSING_CLOSE_EVIDENCE_VISIBILITY, MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY, "ACCOUNTANT_RESPONSE_ACCEPTED"] } }, select: { id: true }, take: 2 })
    if (evidence.length !== 1 || evidence[0].id !== original.id) throw new ConflictError("This request already has a response or ambiguous evidence. Preserve it for review.")
    const recipient = await lockCloseEvidenceRecipientInTx(tx, { organizationId, recipientId: input.requestedFromId })
    const recordedAt = await readCloseAssessmentPublicationTimeInTx(tx)
    if (recordedAt <= storedRequest.createdAt || (assignment.changedAt && recordedAt <= new Date(assignment.changedAt))) throw new ConflictError("The assignment publication clock has not advanced. Wait briefly and retry.")
    const updated = await tx.closeAssuranceFinding.update({ where: { id: finding.id }, data: {
      ownerId: input.requestedFromId, assignedById: actorId, assignedAt: recordedAt, correlationId: input.correlationId,
    } })
    await authority.revalidate(recordedAt); recipient.revalidate(recordedAt)
    const change = await tx.ledgerAuditEvent.create({ data: {
      organizationId, actorId, action: CLOSE_RECIPIENT_REPLACED, resourceType: "AccountantComment", resourceId: original.id,
      message: "Close evidence response owner replaced", createdAt: recordedAt,
      metadata: jsonObject({ version: 1, requestId: original.id, findingId: finding.id, periodId: finding.periodId, closeRunId: finding.closeRunId,
        originalRecipientId: assignment.originalRecipientId, fromId: assignment.recipientId, toId: input.requestedFromId,
        previousRevision: assignment.revision, sequence: assignment.sequence + 1, reason: input.reason, correlationId: input.correlationId }),
    } })
    await recordCloseWorkflowEventInTx(tx, {
      organizationId, actorId, eventType: "close.assurance.missing_evidence.requested",
      idempotencyKey: `close-evidence-recipient:${original.id}:${input.correlationId}`, sourceType: "CloseAssuranceFinding", sourceId: finding.id,
      closeRunId: finding.closeRunId, periodId: finding.periodId, findingId: finding.id, ownerId: input.requestedFromId, dueAt: updated.dueAt,
      message: "Close evidence response owner replaced", severity: notificationSeverity(finding.severity), correlationId: input.correlationId,
      payload: { requestId: original.id, recipientChangeId: change.id, requestedFromId: input.requestedFromId, previousRequestedFromId: assignment.recipientId, changeType: "RECIPIENT_REPLACED" },
    })
    await authority.revalidate(); recipient.revalidate()
    return { requestId: original.id, revision: change.id, recipientId: input.requestedFromId, recordedAt: recordedAt.toISOString() }
  })
}

/** Read all workflow visibilities, including malformed legacy rows. Metadata
 * filters would hide precisely the evidence that requires investigation.
 * Call only inside the mutation transaction; acceptance also holds the finding
 * lock so its final ReadCommitted observation follows any prior writer.
 */
async function assertMissingCloseEvidenceSetInTx(tx: Prisma.TransactionClient, organizationId: string, findingId: string, expectedIds: string[]) {
  const records = (await readResolvedCloseEvidence(tx, organizationId, findingId))?.records ?? await tx.accountantComment.findMany({
    where: { organizationId, findingId, visibility: { in: [MISSING_CLOSE_EVIDENCE_VISIBILITY, MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY, MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_VISIBILITY] } },
    select: { id: true }, take: expectedIds.length + 1,
  })
  if (records.length !== expectedIds.length || records.some(record => !expectedIds.includes(record.id))) {
    throw new BusinessRuleError("Stored evidence is missing or conflicting. Preserve the records for investigation before continuing.", "REVIEW_REQUIRED")
  }
}

export async function respondToMissingCloseEvidence(
  organizationId: string,
  input: RespondToMissingCloseEvidenceInput,
  control: CloseControlContext = {},
): Promise<MissingCloseEvidenceResponseDto> {
  const actorId = control.actorId?.trim()
  if (!actorId) {
    throw new BusinessRuleError(
      "An authenticated client recipient is required to respond to missing evidence.",
    )
  }
  const correlationId = input.correlationId ?? randomUUID()

  return runMissingCloseEvidenceTransaction(async (tx) => {
    const authority = await lockCloseEvidenceWorkAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId, session: control.session, operation: "respond",
    })
    const activeActor = await tx.user.findFirst({
      where: {
        id: actorId,
        organizationId,
        isActive: true,
      },
      select: { id: true },
    })
    if (!activeActor) {
      throw new BusinessRuleError(
        "Missing-proof response requires an active user of the client organization.",
      )
    }

    const storedRequest = await tx.accountantComment.findFirst({
      where: {
        id: input.requestId,
        organizationId,
        visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY,
        metadata: {
          path: ["requestType"],
          equals: MISSING_CLOSE_EVIDENCE_REQUEST_TYPE,
        },
      },
    })
    if (!storedRequest) {
      throw new NotFoundError("Missing-proof request not found")
    }
    const originalRequest = mapMissingCloseEvidenceRequest(storedRequest)
    const assignment = await readCloseEvidenceRecipient(tx, storedRequest)
    const request = { ...originalRequest, requestedFromId: assignment.recipientId }
    if (request.requestedFromId !== actorId) {
      throw new ForbiddenError(
        "Only the requested client recipient can submit this response.",
      )
    }

    const existingResponse = await tx.accountantComment.findFirst({
      where: {
        organizationId,
        correlationId,
        visibility: MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY,
      },
    })
    if (existingResponse) {
      await authority.revalidate()
      return assertMatchingMissingCloseEvidenceResponseReplay(
        existingResponse,
        input,
        request,
        actorId,
      )
    }

    const finding = await tx.closeAssuranceFinding.findFirst({
      where: { id: request.findingId, organizationId },
      select: {
        id: true,
        periodId: true,
        closeRunId: true,
        ownerId: true,
        status: true,
        severity: true,
      },
    })
    if (!finding) throw new NotFoundError("Close finding not found")
    if (
      finding.periodId !== request.periodId ||
      finding.closeRunId !== request.closeRunId
    ) {
      throw new BusinessRuleError(
        "Stored missing-proof request evidence does not match its finding.",
      )
    }
    if (!missingCloseEvidenceResponseStatuses.has(finding.status)) {
      throw new BusinessRuleError(
        "This finding is not awaiting a missing-proof response.",
      )
    }
    if (finding.ownerId !== actorId) {
      throw new ForbiddenError(
        "Only the assigned finding owner can submit this response.",
      )
    }

    await assertMissingCloseEvidenceSetInTx(tx, organizationId, finding.id, [request.id])

    await tx.closeAssuranceFinding.update({
      where: { id: finding.id },
      data: {
        status: CloseFindingStatus.IN_REVIEW,
        correlationId,
      },
    })

    const response = await tx.accountantComment.create({
      data: {
        organizationId,
        periodId: request.periodId,
        closeRunId: request.closeRunId,
        findingId: request.findingId,
        authorId: actorId,
        body: input.responseText,
        visibility: MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY,
        correlationId,
        metadata: jsonObject({
          responseType: MISSING_CLOSE_EVIDENCE_RESPONSE_TYPE,
          requestId: request.id,
          requestCorrelationId: request.correlationId,
          requestedById: request.requestedById,
          requestedFromId: request.requestedFromId,
          respondedById: actorId,
          correlationId,
        }),
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId,
      action: "CLOSE_MISSING_EVIDENCE_RESPONSE_SUBMITTED",
      resourceType: "AccountantComment",
      resourceId: response.id,
      message: "Close missing-evidence response submitted",
      metadata: jsonObject({
        requestId: request.id,
        findingId: request.findingId,
        requestedById: request.requestedById,
        requestedFromId: request.requestedFromId,
        respondedById: actorId,
        status: "SUBMITTED",
        correlationId,
      }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId,
      eventType: "close.assurance.missing_evidence.response_submitted",
      idempotencyKey:
        `close-assurance-missing-evidence-request:${request.id}:response-submitted:${correlationId}`,
      sourceType: "CloseAssuranceFinding",
      sourceId: request.findingId,
      closeRunId: request.closeRunId,
      periodId: request.periodId,
      findingId: request.findingId,
      ownerId: request.requestedById,
      message: "Close missing-evidence response submitted",
      severity: notificationSeverity(finding.severity),
      correlationId,
      payload: {
        requestId: request.id,
        responseId: response.id,
        responseType: MISSING_CLOSE_EVIDENCE_RESPONSE_TYPE,
        requestedById: request.requestedById,
        requestedFromId: request.requestedFromId,
        respondedById: actorId,
        status: "SUBMITTED",
      },
    })

    await authority.revalidate()
    return mapMissingCloseEvidenceResponse(response)
  })
}

export async function acceptMissingCloseEvidenceResponse(
  homeOrganizationIdInput: string,
  input: AcceptMissingCloseEvidenceResponseInput,
  control: MissingCloseEvidenceAcceptanceControlContext = {},
): Promise<MissingCloseEvidenceResponseAcceptanceDto> {
  const homeOrganizationId = homeOrganizationIdInput.trim()
  if (!homeOrganizationId) {
    throw new BusinessRuleError(
      "A home organization is required to accept missing-proof evidence.",
    )
  }
  if (
    !hasRbacPermission(
      control.actorPermissions ?? [],
      ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.permission,
    )
  ) {
    throw new ForbiddenError(
      "Missing-proof response acceptance requires accountant review permission.",
    )
  }

  const now = new Date()
  const actorId = requireFreshMissingEvidenceAcceptanceControl(
    homeOrganizationId,
    control,
    now,
  )
  const clientOrganizationId = input.clientOrganizationId?.trim() || null
  if (input.clientOrganizationId != null && !clientOrganizationId) {
    throw new BusinessRuleError("Client organization cannot be blank.")
  }
  const requestId = input.requestId.trim()
  const responseId = input.responseId.trim()
  const resolutionNotes = input.resolutionNotes.trim()
  if (!requestId || !responseId) {
    throw new BusinessRuleError(
      "Missing-proof request and response identifiers are required.",
    )
  }
  if (resolutionNotes.length < 10 || resolutionNotes.length > 4000) {
    throw new BusinessRuleError(
      "Missing-proof acceptance notes must contain between 10 and 4000 characters.",
    )
  }
  const suppliedCorrelationId = input.correlationId?.trim() || null
  if (input.correlationId != null && !suppliedCorrelationId) {
    throw new BusinessRuleError("Correlation ID cannot be blank.")
  }
  const correlationId = suppliedCorrelationId ?? randomUUID()

  return runMissingCloseEvidenceTransaction(async (tx) => {
    const organizationId = clientOrganizationId ?? homeOrganizationId
    const authority = await lockCloseEvidenceAcceptanceAuthorityInTx(tx, {
      homeOrganizationId,
      organizationId,
      actorId,
      session: control.session ?? { id: "", token: "" },
      requireWorkDeskAccess: control.requireWorkDeskAccess === true,
    })

    // Serialize exact retries before replay lookup; Read Committed then lets
    // the later period/run locks observe publications committed while waiting.
    const acceptanceKey = JSON.stringify(["close-evidence-acceptance", organizationId, correlationId])
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${acceptanceKey}, 0))::text`)
    const revalidateAuthority = async (at: Date) => {
      requireFreshMissingEvidenceAcceptanceControl(homeOrganizationId, control, at)
      await authority.revalidate(at)
    }
    await revalidateAuthority(new Date())
    const existingAcceptance = await tx.accountantComment.findFirst({
      where: {
        organizationId,
        correlationId,
        visibility: MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_VISIBILITY,
        metadata: {
          path: ["acceptanceType"],
          equals: MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_TYPE,
        },
      },
    })
    if (existingAcceptance) {
      return assertMatchingMissingCloseEvidenceAcceptanceReplay(
        existingAcceptance,
        input,
        organizationId,
        actorId,
      )
    }

    const storedRequest = await tx.accountantComment.findFirst({
      where: {
        id: requestId,
        organizationId,
        visibility: MISSING_CLOSE_EVIDENCE_VISIBILITY,
        metadata: {
          path: ["requestType"],
          equals: MISSING_CLOSE_EVIDENCE_REQUEST_TYPE,
        },
      },
    })
    if (!storedRequest) {
      throw new NotFoundError("Missing-proof request not found")
    }
    const originalRequest = mapMissingCloseEvidenceRequest(storedRequest)
    const assignment = await readCloseEvidenceRecipient(tx, storedRequest)
    const request = { ...originalRequest, requestedFromId: assignment.recipientId }

    const storedResponse = await tx.accountantComment.findFirst({
      where: {
        id: responseId,
        organizationId,
        visibility: MISSING_CLOSE_EVIDENCE_RESPONSE_VISIBILITY,
        metadata: {
          path: ["responseType"],
          equals: MISSING_CLOSE_EVIDENCE_RESPONSE_TYPE,
        },
      },
    })
    if (!storedResponse) {
      throw new NotFoundError("Missing-proof response not found")
    }
    const response = mapMissingCloseEvidenceResponse(storedResponse)

    if (
      response.requestId !== request.id ||
      response.organizationId !== request.organizationId ||
      response.periodId !== request.periodId ||
      response.closeRunId !== request.closeRunId ||
      response.findingId !== request.findingId ||
      response.requestedById !== request.requestedById ||
      response.requestedFromId !== request.requestedFromId ||
      response.respondedById !== request.requestedFromId ||
      response.requestCorrelationId !== request.correlationId
    ) {
      throw new BusinessRuleError(
        "Stored missing-proof request and response evidence do not match.",
      )
    }
    if (actorId === response.respondedById) {
      throw new ForbiddenError(
        "The client respondent cannot accept their own missing-proof response.",
      )
    }

    const finding = await tx.closeAssuranceFinding.findFirst({
      where: { id: request.findingId, organizationId },
      select: {
        id: true,
        periodId: true,
        closeRunId: true,
        ownerId: true,
        status: true,
        severity: true,
      },
    })
    if (!finding) throw new NotFoundError("Close finding not found")
    if (
      finding.periodId !== request.periodId ||
      finding.closeRunId !== request.closeRunId
    ) {
      throw new BusinessRuleError(
        "Stored missing-proof evidence does not match its finding.",
      )
    }
    if (finding.status !== CloseFindingStatus.IN_REVIEW) {
      throw new BusinessRuleError(
        "Only an in-review missing-proof finding can be accepted.",
      )
    }
    if (finding.ownerId !== response.respondedById) {
      throw new BusinessRuleError(
        "The in-review finding owner does not match the client respondent.",
      )
    }

    const replacement = await getCloseEvidenceReplacementInTx(tx, organizationId, finding.id, { lock: true })
    if (replacement.status !== "AVAILABLE" || !input.replacement ||
        replacement.selection.checklistItemId !== input.replacement.checklistItemId ||
        replacement.selection.bindingHash !== input.replacement.bindingHash) {
      throw new ConflictError("Source evidence is unavailable or changed. Refresh the replacement evidence and review it before accepting this response.")
    }
    // Finish any finding-row wait before the final authority/freshness decision.
    const lockedFinding = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "close_assurance_findings" WHERE "id" = ${finding.id} AND "organizationId" = ${organizationId} FOR UPDATE`)
    if (lockedFinding.length !== 1) throw new ConflictError("The missing-proof finding changed before acceptance completed.")
    const currentFinding = await tx.closeAssuranceFinding.findFirst({ where: { id: finding.id, organizationId }, select: { status: true, ownerId: true } })
    if (currentFinding?.status !== CloseFindingStatus.IN_REVIEW || currentFinding.ownerId !== response.respondedById) {
      throw new ConflictError("The missing-proof finding changed before acceptance completed.")
    }
    await assertMissingCloseEvidenceSetInTx(tx, organizationId, finding.id, [request.id, response.id])
    const acceptedAt = await readCloseAssessmentPublicationTimeInTx(tx)
    if (acceptedAt.getTime() < Date.parse(replacement.observedAt)) {
      throw new ConflictError("The evidence observation is newer than the database clock. Retry after the clock is corrected.")
    }
    await revalidateAuthority(acceptedAt)

    const transition = await tx.closeAssuranceFinding.updateMany({
      where: {
        id: finding.id,
        organizationId,
        status: CloseFindingStatus.IN_REVIEW,
        ownerId: response.respondedById,
      },
      data: {
        status: CloseFindingStatus.RESOLVED,
        resolutionNotes,
        resolvedAt: acceptedAt,
        resolvedById: actorId,
        correlationId,
      },
    })
    if (transition.count !== 1) {
      throw new ConflictError(
        "The missing-proof finding changed before acceptance completed.",
      )
    }

    const acceptance = await tx.accountantComment.create({
      data: {
        organizationId,
        periodId: request.periodId,
        closeRunId: request.closeRunId,
        findingId: request.findingId,
        authorId: actorId,
        body: resolutionNotes,
        visibility: MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_VISIBILITY,
        correlationId,
        createdAt: acceptedAt,
        metadata: jsonObject({
          acceptanceType: MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE_TYPE,
          replacementBinding: replacement.binding,
          requestId: request.id,
          responseId: response.id,
          requestCorrelationId: request.correlationId,
          responseCorrelationId: response.correlationId,
          findingId: request.findingId,
          periodId: request.periodId,
          closeRunId: request.closeRunId,
          respondedById: response.respondedById,
          acceptedById: actorId,
          decision:
            ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.decision,
          findingStatus:
            ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.findingStatus,
          resolvedAt: acceptedAt.toISOString(),
          correlationId,
        }),
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId,
      action:
        ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.auditAction,
      resourceType: "AccountantComment",
      resourceId: acceptance.id,
      message: "Close missing-evidence response accepted",
      metadata: jsonObject({
        replacement: replacement.selection,
        requestId: request.id,
        responseId: response.id,
        findingId: request.findingId,
        respondedById: response.respondedById,
        acceptedById: actorId,
        status: CloseFindingStatus.RESOLVED,
        correlationId,
      }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId,
      eventType:
        ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.eventType,
      idempotencyKey:
        `close-assurance-missing-evidence-response:${response.id}:accepted:${correlationId}`,
      sourceType: "CloseAssuranceFinding",
      sourceId: request.findingId,
      closeRunId: request.closeRunId,
      periodId: request.periodId,
      findingId: request.findingId,
      ownerId: response.respondedById,
      message: "Close missing-evidence response accepted",
      severity: notificationSeverity(finding.severity),
      correlationId,
      payload: {
        acceptanceId: acceptance.id,
        replacement: replacement.selection,
        requestId: request.id,
        responseId: response.id,
        findingId: request.findingId,
        respondedById: response.respondedById,
        acceptedById: actorId,
        decision:
          ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.decision,
        findingStatus:
          ACCOUNTANT_MISSING_CLOSE_EVIDENCE_RESPONSE_ACCEPTANCE.findingStatus,
      },
    })

    return mapMissingCloseEvidenceResponseAcceptance(acceptance)
  }, Prisma.TransactionIsolationLevel.ReadCommitted)
}

export async function requestCloseWaiver(
  organizationId: string,
  input: RequestCloseWaiverInput,
  control: CloseControlContext = {},
) {
  const correlationId = input.correlationId ?? randomUUID()

  return db.$transaction(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "waiver-request")
    const finding = await loadFindingForMutation(
      organizationId,
      input.findingId,
      tx,
    )
    if (
      finding.status === CloseFindingStatus.RESOLVED ||
      finding.status === CloseFindingStatus.WAIVED_WITH_APPROVAL
    ) {
      throw new BusinessRuleError(
        "Resolved or waived findings cannot receive a new waiver request.",
      )
    }

    await authority.revalidate()
    const updated = await tx.closeAssuranceFinding.update({
      where: { id: finding.id },
      data: {
        status: CloseFindingStatus.IN_REVIEW,
        waiverRequestedById: control.actorId ?? null,
        waiverRequestedAt: new Date(),
        waiverReason: input.reason,
        correlationId,
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId: control.actorId,
      action: "CLOSE_WAIVER_REQUESTED",
      resourceType: "CloseAssuranceFinding",
      resourceId: finding.id,
      message: "Close finding waiver requested",
      metadata: jsonObject({ reason: input.reason, correlationId }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId: control.actorId,
      eventType: "close.assurance.waiver.requested",
      idempotencyKey: `close-assurance-finding:${finding.id}:waiver-requested:${correlationId}`,
      sourceType: "CloseAssuranceFinding",
      sourceId: finding.id,
      closeRunId: finding.closeRunId,
      periodId: finding.periodId,
      findingId: finding.id,
      ownerId: finding.ownerId,
      dueAt: finding.dueAt,
      message: "Close finding waiver requested",
      severity: notificationSeverity(finding.severity),
      correlationId,
      payload: {
        reason: input.reason,
        requestedById: control.actorId ?? null,
      },
    })

    await authority.revalidate()
    return mapFinding(updated)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function approveCloseWaiver(
  organizationId: string,
  input: ApproveCloseWaiverInput,
  control: CloseWaiverControlContext = {},
) {
  const now = new Date()
  const actorId = requireFreshWaiverControl(organizationId, control, now)
  const correlationId = input.correlationId ?? randomUUID()

  return db.$transaction(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "waiver-approve")
    const finding = await loadFindingForMutation(
      organizationId,
      input.findingId,
      tx,
    )
    if (!finding.waiverRequestedById || !finding.waiverRequestedAt) {
      throw new BusinessRuleError(
        "A waiver request is required before approval.",
      )
    }
    if (finding.waiverRequestedById === actorId) {
      throw new CloseAssuranceError(
        "SoDViolation",
        "The waiver requester cannot approve the same close waiver.",
      )
    }
    if (finding.severity === CloseFindingSeverity.CRITICAL && finding.ownerId === actorId) {
      throw new CloseAssuranceError(
        "SoDViolation",
        "The assigned owner cannot approve a critical close waiver.",
      )
    }

    await authority.revalidate()
    const updated = await tx.closeAssuranceFinding.update({
      where: { id: finding.id },
      data: {
        status: CloseFindingStatus.WAIVED_WITH_APPROVAL,
        waiverApprovedById: actorId,
        waiverApprovedAt: now,
        correlationId,
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId,
      action: "CLOSE_WAIVER_APPROVED",
      resourceType: "CloseAssuranceFinding",
      resourceId: finding.id,
      message: "Close finding waiver approved",
      metadata: jsonObject({
        requestedById: finding.waiverRequestedById,
        correlationId,
      }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId,
      eventType: "close.assurance.waiver.approved",
      idempotencyKey: `close-assurance-finding:${finding.id}:waiver-approved:${correlationId}`,
      sourceType: "CloseAssuranceFinding",
      sourceId: finding.id,
      closeRunId: finding.closeRunId,
      periodId: finding.periodId,
      findingId: finding.id,
      ownerId: finding.ownerId,
      dueAt: finding.dueAt,
      message: "Close finding waiver approved",
      severity: notificationSeverity(finding.severity),
      correlationId,
      payload: {
        requestedById: finding.waiverRequestedById,
        approvedById: actorId,
      },
    })

    requireFreshWaiverControl(organizationId, control, new Date())
    await authority.revalidate()
    return mapFinding(updated)
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function updateAccountantReview(
  organizationId: string,
  input: UpdateAccountantReviewInput,
  control: CloseControlContext = {},
): Promise<AccountantReviewDto> {
  const correlationId = input.correlationId ?? randomUUID()

  return db.$transaction(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, "review")
    const run = await loadCloseRunForMutation(tx, organizationId, input.closeRunId)

    await authority.revalidate()
    const review = await tx.accountantReview.create({
      data: {
        organizationId,
        periodId: run.periodId,
        closeRunId: run.id,
        status: input.status,
        reviewerId: control.actorId ?? null,
        openedById: run.runById,
        reviewedAt:
          input.status === AccountantReviewStatus.OPEN ? null : new Date(),
        decisionNotes: input.decisionNotes,
        correlationId,
      },
    })

    await auditCloseWorkflow(tx, {
      organizationId,
      actorId: control.actorId,
      action: "CLOSE_ACCOUNTANT_REVIEW_UPDATED",
      resourceType: "AccountantReview",
      resourceId: review.id,
      message: `Accountant review marked ${review.status}`,
      metadata: jsonObject({ closeRunId: run.id, correlationId }),
    })

    await recordCloseWorkflowEventInTx(tx, {
      organizationId,
      actorId: control.actorId,
      eventType: "close.assurance.accountant_review.updated",
      idempotencyKey: `close-assurance-review:${review.id}:${review.status}`,
      sourceType: "AccountantReview",
      sourceId: review.id,
      closeRunId: run.id,
      periodId: run.periodId,
      ownerId: review.reviewerId,
      message: `Accountant review marked ${review.status}`,
      severity: review.status === AccountantReviewStatus.REJECTED ? "HIGH" : "INFO",
      correlationId,
      payload: {
        reviewId: review.id,
        status: review.status,
        decisionNotes: review.decisionNotes,
      },
    })

    await authority.revalidate()
    return {
      id: review.id,
      status: review.status,
      reviewerId: review.reviewerId,
      openedById: review.openedById,
      reviewedAt: iso(review.reviewedAt),
      decisionNotes: review.decisionNotes,
      createdAt: review.createdAt.toISOString(),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
