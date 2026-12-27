import {
  AccountingPeriodStatus,
  PaymentExceptionStatus,
  PaymentReconciliationInboxSource,
  PaymentReconciliationInboxStatus,
  ProviderEventStatus,
  ReconciliationRunStatus,
  SettlementAccountApprovalStatus,
  SuspenseStatus,
  Prisma,
} from "@prisma/client"
import { createHash, randomUUID } from "node:crypto"

import { db } from "@/prisma/db"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { accountingPeriodReconciliationScope, isUtcDayAlignedAccountingPeriod } from "./reconciliation-period-scope"
import { recordCloseCertificationInvalidationsForSourceInTx } from "@/services/accounting/close-assurance-pack.service"
import { JournalReversalSnapshotChangedError, lockJournalReversalCatalogInTx, lockJournalReversalClosePeriodsInTx } from "@/services/accounting/journal-reversal-order.service"
import {
  ApplicationError,
  BusinessRuleError,
  ForbiddenError,
  ConflictError,
  IdempotencyConflictError,
  NotFoundError,
} from "@/services/_shared/action-errors"
import {
  assertSensitiveActionAllowed,
  auditSensitiveActionDecision,
  evaluateSensitiveAction,
  type SensitiveActionDecision,
} from "@/services/controls/sensitive-action.service"
import { recordBusinessEventInTx } from "@/services/events/business-event.service"
import { assertPaymentSuspenseLedgerTruthInTx } from "./payment-suspense-ledger.service"
import {
  assertProviderAccountReconciliationReady,
  buildReconciliationEvidenceManifestInTx,
  reconciliationCertificateSourceEvidenceHash,
  UnreconciledSourcesError,
} from "./payment-reconciliation-evidence.service"
import {
  buildPaymentReconciliationSignOffSourceVersionHash,
  isPaymentReconciliationSourceVersionHash,
} from "./payment-reconciliation-sign-off-source-version"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { assertCurrentRunPreparationInTx, preparationHash } from "./reconciliation-run-preparation-evidence"
import { reconciliationCertificateExportSchema, retainedCertificateExportSchema, type ReconciliationCertificateExportCommand } from "./reconciliation-certificate-export.contracts"
type ControlContext = {
  actorPermissions: readonly string[]
  lastAuthAt?: Date | number | string | null
  now?: Date | number | string | null
}

type ControlledResult<T> =
  | { denied: SensitiveActionDecision; value?: never }
  | { denied?: never; value: T }
type SignTransactionResult = ControlledResult<SignReconciliationRunResult> | { moduleDenied: true }

type CertificateExportTransactionResult =
  | ControlledResult<ReconciliationCertificateExportResult>
  | { driftError: string }

type ReconciliationEvidenceSubject = {
  type:
    | "RECONCILIATION_RUN"
    | "ACCOUNTING_PERIOD"
    | "PAYMENT_TRANSACTION"
    | "PROVIDER_EVENT"
    | "STATEMENT_LINE"
    | "LEDGER_POSTING_BATCH"
    | "PAYMENT_EXCEPTION"
    | "SUSPENSE_ITEM"
  id: string
}

type ReconciliationCertificationBlocker = {
  code:
    | "RUN_NOT_READY_FOR_SIGNOFF"
    | "MISSING_PROVIDER_OR_STATEMENT_EVIDENCE"
    | "ACCOUNTING_PERIOD_NOT_OPEN"
    | "OPEN_EXCEPTIONS"
    | "OPEN_SUSPENSE"
    | "SUSPENSE_LEDGER_BATCH_MISSING"
  severity: "CRITICAL" | "HIGH" | "MEDIUM"
  message: string
  count: number
  evidenceSubjects: ReconciliationEvidenceSubject[]
}

export type SignReconciliationRunInput = {
  organizationId: string
  runId: string
  signedById: string
  expectedSourceVersionHash?: string
  expectedEvidenceRevision?: string
  control: ControlContext
  correlationId?: string
}

export type SignReconciliationRunResult = {
  runId: string
  status: ReconciliationRunStatus
  outcome: "SIGNED" | "ALREADY_SIGNED"
  replayed: boolean
  completedByAnotherActor: boolean
  certificateHash: string
  sourceVersionHash: string | null
  signedAt: string
  correlationId: string
}

export type ReconciliationCertificateExportInput = ReconciliationCertificateExportCommand & {
  organizationId: string
  runId: string
  exportedById: string
  fileType?: "json"
  control: ControlContext
  correlationId?: string
}

export type ReconciliationCertificateExportResult = {
  runId: string
  fileName: string
  mimeType: "application/json"
  content: string
  certificateHash: string
  watermarkId: string
  rowCount: number
  inboxItemId: string
  correlationId: string
  sha256: string
  replayed: boolean
}

export type ReconciliationRunDetail = {
  source: {
    mode: "DURABLE_EVIDENCE_KERNEL"
    asOf: string
    organizationScoped: true
    certificationStatus: ReconciliationRunStatus
  }
  run: {
    id: string
    providerAccountId: string
    paymentRailId: string
    businessDate: string
    periodStart: string
    periodEnd: string
    status: ReconciliationRunStatus
    runById: string | null
    signedById: string | null
    signedAt: string | null
    certificateHash: string | null
    totals: {
      internalAmount: string
      externalAmount: string
      matchedAmount: string
      suspenseAmount: string
      matchCount: number
      exceptionCount: number
    }
  }
  providerAccount: {
    id: string
    displayName: string
    providerCode: string
    currencyCode: string
    railName: string
    railType: string
  }
  evidence: {
    providerEventCount: number
    statementLineCount: number
    matchRecordCount: number
    openExceptionCount: number
    openSuspenseCount: number
  }
  recordCoverage: {
    limitPerCollection: number
    matchRecords: { returned: number; total: number; truncated: boolean }
    exceptions: { returned: number; total: number; truncated: boolean }
    suspenseItems: { returned: number; total: number; truncated: boolean }
  }
  certification: {
    signoffEligible: boolean
    periodStatus: string | null
    blockers: ReconciliationCertificationBlocker[]
  }
  matchRecords: Array<{
    id: string
    status: string
    rule: string
    confidence: string
    amountMatched: string | null
    currencyCode: string
    paymentTransactionId: string | null
    providerEventId: string | null
    statementLineId: string | null
    ledgerPostingBatchId: string | null
    evidenceSubjects: ReconciliationEvidenceSubject[]
  }>
  exceptions: Array<{
    id: string
    type: string
    severity: string
    status: string
    sourceType: string | null
    sourceId: string | null
    paymentTransactionId: string | null
    providerEventId: string | null
    statementLineId: string | null
    suspenseItemId: string | null
    unresolved: boolean
    evidenceSubjects: ReconciliationEvidenceSubject[]
  }>
  suspenseItems: Array<{
    id: string
    type: string
    status: string
    severity: string
    amount: string
    currencyCode: string
    paymentTransactionId: string | null
    ledgerPostingBatchId: string | null
    unresolved: boolean
    evidenceSubjects: ReconciliationEvidenceSubject[]
  }>
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`

  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
    .join(",")}}`
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

export function certificatePayloadHash(payload: unknown) {
  return sha256(stableStringify(payload))
}

function decimalString(value: Prisma.Decimal.Value | null | undefined) {
  return new Prisma.Decimal(value ?? 0).toFixed(2)
}

function asJsonObject(value: Record<string, unknown>): Prisma.InputJsonObject {
  return value as Prisma.InputJsonObject
}

function openExceptionStatuses(): PaymentExceptionStatus[] {
  return [
    PaymentExceptionStatus.OPEN,
    PaymentExceptionStatus.ASSIGNED,
    PaymentExceptionStatus.ACKNOWLEDGED,
    PaymentExceptionStatus.ESCALATED,
    PaymentExceptionStatus.RESOLUTION_PROPOSED,
    PaymentExceptionStatus.REOPENED,
  ]
}

function openSuspenseStatuses(): SuspenseStatus[] {
  return [
    SuspenseStatus.OPEN,
    SuspenseStatus.ASSIGNED,
    SuspenseStatus.IN_REVIEW,
    SuspenseStatus.POSTED_TO_SUSPENSE,
    SuspenseStatus.RESOLUTION_PROPOSED,
    SuspenseStatus.REOPENED,
  ]
}

function evidenceSubjects(input: {
  reconciliationRunId?: string | null
  accountingPeriodId?: string | null
  paymentTransactionId?: string | null
  providerEventId?: string | null
  statementLineId?: string | null
  ledgerPostingBatchId?: string | null
  paymentExceptionId?: string | null
  suspenseItemId?: string | null
}): ReconciliationEvidenceSubject[] {
  const subjects: ReconciliationEvidenceSubject[] = []
  if (input.reconciliationRunId) subjects.push({ type: "RECONCILIATION_RUN", id: input.reconciliationRunId })
  if (input.accountingPeriodId) subjects.push({ type: "ACCOUNTING_PERIOD", id: input.accountingPeriodId })
  if (input.paymentTransactionId) subjects.push({ type: "PAYMENT_TRANSACTION", id: input.paymentTransactionId })
  if (input.providerEventId) subjects.push({ type: "PROVIDER_EVENT", id: input.providerEventId })
  if (input.statementLineId) subjects.push({ type: "STATEMENT_LINE", id: input.statementLineId })
  if (input.ledgerPostingBatchId) subjects.push({ type: "LEDGER_POSTING_BATCH", id: input.ledgerPostingBatchId })
  if (input.paymentExceptionId) subjects.push({ type: "PAYMENT_EXCEPTION", id: input.paymentExceptionId })
  if (input.suspenseItemId) subjects.push({ type: "SUSPENSE_ITEM", id: input.suspenseItemId })
  return subjects
}

async function auditReconciliationCertification(
  tx: Prisma.TransactionClient,
  params: {
    organizationId: string
    actorId?: string | null
    action: string
    runId: string
    message: string
    metadata: Prisma.InputJsonValue
  },
) {
  await tx.ledgerAuditEvent.create({
    data: {
      organizationId: params.organizationId,
      actorId: params.actorId,
      action: params.action,
      resourceType: "ReconciliationRun",
      resourceId: params.runId,
      message: params.message,
      metadata: params.metadata,
    },
  })
}

export async function loadRunForCertification(
  tx: Prisma.TransactionClient,
  organizationId: string,
  runId: string,
  at: Date = new Date(),
) {
  const run = await tx.reconciliationRun.findFirst({
    where: { id: runId, organizationId, providerAccount: { organizationId }, paymentRail: { organizationId },
      OR: [{ runById: null }, { runBy: { organizationId } }] },
    include: {
      accountingPeriod: { select: { id: true, status: true, startDate: true, endDate: true } },
      paymentRail: { select: { id: true, name: true, type: true, isActive: true } },
      providerAccount: {
        select: {
          id: true,
          displayName: true,
          providerCode: true,
          currencyCode: true,
          status: true,
          settlementLedgerAccountId: true,
          suspenseLedgerAccountId: true,
          settlementAccounts: {
            where: {
              organizationId,
              approvalStatus: SettlementAccountApprovalStatus.APPROVED,
              effectiveFrom: { lte: at },
              OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
            },
            select: { id: true },
            orderBy: { id: "asc" },
            take: 1,
          },
        },
      },
    },
  })

  if (!run) throw new NotFoundError("Reconciliation run not found")
  return run
}

export async function getReconciliationRunDetail(
  organizationId: string,
  runId: string,
): Promise<ReconciliationRunDetail> {
  return db.$transaction(async (tx): Promise<ReconciliationRunDetail> => {
    const asOf = new Date()
    const run = await loadRunForCertification(tx, organizationId, runId, asOf)
    const where = { organizationId, reconciliationRunId: run.id }
    const period = run.accountingPeriod ?? await tx.accountingPeriod.findFirst({ where: { organizationId, startDate: { lte: run.businessDate }, endDate: { gte: run.businessDate } }, orderBy: { startDate: "desc" } })

    const [providerEventCount, statementLineCount, matchRecords, exceptions, suspenseItems,
      matchRecordCount, exceptionCount, suspenseCount, openExceptionCount, openSuspenseCount, suspenseWithoutLedgerCount] = await Promise.all([
      tx.providerEvent.count({
        where: {
          organizationId,
          providerAccountId: run.providerAccountId,
          status: { in: [ProviderEventStatus.VERIFIED, ProviderEventStatus.PROCESSED] },
          OR: [{ occurredAt: { gte: run.periodStart, lt: run.periodEnd } }, { receivedAt: { gte: run.periodStart, lt: run.periodEnd } }],
        },
      }),
      tx.statementLine.count({
        where: {
          organizationId,
          providerAccountId: run.providerAccountId,
          occurredAt: { gte: run.periodStart, lt: run.periodEnd },
        },
      }),
      tx.matchRecord.findMany({
        where: { organizationId, reconciliationRunId: run.id },
        orderBy: [{ status: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: 100,
        select: {
          id: true,
          status: true,
          rule: true,
          confidence: true,
          amountMatched: true,
          currencyCode: true,
          paymentTransactionId: true,
          providerEventId: true,
          statementLineId: true,
          ledgerPostingBatchId: true,
        },
      }),
      tx.paymentException.findMany({
        where: { organizationId, reconciliationRunId: run.id },
        orderBy: [{ severity: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        take: 100,
        select: {
          id: true,
          type: true,
          severity: true,
          status: true,
          sourceType: true,
          sourceId: true,
          paymentTransactionId: true,
          providerEventId: true,
          statementLineId: true,
          suspenseItemId: true,
        },
      }),
      tx.suspenseItem.findMany({
        where: { organizationId, reconciliationRunId: run.id },
        orderBy: [{ severity: "desc" }, { createdAt: "asc" }, { id: "asc" }],
        take: 100,
        select: {
          id: true,
          type: true,
          status: true,
          severity: true,
          amount: true,
          paymentTransactionId: true,
          currencyCode: true,
          ledgerPostingBatchId: true,
        },
      }),
      tx.matchRecord.count({ where }),
      tx.paymentException.count({ where }),
      tx.suspenseItem.count({ where }),
      tx.paymentException.count({ where: { ...where, status: { in: openExceptionStatuses() } } }),
      tx.suspenseItem.count({ where: { ...where, status: { in: openSuspenseStatuses() } } }),
      tx.suspenseItem.count({ where: { ...where, status: SuspenseStatus.POSTED_TO_SUSPENSE, ledgerPostingBatchId: null } }),
    ])
    const coverage = (returned: number, total: number) => ({ returned, total, truncated: returned < total })

  const openExceptions = exceptions.filter((item) => openExceptionStatuses().includes(item.status))
  const openSuspenseItems = suspenseItems.filter((item) => openSuspenseStatuses().includes(item.status))
  const suspenseWithoutLedgerItems = suspenseItems.filter(
    (item) => item.status === SuspenseStatus.POSTED_TO_SUSPENSE && !item.ledgerPostingBatchId,
  )
  const certificationBlockers: ReconciliationCertificationBlocker[] = []

  if (run.status !== ReconciliationRunStatus.READY_FOR_SIGNOFF && run.status !== ReconciliationRunStatus.SIGNED) {
    certificationBlockers.push({
      code: "RUN_NOT_READY_FOR_SIGNOFF",
      severity: "MEDIUM",
      message: "Reconciliation run must reach ready-for-signoff before certification.",
      count: 1,
      evidenceSubjects: evidenceSubjects({ reconciliationRunId: run.id }),
    })
  }

  if (providerEventCount + statementLineCount === 0) {
    certificationBlockers.push({
      code: "MISSING_PROVIDER_OR_STATEMENT_EVIDENCE",
      severity: "CRITICAL",
      message: "Provider event or statement evidence is required before sign-off.",
      count: 1,
      evidenceSubjects: evidenceSubjects({ reconciliationRunId: run.id }),
    })
  }

  if (!period || period.status !== AccountingPeriodStatus.OPEN) {
    certificationBlockers.push({
      code: "ACCOUNTING_PERIOD_NOT_OPEN",
      severity: "CRITICAL",
      message: "An open accounting period is required before reconciliation sign-off.",
      count: 1,
      evidenceSubjects: evidenceSubjects({ reconciliationRunId: run.id, accountingPeriodId: period?.id ?? run.accountingPeriodId }),
    })
  }

  if (openExceptionCount > 0) {
    certificationBlockers.push({
      code: "OPEN_EXCEPTIONS",
      severity: "HIGH",
      message: "Open reconciliation exceptions must be resolved before sign-off.",
      count: openExceptionCount,
      evidenceSubjects: openExceptions.flatMap((item) =>
        evidenceSubjects({
          paymentExceptionId: item.id,
          paymentTransactionId: item.paymentTransactionId,
          providerEventId: item.providerEventId,
          statementLineId: item.statementLineId,
          suspenseItemId: item.suspenseItemId,
        }),
      ),
    })
  }

  if (openSuspenseCount > 0) {
    certificationBlockers.push({
      code: "OPEN_SUSPENSE",
      severity: "HIGH",
      message: "Open suspense items must be resolved before sign-off.",
      count: openSuspenseCount,
      evidenceSubjects: openSuspenseItems.flatMap((item) =>
        evidenceSubjects({
          suspenseItemId: item.id,
          paymentTransactionId: item.paymentTransactionId,
          ledgerPostingBatchId: item.ledgerPostingBatchId,
        }),
      ),
    })
  }

  if (suspenseWithoutLedgerCount > 0) {
    certificationBlockers.push({
      code: "SUSPENSE_LEDGER_BATCH_MISSING",
      severity: "HIGH",
      message: "Posted suspense items must include a ledger posting batch before sign-off.",
      count: suspenseWithoutLedgerCount,
      evidenceSubjects: suspenseWithoutLedgerItems.flatMap((item) =>
        evidenceSubjects({ suspenseItemId: item.id, paymentTransactionId: item.paymentTransactionId }),
      ),
    })
  }


    return {
      source: {
        mode: "DURABLE_EVIDENCE_KERNEL",
        asOf: asOf.toISOString(),
        organizationScoped: true,
        certificationStatus: run.status,
      },
      run: {
        id: run.id,
        providerAccountId: run.providerAccountId,
        paymentRailId: run.paymentRailId,
        businessDate: run.businessDate.toISOString(),
        periodStart: run.periodStart.toISOString(),
        periodEnd: run.periodEnd.toISOString(),
        status: run.status,
        runById: run.runById,
        signedById: run.signedById,
        signedAt: run.signedAt?.toISOString() ?? null,
        certificateHash: run.certificateHash,
        totals: {
          internalAmount: decimalString(run.totalInternalAmount),
          externalAmount: decimalString(run.totalExternalAmount),
          matchedAmount: decimalString(run.matchedAmount),
          suspenseAmount: decimalString(run.suspenseAmount),
          matchCount: run.matchCount,
          exceptionCount: run.exceptionCount,
        },
      },
      providerAccount: {
        id: run.providerAccount.id,
        displayName: run.providerAccount.displayName,
        providerCode: run.providerAccount.providerCode,
        currencyCode: run.providerAccount.currencyCode,
        railName: run.paymentRail.name,
        railType: run.paymentRail.type,
      },
      evidence: {
        providerEventCount,
        statementLineCount,
        matchRecordCount,
        openExceptionCount,
        openSuspenseCount,
      },
      certification: {
        signoffEligible: run.status === ReconciliationRunStatus.READY_FOR_SIGNOFF && certificationBlockers.length === 0,
        periodStatus: period?.status ?? null,
        blockers: certificationBlockers,
      },
      recordCoverage: {
        limitPerCollection: 100,
        matchRecords: coverage(matchRecords.length, matchRecordCount),
        exceptions: coverage(exceptions.length, exceptionCount),
        suspenseItems: coverage(suspenseItems.length, suspenseCount),
      },
    matchRecords: matchRecords.map((record) => ({
      id: record.id,
      status: record.status,
      rule: record.rule,
      confidence: decimalString(record.confidence),
      amountMatched: record.amountMatched ? decimalString(record.amountMatched) : null,
      currencyCode: record.currencyCode,
      paymentTransactionId: record.paymentTransactionId,
      providerEventId: record.providerEventId,
      statementLineId: record.statementLineId,
      ledgerPostingBatchId: record.ledgerPostingBatchId,
      evidenceSubjects: evidenceSubjects({
        paymentTransactionId: record.paymentTransactionId,
        providerEventId: record.providerEventId,
        statementLineId: record.statementLineId,
        ledgerPostingBatchId: record.ledgerPostingBatchId,
      }),
    })),
    exceptions: exceptions.map((exception) => ({
      id: exception.id,
      type: exception.type,
      severity: exception.severity,
      status: exception.status,
      sourceType: exception.sourceType,
      sourceId: exception.sourceId,
      paymentTransactionId: exception.paymentTransactionId,
      providerEventId: exception.providerEventId,
      statementLineId: exception.statementLineId,
      suspenseItemId: exception.suspenseItemId,
      unresolved: openExceptionStatuses().includes(exception.status),
      evidenceSubjects: evidenceSubjects({
        paymentExceptionId: exception.id,
        paymentTransactionId: exception.paymentTransactionId,
        providerEventId: exception.providerEventId,
        statementLineId: exception.statementLineId,
        suspenseItemId: exception.suspenseItemId,
      }),
    })),
    suspenseItems: suspenseItems.map((item) => ({
      id: item.id,
      type: item.type,
      status: item.status,
      severity: item.severity,
      amount: decimalString(item.amount),
      currencyCode: item.currencyCode,
      paymentTransactionId: item.paymentTransactionId,
      ledgerPostingBatchId: item.ledgerPostingBatchId,
      unresolved: openSuspenseStatuses().includes(item.status),
      evidenceSubjects: evidenceSubjects({
        suspenseItemId: item.id,
        paymentTransactionId: item.paymentTransactionId,
        ledgerPostingBatchId: item.ledgerPostingBatchId,
      }),
    })),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export type ReconciliationPreparationBlocker = "PROVIDER_SETUP_REQUIRED" | "ACCOUNTING_PERIOD_REQUIRED" | "EXTERNAL_EVIDENCE_REQUIRED" | "OPEN_EXCEPTIONS" | "OPEN_SUSPENSE" | "MISSING_LEDGER_LINK" | "LEDGER_REVIEW_REQUIRED" | "SOURCE_EVIDENCE_REVIEW_REQUIRED" | "UNRECONCILED_SOURCES"

// Shared by preparation and signing. Database/infrastructure failures propagate unchanged.
export async function validateReconciliationRunEvidenceInTx(
  tx: Prisma.TransactionClient,
  run: Awaited<ReturnType<typeof loadRunForCertification>>,
  organizationId: string,
) {
  if (run.organizationId !== organizationId) throw new ForbiddenError("Reconciliation evidence belongs to another workspace.")
  let blocker: ReconciliationPreparationBlocker = "PROVIDER_SETUP_REQUIRED"
  try {
    assertProviderAccountReconciliationReady({ ...run.providerAccount, paymentRail: run.paymentRail })
    blocker = "ACCOUNTING_PERIOD_REQUIRED"
    const period = await getOpenPeriodForDate(
      organizationId,
      run.businessDate,
      tx,
    ).catch((error: unknown) => {
      // An absent setup record is actionable; a failed query remains an error.
      if (error instanceof NotFoundError) throw new BusinessRuleError("Set up an open accounting period for this reconciliation date before signing.")
      throw error
    })
    if (run.accountingPeriodId && run.accountingPeriodId !== period.id) {
      throw new BusinessRuleError(
        "Reconciliation accounting period changed. Review the run before signing.",
      )
    }
    const retainedScope = metadataRecord(metadataRecord(run.metadata).scope)
    if (retainedScope.kind === "ACCOUNTING_PERIOD") {
      const expected = accountingPeriodReconciliationScope(organizationId, run.providerAccountId, period.id, period.startDate, new Date(+period.endDate + 1))
      if (!isUtcDayAlignedAccountingPeriod(period.startDate, period.endDate) || run.accountingPeriodId !== period.id ||
          +run.businessDate !== +period.startDate || +run.periodStart !== +period.startDate || +run.periodEnd !== +period.endDate + 1 ||
          Object.entries(expected).some(([key, value]) => retainedScope[key] !== value)) {
        throw new BusinessRuleError("Reconciliation accounting-period scope changed. Review the stored period and create a new run before signing.")
      }
    }
    
    const [
      providerEventCount,
      statementLineCount,
      openExceptionCount,
      openSuspenseCount,
      suspenseWithoutLedgerCount,
    ] = await Promise.all([
      tx.providerEvent.count({
        where: {
          organizationId: organizationId,
          providerAccountId: run.providerAccountId,
          status: {
            in: [
              ProviderEventStatus.VERIFIED,
              ProviderEventStatus.PROCESSED,
            ],
          },
          OR: [{ occurredAt: { gte: run.periodStart, lt: run.periodEnd } }, { receivedAt: { gte: run.periodStart, lt: run.periodEnd } }],
        },
      }),
      tx.statementLine.count({
        where: {
          organizationId: organizationId,
          providerAccountId: run.providerAccountId,
          occurredAt: { gte: run.periodStart, lt: run.periodEnd },
        },
      }),
      tx.paymentException.count({
        where: {
          organizationId: organizationId,
          reconciliationRunId: run.id,
          status: { in: openExceptionStatuses() },
        },
      }),
      tx.suspenseItem.count({
        where: {
          organizationId: organizationId,
          reconciliationRunId: run.id,
          status: { in: openSuspenseStatuses() },
        },
      }),
      tx.suspenseItem.count({
        where: {
          organizationId: organizationId,
          reconciliationRunId: run.id,
          status: SuspenseStatus.POSTED_TO_SUSPENSE,
          ledgerPostingBatchId: null,
        },
      }),
    ])
    
    if (providerEventCount + statementLineCount === 0) {
      blocker = "EXTERNAL_EVIDENCE_REQUIRED"
      throw new BusinessRuleError(
        "Provider events or statement lines are required before reconciliation sign-off.",
      )
    }
    if (openExceptionCount > 0) {
      blocker = "OPEN_EXCEPTIONS"
      throw new BusinessRuleError(
        "Open reconciliation exceptions must be resolved before sign-off.",
      )
    }
    if (openSuspenseCount > 0) {
      blocker = "OPEN_SUSPENSE"
      throw new BusinessRuleError(
        "Open suspense items must be resolved before sign-off.",
      )
    }
    if (suspenseWithoutLedgerCount > 0) {
      blocker = "MISSING_LEDGER_LINK"
      throw new BusinessRuleError(
        "Posted suspense items must include a ledger posting batch before sign-off.",
      )
    }
    
    blocker = "LEDGER_REVIEW_REQUIRED"
    await assertPaymentSuspenseLedgerTruthInTx(tx, {
      organizationId: organizationId,
      reconciliationRunId: run.id,
    })
    
    blocker = "SOURCE_EVIDENCE_REVIEW_REQUIRED"
    const sourceEvidence = await buildReconciliationEvidenceManifestInTx(
      tx,
      {
        organizationId: organizationId,
        providerAccountId: run.providerAccountId,
        reconciliationRunId: run.id,
        periodStart: run.periodStart,
        periodEnd: run.periodEnd,
        requireCompleteCoverage: true,
        includeAmountSummary: true,
      },
    )
    if (
      sourceEvidence.counts.providerEventCount !== providerEventCount ||
      sourceEvidence.counts.statementLineCount !== statementLineCount
    ) {
      throw new BusinessRuleError(
        "Reconciliation source evidence changed during sign-off; rerun reconciliation.",
      )
    }
    if (!sourceEvidence.amountSummary) throw new ConflictError("Current reconciliation amounts require review.")
    return { period, providerEventCount, statementLineCount, openExceptionCount, openSuspenseCount, sourceEvidence, amountSummary: sourceEvidence.amountSummary }
  } catch (error) {
    if (error instanceof UnreconciledSourcesError) blocker = "UNRECONCILED_SOURCES"
    if (error instanceof BusinessRuleError || error instanceof ConflictError) Object.assign(error, { preparationBlocker: blocker })
    throw error
  }
}

export async function previewReconciliationSignOff(input: { organizationId: string; runId: string; actorId: string; actorPermissions: readonly string[] }) {
  const now = new Date()
  return db.$transaction(async tx => {
    if (!["payments.reconciliation.read", "payments.reconciliation.sign"].every(p => hasRbacPermission(input.actorPermissions, p))
      || !await tx.user.findFirst({ where: { id: input.actorId, organizationId: input.organizationId, isActive: true }, select: { id: true } }))
      throw new ForbiddenError("Current workspace read and sign authority are required.")
    const moduleContext = { organizationId: input.organizationId, userId: input.actorId, actorPermissions: input.actorPermissions,
      moduleSlug: "payment_reconciliation" as const, surfaceType: "action" as const, surface: "services/reconciliation/payment-reconciliation-certification.service.ts", mode: "enforce" as const }
    if (!(await evaluateModuleAccessInTx(tx, { ...moduleContext, accessIntent: "read" })).allowed)
      throw new ForbiddenError("Reconciliation module read access is unavailable.")
    const moduleWrite = await evaluateModuleAccessInTx(tx, { ...moduleContext, accessIntent: "write" })
    const run = await loadRunForCertification(tx, input.organizationId, input.runId, now)
    const summary = { runId: run.id, status: run.status, asOf: now.toISOString(), provider: run.providerAccount.displayName,
      currencyCode: run.providerAccount.currencyCode, businessDate: run.businessDate.toISOString(),
      amountSummary: null as import("./reconciliation-amount-summary").ReconciliationAmountSummary | null }
    const blocked = (blocker: string) => ({ ...summary, canSign: false as const, blocker, expectedSourceVersionHash: null, expectedEvidenceRevision: null, counts: null })
    if (!moduleWrite.allowed) return blocked("MODULE_WRITE_REQUIRED")
    if (run.status !== ReconciliationRunStatus.READY_FOR_SIGNOFF || run.signedAt || run.signedById || run.certificateHash || run.certificatePayload || !run.runById?.trim()) return blocked("RUN_STATE_REQUIRED")
    if (run.runById === input.actorId) return blocked("INDEPENDENT_SIGNER")
    try {
      const evidence = await validateReconciliationRunEvidenceInTx(tx, run, input.organizationId)
      await assertCurrentRunPreparationInTx(tx, run, evidence.sourceEvidence.sourceHash, input.actorId)
      return { ...summary, amountSummary: evidence.amountSummary, canSign: true as const, blocker: null, expectedSourceVersionHash: sourceVersionHashForRun(run),
        expectedEvidenceRevision: preparationHash({ run, evidence }), counts: evidence.sourceEvidence.counts }
    } catch (error) {
      const blocker = (error as { preparationBlocker?: ReconciliationPreparationBlocker })?.preparationBlocker
      if ((error instanceof BusinessRuleError || error instanceof ConflictError) && blocker) return blocked(blocker)
      if (error instanceof ForbiddenError) return blocked("INDEPENDENT_SIGNER")
      if (error instanceof ConflictError) return blocked("PREPARATION_CHANGED")
      throw error
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export async function signReconciliationRun(
  input: SignReconciliationRunInput,
): Promise<SignReconciliationRunResult> {
  const normalized = normalizeSignInput(input)
  const requestStartedAt = Date.now()
  if (!hasRbacPermission(normalized.actorPermissions, "payments.reconciliation.read"))
    throw new ForbiddenError("Reconciliation read permission is required for sign-off.")
  let result: SignTransactionResult

  for (let attempt = 0; ; attempt += 1) {
  try {
    result = await db.$transaction(
      async (tx): Promise<SignTransactionResult> => {
        if (!await tx.user.findFirst({ where: { id: normalized.signedById, organizationId: normalized.organizationId, isActive: true }, select: { id: true } }))
          throw new ForbiddenError("An active workspace signer is required for sign-off.")
        if (!await signModuleWriteAllowed(tx, normalized)) return { moduleDenied: true }
        // Keep the Serializable snapshot contract. Waiting for a catalog or
        // publication lock does not refresh that snapshot; the shared ordering
        // helper compares it with committed membership on a separate reader.
        await lockJournalReversalCatalogInTx(tx, normalized.organizationId, db)
        const run = await loadRunForCertification(
          tx,
          normalized.organizationId,
          normalized.runId,
          normalized.now,
        )

        const decision = evaluateSensitiveAction({
          action: "payment.reconciliation.sign",
          actorId: normalized.signedById,
          organizationId: normalized.organizationId,
          actorPermissions: normalized.actorPermissions,
          resourceType: "ReconciliationRun",
          resourceId: run.id,
          subjectActorId: run.runById,
          lastAuthAt: normalized.lastAuthAt,
          now: normalized.now,
          metadata: {
            providerAccountId: run.providerAccountId,
            businessDate: run.businessDate.toISOString(),
            status: run.status,
          },
        })
        if (!decision.allowed) {
          await auditSensitiveActionDecision(tx, decision)
          return { denied: decision }
        }

        if (run.status === ReconciliationRunStatus.SIGNED) {
          return {
            value: signedRunResult(run, normalized, {
              created: false,
              committedSourceVersionHash: null,
            }),
          }
        }
        if (run.status !== ReconciliationRunStatus.READY_FOR_SIGNOFF) {
          throw new BusinessRuleError(
            "Only reconciliation runs ready for sign-off can be signed.",
          )
        }
        if (run.signedAt || run.signedById || run.certificateHash) {
          throw inconsistentSignedEvidence()
        }
        if (!run.runById?.trim()) {
          throw new BusinessRuleError(
            "A reconciliation maker is required before sign-off.",
          )
        }

        assertProviderAccountReconciliationReady({
          ...run.providerAccount,
          paymentRail: run.paymentRail,
        })

        const sourceVersionHash = sourceVersionHashForRun(run)
        if (
          normalized.expectedSourceVersionHash &&
          normalized.expectedSourceVersionHash !== sourceVersionHash
        ) {
          throw new BusinessRuleError(
            "Reconciliation source evidence changed; refresh before signing.",
          )
        }

        const evidence = await validateReconciliationRunEvidenceInTx(tx, run, normalized.organizationId)
        const { period, providerEventCount, statementLineCount, openExceptionCount, openSuspenseCount, sourceEvidence } = evidence
        await assertCurrentRunPreparationInTx(tx, run, sourceEvidence.sourceHash, normalized.signedById)
        const reviewedEvidenceRevision = preparationHash({ run, evidence })
        if (normalized.expectedEvidenceRevision && normalized.expectedEvidenceRevision !== reviewedEvidenceRevision)
          throw new ConflictError("The reviewed source evidence changed. Review the current run before signing.")

        // Close consumes the reconciliation dashboard across the organization,
        // including in non-overlapping periods. Lock that complete tenant set
        // before signing or discovering invalidation targets.
        const affectedPeriodIds = await lockJournalReversalClosePeriodsInTx(tx, normalized.organizationId, {
          originalPeriodId: null, reversalPeriodId: period.id,
          originalEntryDate: run.businessDate, reversalDate: run.businessDate,
          includeLaterPeriods: false, includeAllPeriods: true,
        }, db)
        const currentDecision = evaluateSensitiveAction({
          action: "payment.reconciliation.sign", actorId: normalized.signedById,
          organizationId: normalized.organizationId, actorPermissions: normalized.actorPermissions,
          resourceType: "ReconciliationRun", resourceId: run.id, subjectActorId: run.runById,
          lastAuthAt: normalized.lastAuthAt,
          now: new Date(normalized.now.getTime() + Math.max(0, Date.now() - requestStartedAt)),
        })
        if (!currentDecision.allowed) {
          await auditSensitiveActionDecision(tx, currentDecision)
          return { denied: currentDecision }
        }

        const certificatePayload = {
          version: 3,
          mode: "DURABLE_EVIDENCE_KERNEL",
          organizationId: normalized.organizationId,
          runId: run.id,
          providerAccountId: run.providerAccountId,
          paymentRailId: run.paymentRailId,
          providerCode: run.providerAccount.providerCode,
          businessDate: run.businessDate.toISOString(),
          periodStart: run.periodStart.toISOString(),
          periodEnd: run.periodEnd.toISOString(),
          accountingPeriodId: period.id,
          sourceVersionHash,
          reviewedEvidenceRevision,
          amountSummary: evidence.amountSummary,
          recordedRunTotals: {
            basis: "CUMULATIVE_RUN_CAPTURE_NOT_CURRENT_EXPOSURE",
            internalAmount: decimalString(run.totalInternalAmount),
            externalAmount: decimalString(run.totalExternalAmount),
            matchedAmount: decimalString(run.matchedAmount),
            suspenseAmount: decimalString(run.suspenseAmount),
            matchCount: run.matchCount,
            exceptionCount: run.exceptionCount,
          },
          evidence: {
            providerEventCount,
            statementLineCount,
            openExceptionCount,
            openSuspenseCount,
            sourceManifestVersion: sourceEvidence.version,
            sourceHash: sourceEvidence.sourceHash,
            sourceCounts: sourceEvidence.counts,
          },
          controls: {
            makerCheckerEnforced: true,
            freshAuthEnforced: true,
            periodOpenVerified: true,
            providerAccountReadyVerified: true,
            suspensePostingGatewayOnly: true,
            sourceVersionGuardEnforced: true,
            conditionalTerminalTransition: true,
          },
          signedById: normalized.signedById,
          signedAt: normalized.now.toISOString(),
          correlationId: normalized.correlationId,
        }
        const certificateHash = certificatePayloadHash(certificatePayload)

        await auditSensitiveActionDecision(tx, decision)

        const transition = await tx.reconciliationRun.updateMany({
          where: {
            id: run.id,
            organizationId: normalized.organizationId,
            status: ReconciliationRunStatus.READY_FOR_SIGNOFF,
            updatedAt: run.updatedAt,
            signedById: null,
            signedAt: null,
            certificateHash: null,
          },
          data: {
            status: ReconciliationRunStatus.SIGNED,
            signedById: normalized.signedById,
            signedAt: normalized.now,
            certificateHash,
            certificatePayload: asJsonObject(certificatePayload),
            accountingPeriodId: period.id,
            metadata: asJsonObject({
              ...metadataRecord(run.metadata),
              immutableAfterSignoff: true,
              signedCorrelationId: normalized.correlationId,
              signedSourceVersionHash: sourceVersionHash,
            }),
          },
        })
        if (transition.count !== 1) {
          throw new ReconciliationSignTransitionConflict()
        }

        const signed = await tx.reconciliationRun.findUnique({
          where: { id: run.id },
          select: SIGNED_RUN_RESULT_SELECT,
        })
        if (!signed) throw inconsistentSignedEvidence()

        await auditReconciliationCertification(tx, {
          organizationId: normalized.organizationId,
          actorId: normalized.signedById,
          action: "PAYMENT_RECONCILIATION_RUN_SIGN",
          runId: run.id,
          message: `Payment reconciliation run ${run.id} signed`,
          metadata: asJsonObject({
            certificateHash,
            sourceVersionHash,
            providerEventCount,
            statementLineCount,
            correlationId: normalized.correlationId,
          }),
        })

        await recordBusinessEventInTx(tx, {
          organizationId: normalized.organizationId,
          eventType: "payment.reconciliation.signed",
          eventSource: "SYSTEM",
          idempotencyKey: `reconciliation-run:${run.id}:signed:${certificateHash}`,
          actorId: normalized.signedById,
          sourceType: "PAYMENT_RECONCILIATION",
          sourceId: run.id,
          documentHash: certificateHash,
          payload: {
            runId: run.id,
            providerAccountId: run.providerAccountId,
            paymentRailId: run.paymentRailId,
            accountingPeriodId: period.id,
            certificateHash,
            sourceVersionHash,
            providerEventCount,
            statementLineCount,
            signedById: normalized.signedById,
            signedAt: normalized.now.toISOString(),
            correlationId: normalized.correlationId,
          },
          outboxMessages: [
            {
              channel: "NOTIFICATION",
              eventName: "payment.reconciliation.signed",
              payload: {
                runId: run.id,
                providerAccountId: run.providerAccountId,
                certificateHash,
                sourceVersionHash,
                signedAt: normalized.now.toISOString(),
                correlationId: normalized.correlationId,
              },
            },
          ],
        })
        await recordCloseCertificationInvalidationsForSourceInTx(
          tx,
          normalized.organizationId,
          {
            sourceCode: "PAYMENT_RECONCILIATION_SIGNED",
            sourceId: run.id,
            periodId: period.id,
            ...(run.paymentRail.type === "BANK_TRANSFER" ? {} : { periodIds: affectedPeriodIds }),
            periodStart: run.periodStart,
            periodEnd: run.paymentRail.type === "BANK_TRANSFER" ? new Date(+run.periodEnd - 1) : run.periodEnd,
            staleReason:
              "Payment reconciliation sign-off changed certified close evidence.",
            newEvidenceHash: certificateHash,
            correlationId: normalized.correlationId,
          },
          {
            actorId: normalized.signedById,
            now: normalized.now,
          },
        )

        return {
          value: signedRunResult(signed, normalized, {
            created: true,
            committedSourceVersionHash: sourceVersionHash,
          }),
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )
    break
  } catch (error) {
    if (error instanceof JournalReversalSnapshotChangedError) {
      if (attempt < 2) continue
      throw new ConflictError("Close evidence changed concurrently. Refresh and retry signing.")
    }
    if (
      error instanceof ReconciliationSignTransitionConflict ||
      ["P2002", "P2034"].includes(prismaErrorCode(error) ?? "") || isRawSerializationFailure(error)
    ) {
      return recoverConcurrentReconciliationSign(normalized)
    }
    if (error instanceof ApplicationError) throw error
    throw new BusinessRuleError("Payment reconciliation sign-off could not be completed safely.")
  }
  }

  if ("moduleDenied" in result) throw new ForbiddenError("Reconciliation module write access is unavailable.")
  if ("denied" in result && result.denied) {
    assertSensitiveActionAllowed(result.denied)
    throw new BusinessRuleError("Sensitive action denied.")
  }

  return result.value
}

const SIGNED_RUN_RESULT_SELECT = {
  id: true,
  organizationId: true,
  status: true,
  runById: true,
  signedById: true,
  signedAt: true,
  certificateHash: true,
  certificatePayload: true,
  metadata: true,
} satisfies Prisma.ReconciliationRunSelect

type StoredSignedRun = Prisma.ReconciliationRunGetPayload<{
  select: typeof SIGNED_RUN_RESULT_SELECT
}>

type NormalizedSignInput = {
  organizationId: string
  runId: string
  signedById: string
  actorPermissions: readonly string[]
  lastAuthAt: Date | number | string | null | undefined
  expectedSourceVersionHash: string | null
  expectedEvidenceRevision: string | null
  now: Date
  correlationId: string
}

class ReconciliationSignTransitionConflict extends Error {
  constructor() {
    super("Reconciliation sign transition lost a concurrent race.")
    this.name = "ReconciliationSignTransitionConflict"
  }
}

function normalizeSignInput(
  input: SignReconciliationRunInput,
): NormalizedSignInput {
  const organizationId = requiredSignText(
    input.organizationId,
    "An organization is required for reconciliation sign-off.",
  )
  const runId = requiredSignText(
    input.runId,
    "A reconciliation run is required for sign-off.",
  )
  const signedById = requiredSignText(
    input.signedById,
    "A signer is required for reconciliation sign-off.",
  )
  const now = input.control?.now
    ? new Date(input.control.now)
    : new Date()
  if (Number.isNaN(now.getTime())) {
    throw new BusinessRuleError(
      "Reconciliation sign-off now must be a valid date.",
    )
  }

  const expectedSourceVersionHash =
    input.expectedSourceVersionHash?.trim() ?? null
  if (
    expectedSourceVersionHash !== null &&
    !isPaymentReconciliationSourceVersionHash(expectedSourceVersionHash)
  ) {
    throw new BusinessRuleError(
      "Reconciliation source version must be a valid SHA-256 hash.",
    )
  }

  return {
    organizationId,
    runId,
    signedById,
    actorPermissions: input.control?.actorPermissions ?? [],
    lastAuthAt: input.control?.lastAuthAt,
    expectedSourceVersionHash,
    expectedEvidenceRevision: input.expectedEvidenceRevision == null ? null : requiredEvidenceRevision(input.expectedEvidenceRevision),
    now,
    correlationId: input.correlationId?.trim() || randomUUID(),
  }
}

function requiredEvidenceRevision(value: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new BusinessRuleError("The reviewed evidence revision must be a valid SHA-256 hash.")
  return value
}

export function sourceVersionHashForRun(
  run: Awaited<ReturnType<typeof loadRunForCertification>>,
) {
  return buildPaymentReconciliationSignOffSourceVersionHash({
    version: 1,
    sourceType: "ReconciliationRun",
    organizationId: run.organizationId,
    runId: run.id,
    providerAccountId: run.providerAccountId,
    provider: {
      id: run.providerAccount.id,
      displayName: run.providerAccount.displayName.trim(),
      currencyCode: run.providerAccount.currencyCode,
    },
    businessDate: run.businessDate.toISOString(),
    periodStart: run.periodStart.toISOString(),
    periodEnd: run.periodEnd.toISOString(),
    status: "READY_FOR_SIGNOFF",
    makerActorId: run.runById!,
    totals: {
      internalAmount: decimalString(run.totalInternalAmount),
      externalAmount: decimalString(run.totalExternalAmount),
      matchedAmount: decimalString(run.matchedAmount),
      suspenseAmount: decimalString(run.suspenseAmount),
    },
    matchCount: run.matchCount,
    exceptionCount: run.exceptionCount,
    updatedAt: run.updatedAt.toISOString(),
  })
}

async function signModuleWriteAllowed(tx: Prisma.TransactionClient, normalized: NormalizedSignInput) {
  const decision = await evaluateModuleAccessInTx(tx, {
    organizationId: normalized.organizationId, userId: normalized.signedById, actorPermissions: normalized.actorPermissions,
    moduleSlug: "payment_reconciliation", surfaceType: "action", surface: "services/reconciliation/payment-reconciliation-certification.service.ts",
    accessIntent: "write", mode: "enforce",
  })
  if (!decision.allowed) await tx.auditLog.create({ data: {
    organizationId: normalized.organizationId, userId: normalized.signedById,
    entityType: "ModuleEntitlementDecision", entityId: "payment_reconciliation:sign:" + normalized.runId,
    action: "MODULE_ENTITLEMENT_ENFORCED", changes: {
      moduleSlug: decision.moduleSlug, surface: decision.surface, accessIntent: decision.accessIntent,
      result: decision.result, reason: decision.reason, entitlementStatus: decision.entitlement?.status ?? null,
      missingDependencies: decision.missingDependencies.map(item => item.dependsOnSlug),
      rbacWildcardPresent: decision.rbacWildcardPresent, rbacWildcardBypassedEntitlement: false,
    },
  } })
  return decision.allowed
}

async function recoverConcurrentReconciliationSign(normalized: NormalizedSignInput) {
  const result = await db.$transaction(async (tx): Promise<{ moduleDenied: true } | { value: SignReconciliationRunResult }> => {
    if (!await tx.user.findFirst({ where: { id: normalized.signedById, organizationId: normalized.organizationId, isActive: true }, select: { id: true } }))
      throw new ForbiddenError("An active workspace signer is required for sign-off recovery.")
    if (!await signModuleWriteAllowed(tx, normalized)) return { moduleDenied: true }
    const signed = await tx.reconciliationRun.findFirst({
      where: { id: normalized.runId, organizationId: normalized.organizationId }, select: SIGNED_RUN_RESULT_SELECT,
    })
    if (signed?.status === ReconciliationRunStatus.SIGNED) return { value: signedRunResult(signed, normalized, {
      created: false, committedSourceVersionHash: null,
    }) }
    throw new BusinessRuleError("Reconciliation source evidence changed; refresh before signing.")
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
  if ("moduleDenied" in result) throw new ForbiddenError("Reconciliation module write access is unavailable.")
  return result.value
}

function signedRunResult(
  run: StoredSignedRun,
  normalized: NormalizedSignInput,
  options: {
    created: boolean
    committedSourceVersionHash: string | null
  },
): SignReconciliationRunResult {
  const certificatePayload = metadataRecord(run.certificatePayload)
  const metadata = metadataRecord(run.metadata)
  const payloadSourceVersionHash = stringField(
    certificatePayload.sourceVersionHash,
  )
  const metadataSourceVersionHash = stringField(
    metadata.signedSourceVersionHash,
  )
  if (
    payloadSourceVersionHash &&
    metadataSourceVersionHash &&
    payloadSourceVersionHash !== metadataSourceVersionHash
  ) {
    throw inconsistentSignedEvidence()
  }
  const sourceVersionHash =
    payloadSourceVersionHash ?? metadataSourceVersionHash

  // A request can wait while a later request commits first. Validate retained
  // evidence against its observation time, not the losing request's start time.
  // Newly created evidence must still agree with this request's signing clock.
  const latestSignedAt = options.created
    ? normalized.now.getTime()
    : Math.max(normalized.now.getTime(), Date.now())

  if (
    run.id !== normalized.runId ||
    run.organizationId !== normalized.organizationId ||
    run.status !== ReconciliationRunStatus.SIGNED ||
    !run.signedById?.trim() ||
    !run.signedAt ||
    Number.isNaN(run.signedAt.getTime()) ||
    run.signedAt.getTime() > latestSignedAt ||
    !run.certificateHash ||
    !/^[a-f0-9]{64}$/.test(run.certificateHash) ||
    Object.keys(certificatePayload).length === 0 ||
    certificatePayloadHash(run.certificatePayload) !== run.certificateHash ||
    run.runById === run.signedById ||
    (sourceVersionHash !== null &&
      !isPaymentReconciliationSourceVersionHash(sourceVersionHash)) ||
    (options.created &&
      (run.signedById !== normalized.signedById ||
        !options.committedSourceVersionHash ||
        sourceVersionHash !== options.committedSourceVersionHash))
  ) {
    throw inconsistentSignedEvidence()
  }

  const completedByAnotherActor =
    run.signedById !== normalized.signedById
  if (!completedByAnotherActor && normalized.expectedEvidenceRevision && certificatePayload.reviewedEvidenceRevision !== normalized.expectedEvidenceRevision)
    throw new ConflictError("The retained signature belongs to a different reviewed evidence revision.")
  if (
    !completedByAnotherActor &&
    normalized.expectedSourceVersionHash &&
    sourceVersionHash &&
    normalized.expectedSourceVersionHash !== sourceVersionHash
  ) {
    throw new BusinessRuleError(
      "Reconciliation source evidence changed; refresh before signing.",
    )
  }

  return {
    runId: run.id,
    status: ReconciliationRunStatus.SIGNED,
    outcome: completedByAnotherActor ? "ALREADY_SIGNED" : "SIGNED",
    replayed: !options.created && !completedByAnotherActor,
    completedByAnotherActor,
    certificateHash: run.certificateHash,
    sourceVersionHash,
    signedAt: run.signedAt.toISOString(),
    correlationId: normalized.correlationId,
  }
}

function requiredSignText(value: unknown, message: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new BusinessRuleError(message)
  }
  return value.trim()
}

function metadataRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function stringField(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function prismaErrorCode(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error)) return null
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

function isRawSerializationFailure(error: unknown) {
  if (prismaErrorCode(error) !== "P2010" || !error || typeof error !== "object" || !("meta" in error)) return false
  const meta = error.meta
  return !!meta && typeof meta === "object" && "code" in meta && meta.code === "40001"
}

function inconsistentSignedEvidence() {
  return new ForbiddenError(
    "Payment reconciliation signed evidence is inconsistent.",
  )
}

export async function exportReconciliationCertificate(
  input: ReconciliationCertificateExportInput,
): Promise<ReconciliationCertificateExportResult> {
  const command = reconciliationCertificateExportSchema.parse({ runId: input.runId, expectedCertificateHash: input.expectedCertificateHash,
    idempotencyKey: input.idempotencyKey, fileType: input.fileType, correlationId: input.correlationId })
  if (!hasRbacPermission(input.control.actorPermissions, "payments.reconciliation.read")) throw new ForbiddenError("Reconciliation read permission is required for certificate exports.")
  const correlationId = input.correlationId ?? randomUUID()
  const fileType = input.fileType ?? "json"
  const now = input.control.now ? new Date(input.control.now) : new Date()

  if (fileType !== "json") {
    throw new BusinessRuleError("Only JSON certificate export is enabled for this reconciliation build.")
  }

  const result = await db.$transaction(async (tx): Promise<CertificateExportTransactionResult> => {
    const actor = await tx.user.findFirst({ where: { id: input.exportedById, organizationId: input.organizationId, isActive: true }, select: { id: true } })
    if (!actor) throw new ForbiddenError("An active workspace actor is required for certificate exports.")
    const run = await loadRunForCertification(tx, input.organizationId, input.runId, now)

    if (run.status !== ReconciliationRunStatus.SIGNED || !run.certificateHash || !run.certificatePayload) {
      throw new BusinessRuleError("Only signed reconciliation runs can be exported as certificates.")
    }

    const [matchCount, exceptionCount, suspenseCount] = await Promise.all([
      tx.matchRecord.count({ where: { organizationId: input.organizationId, reconciliationRunId: run.id } }),
      tx.paymentException.count({ where: { organizationId: input.organizationId, reconciliationRunId: run.id } }),
      tx.suspenseItem.count({ where: { organizationId: input.organizationId, reconciliationRunId: run.id } }),
    ])
    const rowCount = matchCount + exceptionCount + suspenseCount
    const watermarkId = `recon-cert-${run.id}-${run.certificateHash.slice(0, 12)}`

    const decision = evaluateSensitiveAction({
      action: "payment.reconciliation.certificate.export",
      actorId: input.exportedById,
      organizationId: input.organizationId,
      actorPermissions: input.control.actorPermissions,
      resourceType: "ReconciliationRun",
      resourceId: run.id,
      lastAuthAt: input.control.lastAuthAt,
      now,
      exportContext: {
        scope: "payment-reconciliation-certificate",
        filtersHash: run.certificateHash,
        rowCount,
        fileType,
        sensitivity: "statutory",
        watermarkId,
      },
      metadata: {
        providerAccountId: run.providerAccountId,
        businessDate: run.businessDate.toISOString(),
      },
    })
    await auditSensitiveActionDecision(tx, decision)
    if (!decision.allowed) return { denied: decision }

    const currentCertificateHash = certificatePayloadHash(run.certificatePayload)
    if (currentCertificateHash !== run.certificateHash) {
      await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
        sourceCode: "PAYMENT_RECONCILIATION_CERTIFICATE_HASH_DRIFT",
        sourceId: run.id,
        periodId: run.accountingPeriodId ?? run.accountingPeriod?.id ?? null,
        periodStart: run.periodStart,
        periodEnd: run.periodEnd,
        staleReason: "Payment reconciliation certificate hash drift was detected before export.",
        previousEvidenceHash: run.certificateHash,
        newEvidenceHash: currentCertificateHash,
        correlationId,
      }, {
        actorId: input.exportedById,
        now,
      })
      return { driftError: "Reconciliation certificate hash drift detected; rerun sign-off before export." }
    }

    const sourceEvidence = await buildReconciliationEvidenceManifestInTx(tx, {
      organizationId: input.organizationId,
      providerAccountId: run.providerAccountId,
      reconciliationRunId: run.id,
      periodStart: run.periodStart,
      periodEnd: run.periodEnd,
    })
    const signedSourceHash = reconciliationCertificateSourceEvidenceHash(run.certificatePayload)
    if (!signedSourceHash || signedSourceHash !== sourceEvidence.sourceHash) {
      await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
        sourceCode: "PAYMENT_RECONCILIATION_CERTIFICATE_HASH_DRIFT",
        sourceId: run.id,
        periodId: run.accountingPeriodId ?? run.accountingPeriod?.id ?? null,
        periodStart: run.periodStart,
        periodEnd: run.periodEnd,
        staleReason: "Payment reconciliation source evidence changed after sign-off.",
        previousEvidenceHash: signedSourceHash,
        newEvidenceHash: sourceEvidence.sourceHash,
        correlationId,
      }, {
        actorId: input.exportedById,
        now,
      })
      return { driftError: "Reconciliation source evidence drift detected; rerun reconciliation and sign-off before export." }
    }

    if (run.certificateHash !== command.expectedCertificateHash) throw new ConflictError("The selected certificate changed. Reload the run before exporting.")
    const requestHash = certificatePayloadHash({ runId: run.id, certificateHash: command.expectedCertificateHash, fileType, actorId: input.exportedById, idempotencyKey: command.idempotencyKey })
    const exportKey = `reconciliation-certificate-export:${command.idempotencyKey}`
    const previous = await tx.paymentReconciliationInboxItem.findFirst({ where: { organizationId: input.organizationId, source: PaymentReconciliationInboxSource.CERTIFICATE_EXPORT, idempotencyKey: exportKey } })
    if (previous) {
      const saved = retainedCertificateExportSchema.safeParse(previous.payloadSummary)
      if (!saved.success || previous.status !== PaymentReconciliationInboxStatus.PROCESSED || certificatePayloadHash(previous.payloadSummary) !== previous.payloadHash) throw new ConflictError("Retained certificate export evidence requires review.")
      if (saved.data.requestHash !== requestHash || previous.externalId !== run.id) throw new IdempotencyConflictError("The export request identity belongs to different certificate evidence or another actor.")
      if (saved.data.result.inboxItemId !== previous.id || saved.data.result.runId !== run.id || saved.data.result.certificateHash !== run.certificateHash || sha256(saved.data.result.content) !== saved.data.result.sha256) throw new ConflictError("Retained certificate download bytes require review.")
      return { value: { ...saved.data.result, replayed: true } }
    }
    const receiptId = randomUUID()
    const payload = {
      certificate: run.certificatePayload,
      export: {
        exportedAt: now.toISOString(),
        exportedById: input.exportedById,
        correlationId,
        watermarkId,
        rowCount,
        receiptId,
        purpose: "Retained application reconciliation certificate; export does not issue a new approval or independent signer certificate",
        redaction: "raw provider payloads and secrets excluded",
      },
    }
    const content = JSON.stringify(payload, null, 2)
    const exportHash = sha256(content)

    const value: ReconciliationCertificateExportResult = { runId: run.id, fileName: `${watermarkId}-${receiptId}.json`, mimeType: "application/json", content,
      certificateHash: run.certificateHash, sha256: exportHash, watermarkId, rowCount, inboxItemId: receiptId, correlationId, replayed: false }
    const retained = asJsonObject({ kind: "RECONCILIATION_CERTIFICATE_EXPORT_V2", requestHash, result: value })
    const inbox = await tx.paymentReconciliationInboxItem.create({
      data: {
        id: receiptId,
        organizationId: input.organizationId,
        providerAccountId: run.providerAccountId,
        source: PaymentReconciliationInboxSource.CERTIFICATE_EXPORT,
        status: PaymentReconciliationInboxStatus.PROCESSED,
        idempotencyKey: exportKey,
        externalId: run.id,
        payloadHash: certificatePayloadHash(retained),
        payloadSummary: retained,
        processedAt: now,
        correlationId,
      },
      select: { id: true },
    })

    await auditReconciliationCertification(tx, {
      organizationId: input.organizationId,
      actorId: input.exportedById,
      action: "PAYMENT_RECONCILIATION_CERTIFICATE_EXPORT",
      runId: run.id,
      message: `Payment reconciliation certificate ${watermarkId} prepared for download; client storage not attested`,
      metadata: asJsonObject({
        certificateHash: run.certificateHash,
        exportHash,
        rowCount,
        watermarkId,
        correlationId,
      }),
    })
    await recordBusinessEventInTx(tx, {
      organizationId: input.organizationId,
      eventType: "payment.reconciliation.certificate.exported",
      eventSource: "SYSTEM",
      idempotencyKey: `reconciliation-run:${run.id}:certificate-export:${exportHash}`,
      actorId: input.exportedById,
      sourceType: "PAYMENT_RECONCILIATION",
      sourceId: run.id,
      documentHash: exportHash,
      payload: {
        runId: run.id,
        providerAccountId: run.providerAccountId,
        paymentRailId: run.paymentRailId,
        accountingPeriodId: run.accountingPeriodId ?? run.accountingPeriod?.id ?? null,
        certificateHash: run.certificateHash,
        exportHash,
        rowCount,
        watermarkId,
        inboxItemId: inbox.id,
        exportedById: input.exportedById,
        exportedAt: now.toISOString(),
        correlationId,
      },
      outboxMessages: [
        {
          channel: "REPORT_EXPORT",
          eventName: "payment.reconciliation.certificate.exported",
          idempotencyKey: `reconciliation-run:${run.id}:certificate-export:${exportHash}:report-export`,
          payload: {
            runId: run.id,
            certificateHash: run.certificateHash,
            exportHash,
            watermarkId,
            rowCount,
            correlationId,
          },
        },
      ],
    })

    await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
      sourceCode: "PAYMENT_RECONCILIATION_CERTIFICATE_EXPORTED",
      sourceId: run.id,
      periodId: run.accountingPeriodId ?? run.accountingPeriod?.id ?? null,
      periodStart: run.periodStart,
      periodEnd: run.periodEnd,
      staleReason: "Payment reconciliation certificate export changed certified close evidence.",
      previousEvidenceHash: run.certificateHash,
      newEvidenceHash: exportHash,
      correlationId,
    }, {
      actorId: input.exportedById,
      now,
    })

    return { value }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }).catch(error => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) throw new ConflictError("A certificate export was issued concurrently. Retry the same request.")
    throw error
  })

  if ("driftError" in result) {
    throw new BusinessRuleError(result.driftError)
  }

  if ("denied" in result && result.denied) {
    assertSensitiveActionAllowed(result.denied)
    throw new BusinessRuleError("Sensitive action denied.")
  }

  return result.value
}

