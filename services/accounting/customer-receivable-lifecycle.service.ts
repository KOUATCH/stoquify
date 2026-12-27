import {
  CustomerReceivableDocumentStatus,
  Prisma,
} from "@prisma/client"

import {
  BusinessRuleError,
  ConflictError,
} from "@/services/_shared/action-errors"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import { DELIVERY_CREDIT_STATE_SOURCE, receivableCreditedAmount } from "./customer-receivable-credit-balance"

import {
  CUSTOMER_RECEIVABLE_DOCUMENT_SOURCE_VERSION,
  CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
  loadCustomerReceivableWithLatestState,
  receivableJson,
  receivableMoney,
} from "./customer-receivable-document.service"

export type ReceivableLifecycleInput = {
  organizationId: string
  documentId: string
  actorId: string
  status: CustomerReceivableDocumentStatus
  paidAmount: Prisma.Decimal.Value
  unpaidAmount: Prisma.Decimal.Value
  effectiveAt: Date | string
  sourceType: string
  sourceId: string
  reason?: string | null
  evidenceHash?: string | null
  metadata?: Record<string, unknown>
  deliveryCredit?: { creditedAmount: string; postingEventId: string }
}

async function lockReceivable(
  tx: Prisma.TransactionClient, organizationId: string, documentId: string,
) {
  await tx.$queryRaw`SELECT id FROM customer_receivable_documents WHERE id=${documentId} AND "organizationId"=${organizationId} FOR UPDATE`
}

function requiredText(value: string, label: string) {
  const normalized = value.trim()
  if (!normalized) throw new BusinessRuleError(label + " is required")
  return normalized
}

function normalizedDate(value: Date | string, label: string) {
  const result = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (Number.isNaN(result.getTime())) {
    throw new BusinessRuleError(label + " is invalid")
  }
  return result
}

function isSha256(value: string | null | undefined) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

function assertTransition(
  from: CustomerReceivableDocumentStatus,
  to: CustomerReceivableDocumentStatus,
) {
  const allowed: Record<
    CustomerReceivableDocumentStatus,
    CustomerReceivableDocumentStatus[]
  > = {
    DRAFT: [
      CustomerReceivableDocumentStatus.ISSUED,
      CustomerReceivableDocumentStatus.VOIDED,
    ],
    ISSUED: [
      CustomerReceivableDocumentStatus.PARTIALLY_PAID,
      CustomerReceivableDocumentStatus.PAID,
      CustomerReceivableDocumentStatus.CANCELLED,
      CustomerReceivableDocumentStatus.VOIDED,
    ],
    PARTIALLY_PAID: [
      CustomerReceivableDocumentStatus.ISSUED,
      CustomerReceivableDocumentStatus.PARTIALLY_PAID,
      CustomerReceivableDocumentStatus.PAID,
      CustomerReceivableDocumentStatus.CANCELLED,
      CustomerReceivableDocumentStatus.VOIDED,
    ],
    PAID: [
      CustomerReceivableDocumentStatus.ISSUED,
      CustomerReceivableDocumentStatus.PARTIALLY_PAID,
      CustomerReceivableDocumentStatus.CANCELLED,
      CustomerReceivableDocumentStatus.VOIDED,
    ],
    CANCELLED: [],
    VOIDED: [],
  }
  if (!allowed[from].includes(to)) {
    throw new BusinessRuleError(
      "Customer receivable cannot transition from " + from + " to " + to,
    )
  }
}

export async function appendCustomerReceivableLifecycleStateInTx(
  tx: Prisma.TransactionClient,
  input: ReceivableLifecycleInput,
) {
  const organizationId = requiredText(input.organizationId, "Organization")
  const documentId = requiredText(input.documentId, "Receivable document")
  const actorId = requiredText(input.actorId, "Actor")
  const sourceType = requiredText(input.sourceType, "Lifecycle source type")
  const sourceId = requiredText(input.sourceId, "Lifecycle source")
  const effectiveAt = normalizedDate(
    input.effectiveAt,
    "Lifecycle effective date",
  )
  const paidAmount = receivableMoney(
    input.paidAmount,
    "Receivable paid amount",
  )
  const unpaidAmount = receivableMoney(
    input.unpaidAmount,
    "Receivable unpaid amount",
  )
  const reason = input.reason?.trim() || null
  if (input.metadata && ("deliveryCreditV1" in input.metadata || "deliveryCreditPostingEventId" in input.metadata)) {
    throw new BusinessRuleError("Delivery credit metadata requires its verified posted source.")
  }
  if ((sourceType === DELIVERY_CREDIT_STATE_SOURCE) !== Boolean(input.deliveryCredit)) {
    throw new BusinessRuleError("A delivery credit requires its verified posting.")
  }
  const terminal =
    input.status === CustomerReceivableDocumentStatus.CANCELLED ||
    input.status === CustomerReceivableDocumentStatus.VOIDED

  if (
    terminal &&
    (!reason || reason.length < 3 || reason.length > 500)
  ) {
    throw new BusinessRuleError(
      "Cancelled or voided receivables require a bounded reason",
    )
  }

  await lockReceivable(tx, organizationId, documentId)
  const replay = await tx.customerReceivableDocumentState.findFirst({
    where: { organizationId, documentId, sourceType, sourceId },
  })
  if (replay) {
    if (
      replay.status !== input.status ||
      !replay.paidAmount.eq(paidAmount) ||
      !replay.unpaidAmount.eq(unpaidAmount) ||
      (input.deliveryCredit && (
        !receivableCreditedAmount(replay.metadata).eq(input.deliveryCredit.creditedAmount) ||
        replay.evidenceHash !== input.evidenceHash ||
        replay.actorId !== actorId ||
        replay.effectiveAt.getTime() !== effectiveAt.getTime()
      ))
    ) {
      throw new ConflictError(
        "Receivable lifecycle source was reused with different evidence",
      )
    }
    return { state: replay, replayed: true }
  }

  const { document, latestState } =
    await loadCustomerReceivableWithLatestState(
      tx,
      organizationId,
      documentId,
    )
  const priorCredit = receivableCreditedAmount(latestState.metadata)
  const creditedAmount = input.deliveryCredit
    ? receivableCreditedAmount({ deliveryCreditV1: { creditedAmount: input.deliveryCredit.creditedAmount } })
    : priorCredit
  if (input.deliveryCredit) {
    const [proof] = await tx.$queryRaw<{ amount: Prisma.Decimal }[]>`SELECT amount FROM delivery_receivable_credit_evidence_v1
      WHERE id=${sourceId} AND "receivableDocumentId"=${documentId} AND "organizationId"=${organizationId}
      AND "approvedById"=${actorId} AND "effectiveAt"=(${effectiveAt}::timestamptz AT TIME ZONE 'UTC') AND "businessEventId"=${input.deliveryCredit.postingEventId} AND "evidenceHash"=${input.evidenceHash??null}`
    if (
      !proof || !priorCredit.plus(proof.amount).eq(creditedAmount) ||
      !latestState.paidAmount.eq(paidAmount) || !latestState.unpaidAmount.minus(proof.amount).eq(unpaidAmount)
    ) {
      throw new ConflictError("Only the verified delivery credit may reduce this invoice.")
    }
  }
  if (!(input.deliveryCredit && latestState.status === "ISSUED" && input.status === "ISSUED")) {
    assertTransition(latestState.status, input.status)
  }
  if (terminal && creditedAmount.gt(0)) {
    throw new ConflictError("A credited invoice requires a governed correction before it may be voided or cancelled.")
  }

  if (
    !terminal &&
    !paidAmount.plus(unpaidAmount).plus(creditedAmount).eq(document.totalAmount)
  ) {
    throw new BusinessRuleError(
      "Receivable lifecycle cash, credited and unpaid amounts must conserve the document total",
    )
  }
  if (
    paidAmount.lt(0) ||
    unpaidAmount.lt(0) ||
    paidAmount.gt(document.totalAmount) ||
    unpaidAmount.gt(document.totalAmount)
  ) {
    throw new BusinessRuleError(
      "Receivable lifecycle monetary state is outside the document total",
    )
  }

  const version = latestState.version + 1
  const creditEvidence = creditedAmount.gt(0) ? {
    creditedAmount: creditedAmount.toFixed(2),
    ...(input.deliveryCredit ? { deliveryCreditPostingEventId: input.deliveryCredit.postingEventId } : {}),
  } : {}
  const evidenceHash =
    input.evidenceHash?.trim().toLowerCase() ||
    hashBusinessPayload({
      sourceType,
      sourceId,
      documentId,
      version,
      status: input.status,
      paidAmount: paidAmount.toFixed(2),
      unpaidAmount: unpaidAmount.toFixed(2),
      ...creditEvidence,
      effectiveAt: effectiveAt.toISOString(),
      reason,
    })
  if (!isSha256(evidenceHash)) {
    throw new BusinessRuleError(
      "Receivable lifecycle evidence hash must be a lowercase SHA-256 digest",
    )
  }
  const stateHash = hashBusinessPayload({
    organizationId,
    documentId,
    version,
    status: input.status,
    paidAmount: paidAmount.toFixed(2),
    unpaidAmount: unpaidAmount.toFixed(2),
    ...creditEvidence,
    effectiveAt: effectiveAt.toISOString(),
    sourceType,
    sourceId,
    reason,
    previousStateHash: latestState.stateHash,
    documentHash: document.documentHash,
    evidenceHash,
  })

  const event = await recordBusinessEventInTx(tx, {
    organizationId,
    eventType: "customer.receivable.lifecycle.changed",
    eventSource: "INTERNAL",
    schemaVersion: CUSTOMER_RECEIVABLE_DOCUMENT_SOURCE_VERSION,
    idempotencyKey:
      "customer-receivable:" + documentId + ":state:" + stateHash,
    payload: {
      customerReceivableDocumentId: documentId,
      documentNumber: document.documentNumber,
      stateVersion: version,
      previousStatus: latestState.status,
      status: input.status,
      paidAmount: paidAmount.toFixed(2),
      unpaidAmount: unpaidAmount.toFixed(2),
      ...creditEvidence,
      sourceType,
      sourceId,
      evidenceHash,
      stateHash,
    },
    occurredAt: effectiveAt,
    actorId,
    sourceType: CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
    sourceId: documentId,
    documentHash: document.documentHash,
    metadata: {
      gate: "phase-5-slice-438-receivable-lifecycle",
      previousStateHash: latestState.stateHash,
    },
    outboxMessages: [],
  })

  const state = await tx.customerReceivableDocumentState.create({
    data: {
      organizationId,
      documentId,
      version,
      status: input.status,
      paidAmount,
      unpaidAmount,
      effectiveAt,
      actorId,
      sourceType,
      sourceId,
      reason,
      previousStateHash: latestState.stateHash,
      stateHash,
      businessEventId: event.event.id,
      evidenceHash,
      metadata: receivableJson({
        gate: "phase-5-slice-438-receivable-lifecycle",
        documentHash: document.documentHash,
        ...(input.metadata ?? {}),
        ...(creditedAmount.gt(0) ? { deliveryCreditV1: { creditedAmount: creditedAmount.toFixed(2) } } : {}),
        ...(input.deliveryCredit ? { deliveryCreditPostingEventId: input.deliveryCredit.postingEventId } : {}),
      }),
    },
  })
  await markBusinessEventAppliedInTx(tx, organizationId, event.event.id)
  await tx.auditLog.create({
    data: {
      organizationId,
      entityType: "CustomerReceivableDocument",
      entityId: documentId,
      action: "CUSTOMER_RECEIVABLE_LIFECYCLE_APPENDED",
      userId: actorId,
      changes: receivableJson({
        before: {
          version: latestState.version,
          status: latestState.status,
          paidAmount: latestState.paidAmount.toFixed(2),
          unpaidAmount: latestState.unpaidAmount.toFixed(2),
          ...(priorCredit.gt(0) ? { creditedAmount: priorCredit.toFixed(2) } : {}),
          stateHash: latestState.stateHash,
        },
        after: {
          version,
          status: input.status,
          paidAmount: paidAmount.toFixed(2),
          unpaidAmount: unpaidAmount.toFixed(2),
          ...creditEvidence,
          stateHash,
          evidenceHash,
          sourceType,
          sourceId,
          businessEventId: event.event.id,
        },
      }),
    },
  })
  return { state, replayed: false }
}

type CashAllocationInput = {
  organizationId: string
  documentId: string
  actorId: string
  settlementAllocationId: string
  amount: Prisma.Decimal.Value
  effectiveAt: Date | string
  evidenceHash: string
}

async function retainedCashApplication(
  tx: Prisma.TransactionClient, input: CashAllocationInput, reversed: boolean,
) {
  const sourceType = reversed ? "CUSTOMER_SETTLEMENT_REVERSAL" : "CUSTOMER_SETTLEMENT_ALLOCATION"
  const document = { organizationId: input.organizationId, documentId: input.documentId }
  const prior = await tx.customerReceivableDocumentState.findFirst({
    where: { ...document, sourceType, sourceId: input.settlementAllocationId },
  })
  if (!prior) return null
  const previous = prior.previousStateHash && await tx.customerReceivableDocumentState.findFirst({
    where: { ...document, stateHash: prior.previousStateHash },
  })
  const cash = receivableMoney(input.amount, "Cash settlement amount")
  if (
    !previous || cash.lte(0) || prior.actorId !== input.actorId || prior.evidenceHash !== input.evidenceHash ||
    prior.effectiveAt.getTime() !== normalizedDate(input.effectiveAt, "Cash application date").getTime() ||
    !prior.paidAmount.minus(previous.paidAmount).eq(reversed ? cash.negated() : cash) ||
    !receivableCreditedAmount(prior.metadata).eq(receivableCreditedAmount(previous.metadata))
  ) {
    throw new ConflictError("The existing cash application does not match its original evidence.")
  }
  return { state: prior, replayed: true }
}

export async function recordCustomerReceivableSettlementAppliedInTx(
  tx: Prisma.TransactionClient, input: CashAllocationInput,
) {
  await lockReceivable(tx, input.organizationId, input.documentId)
  const prior = await retainedCashApplication(tx, input, false)
  if (prior) return prior
  const { document, latestState } =
    await loadCustomerReceivableWithLatestState(
      tx,
      input.organizationId,
      input.documentId,
    )
  const amount = receivableMoney(
    input.amount,
    "Settlement application amount",
  )
  const paidAmount = latestState.paidAmount.plus(amount).toDecimalPlaces(2)
  const unpaidAmount = latestState.unpaidAmount.minus(amount).toDecimalPlaces(2)
  if (unpaidAmount.lt(0)) {
    throw new BusinessRuleError(
      "Settlement application exceeds posted receivable unpaid amount",
    )
  }
  if (!paidAmount.plus(unpaidAmount).plus(receivableCreditedAmount(latestState.metadata)).eq(document.totalAmount)) {
    throw new ConflictError(
      "Settlement application would break posted receivable conservation",
    )
  }
  return appendCustomerReceivableLifecycleStateInTx(tx, {
    organizationId: input.organizationId,
    documentId: input.documentId,
    actorId: input.actorId,
    status: unpaidAmount.eq(0)
      ? CustomerReceivableDocumentStatus.PAID
      : CustomerReceivableDocumentStatus.PARTIALLY_PAID,
    paidAmount,
    unpaidAmount,
    effectiveAt: input.effectiveAt,
    sourceType: "CUSTOMER_SETTLEMENT_ALLOCATION",
    sourceId: input.settlementAllocationId,
    evidenceHash: input.evidenceHash,
  })
}

export async function recordCustomerReceivableSettlementReversedInTx(
  tx: Prisma.TransactionClient, input: CashAllocationInput,
) {
  await lockReceivable(tx, input.organizationId, input.documentId)
  const prior = await retainedCashApplication(tx, input, true)
  if (prior) return prior
  const { document, latestState } =
    await loadCustomerReceivableWithLatestState(
      tx,
      input.organizationId,
      input.documentId,
    )
  const amount = receivableMoney(input.amount, "Settlement reversal amount")
  const paidAmount = latestState.paidAmount.minus(amount).toDecimalPlaces(2)
  const unpaidAmount = latestState.unpaidAmount.plus(amount).toDecimalPlaces(2)
  if (
    paidAmount.lt(0) ||
    unpaidAmount.gt(document.totalAmount) ||
    !paidAmount.plus(unpaidAmount).plus(receivableCreditedAmount(latestState.metadata)).eq(document.totalAmount)
  ) {
    throw new ConflictError(
      "Settlement reversal would break posted receivable conservation",
    )
  }
  return appendCustomerReceivableLifecycleStateInTx(tx, {
    organizationId: input.organizationId,
    documentId: input.documentId,
    actorId: input.actorId,
    status: paidAmount.eq(0)
      ? CustomerReceivableDocumentStatus.ISSUED
      : CustomerReceivableDocumentStatus.PARTIALLY_PAID,
    paidAmount,
    unpaidAmount,
    effectiveAt: input.effectiveAt,
    sourceType: "CUSTOMER_SETTLEMENT_REVERSAL",
    sourceId: input.settlementAllocationId,
    evidenceHash: input.evidenceHash,
  })
}

export async function voidCustomerReceivableDocumentInTx(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    documentId: string
    actorId: string
    salesOrderId: string
    effectiveAt: Date | string
    reason: string
    evidenceHash?: string | null
  },
) {
  const { latestState } =
    await loadCustomerReceivableWithLatestState(
      tx,
      input.organizationId,
      input.documentId,
    )
  return appendCustomerReceivableLifecycleStateInTx(tx, {
    organizationId: input.organizationId,
    documentId: input.documentId,
    actorId: input.actorId,
    status: CustomerReceivableDocumentStatus.VOIDED,
    paidAmount: latestState.paidAmount,
    unpaidAmount: 0,
    effectiveAt: input.effectiveAt,
    sourceType: "POS_VOID",
    sourceId: input.salesOrderId,
    reason: input.reason,
    evidenceHash: input.evidenceHash,
  })
}
