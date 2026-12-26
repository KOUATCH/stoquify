import "server-only";

import {
  CloseChecklistStatus,
  CloseEvidenceType,
  CloseFindingSeverity,
  CloseFindingStatus,
  CloseRunStatus,
  Prisma,
} from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";

import { hasRbacPermission } from "@/lib/security/rbac-permissions";
import { db } from "@/prisma/db";
import {
  BusinessRuleError,
  ConflictError,
  NotFoundError,
} from "@/services/_shared/action-errors";
import { recordBusinessEventInTx } from "@/services/events/business-event.service";
import {
  reconcileInventoryClass3,
  type InventoryClass3ReconciliationResult,
} from "@/services/inventory/inventory-valuation.service";
import type { ExportClosePackInput, GetRetainedClosePackExportInput, ListClosePackExportsInput } from "./close-assurance.schemas";
import { assertCloseAssessmentCurrent, deriveCloseAssessmentSelection, lockCloseAssessmentOrderInTx, readCloseAssessmentOrderInTx } from "./close-assessment-order.service";
import { lockCloseSourceRevisionInTx, closeSourceRevisionMatches, onlyLaterReturnsSinceSignedCloseInTx, type CloseSourceRevision } from "./close-source-revision.service";
import { lockCloseWriteAuthorityInTx, lockClosePackRetrievalAuthorityInTx } from "./close-evidence-acceptance-authority.service";

export type ClosePackExportMode = "DRAFT_NOT_CERTIFIED" | "CERTIFIED";

const PILOT_ENTITY_TYPE = "PayrollPilotCycleCertification";
const PILOT_AUDIT_ACTION = "PAYROLL_PILOT_CYCLE_CERTIFICATION_EVALUATED";
const PILOT_CERTIFIED_STATUS = "CERTIFIED_FOR_PRODUCTION_RELEASE_REVIEW";

export type ExportClosePackControl = {
  actorId?: string | null;
  actorPermissions?: readonly string[];
  lastAuthAt?: Date | number | string | null;
  now?: Date | number | string | null;
  session?: { id: string; token: string } | null;
};

export type ClosePackExportResult = {
  exportId: string;
  closeRunId: string;
  periodId: string;
  fileName: string;
  mimeType: "application/json";
  content: string;
  contentHash: string;
  /** SHA-256 of the exact UTF-8 download bytes; contentHash keeps its semantic meaning. */
  documentDigest: string;
  watermarkId: string;
  mode: ClosePackExportMode;
  isCertified: boolean;
  rowCount: number;
  generatedAt: string;
  correlationId: string;
  redactionNote: string;
  certificationLimitations: string[];
  replayed?: boolean;
  historicalNotice?: string;
};

export type ClosePackExportReceipt = {
  exportId: string;
  closeRunId: string;
  periodId: string;
  mode: ClosePackExportMode;
  isCertified: boolean;
  exportedAt: string;
  contentHash: string;
  documentDigest: string | null;
  retained: boolean;
  correlationId: string | null;
};

export type CloseCertificationInvalidationSourceCode =
  | "INVENTORY_VALUATION_ANNEX"
  | "INVENTORY_VALUATION_WRITE"
  | "INVENTORY_PHYSICAL_COUNT_VALIDATED"
  | "LEDGER_JOURNAL_POSTED"
  | "LEDGER_JOURNAL_REVERSED"
  | "SUPPLIER_CREDIT_NOTE_REVERSED"
  | "SUPPLIER_PAYMENT_RECONCILIATION_REVIEWED"
  | "PAYROLL_RUN_APPROVED"
  | "PAYSLIP_EMITTED"
  | "PAYROLL_RUN_POSTED"
  | "PAYROLL_PAYMENT_RELEASED"
  | "PAYROLL_PAYMENT_RECONCILED"
  | "PAYROLL_EMPLOYEE_BALANCE_OPENED"
  | "PAYROLL_EMPLOYEE_BALANCE_SETTLED"
  | "PAYROLL_DECLARATION_PREPARED"
  | "PAYROLL_DECLARATION_SUBMITTED"
  | "PAYROLL_DECLARATION_ACCEPTED"
  | "PAYROLL_DECLARATION_REJECTED"
  | "PAYROLL_DECLARATION_PAYMENT_DUE"
  | "PAYROLL_DECLARATION_PAID"
  | "PAYROLL_DECLARATION_RECONCILED"
  | "PAYROLL_DECLARATION_AMENDED"
  | "PAYMENT_PROVIDER_EVENT_CAPTURED"
  | "PAYMENT_PROVIDER_EVENT_REJECTED"
  | "PAYMENT_STATEMENT_IMPORT"
  | "PAYMENT_NO_ACTIVITY_EVIDENCE_CHANGED"
  | "PAYMENT_RECONCILIATION_SIGNED"
  | "PAYMENT_RECONCILIATION_CREATED"
  | "PAYMENT_RECONCILIATION_PREPARED"
  | "PAYMENT_RECONCILIATION_CERTIFICATE_EXPORTED"
  | "PAYMENT_RECONCILIATION_CERTIFICATE_HASH_DRIFT"
  | "PAYMENT_RECONCILIATION_SOURCE_REPAIRED"
  | "PAYMENT_RECONCILIATION_EXCEPTION_DECIDED"
  | "PAYMENT_SUSPENSE_POSTING"
  | "CUSTOM";

export type CloseCertificationInvalidationSourceMetadata = {
  sourceCode: CloseCertificationInvalidationSourceCode;
  ring: "FIRST_RING" | "DOMAIN_RECHECK" | "CUSTOM";
  domain: "inventory" | "ledger" | "payments" | "payroll" | "custom";
  sourceModel: string;
  sourceTable: string | null;
  sourceEventName: string;
  closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE";
};

export const CLOSE_CERTIFICATION_INVALIDATION_SOURCES = {
  INVENTORY_VALUATION_ANNEX: {
    sourceCode: "INVENTORY_VALUATION_ANNEX",
    ring: "DOMAIN_RECHECK",
    domain: "inventory",
    sourceModel: "InventoryValuationAnnex",
    sourceTable: null,
    sourceEventName: "inventory.valuation.annex.checked",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  INVENTORY_VALUATION_WRITE: {
    sourceCode: "INVENTORY_VALUATION_WRITE",
    ring: "DOMAIN_RECHECK",
    domain: "inventory",
    sourceModel: "InventoryTransaction",
    sourceTable: "inventory_transactions",
    sourceEventName: "inventory.valuation.write",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  INVENTORY_PHYSICAL_COUNT_VALIDATED: {
    sourceCode: "INVENTORY_PHYSICAL_COUNT_VALIDATED",
    ring: "DOMAIN_RECHECK",
    domain: "inventory",
    sourceModel: "StockCountSession",
    sourceTable: "stock_count_sessions",
    sourceEventName: "inventory.physical_count.validated",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  LEDGER_JOURNAL_POSTED: {
    sourceCode: "LEDGER_JOURNAL_POSTED",
    ring: "FIRST_RING",
    domain: "ledger",
    sourceModel: "JournalEntry",
    sourceTable: "journal_entries",
    sourceEventName: "ledger.journal.posted",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  LEDGER_JOURNAL_REVERSED: {
    sourceCode: "LEDGER_JOURNAL_REVERSED",
    ring: "FIRST_RING",
    domain: "ledger",
    sourceModel: "JournalEntry",
    sourceTable: "journal_entries",
    sourceEventName: "ledger.journal.reversed",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  SUPPLIER_CREDIT_NOTE_REVERSED: {
    sourceCode: "SUPPLIER_CREDIT_NOTE_REVERSED",
    ring: "FIRST_RING",
    domain: "ledger",
    sourceModel: "SupplierCreditNote",
    sourceTable: "supplier_credit_notes",
    sourceEventName: "purchase.supplier_credit.reversed",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_RUN_APPROVED: {
    sourceCode: "PAYROLL_RUN_APPROVED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollRun",
    sourceTable: "payroll_runs",
    sourceEventName: "PAYROLL_RUN_APPROVED",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYSLIP_EMITTED: {
    sourceCode: "PAYSLIP_EMITTED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollRun",
    sourceTable: "payroll_payslips",
    sourceEventName: "PAYSLIP_EMITTED",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_RUN_POSTED: {
    sourceCode: "PAYROLL_RUN_POSTED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollRun",
    sourceTable: "payroll_runs",
    sourceEventName: "payroll.run.posted",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_PAYMENT_RELEASED: {
    sourceCode: "PAYROLL_PAYMENT_RELEASED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollPaymentBatch",
    sourceTable: "payroll_payment_batches",
    sourceEventName: "payroll.payment_batch.released",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_PAYMENT_RECONCILED: {
    sourceCode: "PAYROLL_PAYMENT_RECONCILED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollPaymentBatch",
    sourceTable: "payroll_payment_batches",
    sourceEventName: "payroll.payment_batch.reconciled",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_EMPLOYEE_BALANCE_OPENED: {
    sourceCode: "PAYROLL_EMPLOYEE_BALANCE_OPENED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollEmployeeBalanceCase",
    sourceTable: "payroll_employee_balance_cases",
    sourceEventName: "payroll.employee_balance.opened",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_EMPLOYEE_BALANCE_SETTLED: {
    sourceCode: "PAYROLL_EMPLOYEE_BALANCE_SETTLED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollEmployeeBalanceEvent",
    sourceTable: "payroll_employee_balance_events",
    sourceEventName: "payroll.employee_balance.settled",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_PREPARED: {
    sourceCode: "PAYROLL_DECLARATION_PREPARED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollRun",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.prepared",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_SUBMITTED: {
    sourceCode: "PAYROLL_DECLARATION_SUBMITTED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclaration",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.submitted",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_ACCEPTED: {
    sourceCode: "PAYROLL_DECLARATION_ACCEPTED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclaration",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.accepted",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_REJECTED: {
    sourceCode: "PAYROLL_DECLARATION_REJECTED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclaration",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.rejected",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_PAYMENT_DUE: {
    sourceCode: "PAYROLL_DECLARATION_PAYMENT_DUE",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclaration",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.payment_due",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_PAID: {
    sourceCode: "PAYROLL_DECLARATION_PAID",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclaration",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.paid",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_RECONCILED: {
    sourceCode: "PAYROLL_DECLARATION_RECONCILED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclaration",
    sourceTable: "payroll_declarations",
    sourceEventName: "payroll.declaration.reconciled",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYROLL_DECLARATION_AMENDED: {
    sourceCode: "PAYROLL_DECLARATION_AMENDED",
    ring: "FIRST_RING",
    domain: "payroll",
    sourceModel: "PayrollDeclarationEvidence",
    sourceTable: "payroll_declaration_evidence",
    sourceEventName: "payroll.declaration.amended",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_PROVIDER_EVENT_CAPTURED: {
    sourceCode: "PAYMENT_PROVIDER_EVENT_CAPTURED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ProviderEvent",
    sourceTable: "provider_events",
    sourceEventName: "payment.provider_event.captured",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_PROVIDER_EVENT_REJECTED: {
    sourceCode: "PAYMENT_PROVIDER_EVENT_REJECTED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "PaymentException",
    sourceTable: "payment_exceptions",
    sourceEventName: "payment.provider_event.rejected",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_STATEMENT_IMPORT: {
    sourceCode: "PAYMENT_STATEMENT_IMPORT",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "StatementFile",
    sourceTable: "statement_files",
    sourceEventName: "payment.statement.imported",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_NO_ACTIVITY_EVIDENCE_CHANGED: {
    sourceCode: "PAYMENT_NO_ACTIVITY_EVIDENCE_CHANGED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationNoActivityEvidence",
    sourceTable: "reconciliation_no_activity_evidence",
    sourceEventName: "payment.no_activity.evidence_changed",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_SIGNED: {
    sourceCode: "PAYMENT_RECONCILIATION_SIGNED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.signed",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_CREATED: {
    sourceCode: "PAYMENT_RECONCILIATION_CREATED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.created",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_PREPARED: {
    sourceCode: "PAYMENT_RECONCILIATION_PREPARED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.prepared",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_CERTIFICATE_EXPORTED: {
    sourceCode: "PAYMENT_RECONCILIATION_CERTIFICATE_EXPORTED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.certificate.exported",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_CERTIFICATE_HASH_DRIFT: {
    sourceCode: "PAYMENT_RECONCILIATION_CERTIFICATE_HASH_DRIFT",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.certificate.hash_drift_detected",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_SUSPENSE_POSTING: {
    sourceCode: "PAYMENT_SUSPENSE_POSTING",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "SuspenseItem",
    sourceTable: "suspense_items",
    sourceEventName: "payment.reconciliation.suspense.posted",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_SOURCE_REPAIRED: {
    sourceCode: "PAYMENT_RECONCILIATION_SOURCE_REPAIRED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.source.repaired",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  PAYMENT_RECONCILIATION_EXCEPTION_DECIDED: {
    sourceCode: "PAYMENT_RECONCILIATION_EXCEPTION_DECIDED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "ReconciliationRun",
    sourceTable: "reconciliation_runs",
    sourceEventName: "payment.reconciliation.exception.decided",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
  SUPPLIER_PAYMENT_RECONCILIATION_REVIEWED: {
    sourceCode: "SUPPLIER_PAYMENT_RECONCILIATION_REVIEWED",
    ring: "FIRST_RING",
    domain: "payments",
    sourceModel: "SupplierPayment",
    sourceTable: "supplier_payments",
    sourceEventName: "supplier.payment.reconciliation.reviewed",
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  },
} as const satisfies Record<
  Exclude<CloseCertificationInvalidationSourceCode, "CUSTOM">,
  CloseCertificationInvalidationSourceMetadata
>;
export type CloseCertificationInvalidationInput = {
  closeRunId: string;
  closePackExportId?: string | null;
  sourceCode?: CloseCertificationInvalidationSourceCode;
  sourceModel: string;
  sourceId?: string | null;
  sourceEventName: string;
  staleReason: string;
  previousEvidenceHash?: string | null;
  newEvidenceHash?: string | null;
  correlationId?: string | null;
};

export type CloseCertificationInvalidationResult = {
  closeRunId: string;
  closePackExportId: string | null;
  businessEventId: string;
  staleReason: string;
};

export type RecordCloseCertificationInvalidationsForSourceInput = {
  sourceCode: Exclude<CloseCertificationInvalidationSourceCode, "CUSTOM">;
  sourceId?: string | null;
  closeRunId?: string | null;
  closePackExportId?: string | null;
  periodId?: string | null;
  periodIds?: readonly string[];
  periodStart?: Date | string | null;
  periodEnd?: Date | string | null;
  staleReason: string;
  previousEvidenceHash?: string | null;
  newEvidenceHash?: string | null;
  correlationId?: string | null;
};

export type RecordCloseCertificationInvalidationsForSourceResult = {
  invalidatedCount: number;
  results: CloseCertificationInvalidationResult[];
};
type InventoryAnnexFreshness = {
  status: "FRESH" | "MISSING" | "STALE" | "BLOCKED" | "UNAVAILABLE";
  sourceModel: "InventoryValuationAnnex";
  sourceId: string;
  sourceEventName: "inventory.valuation.annex.checked";
  staleReason: string | null;
  previousEvidenceHash: string | null;
  newEvidenceHash: string | null;
  savedAnnex: Record<string, unknown> | null;
  currentAnnex: Record<string, unknown> | null;
  certificationBlocker: string | null;
  detectedAt: string;
};

type PilotCertificationAnnex = {
  status: string | null;
  auditLogRef: string | null;
  payrollRunRef: string | null;
  certificateHash: string | null;
  generatedAt: string | null;
  blockerCount: number;
  blockerCodes: string[];
  missingSignoffRoles: string[];
  expectedAdapterChaosReleaseGateHash: string | null;
  proofBackfillAdapterChaosMatchesExpected: boolean | null;
  closePeriodPayrollRunCount: number;
  applicability?: "REQUIRED" | "NO_RECORDED_PAYROLL_PERIOD";
  closePeriodPayrollPeriodCount?: number;
  runCertificates?: PilotCertificationAnnex[];
};

type PilotCertificationEvidence = {
  annex: PilotCertificationAnnex;
  certificationBlockers: string[];
};

type PilotAuditRow = {
  id: string;
  entityId: string;
  changes: Prisma.JsonValue | null;
  createdAt: Date;
};

const OPEN_FINDING_STATUSES = [
  CloseFindingStatus.OPEN,
  CloseFindingStatus.ASSIGNED,
  CloseFindingStatus.IN_REVIEW,
  CloseFindingStatus.REOPENED,
] as const;

const HIGH_RISK_CHECKLIST_STATUSES = [
  CloseChecklistStatus.FAILED,
  CloseChecklistStatus.UNAVAILABLE,
] as const;

const CRITICAL_EVIDENCE_TYPES: readonly CloseEvidenceType[] = [
  CloseEvidenceType.REPORT_EXPORT,
  CloseEvidenceType.RECONCILIATION_CERTIFICATE,
  CloseEvidenceType.DATA_TRUST_CERTIFICATE,
];

const TRUST_LEVEL_RANK: Record<string, number> = {
  T0: 0,
  T1: 1,
  T2: 2,
  T3: 3,
  T4: 4,
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;

  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
}

function sha256(value: string) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function jsonObject(value: Record<string, unknown>): Prisma.InputJsonObject {
  return value as Prisma.InputJsonObject;
}

function iso(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : null;
}

function decimalNumber(
  value: Prisma.Decimal | number | string | null | undefined,
) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  return Number(value);
}

function metadataRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function stringOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function booleanOrNull(value: unknown) {
  return typeof value === "boolean" ? value : null;
}

function numberOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
}

function redactClosePackEvidenceRef(value?: string | null) {
  if (!value) return null;
  return `redacted:${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
}

function sensitiveMetadataKey(key: string) {
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    compact.includes("secret") ||
    compact.includes("token") ||
    compact.includes("password") ||
    compact.includes("credential") ||
    compact.includes("apikey") ||
    compact.includes("authorization") ||
    compact === "auth" ||
    compact === "authheader" ||
    compact === "payload" ||
    compact.includes("providerpayload") ||
    compact.includes("rawpayload") ||
    compact.includes("rawprovider") ||
    compact.includes("authoritypayload") ||
    compact.includes("auditpayload") ||
    compact.includes("salaryamount") ||
    compact.includes("personlevelamounts") ||
    compact.includes("employeeid") ||
    compact.includes("paymentdestination")
  );
}

function redactedMetadataValue(value: unknown) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim()) {
    return redactClosePackEvidenceRef(value);
  }
  if (Array.isArray(value)) return value.length ? "redacted" : [];
  if (typeof value === "object") return "redacted";
  return "redacted";
}

function redactSensitiveMetadata(
  value: unknown,
  parentKey = "",
  depth = 0,
): unknown {
  if (sensitiveMetadataKey(parentKey)) return redactedMetadataValue(value);
  if (value === null || value === undefined) return value;
  if (depth > 8) return "redacted";
  if (Array.isArray(value)) {
    return value.map((entry) =>
      redactSensitiveMetadata(entry, parentKey, depth + 1),
    );
  }
  if (typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      redactSensitiveMetadata(entry, key, depth + 1),
    ]),
  );
}

function closePackTrustLevelFromMetadata(value: unknown) {
  const trustLevel = stringOrNull(metadataRecord(value).trustLevel);
  return trustLevel && TRUST_LEVEL_RANK[trustLevel] !== undefined
    ? trustLevel
    : null;
}

function closePackTrustRank(value: unknown) {
  const trustLevel = closePackTrustLevelFromMetadata(value);
  return trustLevel ? TRUST_LEVEL_RANK[trustLevel] ?? -1 : -1;
}

function auditPayloadAfter(row: PilotAuditRow | null) {
  const changes = metadataRecord(row?.changes);
  const after = metadataRecord(changes.after);
  return Object.keys(after).length > 0 ? after : changes;
}

function dateOrNull(value: Date | string | null | undefined) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sourceMetadataForInput(
  input: CloseCertificationInvalidationInput,
): CloseCertificationInvalidationSourceMetadata {
  if (input.sourceCode && input.sourceCode !== "CUSTOM")
    return CLOSE_CERTIFICATION_INVALIDATION_SOURCES[input.sourceCode];

  const matchedSource = Object.values(
    CLOSE_CERTIFICATION_INVALIDATION_SOURCES,
  ).find(
    (source) =>
      source.sourceModel === input.sourceModel &&
      source.sourceEventName === input.sourceEventName,
  );
  if (matchedSource) return matchedSource;

  return {
    sourceCode: input.sourceCode ?? "CUSTOM",
    ring: "CUSTOM",
    domain: "custom",
    sourceModel: input.sourceModel,
    sourceTable: null,
    sourceEventName: input.sourceEventName,
    closeImpact: "CERTIFIED_CLOSE_EVIDENCE_STALE",
  };
}

function sourcePayload(source: CloseCertificationInvalidationSourceMetadata) {
  return {
    sourceCode: source.sourceCode,
    ring: source.ring,
    domain: source.domain,
    sourceModel: source.sourceModel,
    sourceTable: source.sourceTable,
    sourceEventName: source.sourceEventName,
    closeImpact: source.closeImpact,
  };
}

function stringField(value: Record<string, unknown> | null, key: string) {
  const raw = value?.[key];
  return typeof raw === "string" && raw.trim() ? raw : null;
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
  };
}

function inventoryAnnexFromResult(
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
  result: InventoryClass3ReconciliationResult,
  asOf: string,
) {
  return {
    organizationId: run.organizationId,
    accountingPeriodId: run.periodId,
    asOf,
    valuationMethod: "WEIGHTED_AVERAGE",
    sourceCounts: result.sourceCounts,
    class3LedgerBalanceTotal: result.ledgerClass3Value,
    inventorySubledgerValueTotal: result.inventoryValue,
    mismatchAmount: result.driftAmount,
    sourceHash: result.evidenceHash,
    evidenceHashVersion: result.evidenceHashVersion,
    observationHash: result.reportHash,
    recordedThrough: result.recordedThrough,
    blockerStatus:
      result.status === "PASSED" ? "PASSED" : "INVENTORY_VALUATION_MISMATCH",
    failures: result.failures.map((failure) => ({
      type: failure.type,
      severity: failure.severity,
      message: failure.message,
      metadata: failure.metadata,
    })),
  };
}

function savedInventoryAnnex(
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
) {
  const raw = metadataRecord(run.metadata).inventoryValuationAnnex;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function savedInventoryEvidence(
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
) {
  return (
    run.evidenceItems.find(
      (item) => item.sourceType === "InventoryValuationAnnex",
    ) ?? null
  );
}

function savedPayrollFinanceForecastProof(
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
) {
  const raw = metadataRecord(run.metadata).payrollFinanceForecastProof;
  const savedProof = redactedPayrollFinanceForecastProof(raw);
  if (savedProof) return savedProof;

  const evidenceMetadata = run.evidenceItems.find(
    (item) => item.sourceType === "PayrollFinanceForecastProof",
  )?.metadata;
  return redactedPayrollFinanceForecastProof(evidenceMetadata);
}

function redactedPayrollFinanceForecastProof(value: unknown) {
  const raw = metadataRecord(value);
  if (Object.keys(raw).length === 0) return null;
  const blockerCodes = stringArray(raw.blockerCodes);

  return {
    status: stringOrNull(raw.status),
    authoritative: booleanOrNull(raw.authoritative),
    reasonCode: stringOrNull(raw.reasonCode),
    message: stringOrNull(raw.message),
    horizonStart: stringOrNull(raw.horizonStart),
    horizonEnd: stringOrNull(raw.horizonEnd),
    upcomingNetPayAmount: numberOrNull(raw.upcomingNetPayAmount),
    upcomingStatutoryLiabilityAmount: numberOrNull(
      raw.upcomingStatutoryLiabilityAmount,
    ),
    totalUpcomingAmount: numberOrNull(raw.totalUpcomingAmount),
    payrollPeriodCount: numberOrNull(raw.payrollPeriodCount),
    payrollRunCount: numberOrNull(raw.payrollRunCount),
    paymentBatchCount: numberOrNull(raw.paymentBatchCount),
    declarationCount: numberOrNull(raw.declarationCount),
    sourceLinkCount: numberOrNull(raw.sourceLinkCount),
    evidenceHashCount: numberOrNull(raw.evidenceHashCount),
    certifiedInputRunCount: numberOrNull(raw.certifiedInputRunCount),
    certifiedInputProofHashCount: numberOrNull(
      raw.certifiedInputProofHashCount,
    ),
    registerToLedgerRunCount: numberOrNull(raw.registerToLedgerRunCount),
    nextPayDate: stringOrNull(raw.nextPayDate),
    nextDeclarationDueDate: stringOrNull(raw.nextDeclarationDueDate),
    blockerCount: Math.max(
      blockerCodes.length,
      Array.isArray(raw.blockers) ? raw.blockers.length : 0,
    ),
    blockerCodes,
    sourceHash: stringOrNull(raw.sourceHash),
    generatedAt: stringOrNull(raw.generatedAt),
    sourceModules: stringArray(raw.sourceModules),
    personLevelAmounts: "redacted",
    personLevelAmountsRedacted: true,
    proofDisclosure: "AGGREGATE_HASH_COUNTS_ONLY",
  };
}

function redactedCloseRunMetadata(value: unknown) {
  const metadata = metadataRecord(value);
  const redactedMetadata = redactSensitiveMetadata(metadata) as Record<
    string,
    unknown
  >;
  const payrollFinanceForecastProof = redactedPayrollFinanceForecastProof(
    metadata.payrollFinanceForecastProof,
  );
  return payrollFinanceForecastProof
    ? { ...redactedMetadata, payrollFinanceForecastProof }
    : redactedMetadata;
}

function pilotCertificationEvidenceFromAudit(
  row: PilotAuditRow | null,
  closePeriodPayrollRunCount: number,
): PilotCertificationEvidence {
  const payload = auditPayloadAfter(row);
  const proofContinuity = metadataRecord(payload.proofContinuity);
  const signoff = metadataRecord(payload.signoff);
  const blockers = Array.isArray(payload.blockers) ? payload.blockers : [];
  const blockerCodes = blockers
    .map((blocker) => stringOrNull(metadataRecord(blocker).code))
    .filter((code): code is string => Boolean(code));
  const missingSignoffRoles = stringArray(signoff.missingRoles);
  const annex: PilotCertificationAnnex = {
    status: stringOrNull(payload.status),
    auditLogRef: redactClosePackEvidenceRef(row?.id),
    payrollRunRef: redactClosePackEvidenceRef(row?.entityId),
    certificateHash: stringOrNull(payload.certificateHash),
    generatedAt: stringOrNull(payload.generatedAt),
    blockerCount: blockers.length,
    blockerCodes,
    missingSignoffRoles,
    expectedAdapterChaosReleaseGateHash: stringOrNull(
      proofContinuity.expectedAdapterChaosReleaseGateHash,
    ),
    proofBackfillAdapterChaosMatchesExpected: booleanOrNull(
      proofContinuity.proofBackfillAdapterChaosMatchesExpected,
    ),
    closePeriodPayrollRunCount,
  };
  const certificationBlockers: string[] = [];

  if (closePeriodPayrollRunCount === 0) {
    certificationBlockers.push(
      "No payroll run belongs to this close period for pilot-cycle certification.",
    );
  } else if (!row) {
    certificationBlockers.push(
      "Persisted payroll pilot-cycle certification evidence is missing for this close period.",
    );
  }

  if (row) {
    if (annex.status !== PILOT_CERTIFIED_STATUS) {
      certificationBlockers.push(
        "Persisted payroll pilot-cycle certification is not certified for production release review.",
      );
    }
    if (!annex.certificateHash) {
      certificationBlockers.push(
        "Persisted payroll pilot-cycle certification is missing a certificate hash.",
      );
    }
    if (annex.blockerCount > 0) {
      certificationBlockers.push(
        `${annex.blockerCount} payroll pilot-cycle certification blocker(s) remain open.`,
      );
    }
    if (annex.missingSignoffRoles.length > 0) {
      certificationBlockers.push(
        `Payroll pilot-cycle certification is missing signoff from ${annex.missingSignoffRoles.join(", ")}.`,
      );
    }
    if (!annex.expectedAdapterChaosReleaseGateHash) {
      certificationBlockers.push(
        "Payroll pilot-cycle certification is missing adapter chaos release-gate proof.",
      );
    }
    if (annex.proofBackfillAdapterChaosMatchesExpected !== true) {
      certificationBlockers.push(
        "Payroll pilot-cycle proof-backfill adapter chaos continuity is not proven.",
      );
    }
  }

  return { annex, certificationBlockers };
}

async function loadPilotCertificationEvidenceForCloseRun(
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
  tx: Prisma.TransactionClient | typeof db,
): Promise<PilotCertificationEvidence> {
  // Applicability follows retained period records, never module selection. Include
  // overlapping dates so a missing/wrong accounting link cannot hide payroll.
  const periods = await tx.payrollPeriod.findMany({
    where: {
      organizationId: run.organizationId,
      OR: [
        { accountingPeriodId: run.periodId },
        { periodStart: { lte: run.period.endDate }, periodEnd: { gte: run.period.startDate } },
      ],
    },
    select: { id: true, accountingPeriodId: true },
    orderBy: { id: "asc" },
  });
  if (periods.length === 0) {
    return {
      annex: {
        ...pilotCertificationEvidenceFromAudit(null, 0).annex,
        status: "NOT_APPLICABLE",
        applicability: "NO_RECORDED_PAYROLL_PERIOD",
        closePeriodPayrollPeriodCount: 0,
        runCertificates: [],
      },
      certificationBlockers: [],
    };
  }
  const payrollRuns = await tx.payrollRun.findMany({
    where: {
      organizationId: run.organizationId,
      deletedAt: null,
      payrollPeriod: { organizationId: run.organizationId, id: { in: periods.map(period => period.id) } },
    },
    select: { id: true, payrollPeriodId: true },
    orderBy: { id: "asc" },
  });
  const audits = payrollRuns.length ? await tx.auditLog.findMany({
    where: {
      organizationId: run.organizationId,
      entityType: PILOT_ENTITY_TYPE,
      action: PILOT_AUDIT_ACTION,
      entityId: { in: payrollRuns.map(payrollRun => payrollRun.id) },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, entityId: true, changes: true, createdAt: true },
  }) : [];
  const latestByRun = new Map<string, PilotAuditRow>();
  for (const audit of audits) if (!latestByRun.has(audit.entityId)) latestByRun.set(audit.entityId, audit);
  const evidence = payrollRuns.map(payrollRun => {
    const result = pilotCertificationEvidenceFromAudit(latestByRun.get(payrollRun.id) ?? null, 1);
    result.annex.payrollRunRef = redactClosePackEvidenceRef(payrollRun.id);
    return result;
  });
  const certificationBlockers = evidence.flatMap((item, index) =>
    item.certificationBlockers.map(blocker => "Payroll run " + (index + 1) + ": " + blocker),
  );
  const periodsWithRuns = new Set(payrollRuns.map(payrollRun => payrollRun.payrollPeriodId));
  const missingRuns = periods.filter(period => !periodsWithRuns.has(period.id)).length;
  if (missingRuns > 0) certificationBlockers.push(
    missingRuns + " payroll period(s) have no retained payroll run for pilot-cycle certification.",
  );
  const unlinkedPeriods = periods.filter(period => period.accountingPeriodId !== run.periodId).length;
  if (unlinkedPeriods > 0) certificationBlockers.push(
    unlinkedPeriods + " overlapping payroll period(s) require a matching accounting-period link before certification.",
  );
  return {
    annex: {
      ...(evidence.length === 1 ? evidence[0].annex : pilotCertificationEvidenceFromAudit(null, payrollRuns.length).annex),
      status: certificationBlockers.length > 0 ? "BLOCKED" : PILOT_CERTIFIED_STATUS,
      applicability: "REQUIRED",
      closePeriodPayrollPeriodCount: periods.length,
      closePeriodPayrollRunCount: payrollRuns.length,
      blockerCount: certificationBlockers.length,
      runCertificates: evidence.map(item => item.annex),
    },
    certificationBlockers,
  };
}

async function evaluateInventoryAnnexFreshness(
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
  tx: Prisma.TransactionClient | typeof db,
  detectedAt: string,
): Promise<InventoryAnnexFreshness> {
  const savedAnnex = savedInventoryAnnex(run);
  const inventoryEvidence = savedInventoryEvidence(run);
  const previousEvidenceHash =
    stringField(savedAnnex, "sourceHash") ??
    inventoryEvidence?.sourceHash ??
    null;
  const sourceId = run.periodId;

  if (!savedAnnex || !inventoryEvidence || !previousEvidenceHash) {
    return {
      status: "MISSING",
      sourceModel: "InventoryValuationAnnex",
      sourceId,
      sourceEventName: "inventory.valuation.annex.checked",
      staleReason:
        "Inventory valuation annex evidence is missing from the persisted close run.",
      previousEvidenceHash,
      newEvidenceHash: null,
      savedAnnex,
      currentAnnex: null,
      certificationBlocker: "Inventory valuation annex evidence is missing.",
      detectedAt,
    };
  }

  if (savedAnnex.evidenceHashVersion !== 1) {
    return {
      status: "MISSING", sourceModel: "InventoryValuationAnnex", sourceId,
      sourceEventName: "inventory.valuation.annex.checked",
      staleReason: "Inventory valuation evidence predates the source-fingerprint contract. Run a new close assessment.",
      previousEvidenceHash, newEvidenceHash: null, savedAnnex, currentAnnex: null,
      certificationBlocker: "Inventory valuation evidence must be regenerated with a current source fingerprint.",
      detectedAt,
    };
  }

  if (stringField(savedAnnex, "blockerStatus") !== "PASSED") {
    return {
      status: "BLOCKED",
      sourceModel: "InventoryValuationAnnex",
      sourceId,
      sourceEventName: "inventory.valuation.annex.checked",
      staleReason: `Saved inventory valuation annex status is ${stringField(savedAnnex, "blockerStatus") ?? "unknown"}.`,
      previousEvidenceHash,
      newEvidenceHash: previousEvidenceHash,
      savedAnnex,
      currentAnnex: null,
      certificationBlocker: "Inventory valuation annex is blocked.",
      detectedAt,
    };
  }

  let current: InventoryClass3ReconciliationResult;
  try {
    current = await reconcileInventoryClass3(
      {
        organizationId: run.organizationId,
        periodId: run.periodId,
        currency: run.organization.currency ?? "XAF",
      },
      tx,
    );
  } catch {
    const message = "Inventory valuation annex could not be refreshed.";
    return {
      status: "UNAVAILABLE",
      sourceModel: "InventoryValuationAnnex",
      sourceId,
      sourceEventName: "inventory.valuation.annex.checked",
      staleReason: message,
      previousEvidenceHash,
      newEvidenceHash: null,
      savedAnnex,
      currentAnnex: null,
      certificationBlocker:
        "Inventory valuation annex freshness could not be verified.",
      detectedAt,
    };
  }

  const currentAnnex = inventoryAnnexFromResult(run, current, detectedAt);
  if (current.status !== "PASSED") {
    return {
      status: "BLOCKED",
      sourceModel: "InventoryValuationAnnex",
      sourceId,
      sourceEventName: "inventory.valuation.annex.checked",
      staleReason:
        current.failures[0]?.message ??
        "Current inventory valuation reconciliation is blocked.",
      previousEvidenceHash,
      newEvidenceHash: current.evidenceHash,
      savedAnnex,
      currentAnnex,
      certificationBlocker:
        "Current inventory valuation reconciliation is blocked.",
      detectedAt,
    };
  }

  if (
    previousEvidenceHash !== current.evidenceHash ||
    inventoryEvidence.sourceHash !== current.evidenceHash
  ) {
    return {
      status: "STALE",
      sourceModel: "InventoryValuationAnnex",
      sourceId,
      sourceEventName: "inventory.valuation.annex.checked",
      staleReason:
        "Inventory valuation annex hash changed after close readiness was captured.",
      previousEvidenceHash,
      newEvidenceHash: current.evidenceHash,
      savedAnnex,
      currentAnnex,
      certificationBlocker: "Inventory valuation annex evidence is stale.",
      detectedAt,
    };
  }

  return {
    status: "FRESH",
    sourceModel: "InventoryValuationAnnex",
    sourceId,
    sourceEventName: "inventory.valuation.annex.checked",
    staleReason: null,
    previousEvidenceHash,
    newEvidenceHash: current.evidenceHash,
    savedAnnex,
    currentAnnex,
    certificationBlocker: null,
    detectedAt,
  };
}

function requireFreshControl(control: ExportClosePackControl, now: Date) {
  const lastAuthAt = control.lastAuthAt
    ? new Date(control.lastAuthAt).getTime()
    : 0;
  if (!control.actorId || !Number.isFinite(lastAuthAt) || !lastAuthAt || !Number.isFinite(now.getTime()) || now.getTime() < lastAuthAt || now.getTime() - lastAuthAt > 5 * 60 * 1000) {
    throw new BusinessRuleError(
      "Fresh authentication is required to certify a close pack.",
      "FRESH_AUTH_REQUIRED",
    );
  }
}

function assertExportPermission(
  mode: ClosePackExportMode,
  control: ExportClosePackControl,
) {
  const permission =
    mode === "CERTIFIED"
      ? "accounting.close.certify"
      : "accounting.close.export";
  if (!hasRbacPermission(control.actorPermissions ?? [], permission)) {
    throw new BusinessRuleError(`Missing ${permission} permission.`);
  }
}

function exportMode(input: ExportClosePackInput): ClosePackExportMode {
  return input.mode ?? "DRAFT_NOT_CERTIFIED";
}

function certificationLimitations(mode: ClosePackExportMode) {
  return mode === "CERTIFIED"
    ? [
        "System-certified close pack only; statutory filings still require qualified expert validation.",
        "Automatic recertification triggers are limited to the captured close-run snapshot in this slice.",
      ]
    : [
        "Draft close pack is not certified and may include unresolved blockers.",
        "System evidence pack only; statutory filings still require qualified expert validation.",
      ];
}

function certificationBlockers(
  run: Awaited<ReturnType<typeof loadCloseRunForPack>>,
  mode: ClosePackExportMode,
  inventoryFreshness?: InventoryAnnexFreshness,
  pilotCertification?: PilotCertificationEvidence,
) {
  if (!run) return ["Close run not found."];

  const blockers: string[] = [];
  const openHighRiskFindings = run.findings.filter(
    (finding) =>
      OPEN_FINDING_STATUSES.includes(
        finding.status as (typeof OPEN_FINDING_STATUSES)[number],
      ) &&
      (finding.severity === CloseFindingSeverity.CRITICAL ||
        finding.severity === CloseFindingSeverity.HIGH),
  );
  const failedHighRiskChecklist = run.checklistItems.filter(
    (item) =>
      HIGH_RISK_CHECKLIST_STATUSES.includes(
        item.status as (typeof HIGH_RISK_CHECKLIST_STATUSES)[number],
      ) &&
      (item.severity === CloseFindingSeverity.CRITICAL ||
        item.severity === CloseFindingSeverity.HIGH),
  );
  const availableEvidence = run.evidenceItems.filter((item) => item.available);
  const unsignedReconciliationEvidence = run.evidenceItems.filter(
    (item) =>
      item.evidenceType === CloseEvidenceType.RECONCILIATION_CERTIFICATE &&
      (!item.sourceHash || item.provenance !== "POSTED"),
  );
  const unavailableCriticalEvidence = run.evidenceItems.filter(
    (item) =>
      !item.available && CRITICAL_EVIDENCE_TYPES.includes(item.evidenceType),
  );
  const minimumTrustLevel = mode === "CERTIFIED" ? "T4" : "T3";
  const trustLevel = closePackTrustLevelFromMetadata(run.metadata);
  const trustRank = closePackTrustRank(run.metadata);

  if (metadataRecord(metadataRecord(run.metadata).staleState).status === "EVIDENCE_STALE")
    blockers.push("A recorded change invalidated close certification evidence. Run a new close assessment.");
  if (run.status !== CloseRunStatus.READY)
    blockers.push(`Close run status is ${run.status}, not READY.`);
  if (trustRank < TRUST_LEVEL_RANK[minimumTrustLevel])
    blockers.push(
      `${mode === "CERTIFIED" ? "Certified" : "Draft"} close pack requires at least ${minimumTrustLevel} data trust; current close run trust level is ${trustLevel ?? "missing"}.`,
    );
  if (run.criticalBlockerCount > 0)
    blockers.push(
      `${run.criticalBlockerCount} critical blocker(s) remain open.`,
    );
  if (run.highBlockerCount > 0)
    blockers.push(
      `${run.highBlockerCount} high-severity blocker(s) remain open.`,
    );
  if (openHighRiskFindings.length > 0)
    blockers.push(
      `${openHighRiskFindings.length} open high-risk finding(s) block certification.`,
    );
  if (failedHighRiskChecklist.length > 0)
    blockers.push(
      `${failedHighRiskChecklist.length} high-risk checklist gate(s) failed or unavailable.`,
    );
  if (availableEvidence.length === 0)
    blockers.push(
      "No available evidence items were captured for this close run.",
    );
  if (unsignedReconciliationEvidence.length > 0)
    blockers.push(
      `${unsignedReconciliationEvidence.length} reconciliation certificate reference(s) are unsigned or missing hashes.`,
    );
  if (unavailableCriticalEvidence.length > 0)
    blockers.push(
      `${unavailableCriticalEvidence.length} critical evidence reference(s) are unavailable.`,
    );
  if (inventoryFreshness?.certificationBlocker)
    blockers.push(inventoryFreshness.certificationBlocker);
  if (pilotCertification?.certificationBlockers.length)
    blockers.push(...pilotCertification.certificationBlockers);

  return blockers;
}

async function lockCloseRunEvidenceInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  closeRunId: string,
) {
  // Source writers take their domain locks before reaching this boundary. The
  // certifier only reads those sources; both paths lock the run before exports.
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM "close_runs"
    WHERE "organizationId" = ${organizationId} AND "id" = ${closeRunId}
    FOR NO KEY UPDATE
  `);
  if (rows.length === 0) throw new NotFoundError("Close run not found");
}

async function loadCloseRunForPack(
  organizationId: string,
  closeRunId: string,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  return tx.closeRun.findFirst({
    where: { id: closeRunId, organizationId, period: { organizationId } },
    include: {
      organization: {
        select: {
          id: true,
          name: true,
          country: true,
          currency: true,
          timezone: true,
          defaultLocale: true,
        },
      },
      period: {
        select: {
          id: true,
          name: true,
          status: true,
          startDate: true,
          endDate: true,
        },
      },
      checklistItems: { orderBy: [{ domain: "asc" }, { key: "asc" }] },
      findings: { orderBy: [{ severity: "desc" }, { createdAt: "asc" }] },
      evidenceItems: {
        orderBy: [{ evidenceType: "asc" }, { createdAt: "asc" }],
      },
      comments: { orderBy: { createdAt: "asc" } },
      reviews: { orderBy: { createdAt: "asc" } },
    },
  });
}

async function loadClosePackAuditExcerpt(
  tx: Prisma.TransactionClient,
  organizationId: string,
  closeRunId: string,
) {
  return tx.ledgerAuditEvent.findMany({
    where: {
      organizationId,
      OR: [
        { resourceType: "CloseRun", resourceId: closeRunId },
        { resourceType: "ClosePackExport" },
        {
          action: {
            in: [
              "CLOSE_ASSURANCE_RUN_COMPLETED",
              "CLOSE_ASSURANCE_RUN_BLOCKED",
              "CLOSE_ASSURANCE_FINDING_ASSIGNED",
              "CLOSE_ASSURANCE_FINDING_RESOLVED",
              "CLOSE_ACCOUNTANT_REVIEW_UPDATED",
              "CLOSE_CERTIFICATION_EVIDENCE_STALE",
            ],
          },
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 12,
    select: {
      id: true,
      action: true,
      actorId: true,
      resourceType: true,
      resourceId: true,
      message: true,
      metadata: true,
      createdAt: true,
    },
  });
}

type CloseRunForPack = NonNullable<
  Awaited<ReturnType<typeof loadCloseRunForPack>>
>;
type ClosePackEvidenceItem = CloseRunForPack["evidenceItems"][number];
type ClosePackChecklistItem = CloseRunForPack["checklistItems"][number];
type ClosePackAuditExcerpt = Awaited<
  ReturnType<typeof loadClosePackAuditExcerpt>
>;

function evidenceText(item: ClosePackEvidenceItem) {
  return [
    item.evidenceType,
    item.sourceTable,
    item.sourceType,
    item.sourceId,
    item.sourceLabel,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function checklistText(item: ClosePackChecklistItem) {
  return [item.domain, item.key, item.label, item.detail]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function evidenceRefs(items: ClosePackEvidenceItem[]) {
  return items.map((item) => ({
    id: item.id,
    evidenceType: item.evidenceType,
    sourceTable: item.sourceTable,
    sourceType: item.sourceType,
    sourceId: item.sourceId,
    sourceLabel: item.sourceLabel,
    sourceDate: iso(item.sourceDate),
    sourceHash: item.sourceHash,
    provenance: item.provenance,
    available: item.available,
    correlationId: item.correlationId,
  }));
}

function matchedEvidence(run: CloseRunForPack, terms: string[]) {
  return run.evidenceItems.filter((item) => {
    const text = evidenceText(item);
    return terms.some((term) => text.includes(term));
  });
}

function matchedChecklist(run: CloseRunForPack, terms: string[]) {
  return run.checklistItems.filter((item) => {
    const text = checklistText(item);
    return terms.some((term) => text.includes(term));
  });
}

function availabilitySummary(
  label: string,
  evidenceItems: ClosePackEvidenceItem[],
  checklistItems: ClosePackChecklistItem[],
) {
  return {
    status:
      evidenceItems.length > 0 || checklistItems.length > 0
        ? "CAPTURED_IN_CLOSE_RUN"
        : "NOT_CAPTURED_IN_CLOSE_RUN",
    evidenceCount: evidenceItems.length,
    checklistGateCount: checklistItems.length,
    sourceHashes: evidenceItems
      .map((item) => item.sourceHash)
      .filter((hash): hash is string => Boolean(hash)),
    limitation:
      evidenceItems.length > 0 || checklistItems.length > 0
        ? null
        : `${label} evidence was not captured in this close-run snapshot.`,
  };
}

function closePackRowCount(
  run: CloseRunForPack,
  auditLogExcerpt: ClosePackAuditExcerpt,
) {
  return (
    run.checklistItems.length +
    run.findings.length +
    run.evidenceItems.length +
    run.reviews.length +
    run.comments.length +
    auditLogExcerpt.length
  );
}

function closePackEvidenceSummaries(
  run: CloseRunForPack,
  auditLogExcerpt: ClosePackAuditExcerpt,
) {
  const ledgerChecklist = matchedChecklist(run, ["ledger"]);
  const ledgerEvidence = matchedEvidence(run, ["ledger", "journal"]);
  const trialBalanceEvidence = matchedEvidence(run, [
    "trialbalance",
    "trial balance",
  ]);
  const reconciliationCertificates = run.evidenceItems.filter(
    (item) =>
      item.evidenceType === CloseEvidenceType.RECONCILIATION_CERTIFICATE,
  );
  const signedReconciliationCertificates = reconciliationCertificates.filter(
    (item) => item.sourceHash && item.provenance === "POSTED",
  );
  const suspenseEvidence = run.evidenceItems.filter(
    (item) => item.evidenceType === CloseEvidenceType.SUSPENSE_ITEM,
  );
  const openFindings = run.findings.filter((finding) =>
    OPEN_FINDING_STATUSES.includes(
      finding.status as (typeof OPEN_FINDING_STATUSES)[number],
    ),
  );
  const resolvedFindings = run.findings.filter(
    (finding) =>
      finding.status === CloseFindingStatus.RESOLVED ||
      finding.status === CloseFindingStatus.WAIVED_WITH_APPROVAL,
  );
  const arApTerms = [
    "accounts receivable",
    "accounts payable",
    "receivable",
    "payable",
    "ar",
    "ap",
  ];
  const taxVatTerms = ["tax", "vat", "tva", "declaration", "statutory"];
  const arApEvidence = matchedEvidence(run, arApTerms);
  const arApChecklist = matchedChecklist(run, arApTerms);
  const taxVatEvidence = matchedEvidence(run, taxVatTerms);
  const taxVatChecklist = matchedChecklist(run, taxVatTerms);
  const inventoryEvidence = matchedEvidence(run, ["inventory", "valuation"]);
  const inventoryChecklist = matchedChecklist(run, ["inventory", "valuation"]);

  return {
    dataTrust: {
      closeRunTrustLevel: closePackTrustLevelFromMetadata(run.metadata),
      draftMinimumTrustLevel: "T3",
      certifiedTargetTrustLevel: "T4",
    },
    ledgerReconciliationSummary: {
      checklistGateCount: ledgerChecklist.length,
      evidenceCount: ledgerEvidence.length,
      failedOrUnavailableHighRiskGateCount: ledgerChecklist.filter(
        (item) =>
          HIGH_RISK_CHECKLIST_STATUSES.includes(
            item.status as (typeof HIGH_RISK_CHECKLIST_STATUSES)[number],
          ) &&
          (item.severity === CloseFindingSeverity.CRITICAL ||
            item.severity === CloseFindingSeverity.HIGH),
      ).length,
      evidence: evidenceRefs(ledgerEvidence),
    },
    trialBalanceSummary: {
      evidenceCount: trialBalanceEvidence.length,
      hashes: trialBalanceEvidence
        .map((item) => item.sourceHash)
        .filter((hash): hash is string => Boolean(hash)),
      evidence: evidenceRefs(trialBalanceEvidence),
    },
    signedPaymentReconciliationRuns: evidenceRefs(
      signedReconciliationCertificates,
    ),
    reconciliationCertificateHashes: signedReconciliationCertificates
      .map((item) => item.sourceHash)
      .filter((hash): hash is string => Boolean(hash)),
    suspenseRegister: suspenseEvidence.map((item) => ({
      id: item.id,
      sourceTable: item.sourceTable,
      sourceType: item.sourceType,
      sourceId: item.sourceId,
      sourceLabel: item.sourceLabel,
      sourceDate: iso(item.sourceDate),
      sourceHash: item.sourceHash,
      available: item.available,
      unavailableReason: item.unavailableReason,
      correlationId: item.correlationId,
    })),
    exceptionSummary: {
      openFindingCount: openFindings.length,
      resolvedFindingCount: resolvedFindings.length,
      criticalOpenFindingCount: openFindings.filter(
        (finding) => finding.severity === CloseFindingSeverity.CRITICAL,
      ).length,
      highOpenFindingCount: openFindings.filter(
        (finding) => finding.severity === CloseFindingSeverity.HIGH,
      ).length,
    },
    arApSummary: availabilitySummary(
      "AR/AP",
      arApEvidence,
      arApChecklist,
    ),
    inventoryValuationSummary: availabilitySummary(
      "Inventory valuation",
      inventoryEvidence,
      inventoryChecklist,
    ),
    taxVatEvidenceSummary: availabilitySummary(
      "Tax/VAT",
      taxVatEvidence,
      taxVatChecklist,
    ),
    auditLogExcerpt: auditLogExcerpt.map((row) => ({
      id: row.id,
      action: row.action,
      actorId: row.actorId,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      message: row.message,
      metadata: redactSensitiveMetadata(row.metadata),
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

function buildClosePackPayload(
  run: CloseRunForPack,
  params: {
    exportId: string;
    mode: ClosePackExportMode;
    generatedAt: string;
    generatedById: string | null;
    watermarkId: string;
    correlationId: string;
    redactionNote: string;
    certificationLimitations: string[];
    certificationBlockers: string[];
    inventoryFreshness: InventoryAnnexFreshness;
    pilotCertification: PilotCertificationEvidence;
    auditLogExcerpt: ClosePackAuditExcerpt;
  },
) {
  return {
    kind: "AQSTOQFLOW_CLOSE_ASSURANCE_PACK",
    version: 1,
    export: {
      exportId: params.exportId,
      mode: params.mode,
      generatedAt: params.generatedAt,
      generatedById: params.generatedById,
      watermarkId: params.watermarkId,
      fileType: "json",
      correlationId: params.correlationId,
      redaction: params.redactionNote,
      certificationLimitations: params.certificationLimitations,
      certificationBlockers: params.certificationBlockers,
    },
    certificationScope: statutoryCertificationBlockerMetadata(),
    organization: run.organization,
    period: {
      id: run.period.id,
      name: run.period.name,
      status: run.period.status,
      startDate: run.period.startDate.toISOString(),
      endDate: run.period.endDate.toISOString(),
    },
    closeRun: {
      id: run.id,
      status: run.status,
      readinessScore: run.readinessScore,
      criticalBlockerCount: run.criticalBlockerCount,
      highBlockerCount: run.highBlockerCount,
      evidenceCoveragePct: decimalNumber(run.evidenceCoveragePct),
      asOf: run.asOf.toISOString(),
      startedAt: iso(run.startedAt),
      completedAt: iso(run.completedAt),
      runById: run.runById,
      correlationId: run.correlationId,
      summary: run.summary,
      provenance: run.provenance,
      metadata: redactedCloseRunMetadata(run.metadata),
    },
    annexes: {
      inventoryValuation: {
        saved: params.inventoryFreshness.savedAnnex,
        current: params.inventoryFreshness.currentAnnex,
        freshness: {
          status: params.inventoryFreshness.status,
          detectedAt: params.inventoryFreshness.detectedAt,
          staleReason: params.inventoryFreshness.staleReason,
          previousEvidenceHash: params.inventoryFreshness.previousEvidenceHash,
          newEvidenceHash: params.inventoryFreshness.newEvidenceHash,
        },
      },
      payrollFinanceForecast: {
        saved: savedPayrollFinanceForecastProof(run),
        redaction:
          "Aggregate close-pack payroll forecast proof only; person-level payroll amounts are redacted.",
      },
      pilotCycleCertification: {
        saved: params.pilotCertification.annex,
        redaction:
          "Persisted pilot-cycle certificate summary only; raw salary, person, provider, authority, and audit payloads are excluded.",
      },
    },
    checklist: run.checklistItems.map((item) => ({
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
    })),
    findings: run.findings.map((finding) => ({
      id: finding.id,
      checklistItemId: finding.checklistItemId,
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
      assignedAt: iso(finding.assignedAt),
      dueAt: iso(finding.dueAt),
      resolutionNotes: finding.resolutionNotes,
      resolvedAt: iso(finding.resolvedAt),
      resolvedById: finding.resolvedById,
      waiverRequestedById: finding.waiverRequestedById,
      waiverRequestedAt: iso(finding.waiverRequestedAt),
      waiverApprovedById: finding.waiverApprovedById,
      waiverApprovedAt: iso(finding.waiverApprovedAt),
      correlationId: finding.correlationId,
    })),
    evidenceItems: run.evidenceItems.map((item) => ({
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
      metadata:
        item.sourceType === "PayrollFinanceForecastProof"
          ? redactedPayrollFinanceForecastProof(item.metadata)
          : redactSensitiveMetadata(item.metadata),
      correlationId: item.correlationId,
    })),
    reviews: run.reviews.map((review) => ({
      id: review.id,
      status: review.status,
      reviewerId: review.reviewerId,
      openedById: review.openedById,
      reviewedAt: iso(review.reviewedAt),
      decisionNotes: review.decisionNotes,
      correlationId: review.correlationId,
      createdAt: review.createdAt.toISOString(),
    })),
    comments: run.comments.map((comment) => ({
      id: comment.id,
      findingId: comment.findingId,
      evidenceItemId: comment.evidenceItemId,
      reviewId: comment.reviewId,
      authorId: comment.authorId,
      visibility: comment.visibility,
      body: comment.body,
      correlationId: comment.correlationId,
      createdAt: comment.createdAt.toISOString(),
    })),
    summaries: {
      rowCount: closePackRowCount(run, params.auditLogExcerpt),
      availableEvidenceCount: run.evidenceItems.filter((item) => item.available)
        .length,
      openFindingCount: run.findings.filter((finding) =>
        OPEN_FINDING_STATUSES.includes(
          finding.status as (typeof OPEN_FINDING_STATUSES)[number],
        ),
      ).length,
      signedReconciliationEvidenceCount: run.evidenceItems.filter(
        (item) =>
          item.evidenceType === CloseEvidenceType.RECONCILIATION_CERTIFICATE &&
          item.sourceHash &&
          item.provenance === "POSTED",
      ).length,
      suspenseEvidenceCount: run.evidenceItems.filter(
        (item) => item.evidenceType === CloseEvidenceType.SUSPENSE_ITEM,
      ).length,
    },
    evidenceSummaries: closePackEvidenceSummaries(run, params.auditLogExcerpt),
  };
}

async function recordInvalidationEvidenceInTx(
  tx: Prisma.TransactionClient,
  run: NonNullable<Awaited<ReturnType<typeof loadCloseRunForPack>>>,
  input: CloseCertificationInvalidationInput,
  control: ExportClosePackControl,
) {
  const detectedAt = (
    control.now ? new Date(control.now) : new Date()
  ).toISOString();
  const sourceMetadata = sourceMetadataForInput(input);
  const source = sourcePayload(sourceMetadata);
  const payload = {
    closeRunId: run.id,
    closePackExportId: input.closePackExportId ?? null,
    sourceCode: source.sourceCode,
    sourceRing: source.ring,
    sourceDomain: source.domain,
    sourceTable: source.sourceTable,
    sourceModel: source.sourceModel,
    sourceId: input.sourceId ?? null,
    sourceEventName: source.sourceEventName,
    invalidationSource: source,
    staleReason: input.staleReason,
    detectedAt,
    actorId: control.actorId ?? null,
    previousEvidenceHash: input.previousEvidenceHash ?? null,
    newEvidenceHash: input.newEvidenceHash ?? null,
    correlationId: input.correlationId ?? null,
  };
  const eventHashPart = sha256(
    stableStringify({
      closeRunId: run.id,
      closePackExportId: input.closePackExportId ?? null,
      sourceCode: source.sourceCode,
      sourceModel: source.sourceModel,
      sourceId: input.sourceId ?? null,
      sourceEventName: source.sourceEventName,
      previousEvidenceHash: input.previousEvidenceHash ?? null,
      newEvidenceHash: input.newEvidenceHash ?? null,
    }),
  ).slice(7, 23);
  const eventResult = await recordBusinessEventInTx(
    tx as Parameters<typeof recordBusinessEventInTx>[0],
    {
      organizationId: run.organizationId,
      eventType: "close.certification.invalidated",
      eventSource: "SYSTEM",
      idempotencyKey: `close-certification-invalidated:${run.id}:${input.closePackExportId ?? "run"}:${eventHashPart}`,
      payload,
      actorId: control.actorId ?? undefined,
      sourceType: "MANUAL",
      sourceId: run.id,
      documentHash:
        input.newEvidenceHash ?? input.previousEvidenceHash ?? undefined,
      metadata: {
        closeRunId: run.id,
        closePackExportId: input.closePackExportId ?? null,
        sourceCode: source.sourceCode,
        sourceRing: source.ring,
        sourceDomain: source.domain,
        sourceTable: source.sourceTable,
        staleReason: input.staleReason,
        invalidationSource: source,
        correlationId: input.correlationId ?? null,
      },
      outboxMessages: [
        {
          channel: "REPORT_EXPORT",
          eventName: "close.certification.invalidated",
          idempotencyKey: `close-certification-invalidated:${run.id}:${input.closePackExportId ?? "run"}:${eventHashPart}:report-export`,
          payload,
          metadata: {
            sourceCode: source.sourceCode,
            sourceRing: source.ring,
            sourceDomain: source.domain,
            sourceModel: source.sourceModel,
            sourceEventName: source.sourceEventName,
          },
        },
      ],
    },
  );

  await tx.ledgerAuditEvent.create({
    data: {
      organizationId: run.organizationId,
      actorId: control.actorId ?? null,
      action: "CLOSE_CERTIFICATION_EVIDENCE_STALE",
      resourceType: input.closePackExportId ? "ClosePackExport" : "CloseRun",
      resourceId: input.closePackExportId ?? run.id,
      message: input.staleReason,
      metadata: jsonObject({
        ...payload,
        businessEventId: eventResult.event.id,
      }),
    },
  });

  return eventResult.event.id;
}

async function recordCloseCertificationInvalidationInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  input: CloseCertificationInvalidationInput,
  control: ExportClosePackControl = {},
  resolveCurrentExport = false,
): Promise<CloseCertificationInvalidationResult> {
  await lockCloseRunEvidenceInTx(tx, organizationId, input.closeRunId);
  const run = await loadCloseRunForPack(organizationId, input.closeRunId, tx);
  if (!run) throw new NotFoundError("Close run not found");

  const closePackExport = input.closePackExportId
    ? await tx.closePackExport.findFirst({
        where: {
          id: input.closePackExportId,
          organizationId,
          closeRunId: run.id,
        },
      })
    : resolveCurrentExport
      ? await tx.closePackExport.findFirst({
          where: { organizationId, closeRunId: run.id, isCertified: true },
          orderBy: [{ exportedAt: "desc" }, { id: "desc" }],
        })
      : null;

  // Discovery can precede a competing certification. Bind the invalidation to
  // the current export after the run lock, while preserving explicit references.
  const evidenceInput = !input.closePackExportId && closePackExport
    ? { ...input, closePackExportId: closePackExport.id }
    : input;

  const source = sourcePayload(sourceMetadataForInput(input));
  const businessEventId = await recordInvalidationEvidenceInTx(
    tx,
    run,
    evidenceInput,
    control,
  );
  const staleState = {
    status: "EVIDENCE_STALE",
    sourceCode: source.sourceCode,
    sourceRing: source.ring,
    sourceDomain: source.domain,
    sourceTable: source.sourceTable,
    sourceModel: source.sourceModel,
    sourceId: input.sourceId ?? null,
    sourceEventName: source.sourceEventName,
    invalidationSource: source,
    staleReason: input.staleReason,
    detectedAt: (control.now
      ? new Date(control.now)
      : new Date()
    ).toISOString(),
    actorId: control.actorId ?? null,
    previousEvidenceHash: input.previousEvidenceHash ?? null,
    newEvidenceHash: input.newEvidenceHash ?? null,
    businessEventId,
    correlationId: input.correlationId ?? null,
  };

  if (closePackExport) {
    await tx.closePackExport.update({
      where: { id: closePackExport.id },
      data: {
        metadata: jsonObject({
          ...metadataRecord(closePackExport.metadata),
          staleState,
          statutoryCertification: statutoryCertificationBlockerMetadata(),
        }),
      },
    });
  }

  await tx.closeRun.update({
    where: { id: run.id },
    data: {
      status:
        [CloseRunStatus.RUNNING, CloseRunStatus.READY, CloseRunStatus.CERTIFIED, CloseRunStatus.EXPORTED].some((status) => status === run.status)
          ? CloseRunStatus.BLOCKED
          : run.status,
      metadata: jsonObject({
        ...metadataRecord(run.metadata),
        staleState,
        statutoryCertification: statutoryCertificationBlockerMetadata(),
      }),
    },
  });

  return {
    closeRunId: run.id,
    closePackExportId: closePackExport?.id ?? null,
    businessEventId,
    staleReason: input.staleReason,
  };
}

export async function recordCloseCertificationInvalidation(
  organizationId: string,
  input: CloseCertificationInvalidationInput,
  control: ExportClosePackControl = {},
): Promise<CloseCertificationInvalidationResult> {
  return db.$transaction((tx) =>
    recordCloseCertificationInvalidationInTx(
      tx,
      organizationId,
      input,
      control,
    ),
  );
}

type CloseInvalidationTarget = {
  closeRunId: string;
  closePackExportId: string | null;
};

async function closeInvalidationTargetsInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  input: RecordCloseCertificationInvalidationsForSourceInput,
): Promise<CloseInvalidationTarget[]> {
  if (input.closeRunId) {
    return [
      {
        closeRunId: input.closeRunId,
        closePackExportId: input.closePackExportId ?? null,
      },
    ];
  }

  const periodStart = dateOrNull(input.periodStart);
  const periodEnd = dateOrNull(input.periodEnd);
  const periodFilters: Prisma.CloseRunWhereInput[] = [];

  if (input.periodId) periodFilters.push({ periodId: input.periodId });
  if (input.periodIds?.length) periodFilters.push({ periodId: { in: [...new Set(input.periodIds)].sort() } });
  if (periodStart && periodEnd) {
    periodFilters.push({
      period: {
        startDate: { lte: periodEnd },
        endDate: { gte: periodStart },
      },
    });
  } else if (periodStart) {
    periodFilters.push({ period: { endDate: { gte: periodStart } } });
  } else if (periodEnd) {
    periodFilters.push({ period: { startDate: { lte: periodEnd } } });
  }

  if (periodFilters.length === 0) return [];

  const runs = await tx.closeRun.findMany({
    where: {
      organizationId,
      AND: [
        { OR: periodFilters },
        {
          OR: [
            { status: { in: [CloseRunStatus.RUNNING, CloseRunStatus.READY, CloseRunStatus.CERTIFIED, CloseRunStatus.EXPORTED] } },
            // The database guard may have blocked the run earlier in this same
            // source transaction. Still retain the domain-specific audit event.
            { status: CloseRunStatus.BLOCKED, metadata: { path: ["staleState", "sourceCode"], equals: "CLOSE_SOURCE_REVISION_CHANGED" } },
            { packExports: { some: { isCertified: true } } },
          ],
        },
      ],
    },
    select: {
      id: true,
    },
    orderBy: { id: "asc" },
  });

  return runs.map((run) => ({
    closeRunId: run.id,
    closePackExportId: input.closePackExportId ?? null,
  }));
}

export async function recordCloseCertificationInvalidationsForSourceInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  input: RecordCloseCertificationInvalidationsForSourceInput,
  control: ExportClosePackControl = {},
): Promise<RecordCloseCertificationInvalidationsForSourceResult> {
  const source = CLOSE_CERTIFICATION_INVALIDATION_SOURCES[input.sourceCode];
  const targets = await closeInvalidationTargetsInTx(tx, organizationId, input);
  const results: CloseCertificationInvalidationResult[] = [];

  for (const target of targets) {
    results.push(
      await recordCloseCertificationInvalidationInTx(
        tx,
        organizationId,
        {
          closeRunId: target.closeRunId,
          closePackExportId: target.closePackExportId,
          sourceCode: source.sourceCode,
          sourceModel: source.sourceModel,
          sourceId: input.sourceId ?? null,
          sourceEventName: source.sourceEventName,
          staleReason: input.staleReason,
          previousEvidenceHash: input.previousEvidenceHash ?? null,
          newEvidenceHash: input.newEvidenceHash ?? null,
          correlationId: input.correlationId ?? null,
        },
        control,
        true,
      ),
    );
  }

  return {
    invalidatedCount: results.length,
    results,
  };
}

export async function recordCloseCertificationInvalidationsForSource(
  organizationId: string,
  input: RecordCloseCertificationInvalidationsForSourceInput,
  control: ExportClosePackControl = {},
): Promise<RecordCloseCertificationInvalidationsForSourceResult> {
  return db.$transaction((tx) =>
    recordCloseCertificationInvalidationsForSourceInTx(
      tx,
      organizationId,
      input,
      control,
    ),
  );
}

const retainedExportSelect = {
  id: true, organizationId: true, periodId: true, closeRunId: true,
  fileType: true, watermarkId: true, contentHash: true, rowCount: true, isCertified: true,
  exportedById: true, exportedAt: true, correlationId: true,
  canonicalContent: true, canonicalContentSha256: true, exportRequestHash: true,
} as const;

type RetainedExport = {
  id: string; organizationId: string; periodId: string; closeRunId: string;
  fileType: string; watermarkId: string; contentHash: string; rowCount: number; isCertified: boolean;
  exportedById: string | null; exportedAt: Date; correlationId: string | null;
  canonicalContent: string | null; canonicalContentSha256: string | null; exportRequestHash: string | null;
};

function closePackRequestHash(organizationId: string, closeRunId: string, mode: ClosePackExportMode) {
  return sha256(stableStringify({ version: 1, organizationId, closeRunId, mode }));
}

function retainedExportResult(row: RetainedExport): ClosePackExportResult {
  if (!row.canonicalContent || !row.canonicalContentSha256 || !row.exportRequestHash) {
    throw new BusinessRuleError("The original close pack document was not retained. It cannot be regenerated from this receipt.");
  }
  const invalid = () => new ConflictError("The retained close pack document failed its integrity check.");
  if (sha256(row.canonicalContent) !== row.canonicalContentSha256) throw invalid();
  let payload: Record<string, unknown>;
  try { payload = metadataRecord(JSON.parse(row.canonicalContent)); } catch { throw invalid(); }
  const exported = metadataRecord(payload.export);
  const mode: ClosePackExportMode = row.isCertified ? "CERTIFIED" : "DRAFT_NOT_CERTIFIED";
  if (!row.correlationId || payload.kind !== "AQSTOQFLOW_CLOSE_ASSURANCE_PACK" || payload.version !== 1 || row.fileType !== "json" ||
      metadataRecord(payload.organization).id !== row.organizationId || metadataRecord(payload.period).id !== row.periodId ||
      metadataRecord(payload.closeRun).id !== row.closeRunId || exported.exportId !== row.id || exported.mode !== mode ||
      exported.contentHash !== row.contentHash || exported.watermarkId !== row.watermarkId ||
      exported.generatedAt !== row.exportedAt.toISOString() || exported.generatedById !== row.exportedById ||
      exported.correlationId !== row.correlationId || metadataRecord(payload.summaries).rowCount !== row.rowCount ||
      row.exportRequestHash !== closePackRequestHash(row.organizationId, row.closeRunId, mode) ||
      typeof exported.redaction !== "string" || !Array.isArray(exported.certificationLimitations) ||
      !exported.certificationLimitations.every(value => typeof value === "string")) throw invalid();
  // contentHash retains the original semantic-hash algorithm. JSON emission can
  // omit undefined projection fields, so it must not be recomputed from parsed
  // download bytes; the separate byte digest and immutable receipt bind them.
  return {
    exportId: row.id, closeRunId: row.closeRunId, periodId: row.periodId,
    fileName: `${row.watermarkId}.json`, mimeType: "application/json", content: row.canonicalContent,
    contentHash: row.contentHash, documentDigest: row.canonicalContentSha256, watermarkId: row.watermarkId,
    mode, isCertified: row.isCertified, rowCount: row.rowCount, generatedAt: row.exportedAt.toISOString(),
    correlationId: row.correlationId!, redactionNote: exported.redaction,
    certificationLimitations: exported.certificationLimitations as string[], replayed: true,
    historicalNotice: "Retained historical snapshot; current close certification must be checked separately.",
  };
}

async function auditRetainedExportRead(tx: Prisma.TransactionClient, organizationId: string, row: RetainedExport, control: ExportClosePackControl, recovery: boolean) {
  await tx.ledgerAuditEvent.create({ data: {
    organizationId, actorId: control.actorId ?? null, action: "CLOSE_PACK_RETAINED_RETRIEVED",
    resourceType: "ClosePackExport", resourceId: row.id, message: "Retained close pack document retrieved",
    metadata: jsonObject({ closeRunId: row.closeRunId, periodId: row.periodId, contentHash: row.contentHash,
      documentDigest: row.canonicalContentSha256, requestReplay: recovery, historicalSnapshot: true }),
  } });
}

export async function listClosePackExports(organizationId: string, input: ListClosePackExportsInput, control: ExportClosePackControl = {}): Promise<ClosePackExportReceipt[]> {
  assertExportPermission("DRAFT_NOT_CERTIFIED", control);
  return db.$transaction(async tx => {
    const authority = await lockClosePackRetrievalAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, { certified: false });
    const rows = await tx.closePackExport.findMany({
      where: { organizationId, closeRunId: input.closeRunId, closeRun: { organizationId, period: { organizationId } } },
      orderBy: [{ exportedAt: "desc" }, { id: "desc" }], take: 50,
      select: { id: true, closeRunId: true, periodId: true, isCertified: true, exportedAt: true, contentHash: true,
        canonicalContentSha256: true, exportRequestHash: true, correlationId: true },
    });
    await authority.revalidate();
    return rows.map<ClosePackExportReceipt>(row => ({ exportId: row.id, closeRunId: row.closeRunId, periodId: row.periodId,
      mode: row.isCertified ? "CERTIFIED" : "DRAFT_NOT_CERTIFIED", isCertified: row.isCertified,
      exportedAt: row.exportedAt.toISOString(), contentHash: row.contentHash, documentDigest: row.canonicalContentSha256,
      retained: Boolean(row.canonicalContentSha256 && row.exportRequestHash), correlationId: row.correlationId }));
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function getRetainedClosePackExport(organizationId: string, input: GetRetainedClosePackExportInput, control: ExportClosePackControl = {}): Promise<ClosePackExportResult> {
  const startedAt = Date.now(), now = control.now ? new Date(control.now) : new Date();
  assertExportPermission("DRAFT_NOT_CERTIFIED", control);
  if (input.mode === "CERTIFIED") requireFreshControl(control, now);
  return db.$transaction(async tx => {
    const authority = await lockClosePackRetrievalAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, { certified: input.mode === "CERTIFIED" });
    const row = await tx.closePackExport.findFirst({
      where: { id: input.exportId, organizationId, closeRun: { organizationId, period: { organizationId } } }, select: retainedExportSelect,
    });
    if (!row) throw new NotFoundError("Close pack export not found");
    if (row.organizationId !== organizationId) throw new NotFoundError("Close pack export not found");
    if (row.isCertified !== (input.mode === "CERTIFIED")) throw new ConflictError("The requested export mode does not match the retained receipt.");
    const scopedRun = await tx.closeRun.findFirst({ where: { id: row.closeRunId, organizationId, periodId: row.periodId, period: { organizationId } }, select: { id: true } });
    if (!scopedRun) throw new NotFoundError("Close run not found");
    const result = retainedExportResult(row);
    await auditRetainedExportRead(tx, organizationId, row, control, false);
    if (input.mode === "CERTIFIED") requireFreshControl(control, new Date(now.getTime() + Date.now() - startedAt));
    await authority.revalidate();
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function exportClosePack(
  organizationId: string,
  input: ExportClosePackInput,
  control: ExportClosePackControl = {},
): Promise<ClosePackExportResult> {
  const startedAt = Date.now();
  const now = control.now ? new Date(control.now) : new Date();
  const mode = exportMode(input);
  const correlationId = input.correlationId ?? randomUUID();
  const exportId = randomUUID();
  const requestHash = closePackRequestHash(organizationId, input.closeRunId, mode);

  assertExportPermission(mode, control);
  if (mode === "CERTIFIED") requireFreshControl(control, now);

  const outcome = await db.$transaction<ClosePackExportResult | { blockedReason: string }>(async (tx) => {
    const authority = await lockCloseWriteAuthorityInTx(tx, {
      homeOrganizationId: organizationId, organizationId, actorId: control.actorId ?? "", session: control.session,
    }, mode === "CERTIFIED" ? "certified-export" : "draft-export");
    const requestKey = JSON.stringify(["close-pack-export-request", organizationId, correlationId]);
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey}, 0))::text`);
    await authority.revalidate();
    const retained = await tx.closePackExport.findMany({ where: { organizationId, correlationId }, select: retainedExportSelect, orderBy: { id: "asc" }, take: 2 });
    if (retained.length > 1) throw new ConflictError("The export request identity is ambiguous. Review the retained receipts before retrying.");
    if (retained.length === 1) {
      const row = retained[0];
      if (row.organizationId !== organizationId || row.closeRunId !== input.closeRunId || row.isCertified !== (mode === "CERTIFIED") || row.exportRequestHash !== requestHash) {
        throw new ConflictError("The export request identity was already used for a different close pack.");
      }
      const scopedRun = await tx.closeRun.findFirst({ where: { id: row.closeRunId, organizationId, periodId: row.periodId, period: { organizationId } }, select: { id: true } });
      if (!scopedRun) throw new NotFoundError("Close run not found");
      const result = retainedExportResult(row);
      await auditRetainedExportRead(tx, organizationId, row, control, true);
      if (mode === "CERTIFIED") requireFreshControl(control, new Date(now.getTime() + Date.now() - startedAt));
      await authority.revalidate();
      return result;
    }
    let sourceRevision: CloseSourceRevision | null = null;
    if (mode === "CERTIFIED") {
      const target = await tx.closeRun.findFirst({
        where: { id: input.closeRunId, organizationId, period: { organizationId } }, select: { periodId: true },
      });
      if (!target) throw new NotFoundError("Close run not found");
      await lockCloseAssessmentOrderInTx(tx, organizationId, target.periodId);
      sourceRevision = await lockCloseSourceRevisionInTx(tx, organizationId);
      await lockCloseRunEvidenceInTx(tx, organizationId, input.closeRunId);
    }
    const run = await loadCloseRunForPack(organizationId, input.closeRunId, tx);
    if (!run) throw new NotFoundError("Close run not found");

    if (mode === "CERTIFIED") {
      if (!sourceRevision || !closeSourceRevisionMatches(run.metadata, sourceRevision)) {
        if (sourceRevision && await onlyLaterReturnsSinceSignedCloseInTx(tx, run, sourceRevision)) {
          await authority.revalidate();
          return { blockedReason: "This period is signed and closed. Retrieve the retained certified export. Later customer returns were posted in an open period." };
        }
        await recordCloseCertificationInvalidationInTx(tx, organizationId, {
          closeRunId: run.id, sourceModel: "CloseSourceRevision", sourceEventName: "close.source_revision.changed",
          staleReason: "The close source revision is missing or changed. Run a new assessment before certification.",
          correlationId,
        }, control, true);
        await authority.revalidate();
        return { blockedReason: "The close source revision is missing or changed. Run a new assessment before certification." };
      }
      const order = await readCloseAssessmentOrderInTx(tx, organizationId, run.periodId);
      assertCloseAssessmentCurrent(deriveCloseAssessmentSelection(order, run));
      const settings = await tx.organizationAccountingSettings.findUnique({
        where: { organizationId },
        select: { accountingEnabled: true, setupStatus: true },
      });
      if (!settings?.accountingEnabled ||
          (settings.setupStatus !== "READY" && settings.setupStatus !== "LOCKED")) {
        throw new BusinessRuleError(
          "Certified close pack requires enabled accounting with READY or LOCKED setup. Complete accounting setup and run a new assessment.",
        );
      }
    }


    if (
      mode === "CERTIFIED" &&
      control.actorId &&
      run.runById === control.actorId
    ) {
      throw new BusinessRuleError(
        "The close runner cannot certify the same close pack.",
      );
    }

    const generatedAt = now.toISOString();
    const inventoryFreshness = await evaluateInventoryAnnexFreshness(
      run,
      tx,
      generatedAt,
    );
    const pilotCertification = await loadPilotCertificationEvidenceForCloseRun(
      run,
      tx,
    );
    const blockers = certificationBlockers(
      run,
      mode,
      inventoryFreshness,
      pilotCertification,
    );
    if (mode === "CERTIFIED" && blockers.length > 0) {
      if (
        inventoryFreshness.status !== "FRESH" &&
        metadataRecord(metadataRecord(run.metadata).staleState).status !== "EVIDENCE_STALE"
      ) {
        await recordCloseCertificationInvalidationInTx(
          tx,
          organizationId,
          {
            closeRunId: run.id,
            sourceModel: inventoryFreshness.sourceModel,
            sourceId: inventoryFreshness.sourceId,
            sourceEventName: inventoryFreshness.sourceEventName,
            staleReason:
              inventoryFreshness.staleReason ??
              inventoryFreshness.certificationBlocker ??
              "Close certification evidence is stale.",
            previousEvidenceHash: inventoryFreshness.previousEvidenceHash,
            newEvidenceHash: inventoryFreshness.newEvidenceHash,
            correlationId,
          },
          control,
          true,
        );
        // Commit the detected invalidation before returning the domain denial.
        // Retrying an already-invalidated run must retain its original evidence.
        await authority.revalidate();
        return { blockedReason: blockers[0] };
      }
      throw new BusinessRuleError(
        `Certified close pack is blocked: ${blockers[0]}`,
      );
    }

    const auditLogExcerpt = await loadClosePackAuditExcerpt(
      tx,
      organizationId,
      run.id,
    );
    const rowCount = closePackRowCount(run, auditLogExcerpt);
    const watermarkId = `close-pack-${mode.toLowerCase().replaceAll("_", "-")}-${run.id}-${exportId.slice(0, 12)}`;
    const redactionNote =
      "Secrets, raw provider payloads, credentials, and tenant internals are excluded from this close pack.";
    const payload = buildClosePackPayload(run, {
      exportId,
      mode,
      generatedAt,
      generatedById: control.actorId ?? null,
      watermarkId,
      correlationId,
      redactionNote,
      certificationLimitations: certificationLimitations(mode),
      certificationBlockers: blockers,
      inventoryFreshness,
      pilotCertification,
      auditLogExcerpt,
    });
    const contentHash = sha256(stableStringify(payload));
    const content = JSON.stringify(
      { ...payload, export: { ...payload.export, contentHash } },
      null,
      2,
    );
    const fileName = `${watermarkId}.json`;
    const isCertified = mode === "CERTIFIED";
    const documentDigest = sha256(content);

    if (isCertified) requireFreshControl(control, new Date(now.getTime() + Date.now() - startedAt));
    await authority.revalidate();
    const closePackExport = await tx.closePackExport.create({
      data: {
        id: exportId,
        organizationId,
        periodId: run.periodId,
        closeRunId: run.id,
        fileType: "json",
        watermarkId,
        contentHash,
        rowCount,
        isCertified,
        exportedById: control.actorId ?? null,
        exportedAt: now,
        correlationId,
        canonicalContent: content,
        canonicalContentSha256: documentDigest,
        exportRequestHash: requestHash,
        metadata: jsonObject({
          mode,
          trustLevel: closePackTrustLevelFromMetadata(run.metadata),
          certificationBlockers: blockers,
          inventoryValuationAnnex: inventoryFreshness.savedAnnex,
          inventoryAnnexFreshness: {
            status: inventoryFreshness.status,
            staleReason: inventoryFreshness.staleReason,
            previousEvidenceHash: inventoryFreshness.previousEvidenceHash,
            newEvidenceHash: inventoryFreshness.newEvidenceHash,
            detectedAt: inventoryFreshness.detectedAt,
          },
          pilotCycleCertification: pilotCertification.annex,
          statutoryCertification: statutoryCertificationBlockerMetadata(),
          redactionNote,
        }),
      },
    });

    if (inventoryFreshness.status !== "FRESH") {
      await recordInvalidationEvidenceInTx(
        tx,
        run,
        {
          closeRunId: run.id,
          closePackExportId: closePackExport.id,
          sourceModel: inventoryFreshness.sourceModel,
          sourceId: inventoryFreshness.sourceId,
          sourceEventName: inventoryFreshness.sourceEventName,
          staleReason:
            inventoryFreshness.staleReason ??
            inventoryFreshness.certificationBlocker ??
            "Close certification evidence is stale.",
          previousEvidenceHash: inventoryFreshness.previousEvidenceHash,
          newEvidenceHash: inventoryFreshness.newEvidenceHash,
          correlationId,
        },
        control,
      );
    }

    if (isCertified) {
      const existingMetadata = metadataRecord(run.metadata);
      await tx.closeRun.update({
        where: { id: run.id },
        data: {
          status: CloseRunStatus.CERTIFIED,
          metadata: jsonObject({
            ...existingMetadata,
            previousMetadata: run.metadata,
            certifiedExportId: closePackExport.id,
            certifiedContentHash: contentHash,
            certifiedAt: generatedAt,
            certifiedById: control.actorId ?? null,
            certificationLimitations: certificationLimitations(mode),
            inventoryAnnexFreshness: {
              status: inventoryFreshness.status,
              detectedAt: inventoryFreshness.detectedAt,
              previousEvidenceHash: inventoryFreshness.previousEvidenceHash,
              newEvidenceHash: inventoryFreshness.newEvidenceHash,
            },
            pilotCycleCertification: pilotCertification.annex,
            statutoryCertification: statutoryCertificationBlockerMetadata(),
          }),
        },
      });
    }

    await tx.ledgerAuditEvent.create({
      data: {
        organizationId,
        actorId: control.actorId ?? null,
        action: isCertified
          ? "CLOSE_PACK_CERTIFIED_EXPORT"
          : "CLOSE_PACK_DRAFT_EXPORT",
        resourceType: "ClosePackExport",
        resourceId: closePackExport.id,
        message: `Close pack ${watermarkId} exported`,
        metadata: jsonObject({
          closeRunId: run.id,
          periodId: run.periodId,
          mode,
          contentHash,
          watermarkId,
          rowCount,
          correlationId,
          certificationBlockers: blockers,
          inventoryAnnexFreshness: {
            status: inventoryFreshness.status,
            staleReason: inventoryFreshness.staleReason,
            previousEvidenceHash: inventoryFreshness.previousEvidenceHash,
            newEvidenceHash: inventoryFreshness.newEvidenceHash,
            detectedAt: inventoryFreshness.detectedAt,
          },
          pilotCycleCertification: pilotCertification.annex,
          statutoryCertification: statutoryCertificationBlockerMetadata(),
        }),
      },
    });

    if (isCertified) requireFreshControl(control, new Date(now.getTime() + Date.now() - startedAt));
    await authority.revalidate();
    return {
      exportId: closePackExport.id,
      closeRunId: run.id,
      periodId: run.periodId,
      fileName,
      mimeType: "application/json",
      content,
      contentHash,
      documentDigest,
      watermarkId,
      mode,
      isCertified,
      rowCount,
      generatedAt,
      correlationId,
      redactionNote,
      certificationLimitations: certificationLimitations(mode),
      replayed: false,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  if ("blockedReason" in outcome) {
    throw new BusinessRuleError(`Certified close pack is blocked: ${outcome.blockedReason}`);
  }
  return outcome;
}
