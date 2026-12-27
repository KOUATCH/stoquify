import "server-only"
import {
  ExceptionSeverity,
  PaymentExceptionStatus,
  PaymentExceptionType,
  PaymentReconciliationInboxSource,
  PaymentReconciliationInboxStatus,
  ProviderAccountStatus,
  ProviderEventStatus,
  Prisma,
} from "@prisma/client"
import { randomUUID } from "node:crypto"

import { AlertSeverity, AlertType, createAlert } from "@/lib/error-handling/monitoring"
import { logger } from "@/lib/logger"
import { db } from "@/prisma/db"
import { recordCloseCertificationInvalidationsForSourceInTx } from "@/services/accounting/close-assurance-pack.service"
import { recordBusinessEventInTx } from "@/services/events/business-event.service"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { lockReconciliationCloseCatalogInTx, lockReconciliationClosePeriodsInTx } from "@/services/reconciliation/reconciliation-close-order.service"

import type { ParsedProviderEvent, PaymentProviderAdapter, ProviderWebhookHeaders } from "./payment-ingestion.types"
import { PaymentIngestionError } from "./payment-ingestion.types"
import { sha256 } from "./adapters/mobile-money-hmac.adapter"

export type CaptureProviderEventInput = {
  organizationId: string
  providerAccountId?: string
  providerCode?: string
  adapter: PaymentProviderAdapter
  rawBody: string
  headers: ProviderWebhookHeaders
  secret: string
  receivedAt?: Date
  now?: Date
  correlationId?: string
}

export type CaptureProviderEventResult = {
  status: "CAPTURED" | "DUPLICATE" | "TAMPERED" | "REJECTED"
  providerEventId: string
  providerEventRecordId?: string
  inboxItemId?: string
  exceptionId?: string
  rawPayloadHash: string
  correlationId: string
}

function payloadSize(rawBody: string) {
  return Buffer.byteLength(rawBody, "utf8")
}

function firstHeader(headers: ProviderWebhookHeaders, name: string) {
  const value = headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()]
  return Array.isArray(value) ? value[0] : value
}

function signatureFailureReason(headers: ProviderWebhookHeaders, toleranceSeconds: number, now: Date) {
  if (!firstHeader(headers, "x-provider-signature")) return "MISSING_SIGNATURE" as const

  const timestamp = Number(firstHeader(headers, "x-provider-timestamp"))
  if (!Number.isFinite(timestamp)) return "INVALID_SIGNATURE" as const
  if (Math.abs(now.getTime() - timestamp) > toleranceSeconds * 1000) return "REPLAYED_EVENT" as const
  return "INVALID_SIGNATURE" as const
}

function toDecimal(value: Prisma.Decimal.Value | null | undefined) {
  return value === null || value === undefined ? null : new Prisma.Decimal(value)
}

function redactedProviderPayload(parsed: ParsedProviderEvent): Prisma.InputJsonObject {
  return {
    providerEventId: parsed.providerEventId,
    providerTransactionId: parsed.providerTransactionId ?? null,
    providerReference: parsed.providerReference ?? null,
    eventType: parsed.eventType,
    currencyCode: parsed.currencyCode ?? "XAF",
    occurredAt: parsed.occurredAt?.toISOString() ?? null,
  }
}

async function emitIngestionAlert(input: {
  organizationId: string
  providerAccountId: string
  providerEventId: string
  reason: string
  correlationId: string
}) {
  logger.warn("payment-reconciliation.provider-event.alert", input)
  await createAlert({
    type: AlertType.SECURITY,
    severity: AlertSeverity.HIGH,
    title: "Payment provider evidence alert",
    message: "Payment provider evidence failed ingestion controls.",
    source: "payment-reconciliation-ingestion",
    metadata: input,
  }).catch((error) => {
    logger.warn("payment-reconciliation.provider-event.alert_failed", {
      correlationId: input.correlationId,
      error: error instanceof Error ? error.message : "unknown",
    })
  })
}

const scopedReceipt = "payment.provider_event.scoped_receipt"

export function captureProviderEvent(input: CaptureProviderEventInput): Promise<CaptureProviderEventResult> {
  return capture(input, null)
}

/** The server chooses the route, adapter and credential. The signed JSON must
 * independently agree with that route. No provider request may select a tenant. */
export async function captureScopedProviderEvent(
  input: CaptureProviderEventInput & { locationId: string; providerAccountId: string },
): Promise<CaptureProviderEventResult> {
  if (!input.locationId?.trim() || !input.providerAccountId?.trim() || !input.secret?.trim()) {
    throw new PaymentIngestionError("INVALID_PAYLOAD", "Provider route is unavailable.")
  }
  return capture(input, input.locationId)
}

async function capture(input: CaptureProviderEventInput, locationId: string | null): Promise<CaptureProviderEventResult> {
  const correlationId = input.correlationId?.trim() || randomUUID()
  const receivedAt = input.receivedAt ?? new Date()

  if (payloadSize(input.rawBody) > input.adapter.maxPayloadBytes) {
    throw new PaymentIngestionError("PAYLOAD_TOO_LARGE", "Provider payload exceeds the allowed size.", {
      correlationId,
      maxPayloadBytes: input.adapter.maxPayloadBytes,
    })
  }

  const parsed = input.adapter.parseEvent(input.rawBody, input.headers)
  if (locationId) {
    let body: Record<string, unknown>
    try {
      body = JSON.parse(input.rawBody)
    } catch {
      throw new PaymentIngestionError("INVALID_PAYLOAD", "Provider route requires a signed JSON object.")
    }
    if (body?.locationId !== locationId || body.providerAccountId !== input.providerAccountId ||
      body.providerCode !== input.adapter.providerCode || (input.providerCode !== undefined && input.providerCode !== body.providerCode) ||
      (body.organizationId !== undefined && body.organizationId !== input.organizationId)) {
      throw new PaymentIngestionError("INVALID_PAYLOAD", "Provider evidence does not match its route.")
    }
  }
  const canonicalPayload = input.adapter.canonicalPayload(input.rawBody)
  const rawPayloadHash = sha256(canonicalPayload)
  const headersHash = sha256(JSON.stringify(input.headers))
  const evidence = parsed.rawPayload
  if (!locationId && typeof evidence === "object" && evidence && !Array.isArray(evidence) &&
      "locationId" in evidence && "providerAccountId" in evidence && "providerCode" in evidence) {
    // A scoped envelope cannot fall back to the legacy tenant-wide queue.
    return { status: "REJECTED", providerEventId: parsed.providerEventId, rawPayloadHash, correlationId }
  }

  return db.$transaction(async (tx) => {
    if (locationId && !await isTransformationEnabledInTx(tx, {
      organizationId: input.organizationId, locationId, capability: "external_commands",
    })) throw new PaymentIngestionError("PROVIDER_ACCOUNT_INACTIVE", "Provider route is unavailable.")

    const providerAccount = await tx.providerAccount.findFirst({
      where: {
        organizationId: input.organizationId,
        ...(input.providerAccountId ? { id: input.providerAccountId } : { providerCode: input.providerCode ?? input.adapter.providerCode }),
      },
      select: { id: true, status: true },
    })

    if (!providerAccount) {
      throw new PaymentIngestionError("PROVIDER_ACCOUNT_NOT_FOUND", "Provider account mapping was not found.", {
        correlationId,
      })
    }

    if (providerAccount.status !== ProviderAccountStatus.ACTIVE) {
      throw new PaymentIngestionError("PROVIDER_ACCOUNT_INACTIVE", "Provider account is not active for ingestion.", {
        correlationId,
        providerAccountId: providerAccount.id,
      })
    }

    // Close reads provider availability and critical exceptions tenant-wide.
    // Serialize source writes after the complete assessment set, then reread
    // provider status and idempotency under its row lock using Read Committed.
    await lockReconciliationCloseCatalogInTx(tx, input.organizationId)
    const affectedPeriodIds = await lockReconciliationClosePeriodsInTx(tx, input.organizationId)
    await tx.$queryRaw`SELECT id FROM provider_accounts WHERE id = ${providerAccount.id} AND "organizationId" = ${input.organizationId} FOR UPDATE`
    const currentProvider = await tx.providerAccount.findFirst({
      where: { id: providerAccount.id, organizationId: input.organizationId },
      select: { status: true, providerCode: true, archivedAt: true, currencyCode: true },
    })
    if (currentProvider?.status !== ProviderAccountStatus.ACTIVE) {
      throw new PaymentIngestionError("PROVIDER_ACCOUNT_INACTIVE", "Provider account is not active for ingestion.", { correlationId, providerAccountId: providerAccount.id })
    }

    if (locationId && (currentProvider.providerCode !== input.adapter.providerCode ||
      currentProvider.archivedAt || currentProvider.currencyCode !== (parsed.currencyCode ?? "XAF"))) {
      throw new PaymentIngestionError("INVALID_PAYLOAD", "Provider evidence does not match the active account.")
    }
    const now = input.now ?? (locationId ? new Date() : receivedAt)
    const signatureValid = input.adapter.verifySignature({
      rawBody: input.rawBody,
      headers: input.headers,
      secret: input.secret,
      now,
    })
    if (locationId && !signatureValid) {
      throw new PaymentIngestionError(signatureFailureReason(input.headers, input.adapter.timestampToleranceSeconds, now),
        "Provider signature could not be verified.")
    }
    const existing = await tx.providerEvent.findFirst({
      where: {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        providerEventId: parsed.providerEventId,
      },
      select: { id: true, rawPayloadHash: true, correlationId: true, signatureValid: true, status: true },
    })

    const inboxIdempotencyKey = sha256(`${providerAccount.id}|${parsed.providerEventId}|${rawPayloadHash}`)
    if (existing?.rawPayloadHash === rawPayloadHash) {
      if (!signatureValid || !existing.signatureValid ||
          (existing.status !== ProviderEventStatus.VERIFIED && existing.status !== ProviderEventStatus.PROCESSED)) {
        return { status: "REJECTED", providerEventId: parsed.providerEventId, rawPayloadHash, correlationId }
      }
      const originalCorrelation = existing.correlationId ?? correlationId
      if (locationId) {
        // A duplicate is a read. In particular it must not touch a lease, spend
        // the worker retry budget or silently adopt a legacy unscoped receipt.
        const inbox = await tx.paymentReconciliationInboxItem.findFirst({
          where: { organizationId: input.organizationId, providerAccountId: providerAccount.id,
            source: PaymentReconciliationInboxSource.PROVIDER_EVENT, idempotencyKey: inboxIdempotencyKey,
            externalId: parsed.providerEventId, payloadHash: rawPayloadHash, correlationId: originalCorrelation },
          select: { id: true },
        })
        const retained = inbox && await tx.businessEvent.findFirst({
          where: { organizationId: input.organizationId, locationId, eventSource: "PROVIDER_WEBHOOK",
            eventType: "payment.provider_event.captured", sourceType: "PAYMENT_RECONCILIATION",
            idempotencyKey: `provider-event:${existing.id}:captured`, sourceId: existing.id,
            documentHash: rawPayloadHash, correlationId: originalCorrelation,
            outboxMessages: { some: { organizationId: input.organizationId, eventName: scopedReceipt,
              channel: "NOTIFICATION", correlationId: originalCorrelation,
              payload: { path: ["inboxItemId"], equals: inbox.id } } } },
          select: { id: true },
        })
        if (!existing.correlationId || !inbox || !retained) {
          throw new PaymentIngestionError("DUPLICATE_PROVIDER_EVENT", "The original provider receipt requires review.")
        }
        return { status: "DUPLICATE", providerEventId: parsed.providerEventId, providerEventRecordId: existing.id,
          inboxItemId: inbox.id, rawPayloadHash, correlationId: originalCorrelation }
      }
      const inbox = await tx.paymentReconciliationInboxItem.upsert({
        where: {
          organizationId_source_idempotencyKey: {
            organizationId: input.organizationId,
            source: PaymentReconciliationInboxSource.PROVIDER_EVENT,
            idempotencyKey: inboxIdempotencyKey,
          },
        },
        create: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          source: PaymentReconciliationInboxSource.PROVIDER_EVENT,
          status: PaymentReconciliationInboxStatus.IGNORED,
          idempotencyKey: inboxIdempotencyKey,
          externalId: parsed.providerEventId,
          payloadHash: rawPayloadHash,
          payloadSummary: redactedProviderPayload(parsed),
          processedAt: receivedAt,
          correlationId: originalCorrelation,
        },
        update: {
          attempts: { increment: 1 },
        },
        select: { id: true },
      })

      logger.info("payment-reconciliation.provider-event.duplicate", {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        providerEventId: parsed.providerEventId,
        correlationId: originalCorrelation,
      })

      return {
        status: "DUPLICATE",
        providerEventId: parsed.providerEventId,
        providerEventRecordId: existing.id,
        inboxItemId: inbox.id,
        rawPayloadHash,
        correlationId: originalCorrelation,
      }
    }

    if (existing && existing.rawPayloadHash !== rawPayloadHash) {
      if (locationId) {
        // Account lock serializes retries of the same altered evidence.
        const retained = await tx.paymentException.findFirst({
          where: { organizationId: input.organizationId, providerAccountId: providerAccount.id,
            providerEventId: existing.id, type: PaymentExceptionType.TAMPER_SIGNAL,
            evidence: { path: ["incomingPayloadHash"], equals: rawPayloadHash } },
          select: { id: true, correlationId: true },
        })
        if (retained) return { status: "TAMPERED", providerEventId: parsed.providerEventId,
          providerEventRecordId: existing.id, exceptionId: retained.id, rawPayloadHash, correlationId: retained.correlationId ?? correlationId }
      }
      const exception = await tx.paymentException.create({
        data: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          providerEventId: existing.id,
          type: PaymentExceptionType.TAMPER_SIGNAL,
          severity: ExceptionSeverity.CRITICAL,
          status: PaymentExceptionStatus.OPEN,
          sourceType: "ProviderEvent",
          sourceId: parsed.providerEventId,
          evidence: {
            existingPayloadHash: existing.rawPayloadHash,
            incomingPayloadHash: rawPayloadHash,
            correlationId,
          },
          correlationId,
        },
        select: { id: true },
      })

      await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
        sourceCode: "PAYMENT_PROVIDER_EVENT_REJECTED", sourceId: exception.id, periodIds: affectedPeriodIds,
        staleReason: "Altered provider evidence created a critical exception; review the retained original and rejected payload hashes.",
        newEvidenceHash: rawPayloadHash, correlationId,
      })

      if (!locationId) await emitIngestionAlert({
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        providerEventId: parsed.providerEventId,
        reason: "TAMPERED_PROVIDER_EVENT",
        correlationId,
      })

      return {
        status: "TAMPERED",
        providerEventId: parsed.providerEventId,
        providerEventRecordId: existing.id,
        exceptionId: exception.id,
        rawPayloadHash,
        correlationId,
      }
    }

    const failureReason = signatureValid
      ? null
      : signatureFailureReason(input.headers, input.adapter.timestampToleranceSeconds, now)
    const rejectedStatus = failureReason === "REPLAYED_EVENT"
      ? ProviderEventStatus.REPLAYED
      : ProviderEventStatus.TAMPERED

    const event = await tx.providerEvent.create({
      data: {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        providerEventId: parsed.providerEventId,
        providerTransactionId: parsed.providerTransactionId,
        providerReference: parsed.providerReference,
        eventType: parsed.eventType,
        status: signatureValid ? ProviderEventStatus.VERIFIED : rejectedStatus,
        direction: parsed.direction,
        amount: toDecimal(parsed.amount),
        feeAmount: toDecimal(parsed.feeAmount),
        currencyCode: parsed.currencyCode ?? "XAF",
        occurredAt: parsed.occurredAt,
        receivedAt,
        idempotencyKey: inboxIdempotencyKey,
        correlationId,
        rawPayload: parsed.rawPayload,
        redactedPayload: redactedProviderPayload(parsed),
        rawPayloadHash,
        headersHash,
        signatureHash: firstHeader(input.headers, "x-provider-signature")
          ? sha256(String(firstHeader(input.headers, "x-provider-signature")))
          : null,
        signatureValid,
        providerCustomerReferenceMasked: parsed.providerCustomerReferenceMasked,
        providerCustomerReferenceHash: parsed.providerCustomerReferenceHash,
      },
      select: { id: true },
    })

    const inboxData = {
      organizationId: input.organizationId,
      providerAccountId: providerAccount.id,
      source: PaymentReconciliationInboxSource.PROVIDER_EVENT,
      status: signatureValid ? PaymentReconciliationInboxStatus.RECEIVED : PaymentReconciliationInboxStatus.FAILED,
      idempotencyKey: inboxIdempotencyKey,
      externalId: parsed.providerEventId,
      payloadHash: rawPayloadHash,
      payloadSummary: redactedProviderPayload(parsed),
      lastError: failureReason,
      correlationId,
    }
    const inbox = locationId
      ? await tx.paymentReconciliationInboxItem.create({ data: inboxData, select: { id: true } })
      : await tx.paymentReconciliationInboxItem.upsert({
          where: {
            organizationId_source_idempotencyKey: {
              organizationId: input.organizationId,
              source: PaymentReconciliationInboxSource.PROVIDER_EVENT,
              idempotencyKey: inboxIdempotencyKey,
            },
          },
          create: inboxData,
          update: { attempts: { increment: 1 }, lastError: failureReason },
          select: { id: true },
        })

    if (!signatureValid) {
      const exception = await tx.paymentException.create({
        data: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          providerEventId: event.id,
          type: failureReason === "REPLAYED_EVENT" ? PaymentExceptionType.REPLAY_SPIKE : PaymentExceptionType.SIGNATURE_FAILURE,
          severity: ExceptionSeverity.CRITICAL,
          status: PaymentExceptionStatus.OPEN,
          sourceType: "ProviderEvent",
          sourceId: event.id,
          evidence: {
            failureReason,
            rawPayloadHash,
            correlationId,
          },
          correlationId,
        },
        select: { id: true },
      })

      await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
        sourceCode: "PAYMENT_PROVIDER_EVENT_REJECTED", sourceId: exception.id, periodIds: affectedPeriodIds,
        staleReason: "Rejected provider evidence created a critical exception; review signature or replay failure before close.",
        newEvidenceHash: rawPayloadHash, correlationId,
      })

      await emitIngestionAlert({
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        providerEventId: parsed.providerEventId,
        reason: failureReason ?? "INVALID_SIGNATURE",
        correlationId,
      })

      await recordBusinessEventInTx(tx, {
        organizationId: input.organizationId,
        eventType: "payment.provider_event.rejected",
        correlationId,
        eventSource: "PROVIDER_WEBHOOK",
        idempotencyKey: `provider-event:${event.id}:rejected`,
        sourceType: "PAYMENT_RECONCILIATION",
        sourceId: event.id,
        documentHash: rawPayloadHash,
        payload: {
          providerEventRecordId: event.id,
          providerEventId: parsed.providerEventId,
          providerTransactionId: parsed.providerTransactionId ?? null,
          providerReference: parsed.providerReference ?? null,
          providerAccountId: providerAccount.id,
          inboxItemId: inbox.id,
          exceptionId: exception.id,
          status: rejectedStatus,
          failureReason,
          rawPayloadHash,
          headersHash,
          correlationId,
        },
        outboxMessages: [
          {
            channel: "NOTIFICATION",
            eventName: "payment.provider_event.rejected",
            payload: {
              providerEventRecordId: event.id,
              providerEventId: parsed.providerEventId,
              providerAccountId: providerAccount.id,
              exceptionId: exception.id,
              failureReason,
              correlationId,
            },
          },
        ],
      })

      return {
        status: "REJECTED",
        providerEventId: parsed.providerEventId,
        providerEventRecordId: event.id,
        inboxItemId: inbox.id,
        exceptionId: exception.id,
        rawPayloadHash,
        correlationId,
      }
    }

    logger.info("payment-reconciliation.provider-event.captured", {
      organizationId: input.organizationId,
      providerAccountId: providerAccount.id,
      providerEventId: parsed.providerEventId,
      correlationId,
    })

    await recordBusinessEventInTx(tx, {
      organizationId: input.organizationId,
      eventType: "payment.provider_event.captured",
      correlationId,
      ...(locationId ? { locationId } : {}),
      eventSource: "PROVIDER_WEBHOOK",
      idempotencyKey: `provider-event:${event.id}:captured`,
      sourceType: "PAYMENT_RECONCILIATION",
      sourceId: event.id,
      documentHash: rawPayloadHash,
      payload: {
        providerEventRecordId: event.id,
        providerEventId: parsed.providerEventId,
        providerTransactionId: parsed.providerTransactionId ?? null,
        providerReference: parsed.providerReference ?? null,
        providerAccountId: providerAccount.id,
        inboxItemId: inbox.id,
        ...(locationId ? { locationId } : {}),
        eventType: parsed.eventType,
        direction: parsed.direction,
        amount: parsed.amount === null || parsed.amount === undefined ? null : String(parsed.amount),
        feeAmount: parsed.feeAmount === null || parsed.feeAmount === undefined ? null : String(parsed.feeAmount),
        currencyCode: parsed.currencyCode ?? "XAF",
        occurredAt: parsed.occurredAt,
        receivedAt,
        rawPayloadHash,
        headersHash,
        signatureValid,
        correlationId,
      },
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: locationId ? scopedReceipt : "payment.provider_event.captured",
          payload: {
            ...(locationId ? { locationId } : {}),
            providerEventRecordId: event.id,
            providerEventId: parsed.providerEventId,
            providerAccountId: providerAccount.id,
            inboxItemId: inbox.id,
            amount: parsed.amount === null || parsed.amount === undefined ? null : String(parsed.amount),
            currencyCode: parsed.currencyCode ?? "XAF",
            correlationId,
          },
        },
      ],
    })

    await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
      sourceCode: "PAYMENT_PROVIDER_EVENT_CAPTURED",
      sourceId: event.id,
      periodIds: affectedPeriodIds,
      staleReason: "Provider event capture changed certified close evidence.",
      newEvidenceHash: rawPayloadHash,
      correlationId,
    })

    return {
      status: "CAPTURED",
      providerEventId: parsed.providerEventId,
      providerEventRecordId: event.id,
      inboxItemId: inbox.id,
      rawPayloadHash,
      correlationId,
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
