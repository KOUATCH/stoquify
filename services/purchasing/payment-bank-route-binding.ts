import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, IdempotencyConflictError } from "@/services/_shared/action-errors"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import type { PaymentRequestApproval, PaymentRequestScope } from "./payment-request-contracts"
import type { SupplierBankRoute } from "./payment-method-eligibility"
import type { readVerifiedPaymentApproval } from "./payment-request-evidence"

type Approval = Awaited<ReturnType<typeof readVerifiedPaymentApproval>>
type Tx = Prisma.TransactionClient
const record = (v: unknown): Record<string, unknown> =>
  !v || typeof v !== "object" || Array.isArray(v) ? {} : (v as Record<string, unknown>)
export const PAYMENT_ROUTE_BINDING_EVENT = "supplier.payment.bank_route_bound"
const key = (commandKey: string) => "supplier-payment-bank-route:" + commandKey
const missing = () =>
  new BusinessRuleError(
    "An independent Treasury reviewer must bind the original approved payment to a verified settlement account.",
    "BANK_ROUTE_APPROVAL_REQUIRED",
  )
const conflicted = () =>
  new ConflictError("The retained bank route approval is inconsistent. Review the original payment.")
export function needsHistoricalBankReview(approval: Approval) {
  return (
    approval.payment.method === "BANK_TRANSFER" &&
    approval.approvalPayload.settlementRoute === undefined &&
    approval.payload.settlementRoute === undefined
  )
}
export function assertIndependentBankReviewer(approval: Approval, actorId: string) {
  if ([approval.payment.requestedById, approval.payment.approvedById].includes(actorId))
    throw new BusinessRuleError(
      "A reviewer independent of the original requester and approver must bind the bank route.",
      "SOD_VIOLATION",
    )
}

export async function readBankBindingInTx(tx: Tx, approval: Approval) {
  const { payment } = approval
  const events = await tx.businessEvent.findMany({
    where: {
      organizationId: payment.organizationId,
      sourceType: "SUPPLIER_PAYMENT",
      sourceId: payment.id,
      eventType: PAYMENT_ROUTE_BINDING_EVENT,
    },
    take: 2,
  })
  if (!events.length) return null
  const e = events[0],
    p = record(e.payload),
    route = record(p.settlementRoute)
  if (
    events.length !== 1 ||
    e.eventSource !== "INTERNAL" ||
    e.schemaVersion !== 1 ||
    e.status !== "APPLIED" ||
    !e.processedAt ||
    e.idempotencyKey !== key(String(p.commandKey)) ||
    e.payloadHash !== hashBusinessPayload(e.payload) ||
    p.version !== 1 ||
    p.paymentId !== payment.id ||
    p.organizationId !== payment.organizationId ||
    p.requestHash !== approval.event.payloadHash ||
    p.approvalHash !== approval.approvalEvent.payloadHash ||
    !e.actorId ||
    p.reviewerId !== e.actorId ||
    p.boundAt !== e.occurredAt.toISOString() ||
    typeof p.routeLabel !== "string" ||
    !p.routeLabel ||
    typeof p.commandKey !== "string" ||
    typeof p.reviewedRevision !== "string" ||
    ["providerAccountId", "railId", "settlementAccountId", "ledgerAccountId"].some(
      (k) => typeof route[k] !== "string" || !route[k],
    )
  )
    throw conflicted()
  assertIndependentBankReviewer(approval, e.actorId)
  return {
    eventId: e.id,
    actorId: e.actorId,
    commandKey: p.commandKey,
    reviewedRevision: p.reviewedRevision,
    boundAt: e.occurredAt.toISOString(),
    routeLabel: p.routeLabel,
    route: route as SupplierBankRoute,
  }
}

export async function approvedBankRouteInTx(tx: Tx, approval: Approval, recorder: string) {
  if (approval.payment.method !== "BANK_TRANSFER") return null
  if (!needsHistoricalBankReview(approval))
    return approval.approvalPayload.settlementRoute ?? approval.payload.settlementRoute
  const binding = await readBankBindingInTx(tx, approval)
  if (!binding) throw missing()
  if (binding.actorId === recorder)
    throw new BusinessRuleError("The route reviewer cannot record this payment.", "SOD_VIOLATION")
  return binding.route
}

export function replayBankBinding(
  binding: NonNullable<Awaited<ReturnType<typeof readBankBindingInTx>>>,
  command: PaymentRequestApproval,
  actorId: string,
) {
  if (
    binding.actorId !== actorId ||
    binding.commandKey !== command.idempotencyKey ||
    binding.reviewedRevision !== command.expectedRevision
  )
    throw new IdempotencyConflictError("The existing bank-route decision has different approval evidence.")
}

export async function recordBankBindingInTx(
  tx: Tx,
  approval: Approval,
  command: PaymentRequestApproval,
  scope: PaymentRequestScope,
  route: SupplierBankRoute,
  routeLabel: string,
) {
  assertIndependentBankReviewer(approval, scope.actorId)
  const now = new Date(),
    paymentId = approval.payment.id
  const payload = {
    version: 1,
    paymentId,
    organizationId: scope.organizationId,
    reviewerId: scope.actorId,
    requestHash: approval.event.payloadHash,
    approvalHash: approval.approvalEvent.payloadHash,
    commandKey: command.idempotencyKey,
    reviewedRevision: command.expectedRevision,
    boundAt: now.toISOString(),
    settlementRoute: route,
    routeLabel,
  }
  const event = await recordBusinessEventInTx(tx, {
    organizationId: scope.organizationId,
    eventType: PAYMENT_ROUTE_BINDING_EVENT,
    eventSource: "INTERNAL",
    sourceType: "SUPPLIER_PAYMENT",
    sourceId: paymentId,
    idempotencyKey: key(command.idempotencyKey),
    actorId: scope.actorId,
    occurredAt: now,
    payload,
  })
  if (!event.created) throw conflicted()
  await markBusinessEventAppliedInTx(tx, scope.organizationId, event.event.id)
  await tx.auditLog.create({
    data: {
      organizationId: scope.organizationId,
      userId: scope.actorId,
      entityType: "SupplierPayment",
      entityId: paymentId,
      action: "SUPPLIER_PAYMENT_BANK_ROUTE_BOUND",
      changes: {
        eventId: event.event.id,
        originalApprovalId: approval.approvalEvent.id,
        reviewedRevision: command.expectedRevision,
      },
    },
  })
}

// These predicates select work, while mutation rechecks canonical signed evidence.
export const unboundBankApprovalSql = Prisma.sql`(p.method='BANK_TRANSFER' AND p.status='APPROVED'
  AND NOT EXISTS(SELECT 1 FROM business_events a WHERE a."organizationId"=p."organizationId" AND a."sourceType"='SUPPLIER_PAYMENT'
    AND a."sourceId"=p.id AND a."eventType"='supplier.payment.request_approved' AND a.status='APPLIED'
    AND jsonb_typeof(a.payload->'settlementRoute')='object')
  AND NOT EXISTS(SELECT 1 FROM business_events b WHERE b."organizationId"=p."organizationId" AND b."sourceType"='SUPPLIER_PAYMENT'
    AND b."sourceId"=p.id AND b."eventType"=${PAYMENT_ROUTE_BINDING_EVENT} AND b.status='APPLIED'))`
export async function treasuryQueueKeysInTx(
  tx: Tx,
  organizationId: string,
  search: string,
  after: string | undefined,
  queue: "exceptions" | "approve" | "all" | "reconcile",
  unsupported: readonly string[],
) {
  const filter =
    queue === "exceptions"
      ? Prisma.sql`((p.method::text IN (${Prisma.join([...unsupported])}) AND p.status IN ('DRAFT','APPROVED','RELEASED','POSTED')) OR ${unboundBankApprovalSql})`
      : queue === "approve"
        ? Prisma.sql`(p.status='DRAFT' OR ${unboundBankApprovalSql})`
        : queue === "reconcile"
          ? Prisma.sql`(p.status IN ('RELEASED','POSTED') AND p.method IN ('CASH','BANK_TRANSFER') AND EXISTS (SELECT 1 FROM ledger_posting_batches b WHERE b.id=p."ledgerPostingBatchId" AND b."organizationId"=p."organizationId" AND b."sourceType"='SUPPLIER_PAYMENT' AND b."postingPurpose"='SUPPLIER_PAYMENT' AND b."sourceId"=p.id AND b.status='POSTED' AND b."reversedAt" IS NULL))`
          : Prisma.sql`TRUE`
  const searchText = "%" + search.replace(/[\\%_]/g, "\\$&") + "%"
  return tx.$queryRaw<
    { id: string; requiresBinding: boolean }[]
  >(Prisma.sql`SELECT p.id, ${unboundBankApprovalSql} AS "requiresBinding" FROM supplier_payments p
    JOIN suppliers s ON s.id=p."supplierId" AND s."organizationId"=p."organizationId" WHERE p."organizationId"=${organizationId} AND p."deletedAt" IS NULL
    AND ${filter} ${after ? Prisma.sql`AND p.id>${after}` : Prisma.empty} AND (p."paymentNumber" ILIKE ${searchText} OR s.name ILIKE ${searchText}) ORDER BY p.id LIMIT 26`)
}
