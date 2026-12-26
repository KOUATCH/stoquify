import { isSupplierPaymentControlCode, type SupplierPaymentControlCode } from "@/lib/error-handling/supplier-payment-codes"
import {
  normalizeToCanonicalError,
  type CanonicalError,
  type CanonicalErrorOptions,
  type CanonicalErrorStatus,
} from "@/lib/error-handling/canonical"
import { ErrorCategory, ErrorSeverity } from "@/lib/error-handling/types"

export type SafeActionStatus = CanonicalErrorStatus

export type ApplicationErrorCode =
  | "SUSPENSE_CURRENCY_EVIDENCE_REQUIRED"
  | SupplierPaymentControlCode
  | "REVIEW_REQUIRED"
  | "ARCHIVE_STATUS"
  | "RETAINED_OBLIGATIONS"
  | "OPEN_RECEIPT"
  | "REFERENCE_UNAVAILABLE"
  | "RECEIPT_EVIDENCE_REQUIRED"
  | "INVOICE_EVIDENCE_REQUIRED"
  | "INVOICE_CAPTURE_UNSUPPORTED"
  | "INVOICE_CAPTURE_UNAVAILABLE"
  | "INVOICE_CAPTURE_DUPLICATE"
  | "VALIDATION_ERROR"
  | "AUTH_REQUIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "BUSINESS_RULE_VIOLATION"
  | "FRESH_AUTH_REQUIRED"
  | "INVALID_TRANSITION"
  | "CONCURRENCY_CONFLICT"
  | "IDEMPOTENCY_CONFLICT"
  | "SOD_VIOLATION"
  | "TENANT_SCOPE_VIOLATION"
  | "PAYROLL_TRANSITION_EVIDENCE_MISSING"
  | "PAYROLL_LIFECYCLE_WRITES_DISABLED"
  | "DUPLICATE_KEY_CONFLICT"
  | "DATABASE_CONFLICT"
  | "DATABASE_UNAVAILABLE"
  | "METHOD_NOT_ALLOWED"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"

export class ApplicationError extends Error {
  readonly retryable?: boolean
  constructor(
    public readonly code: ApplicationErrorCode,
    message: string,
    public readonly status: SafeActionStatus,
    public readonly expose = true,
    public readonly metadata?: Record<string, unknown>,
  ) {
    super(message)
    this.name = "ApplicationError"
  }
}

export class BusinessRuleError extends ApplicationError {
  constructor(message: string, code: ApplicationErrorCode = "BUSINESS_RULE_VIOLATION") {
    super(code, message, 422)
    this.name = "BusinessRuleError"
  }
}

export class NotFoundError extends ApplicationError {
  constructor(message = "Record not found") {
    super("NOT_FOUND", message, 404)
    this.name = "NotFoundError"
  }
}

export class ConflictError extends ApplicationError {
  constructor(message: string) {
    super("CONFLICT", message, 409)
    this.name = "ConflictError"
  }
}

export class RetryableConcurrencyError extends ApplicationError {
  readonly retryable = true
  constructor(message: string) {
    super("CONCURRENCY_CONFLICT", message, 409)
  }
}

export class IdempotencyConflictError extends ApplicationError {
  constructor(
    message = "The idempotency key was already used with a different payload.",
    metadata?: Record<string, unknown>,
  ) {
    super("IDEMPOTENCY_CONFLICT", message, 409, true, metadata)
    this.name = "IdempotencyConflictError"
  }
}

export class DuplicateKeyConflictError extends ApplicationError {
  constructor(
    message = "A record with the same unique key already exists.",
    metadata?: Record<string, unknown>,
  ) {
    super("DUPLICATE_KEY_CONFLICT", message, 409, true, metadata)
    this.name = "DuplicateKeyConflictError"
  }
}

export class AuthRequiredError extends ApplicationError {
  constructor(message = "Unauthenticated") {
    super("AUTH_REQUIRED", message, 401)
    this.name = "AuthRequiredError"
  }
}

export class ForbiddenError extends ApplicationError {
  constructor(message = "Forbidden") {
    super("FORBIDDEN", message, 403)
    this.name = "ForbiddenError"
  }
}

export function isApplicationError(error: unknown): error is ApplicationError {
  return error instanceof ApplicationError
}

export type PrismaKnownRequestLike = {
  code: string
  meta?: Record<string, unknown> | null
}

export function getPrismaKnownRequest(error: unknown): PrismaKnownRequestLike | null {
  if (!error || typeof error !== "object") return null

  const candidate = error as {
    code?: unknown
    meta?: unknown
    name?: unknown
    clientVersion?: unknown
  }

  if (typeof candidate.code !== "string") return null

  const looksLikePrisma =
    candidate.name === "PrismaClientKnownRequestError" ||
    typeof candidate.clientVersion === "string" ||
    candidate.code.startsWith("P")

  if (!looksLikePrisma) return null

  return {
    code: candidate.code,
    meta:
      candidate.meta && typeof candidate.meta === "object"
        ? (candidate.meta as Record<string, unknown>)
        : null,
  }
}

export function getPrismaKnownRequestField(error: unknown): string {
  const prismaError = getPrismaKnownRequest(error)
  return String(prismaError?.meta?.field_name ?? prismaError?.meta?.constraint ?? "")
}

function legacyCode(code: CanonicalError["code"]): ApplicationErrorCode {
  if (isSupplierPaymentControlCode(code)) return code
  switch (code) {
    case "SUSPENSE_CURRENCY_EVIDENCE_REQUIRED":
    case "REVIEW_REQUIRED":
    case "VALIDATION_ERROR":
    case "AUTH_REQUIRED":
    case "FORBIDDEN":
    case "NOT_FOUND":
    case "CONFLICT":
    case "BUSINESS_RULE_VIOLATION":
    case "FRESH_AUTH_REQUIRED":
    case "INVALID_TRANSITION":
    case "CONCURRENCY_CONFLICT":
    case "IDEMPOTENCY_CONFLICT":
    case "SOD_VIOLATION":
    case "TENANT_SCOPE_VIOLATION":
    case "PAYROLL_TRANSITION_EVIDENCE_MISSING":
    case "PAYROLL_LIFECYCLE_WRITES_DISABLED":
    case "DUPLICATE_KEY_CONFLICT":
    case "DATABASE_CONFLICT":
    case "DATABASE_UNAVAILABLE":
    case "METHOD_NOT_ALLOWED":
    case "RATE_LIMITED":
    case "INTERNAL_ERROR":
      return code
    default:
      return "INTERNAL_ERROR"
  }
}

export function toCanonicalActionError(
  error: unknown,
  options: CanonicalErrorOptions = {},
): CanonicalError {
  if (isApplicationError(error)) {
    return normalizeToCanonicalError(error, {
      ...options,
      retryable: options.retryable ?? error.retryable,
      metadata: {
        ...error.metadata,
        ...options.metadata,
      },
    })
  }

  return normalizeToCanonicalError(error, options)
}

export function toSafeActionError(
  error: unknown,
  options: CanonicalErrorOptions = {},
): {
  error: string
  status: SafeActionStatus
  code: ApplicationErrorCode
  correlationId: string
  category: ErrorCategory
  severity: ErrorSeverity
  retryable: boolean
  fieldErrors?: Record<string, string[]>
  metadata?: Record<string, unknown>
} {
  const canonical = toCanonicalActionError(error, options)
  return {
    error: canonical.userMessage,
    status: canonical.status,
    code: legacyCode(canonical.code),
    correlationId: canonical.correlationId,
    category: canonical.category,
    severity: canonical.severity,
    retryable: canonical.retryable,
    fieldErrors: canonical.fieldErrors,
    metadata: canonical.metadata,
  }
}
