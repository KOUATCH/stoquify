import { createHmac } from "node:crypto"
jest.mock("server-only", () => ({}))
jest.mock("@/services/reconciliation/reconciliation-close-order.service", () => ({ lockReconciliationCloseCatalogInTx: jest.fn(), lockReconciliationClosePeriodsInTx: jest.fn() }))
import { lockReconciliationCloseCatalogInTx, lockReconciliationClosePeriodsInTx } from "@/services/reconciliation/reconciliation-close-order.service"

import {
  ExceptionSeverity,
  PaymentExceptionType,
  PaymentReconciliationInboxStatus,
  ProviderAccountStatus,
  ProviderEventStatus,
} from "@prisma/client"

import { db } from "@/prisma/db"

import { MobileMoneyHmacAdapter, sha256 } from "../adapters/mobile-money-hmac.adapter"
import { captureProviderEvent, captureScopedProviderEvent } from "../provider-event.service"
import { createAlert } from "@/lib/error-handling/monitoring"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
jest.mock("@/services/modules/transformation-access.service", () => ({ isTransformationEnabledInTx: jest.fn() }))

jest.mock("@/prisma/db", () => ({
  db: {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    providerAccount: { findFirst: jest.fn() },
    providerEvent: { findFirst: jest.fn(), create: jest.fn() },
    paymentReconciliationInboxItem: { upsert: jest.fn(), create: jest.fn(), findFirst: jest.fn() },
    paymentException: { create: jest.fn(), findFirst: jest.fn() },
    businessEvent: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    ledgerAuditEvent: { create: jest.fn() },
    closeRun: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    closePackExport: { findFirst: jest.fn(), update: jest.fn() },
    auditLog: { create: jest.fn() },
  },
}))

jest.mock("@/lib/error-handling/monitoring", () => ({
  AlertSeverity: { HIGH: "HIGH" },
  AlertType: { SECURITY: "SECURITY" },
  createAlert: jest.fn().mockResolvedValue({ id: "alert-1" }),
}))

const mockedDb = db as unknown as {
  $transaction: jest.Mock
  $queryRaw: jest.Mock
  providerAccount: { findFirst: jest.Mock }
  providerEvent: { findFirst: jest.Mock; create: jest.Mock }
  paymentReconciliationInboxItem: { upsert: jest.Mock; create: jest.Mock; findFirst: jest.Mock }
  paymentException: { create: jest.Mock; findFirst: jest.Mock }
  businessEvent: { findUnique: jest.Mock; findFirst: jest.Mock; create: jest.Mock; update: jest.Mock }
  ledgerAuditEvent: { create: jest.Mock }
  closeRun: { findMany: jest.Mock; findFirst: jest.Mock; update: jest.Mock }
  closePackExport: { findFirst: jest.Mock; update: jest.Mock }
  auditLog: { create: jest.Mock }
}

const adapter = new MobileMoneyHmacAdapter("mtn-momo", 1024, 300)
const secret = "provider-secret"
const now = new Date("2026-06-14T12:00:00Z")

function rawEvent(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    eventId: "evt-1",
    transactionId: "txn-1",
    reference: "ref-1",
    eventType: "PAYMENT_SUCCEEDED",
    amount: "10000",
    feeAmount: "100",
    currencyCode: "XAF",
    occurredAt: "2026-06-14T11:59:00Z",
    customerMsisdn: "237699000000",
    ...overrides,
  })
}

function headersFor(rawBody: string, timestamp = now.getTime(), signingSecret = secret) {
  const signature = createHmac("sha256", signingSecret)
    .update(`${timestamp}.${adapter.canonicalPayload(rawBody)}`)
    .digest("hex")

  return {
    "x-provider-timestamp": String(timestamp),
    "x-provider-signature": `sha256=${signature}`,
  }
}

function arrangeCertifiedCloseTarget() {
  mockedDb.closeRun.findMany.mockResolvedValue([{ id: "close-run-1", packExports: [{ id: "close-pack-export-1" }] }])
  mockedDb.closeRun.findFirst.mockResolvedValue({
    id: "close-run-1",
    organizationId: "org-1",
    status: "CERTIFIED",
    metadata: null,
  })
  mockedDb.closePackExport.findFirst.mockResolvedValue({ id: "close-pack-export-1", metadata: { mode: "CERTIFIED" } })
  mockedDb.closePackExport.update.mockResolvedValue({ id: "close-pack-export-1" })
  mockedDb.closeRun.update.mockResolvedValue({ id: "close-run-1" })
  mockedDb.ledgerAuditEvent.create.mockResolvedValue({ id: "ledger-audit-1" })
}

describe("provider event ingestion", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(lockReconciliationCloseCatalogInTx as jest.Mock).mockReset()
    ;(lockReconciliationClosePeriodsInTx as jest.Mock).mockReset().mockResolvedValue(["prior-period", "period-1"])
    mockedDb.$transaction.mockImplementation(async (callback) => callback(mockedDb))
    mockedDb.$queryRaw.mockResolvedValue([{ id: "close-run-1" }])
    mockedDb.providerAccount.findFirst.mockResolvedValue({
      id: "provider-account-1",
      status: ProviderAccountStatus.ACTIVE,
      providerCode: adapter.providerCode,
      currencyCode: "XAF",
    })
    mockedDb.providerEvent.findFirst.mockResolvedValue(null)
    mockedDb.providerEvent.create.mockResolvedValue({ id: "provider-event-1" })
    mockedDb.paymentReconciliationInboxItem.upsert.mockResolvedValue({ id: "inbox-1" })
    mockedDb.paymentException.create.mockResolvedValue({ id: "exception-1" })
    mockedDb.businessEvent.findUnique.mockResolvedValue(null)
    mockedDb.businessEvent.create.mockImplementation(async (args) => ({
      id: "business-event-1",
      ...args.data,
      outboxMessages: args.data.outboxMessages.create,
    }))
    mockedDb.closeRun.findMany.mockResolvedValue([])
    mockedDb.closeRun.findFirst.mockResolvedValue(null)
    mockedDb.closeRun.update.mockResolvedValue({ id: "close-run-1" })
    mockedDb.closePackExport.findFirst.mockResolvedValue(null)
    mockedDb.closePackExport.update.mockResolvedValue({ id: "close-pack-export-1" })
    mockedDb.ledgerAuditEvent.create.mockResolvedValue({ id: "ledger-audit-1" })
  })

  it.each(["signature", "altered"])("invalidates critical %s rejection using exception evidence", async kind => {
    arrangeCertifiedCloseTarget()
    const rawBody = rawEvent()
    if (kind === "altered") mockedDb.providerEvent.findFirst.mockResolvedValue({ id: "original", rawPayloadHash: "retained-original-hash" })
    const result = await captureProviderEvent({ organizationId: "org-1", providerAccountId: "provider-account-1", adapter, rawBody,
      headers: headersFor(rawBody, now.getTime(), kind === "signature" ? "wrong-secret" : secret), secret, now })
    expect(result.status).toBe(kind === "signature" ? "REJECTED" : "TAMPERED")
    expect(mockedDb.businessEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "close.certification.invalidated",
      payload: expect.objectContaining({ sourceCode: "PAYMENT_PROVIDER_EVENT_REJECTED", sourceId: "exception-1", sourceModel: "PaymentException", sourceTable: "payment_exceptions" }) }) }))
    if (kind === "altered") expect(mockedDb.providerEvent.create).not.toHaveBeenCalled()
    else expect(mockedDb.providerEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "TAMPERED", signatureValid: false }) }))
  })

  it("rechecks provider status after the coordination wait before writing", async () => {
    mockedDb.providerAccount.findFirst.mockResolvedValueOnce({ id: "provider-account-1", status: ProviderAccountStatus.ACTIVE }).mockResolvedValueOnce({ status: ProviderAccountStatus.SUSPENDED })
    const rawBody = rawEvent()
    await expect(captureProviderEvent({ organizationId: "org-1", providerAccountId: "provider-account-1", adapter, rawBody, headers: headersFor(rawBody), secret, now })).rejects.toMatchObject({ reason: "PROVIDER_ACCOUNT_INACTIVE" })
    expect(mockedDb.providerEvent.create).not.toHaveBeenCalled(); expect(mockedDb.paymentException.create).not.toHaveBeenCalled()
  })

  it("captures a valid provider event as verified evidence", async () => {
    const rawBody = rawEvent()

    const result = await captureProviderEvent({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      adapter,
      rawBody,
      headers: headersFor(rawBody),
      secret,
      now,
      correlationId: "corr-1",
    })

    expect(result).toMatchObject({
      status: "CAPTURED",
      providerEventId: "evt-1",
      providerEventRecordId: "provider-event-1",
      inboxItemId: "inbox-1",
      correlationId: "corr-1",
    })
    expect(mockedDb.providerEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ProviderEventStatus.VERIFIED,
          signatureValid: true,
          rawPayloadHash: sha256(adapter.canonicalPayload(rawBody)),
        }),
      }),
    )
    expect(mockedDb.paymentException.create).not.toHaveBeenCalled()
    expect(mockedDb.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          eventType: "payment.provider_event.captured",
          eventSource: "PROVIDER_WEBHOOK",
          idempotencyKey: "provider-event:provider-event-1:captured",
          sourceType: "PAYMENT_RECONCILIATION",
          sourceId: "provider-event-1",
          documentHash: sha256(adapter.canonicalPayload(rawBody)),
          outboxMessages: {
            create: [
              expect.objectContaining({
                channel: "NOTIFICATION",
                eventName: "payment.provider_event.captured",
              }),
            ],
          },
        }),
        include: { outboxMessages: true },
      }),
    )
  })

  it("coordinates all tenant periods before provider rows and invalidates captured evidence", async () => {
    arrangeCertifiedCloseTarget()
    const rawBody = rawEvent()

    await captureProviderEvent({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      adapter,
      rawBody,
      headers: headersFor(rawBody),
      secret,
      now,
      correlationId: "corr-close-provider",
    })

    expect((lockReconciliationCloseCatalogInTx as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((lockReconciliationClosePeriodsInTx as jest.Mock).mock.invocationCallOrder[0])
    expect((lockReconciliationClosePeriodsInTx as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(mockedDb.$queryRaw.mock.invocationCallOrder[0])
    expect(mockedDb.closeRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ AND: expect.arrayContaining([{ OR: [{ periodId: { in: ["period-1", "prior-period"] } }] }]) }) }))
    expect(mockedDb.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "ReadCommitted" })

    expect(mockedDb.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: "close.certification.invalidated",
          metadata: expect.objectContaining({
            sourceCode: "PAYMENT_PROVIDER_EVENT_CAPTURED",
            sourceDomain: "payments",
            sourceTable: "provider_events",
          }),
        }),
      }),
    )
    expect(mockedDb.closeRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "close-run-1" },
        data: expect.objectContaining({
          status: "BLOCKED",
          metadata: expect.objectContaining({
            staleState: expect.objectContaining({
              sourceCode: "PAYMENT_PROVIDER_EVENT_CAPTURED",
              newEvidenceHash: sha256(adapter.canonicalPayload(rawBody)),
              correlationId: "corr-close-provider",
            }),
          }),
        }),
      }),
    )
  })

  it("returns duplicate for the same provider event and same payload hash", async () => {
    const rawBody = rawEvent()
    mockedDb.providerEvent.findFirst.mockResolvedValue({
      id: "provider-event-1",
      signatureValid: true,
      status: ProviderEventStatus.VERIFIED,
      correlationId: "original",
      rawPayloadHash: sha256(adapter.canonicalPayload(rawBody)),
    })

    const result = await captureProviderEvent({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      adapter,
      rawBody,
      headers: headersFor(rawBody),
      secret,
      now,
    })

    expect(result.status).toBe("DUPLICATE")
    expect(result.correlationId).toBe("original")
    expect(mockedDb.paymentReconciliationInboxItem.upsert.mock.calls[0][0].update).not.toHaveProperty("correlationId")
    expect(mockedDb.providerEvent.create).not.toHaveBeenCalled()
    expect(mockedDb.businessEvent.create).not.toHaveBeenCalled()
    expect(mockedDb.paymentReconciliationInboxItem.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: PaymentReconciliationInboxStatus.IGNORED,
        }),
      }),
    )
  })

  describe("scoped provider command", () => {
    const route = { locationId: "branch", providerAccountId: "provider-account-1", providerCode: adapter.providerCode }
    const rawBody = rawEvent(route)
    const input = { ...route, organizationId: "org-1", rawBody, adapter, secret, now, headers: headersFor(rawBody), correlationId: "request" }
    const original = { id: "provider-event-1", signatureValid: true, status: ProviderEventStatus.VERIFIED,
      correlationId: "original", rawPayloadHash: sha256(adapter.canonicalPayload(rawBody)) }
    beforeEach(() => {
      jest.mocked(isTransformationEnabledInTx).mockResolvedValue(true)
      mockedDb.paymentReconciliationInboxItem.create.mockResolvedValue({ id: "inbox-1" })
      mockedDb.paymentReconciliationInboxItem.findFirst.mockResolvedValue({ id: "inbox-1" })
      mockedDb.businessEvent.findFirst.mockResolvedValue({ id: "business-event-1" })
      mockedDb.paymentException.findFirst.mockResolvedValue(null)
    })
    it("denies a disabled route before account lookup", async () => {
      jest.mocked(isTransformationEnabledInTx).mockResolvedValue(false)
      await expect(captureScopedProviderEvent(input)).rejects.toMatchObject({ reason: "PROVIDER_ACCOUNT_INACTIVE" })
      await expect(captureProviderEvent(input)).resolves.toMatchObject({ status: "REJECTED" })
      expect(mockedDb.providerAccount.findFirst).not.toHaveBeenCalled()
    })
    it.each(["organizationId", "locationId", "providerAccountId", "providerCode"])("requires the signed %s to agree", async key => {
      const rawBody = rawEvent({ ...route, [key]: "other" })
      await expect(captureScopedProviderEvent({ ...input, rawBody, headers: headersFor(rawBody) })).rejects.toMatchObject({ reason: "INVALID_PAYLOAD" })
      expect(mockedDb.$transaction).not.toHaveBeenCalled()
    })
    it("rechecks provider code on the locked account", async () => {
      mockedDb.providerAccount.findFirst.mockResolvedValue({ status: "ACTIVE", providerCode: "other", currencyCode: "XAF", id: route.providerAccountId })
      await expect(captureScopedProviderEvent(input)).rejects.toMatchObject({ reason: "INVALID_PAYLOAD" })
      expect(mockedDb.providerEvent.create).not.toHaveBeenCalled()
    })
    it("authenticates retries before accepting prior evidence and emits no external alert", async () => {
      mockedDb.providerEvent.findFirst.mockResolvedValue(original)
      const invalid = { ...input, headers: headersFor(rawBody, now.getTime(), "other") }
      await expect(captureScopedProviderEvent(invalid)).rejects.toMatchObject({ reason: "INVALID_SIGNATURE" })
      expect(mockedDb.providerEvent.findFirst).not.toHaveBeenCalled()
      await expect(captureProviderEvent(invalid)).resolves.toMatchObject({ status: "REJECTED" })
      expect(mockedDb.paymentReconciliationInboxItem.upsert).not.toHaveBeenCalled()
      expect(createAlert).not.toHaveBeenCalled()
    })
    it("persists one scoped receipt and carries its correlation across the queue", async () => {
      await expect(captureScopedProviderEvent(input)).resolves.toMatchObject({ status: "CAPTURED", correlationId: "request" })
      expect(mockedDb.paymentReconciliationInboxItem.create.mock.calls[0][0].data).toMatchObject({ status: "RECEIVED", correlationId: "request" })
      expect(mockedDb.businessEvent.create.mock.calls[0][0].data).toMatchObject({
        locationId: route.locationId, correlationId: "request",
        outboxMessages: { create: [{ channel: "NOTIFICATION", eventName: "payment.provider_event.scoped_receipt",
          correlationId: "request", payload: { locationId: route.locationId, providerAccountId: route.providerAccountId,
            inboxItemId: "inbox-1", providerEventRecordId: "provider-event-1", correlationId: "request" } }] },
      })
    })
    it("recovers a committed receipt without resetting the queue or adopting an unscoped outbox", async () => {
      mockedDb.providerEvent.findFirst.mockResolvedValue(original)
      await expect(captureScopedProviderEvent(input)).resolves.toMatchObject({ status: "DUPLICATE", correlationId: "original", inboxItemId: "inbox-1" })
      mockedDb.businessEvent.findFirst.mockResolvedValue(null)
      await expect(captureScopedProviderEvent(input)).rejects.toMatchObject({ reason: "DUPLICATE_PROVIDER_EVENT" })
      expect(mockedDb.paymentReconciliationInboxItem.upsert).not.toHaveBeenCalled()
      expect(mockedDb.paymentReconciliationInboxItem.create).not.toHaveBeenCalled()
      expect(mockedDb.businessEvent.create).not.toHaveBeenCalled()
    })
    it("retains one critical exception for retries of the same altered body", async () => {
      mockedDb.providerEvent.findFirst.mockResolvedValue({ ...original, rawPayloadHash: "previous" })
      await expect(captureScopedProviderEvent(input)).resolves.toMatchObject({ status: "TAMPERED" })
      mockedDb.paymentException.findFirst.mockResolvedValue({ id: "exception-1", correlationId: "request" })
      await expect(captureScopedProviderEvent({ ...input, correlationId: "retry" })).resolves.toMatchObject({
        status: "TAMPERED", exceptionId: "exception-1", correlationId: "request",
      })
      expect(mockedDb.paymentException.create).toHaveBeenCalledTimes(1)
      expect(mockedDb.providerEvent.create).not.toHaveBeenCalled()
      expect(createAlert).not.toHaveBeenCalled()
    })
  })

  it("creates a tamper exception when the same event id arrives with a different payload hash", async () => {
    const rawBody = rawEvent({ amount: "12000" })
    mockedDb.providerEvent.findFirst.mockResolvedValue({
      id: "provider-event-1",
      rawPayloadHash: "sha256:old",
    })

    const result = await captureProviderEvent({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      adapter,
      rawBody,
      headers: headersFor(rawBody),
      secret,
      now,
    })

    expect(result.status).toBe("TAMPERED")
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.TAMPER_SIGNAL,
          severity: ExceptionSeverity.CRITICAL,
        }),
      }),
    )
    expect(mockedDb.businessEvent.create).not.toHaveBeenCalled()
  })

  it("persists rejected evidence and an exception for missing signatures", async () => {
    const rawBody = rawEvent()

    const result = await captureProviderEvent({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      adapter,
      rawBody,
      headers: { "x-provider-timestamp": String(now.getTime()) },
      secret,
      now,
    })

    expect(result.status).toBe("REJECTED")
    expect(mockedDb.providerEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ProviderEventStatus.TAMPERED,
          signatureValid: false,
        }),
      }),
    )
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.SIGNATURE_FAILURE,
        }),
      }),
    )
    expect(mockedDb.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          eventType: "payment.provider_event.rejected",
          eventSource: "PROVIDER_WEBHOOK",
          idempotencyKey: "provider-event:provider-event-1:rejected",
          sourceType: "PAYMENT_RECONCILIATION",
          sourceId: "provider-event-1",
          documentHash: sha256(adapter.canonicalPayload(rawBody)),
        }),
        include: { outboxMessages: true },
      }),
    )
  })

  it("classifies stale signed events as replay attempts", async () => {
    const rawBody = rawEvent()
    const staleTimestamp = now.getTime() - 600_000

    const result = await captureProviderEvent({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      adapter,
      rawBody,
      headers: headersFor(rawBody, staleTimestamp),
      secret,
      now,
    })

    expect(result.status).toBe("REJECTED")
    expect(mockedDb.providerEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ProviderEventStatus.REPLAYED,
          signatureValid: false,
        }),
      }),
    )
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.REPLAY_SPIKE,
        }),
      }),
    )
  })

  it("rejects oversized provider payloads before persistence", async () => {
    const smallAdapter = new MobileMoneyHmacAdapter("mtn-momo", 10, 300)

    await expect(
      captureProviderEvent({
        organizationId: "org-1",
        providerAccountId: "provider-account-1",
        adapter: smallAdapter,
        rawBody: rawEvent(),
        headers: {},
        secret,
        now,
      }),
    ).rejects.toMatchObject({
      reason: "PAYLOAD_TOO_LARGE",
    })
    expect(mockedDb.providerEvent.create).not.toHaveBeenCalled()
  })
})
