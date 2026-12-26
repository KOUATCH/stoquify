import {
  ComplianceAdapterEnvironment,
  ComplianceSubmissionOperation,
  ComplianceSubmissionStatus,
  FiscalDocumentStatus,
  Prisma,
} from "@prisma/client"

import { db } from "@/prisma/db"
import { getCloseReadinessSnapshot } from "@/services/snapshots/close-readiness-snapshot.service"
import { getInventoryCashSnapshot } from "@/services/snapshots/inventory-cash-snapshot.service"
import { getPaymentTruthSnapshot } from "@/services/snapshots/payment-truth-snapshot.service"
import type {
  SnapshotBlocker,
  SnapshotRedaction,
  SnapshotResult,
  SnapshotSourceModule,
  TenantOperatingMetrics,
} from "@/services/snapshots/snapshot-contracts"
import { getTenantOperatingSnapshotFromRelated } from "@/services/snapshots/tenant-operating-snapshot.service"

import { resolveEInvoicingMetadata } from "./country-pack-hooks"
import { getFiscalizationQueueSummary, type FiscalizationQueueSummary } from "./fiscalization-outbox.service"
import {
  COMPLIANCE_SUBMISSION_QUEUE_STATUSES,
  EXCEPTION_COMPLIANCE_SUBMISSION_STATUSES,
  OPEN_COMPLIANCE_SUBMISSION_STATUSES,
  type ComplianceSubmissionQueueInput,
} from "./submission-queue.contract"

type CompliancePayrollForecastReadiness = {
  state: "READY" | "BLOCKED"
  status: TenantOperatingMetrics["payrollFinanceForecast"]["status"]
  authoritative: boolean
  reasonCode: string
  message: string
  upcomingStatutoryLiabilityAmount: number | null
  totalUpcomingAmount: number | null
  declarationCount: number
  nextDeclarationDueDate: string | null
  blockerCodes: string[]
  blockers: SnapshotBlocker[]
  redactions: SnapshotRedaction[]
  sourceHash: string | null
  sourceModules: SnapshotSourceModule[]
  generatedAt: string
  action: {
    href: string
    requiredPermission: string
    label: string
  }
}

export type ComplianceCenterKernelSnapshot = {
  asOf: string
  organizationId: string
  filters: {
    countryCode?: string
    limit: number
  }
  documentCounts: Record<FiscalDocumentStatus, number>
  submissionCounts: Record<ComplianceSubmissionStatus, number>
  recentDocuments: Array<{
    id: string
    documentType: string
    status: string
    sourceType: string
    sourceId: string
    issueDate: string
    countryCode: string
    countryPackVersion: string
    countryPackResolutionHash: string
    totalAmount: number
    currency: string
    authorityChannel: string | null
    authorityReference: string | null
    lineCount: number
    submissionCount: number
  }>
  queuedSubmissions: Array<{
    id: string
    adapterConfigId: string | null
    fiscalDocumentId: string
    status: string
    operation: string
    authorityChannel: string
    environment: string
    attempts: number
    nextAttemptAt: string
    lastError: string | null
    payloadHash: string
  }>
  adapterConfigs: Array<{
    id: string
    countryCode: string
    authorityChannel: string
    adapterKey: string
    environment: string
    status: string
    countryPackVersion: string
    capabilityStatus: string
    credentialReferencePresent: boolean
    credentialExpiresAt: string | null
    credentialExpiring: boolean
    officialSpecRecorded: boolean
    officialSpecVersion: string | null
    officialSpecPublishedAt: string | null
    officialSpecReference: string | null
    officialSpecHash: string | null
    reviewStatus: string
    reviewedAt: string | null
    reviewEvidenceHash: string | null
    healthStatus: "HEALTHY" | "DEGRADED" | "BLOCKED" | "DISABLED"
    openSubmissionCount: number
    oldestQueueAgeSeconds: number | null
  }>
  fiscalizationQueue: FiscalizationQueueSummary
  payrollForecastReadiness: CompliancePayrollForecastReadiness
}

function zeroDocumentCounts() {
  return Object.values(FiscalDocumentStatus).reduce(
    (acc, status) => ({ ...acc, [status]: 0 }),
    {} as Record<FiscalDocumentStatus, number>,
  )
}

function zeroSubmissionCounts() {
  return Object.values(ComplianceSubmissionStatus).reduce(
    (acc, status) => ({ ...acc, [status]: 0 }),
    {} as Record<ComplianceSubmissionStatus, number>,
  )
}

function decimalNumber(value: { toNumber: () => number } | number | null | undefined) {
  if (value === null || value === undefined) return 0
  return typeof value === "number" ? value : value.toNumber()
}

const submissionQueueSelection = {
  id: true,
  adapterConfigId: true,
  fiscalDocumentId: true,
  status: true,
  operation: true,
  authorityChannel: true,
  environment: true,
  attempts: true,
  nextAttemptAt: true,
  createdAt: true,
  errorMessage: true,
  rejectionReason: true,
  payloadHash: true,
} satisfies Prisma.ComplianceSubmissionSelect

const submissionQueueOrder: Prisma.ComplianceSubmissionOrderByWithRelationInput[] = [
  { nextAttemptAt: "asc" }, { createdAt: "asc" }, { id: "asc" },
]

function toQueueRow(submission: Prisma.ComplianceSubmissionGetPayload<{ select: typeof submissionQueueSelection }>) {
  return {
    id: submission.id,
    adapterConfigId: submission.adapterConfigId,
    fiscalDocumentId: submission.fiscalDocumentId,
    status: submission.status,
    operation: submission.operation,
    authorityChannel: submission.authorityChannel,
    environment: submission.environment,
    attempts: submission.attempts,
    nextAttemptAt: submission.nextAttemptAt.toISOString(),
    lastError: submission.rejectionReason ?? submission.errorMessage,
    payloadHash: submission.payloadHash,
  }
}

export async function getComplianceSubmissionQueue(input: ComplianceSubmissionQueueInput & { organizationId: string }) {
  const { organizationId, status, search } = input
  const statuses = {
    all: COMPLIANCE_SUBMISSION_QUEUE_STATUSES,
    open: OPEN_COMPLIANCE_SUBMISSION_STATUSES,
    exceptions: EXCEPTION_COMPLIANCE_SUBMISSION_STATUSES,
  }
  const selectedStatuses = status === "all" || status === "open" || status === "exceptions"
    ? statuses[status]
    : [status]
  const where: Prisma.ComplianceSubmissionWhereInput = {
    organizationId,
    status: { in: [...selectedStatuses] },
  }

  if (search) {
    const text = search.toLowerCase()
    const match = { contains: search.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const }
    where.OR = [
      { id: match },
      { fiscalDocumentId: match },
      { authorityChannel: match },
      { payloadHash: match },
      { rejectionReason: match },
      { rejectionReason: null, errorMessage: match },
      { status: { in: selectedStatuses.filter((value) => value.toLowerCase().includes(text)) } },
      { operation: { in: Object.values(ComplianceSubmissionOperation).filter((value) => value.toLowerCase().includes(text)) } },
      { environment: { in: Object.values(ComplianceAdapterEnvironment).filter((value) => value.toLowerCase().includes(text)) } },
    ]
  }

  return db.$transaction(async (tx) => {
    const pageSize = 50
    const total = await tx.complianceSubmission.count({ where })
    const page = Math.min(input.page, Math.max(1, Math.ceil(total / pageSize)))
    const submissions = total > 0 ? await tx.complianceSubmission.findMany({
      where,
      orderBy: submissionQueueOrder,
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: submissionQueueSelection,
    }) : []
    return { organizationId, page, pageSize, total, rows: submissions.map(toQueueRow) }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export type ComplianceSubmissionQueuePage = Awaited<ReturnType<typeof getComplianceSubmissionQueue>>

export async function getComplianceCenterKernelSnapshot(input: {
  organizationId: string
  countryCode?: string
  limit?: number
}): Promise<ComplianceCenterKernelSnapshot> {
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100)
  const countryFilter = input.countryCode
    ? { countryCode: input.countryCode.toUpperCase() }
    : {}

  const [
    documentCountsRaw,
    submissionCountsRaw,
    recentDocuments,
    queuedSubmissions,
    adapterConfigs,
    fiscalizationQueue,
    payrollForecastReadiness,
  ] =
    await Promise.all([
      Promise.all(
        Object.values(FiscalDocumentStatus).map(async (status) => ({
          status,
          count: await db.fiscalDocument.count({
            where: {
              organizationId: input.organizationId,
              status,
              ...countryFilter,
            },
          }),
        })),
      ),
      Promise.all(
        Object.values(ComplianceSubmissionStatus).map(async (status) => ({
          status,
          count: await db.complianceSubmission.count({
            where: {
              organizationId: input.organizationId,
              status,
            },
          }),
        })),
      ),
      db.fiscalDocument.findMany({
        where: {
          organizationId: input.organizationId,
          ...countryFilter,
        },
        orderBy: { issueDate: "desc" },
        take: limit,
        select: {
          id: true,
          documentType: true,
          status: true,
          sourceType: true,
          sourceId: true,
          issueDate: true,
          countryCode: true,
          countryPackVersion: true,
          countryPackResolutionHash: true,
          totalAmount: true,
          currency: true,
          authorityChannel: true,
          authorityReference: true,
          _count: {
            select: {
              lines: true,
              submissions: true,
            },
          },
        },
      }),
      db.complianceSubmission.findMany({
        where: {
          organizationId: input.organizationId,
          status: { in: [...COMPLIANCE_SUBMISSION_QUEUE_STATUSES] },
        },
        orderBy: submissionQueueOrder,
        take: limit,
        select: submissionQueueSelection,
      }),
      db.complianceAdapterConfig.findMany({
        where: {
          organizationId: input.organizationId,
          ...countryFilter,
        },
        orderBy: [{ countryCode: "asc" }, { authorityChannel: "asc" }],
        take: limit,
        select: {
          id: true,
          countryCode: true,
          authorityChannel: true,
          adapterKey: true,
          environment: true,
          status: true,
          countryPackVersion: true,
          capabilityStatus: true,
          credentialReference: true,
          credentialExpiresAt: true,
          officialSpecVersion: true,
          officialSpecPublishedAt: true,
          officialSpecReference: true,
          officialSpecHash: true,
          reviewStatus: true,
          reviewedAt: true,
          reviewEvidenceHash: true,
        },
      }),
      getFiscalizationQueueSummary(input.organizationId),
      getCompliancePayrollForecastReadiness({ organizationId: input.organizationId }),
    ])

  const documentCounts = zeroDocumentCounts()
  documentCountsRaw.forEach(({ status, count }) => {
    documentCounts[status] = count
  })

  const submissionCounts = zeroSubmissionCounts()
  submissionCountsRaw.forEach(({ status, count }) => {
    submissionCounts[status] = count
  })

  const snapshotAt = new Date()
  const credentialWarningAt = new Date(snapshotAt.getTime() + 30 * 24 * 60 * 60 * 1000)

  return {
    asOf: snapshotAt.toISOString(),
    organizationId: input.organizationId,
    filters: {
      countryCode: input.countryCode?.toUpperCase(),
      limit,
    },
    documentCounts,
    submissionCounts,
    recentDocuments: recentDocuments.map((document) => ({
      id: document.id,
      documentType: document.documentType,
      status: document.status,
      sourceType: document.sourceType,
      sourceId: document.sourceId,
      issueDate: document.issueDate.toISOString(),
      countryCode: document.countryCode,
      countryPackVersion: document.countryPackVersion,
      countryPackResolutionHash: document.countryPackResolutionHash,
      totalAmount: decimalNumber(document.totalAmount),
      currency: document.currency,
      authorityChannel: document.authorityChannel,
      authorityReference: document.authorityReference,
      lineCount: document._count.lines,
      submissionCount: document._count.submissions,
    })),
    queuedSubmissions: queuedSubmissions.map(toQueueRow),
    adapterConfigs: adapterConfigs.map((adapter) => {
      const submissions = queuedSubmissions.filter(
        (submission) => submission.adapterConfigId === adapter.id,
      )
      const credentialExpired = Boolean(
        adapter.credentialExpiresAt && adapter.credentialExpiresAt <= snapshotAt,
      )
      const credentialExpiring = Boolean(
        adapter.credentialExpiresAt &&
          adapter.credentialExpiresAt > snapshotAt &&
          adapter.credentialExpiresAt <= credentialWarningAt,
      )
      const officialSpecRecorded = Boolean(
        adapter.officialSpecVersion &&
          adapter.officialSpecPublishedAt &&
          adapter.officialSpecReference &&
          adapter.officialSpecHash,
      )
      const hasTerminalProblem = submissions.some((submission) =>
        ["REJECTED", "FAILED", "DEAD_LETTER"].includes(submission.status),
      )
      const hasRetry = submissions.some(
        (submission) => submission.status === "RETRY_SCHEDULED",
      )
      const oldestCreatedAt = submissions.reduce<Date | null>(
        (oldest, submission) =>
          !oldest || submission.createdAt < oldest
            ? submission.createdAt
            : oldest,
        null,
      )
      const healthStatus =
        adapter.status === "DISABLED"
          ? ("DISABLED" as const)
          : adapter.status !== "ACTIVE" ||
              !adapter.credentialReference ||
              credentialExpired ||
              hasTerminalProblem
            ? ("BLOCKED" as const)
            : credentialExpiring ||
                !officialSpecRecorded ||
                adapter.reviewStatus === "REQUIRES_EXPERT_REVIEW" ||
                hasRetry
              ? ("DEGRADED" as const)
              : ("HEALTHY" as const)

      return {
        id: adapter.id,
        countryCode: adapter.countryCode,
        authorityChannel: adapter.authorityChannel,
        adapterKey: adapter.adapterKey,
        environment: adapter.environment,
        status: adapter.status,
        countryPackVersion: adapter.countryPackVersion,
        capabilityStatus: adapter.capabilityStatus,
        credentialReferencePresent: Boolean(adapter.credentialReference),
        credentialExpiresAt: adapter.credentialExpiresAt?.toISOString() ?? null,
        credentialExpiring,
        officialSpecRecorded,
        officialSpecVersion: adapter.officialSpecVersion,
        officialSpecPublishedAt:
          adapter.officialSpecPublishedAt?.toISOString() ?? null,
        officialSpecReference: adapter.officialSpecReference,
        officialSpecHash: adapter.officialSpecHash,
        reviewStatus: adapter.reviewStatus,
        reviewedAt: adapter.reviewedAt?.toISOString() ?? null,
        reviewEvidenceHash: adapter.reviewEvidenceHash,
        healthStatus,
        openSubmissionCount: submissions.length,
        oldestQueueAgeSeconds: oldestCreatedAt
          ? Math.max(
              0,
              Math.floor(
                (snapshotAt.getTime() - oldestCreatedAt.getTime()) / 1000,
              ),
            )
          : null,
      }
    }),
    fiscalizationQueue,
    payrollForecastReadiness,
  }
}

async function getCompliancePayrollForecastReadiness(input: {
  organizationId: string
}): Promise<CompliancePayrollForecastReadiness> {
  const scope = { organizationId: input.organizationId }
  const [paymentTruth, inventoryCash, closeReadiness] = await Promise.all([
    getPaymentTruthSnapshot(scope),
    getInventoryCashSnapshot(scope),
    getCloseReadinessSnapshot(scope),
  ])
  const tenantOperating = await getTenantOperatingSnapshotFromRelated(scope, {
    paymentTruth,
    inventoryCash,
    closeReadiness,
  })

  return mapPayrollForecastReadiness(tenantOperating)
}

function mapPayrollForecastReadiness(
  snapshot: SnapshotResult<TenantOperatingMetrics>,
): CompliancePayrollForecastReadiness {
  const forecast = snapshot.metrics.payrollFinanceForecast
  const blocked = !forecast.authoritative || forecast.blockerCodes.length > 0
  const action = payrollForecastActionFor(forecast.blockerCodes)

  return {
    state: blocked ? "BLOCKED" : "READY",
    status: forecast.status,
    authoritative: forecast.authoritative,
    reasonCode: forecast.reasonCode,
    message: forecast.message,
    upcomingStatutoryLiabilityAmount: forecast.upcomingStatutoryLiabilityAmount,
    totalUpcomingAmount: forecast.totalUpcomingAmount,
    declarationCount: forecast.declarationCount,
    nextDeclarationDueDate: forecast.nextDeclarationDueDate,
    blockerCodes: forecast.blockerCodes,
    blockers: snapshot.blockers.filter((blocker) => blocker.gate === "payroll_finance_forecast"),
    redactions: uniqueById([
      ...snapshot.redactions,
      {
        id: "compliance-payroll-forecast-person-level-redacted",
        field: "payroll.personLevelAmounts",
        reason: "Compliance Center exposes aggregate payroll declaration readiness only; person-level payroll values stay inside payroll.",
        policy: "KONTAVA_SENSITIVE_PAYROLL_EVIDENCE",
      },
    ]),
    sourceHash: snapshot.sourceHash,
    sourceModules: snapshot.sourceModules,
    generatedAt: snapshot.generatedAt,
    action,
  }
}

function payrollForecastActionFor(blockerCodes: readonly string[]) {
  if (blockerCodes.some((code) => code.includes("DECLARATION"))) {
    return {
      href: "/dashboard/payroll/declarations",
      requiredPermission: "payroll.declarations.manage",
      label: "Open payroll declarations",
    }
  }

  if (blockerCodes.some((code) => code.includes("PAYMENT") || code.includes("PROVIDER"))) {
    return {
      href: "/dashboard/payroll/payments",
      requiredPermission: "payroll.payments.reconcile",
      label: "Open payroll payments",
    }
  }

  return {
    href: "/dashboard/payroll/register",
    requiredPermission: "payroll.runs.review",
    label: "Open payroll register",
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

export function getEInvoicingMetadataReadiness(input: {
  countryCode: string
  date?: Date | string
  pinnedPackVersion?: string | null
}) {
  return resolveEInvoicingMetadata({
    countryCode: input.countryCode,
    date: input.date ?? new Date(),
    pinnedPackVersion: input.pinnedPackVersion,
  })
}
