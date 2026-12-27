import {
  ExceptionSeverity,
  MatchStatus,
  PaymentDirection,
  PaymentExceptionType,
  PaymentTransactionState,
  ProviderAccountStatus,
  ProviderEventStatus,
  ReconciliationRunStatus,
  StatementLineDirection,
  StatementLineStatus,
  Prisma,
} from "@prisma/client"

import { db } from "@/prisma/db"
import { lockReconciliationClosePeriodsInTx } from "../reconciliation-close-order.service"
import { recordCloseCertificationInvalidationsForSourceInTx } from "@/services/accounting/close-assurance-pack.service"
jest.mock("server-only", () => ({}))
jest.mock("../reconciliation-close-order.service", () => ({
  ...jest.requireActual("../reconciliation-close-order.service"),
  lockReconciliationCloseCatalogInTx: jest.fn(), lockReconciliationClosePeriodsInTx: jest.fn(),
}))
jest.mock("@/services/accounting/close-assurance-pack.service", () => ({ recordCloseCertificationInvalidationsForSourceInTx: jest.fn() }))
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { accountingPeriodReconciliationScope } from "../reconciliation-period-scope"

jest.mock("@/services/modules/module-admission.service", () => ({ assertModuleNewWorkInTx: jest.fn() }))

import {
  approveManualMatch,
  proposeManualMatch,
  runPaymentReconciliation,
} from "../payment-reconciliation-run.service"

jest.mock("@/prisma/db", () => ({
  db: {
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    auditLog: { create: jest.fn() },
    tenantModuleConfiguration: { findUnique: jest.fn().mockResolvedValue(null) },
    tenantModuleGrant: { findMany: jest.fn().mockResolvedValue([]) },
    tenantModuleConfigurationCommand: { count: jest.fn().mockResolvedValue(0) },
    providerAccount: { findFirst: jest.fn() },
    reconciliationRun: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    paymentTransaction: { findMany: jest.fn(), findFirst: jest.fn() },
    providerEvent: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    statementLine: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    matchRecord: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    paymentException: { create: jest.fn(), update: jest.fn(), findMany: jest.fn() },
    suspenseItem: { create: jest.fn() },
    paymentReconciliationInboxItem: { upsert: jest.fn(), createMany: jest.fn() },
  },
}))

const mockedDb = db as unknown as {
  $queryRaw: jest.Mock
  $transaction: jest.Mock
  providerAccount: { findFirst: jest.Mock }
  reconciliationRun: { findFirst: jest.Mock; create: jest.Mock; update: jest.Mock }
  paymentTransaction: { findMany: jest.Mock; findFirst: jest.Mock }
  providerEvent: { findMany: jest.Mock; findFirst: jest.Mock; update: jest.Mock }
  statementLine: { findMany: jest.Mock; findFirst: jest.Mock; update: jest.Mock }
  matchRecord: { create: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock }
  paymentException: { create: jest.Mock; update: jest.Mock; findMany: jest.Mock }
  suspenseItem: { create: jest.Mock }
  paymentReconciliationInboxItem: { upsert: jest.Mock; createMany: jest.Mock }
}

function amount(value: number | string) {
  return new Prisma.Decimal(value)
}

describe("durable payment reconciliation run service", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(lockReconciliationClosePeriodsInTx as jest.Mock).mockResolvedValue(["prior-period", "current-period"])
    mockedDb.$queryRaw.mockImplementation(async query => query.sql.includes('"organizations"') ? [{ id: "org-1", requestedModules: [] }] : [{ id: "provider-account-1" }])
    ;(assertModuleNewWorkInTx as jest.Mock).mockReset().mockResolvedValue(undefined)
    mockedDb.$transaction.mockImplementation(async (callback) => callback(mockedDb))
    mockedDb.providerAccount.findFirst.mockResolvedValue({
      id: "provider-account-1",
      providerCode: "mtn-momo",
      paymentRailId: "rail-1",
      currencyCode: "XAF",
      status: ProviderAccountStatus.ACTIVE,
      settlementLedgerAccountId: "account-512",
      suspenseLedgerAccountId: "account-471",
      paymentRail: { id: "rail-1", isActive: true },
      settlementAccounts: [{ id: "settlement-1" }],
    })
    mockedDb.reconciliationRun.findFirst.mockResolvedValue(null)
    mockedDb.reconciliationRun.create.mockResolvedValue({ id: "run-1" })
    mockedDb.reconciliationRun.update.mockResolvedValue({ id: "run-1" })
    mockedDb.paymentTransaction.findFirst.mockResolvedValue({
      id: "payment-transaction-1",
      amount: amount(10000),
      currencyCode: "XAF",
      state: "CONFIRMED", direction: "INBOUND",
    })
    mockedDb.providerEvent.findFirst.mockResolvedValue({
      id: "provider-event-1",
      amount: amount(10000),
      currencyCode: "XAF",
      status: "VERIFIED", direction: "INBOUND", signatureValid: true,
    })
    mockedDb.statementLine.findFirst.mockResolvedValue({
      id: "statement-line-1",
      amount: amount(10000),
      currencyCode: "XAF",
      status: "UNMATCHED", direction: "CREDIT",
    })
    mockedDb.matchRecord.create.mockResolvedValue({ id: "match-1" })
    mockedDb.matchRecord.findMany.mockResolvedValue([])
    mockedDb.providerEvent.update.mockResolvedValue({ id: "provider-event-1" })
    mockedDb.statementLine.update.mockResolvedValue({ id: "statement-line-1" })
    mockedDb.paymentException.create.mockResolvedValue({ id: "exception-1" })
    mockedDb.suspenseItem.create.mockResolvedValue({ id: "suspense-1" })
    mockedDb.paymentReconciliationInboxItem.upsert.mockResolvedValue({ id: "inbox-1" })
    mockedDb.paymentReconciliationInboxItem.createMany.mockResolvedValue({ count: 1 })
  })

  it("stops a new run before creating reconciliation effects", async () => {
    ;(assertModuleNewWorkInTx as jest.Mock).mockRejectedValueOnce(new Error("New work stopped"))
    await expect(runPaymentReconciliation({
      organizationId: "org-1", providerAccountId: "provider-account-1", businessDate: new Date("2026-09-05"),
    })).rejects.toThrow("New work stopped")
    expect(assertModuleNewWorkInTx).toHaveBeenCalledWith(mockedDb, {
      organizationId: "org-1", moduleSlug: "payment_reconciliation", operation: "payment.reconciliation.run.create",
    })
    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled()
    expect(mockedDb.paymentTransaction.findMany).not.toHaveBeenCalled()
    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
  })

  const fullPeriod = () => ({ id: "current-period", status: "OPEN", startDate: new Date("2026-06-01T00:00:00Z"), endDate: new Date("2026-06-30T23:59:59.999Z") })
  function periodSources(periods: object[] = [fullPeriod()]) {
    mockedDb.$queryRaw.mockImplementation(async query => query.sql.includes('FROM "accounting_periods"') ? periods : [{ id: "provider-account-1" }])
    mockedDb.paymentTransaction.findMany.mockResolvedValue([]); mockedDb.providerEvent.findMany.mockResolvedValue([]); mockedDb.statementLine.findMany.mockResolvedValue([])
  }

  it("derives a full accounting-period run from locked stored boundaries and retains its exact scope", async () => {
    periodSources()
    await runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", accountingPeriodId: "current-period", runById: "maker" })
    const period = fullPeriod(), exclusiveEnd = new Date("2026-07-01T00:00:00Z")
    const scope = accountingPeriodReconciliationScope("org-1", "provider-account-1", period.id, period.startDate, exclusiveEnd)
    expect(mockedDb.reconciliationRun.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      accountingPeriodId: period.id, businessDate: period.startDate, periodStart: period.startDate, periodEnd: exclusiveEnd,
      metadata: expect.objectContaining({ scope: expect.objectContaining(scope), runDedupeKey: JSON.stringify(["accounting-period", "org-1", "provider-account-1", period.id, period.startDate.toISOString(), exclusiveEnd.toISOString()]) }),
    }) }))
    expect(mockedDb.paymentTransaction.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ occurredAt: { gte: period.startDate, lt: exclusiveEnd } }) }))
    const periodRead = mockedDb.$queryRaw.mock.calls.find(([query]) => query.sql.includes('FROM "accounting_periods"'))![0]
    expect(periodRead.values).toEqual(["current-period", "org-1"]); expect(periodRead.sql).toContain("FOR SHARE")
  })

  it.each(["foreign", "CLOSED", "LOCKED", "mid-day start", "incomplete last day"])("rejects %s accounting-period scope before reconciliation writes", async kind => {
    const period = fullPeriod()
    periodSources(kind === "foreign" ? [] : [{ ...period, ...(kind === "CLOSED" || kind === "LOCKED" ? { status: kind } : {}),
      ...(kind === "mid-day start" ? { startDate: new Date("2026-06-01T12:00:00Z") } : {}), ...(kind === "incomplete last day" ? { endDate: new Date("2026-06-30T12:00:00Z") } : {}) }])
    await expect(runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", accountingPeriodId: period.id })).rejects.toMatchObject({ code: kind === "foreign" ? "NOT_FOUND" : "CONFLICT" })
    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled(); expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
    expect(mockedDb.paymentTransaction.findMany).not.toHaveBeenCalled(); expect(recordCloseCertificationInvalidationsForSourceInTx).not.toHaveBeenCalled()
  })

  it("retains the existing daily run and reports limited daily/period coexistence", async () => {
    periodSources(); mockedDb.reconciliationRun.findFirst.mockResolvedValue({ id: "retained-daily", status: "SIGNED" })
    await expect(runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", accountingPeriodId: "current-period" })).rejects.toThrow(/cannot coexist/)
    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled(); expect(mockedDb.reconciliationRun.update).not.toHaveBeenCalled()
    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
  })

  it("rejects a mismatched supplied daily date without widening the chosen day", async () => {
    periodSources()
    await expect(runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", accountingPeriodId: "current-period", businessDate: new Date("2026-06-14") })).rejects.toThrow(/first UTC day/)
    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled(); expect(mockedDb.paymentTransaction.findMany).not.toHaveBeenCalled()
  })

  it("rejects daily provider-operation proof for a full accounting period before a transaction", async () => {
    await expect(runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", accountingPeriodId: "current-period", providerOperationId: "daily-operation" })).rejects.toThrow(/daily reconciliation only/)
    expect(mockedDb.$transaction).not.toHaveBeenCalled(); expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled()
  })

  it("does not reinterpret a period query failure as a missing period or successful empty run", async () => {
    periodSources(); mockedDb.$queryRaw.mockRejectedValueOnce(new Error("period database unavailable"))
    await expect(runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", accountingPeriodId: "current-period" })).rejects.toThrow("period database unavailable")
    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled()
  })

  it("runs required reconciliation with real admission when only new manual journals are stopped", async () => {
    const actualAdmission = jest.requireActual<typeof import("@/services/modules/module-admission.service")>("@/services/modules/module-admission.service")
    ;(assertModuleNewWorkInTx as jest.Mock).mockImplementation(actualAdmission.assertModuleNewWorkInTx)
    mockedDb.$queryRaw.mockImplementation(async (query: { sql: string }) => query.sql.includes('"organizations"') ? [{ id: "org-1" }] : [{ newWorkStoppedModules: ["accounting"], newWorkStoppedAt: { accounting: "2026-09-05T12:00:00.000Z" } }])
    mockedDb.paymentTransaction.findMany.mockResolvedValue([{ id: "payment-transaction-1", amount: amount(10000), currencyCode: "XAF", providerTransactionId: "txn-1", providerReference: "ref-1", direction: PaymentDirection.INBOUND, state: PaymentTransactionState.CONFIRMED }])
    mockedDb.providerEvent.findMany.mockResolvedValue([{ id: "provider-event-1", providerEventId: "evt-1", eventType: "PAYMENT_SUCCEEDED", providerTransactionId: "txn-1", providerReference: "ref-1", amount: amount(10000), currencyCode: "XAF", direction: PaymentDirection.INBOUND, status: ProviderEventStatus.VERIFIED, signatureValid: true }])
    mockedDb.statementLine.findMany.mockResolvedValue([])
    await expect(runPaymentReconciliation({ organizationId: "org-1", providerAccountId: "provider-account-1", businessDate: new Date("2026-09-05"), runById: "maker-1" })).resolves.toMatchObject({ runId: "run-1", status: ReconciliationRunStatus.READY_FOR_SIGNOFF, matchCount: 1, exceptionCount: 0 })
    expect(mockedDb.$queryRaw).toHaveBeenCalledTimes(4)
    expect(mockedDb.matchRecord.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ paymentTransactionId: "payment-transaction-1", providerEventId: "provider-event-1", reconciliationRunId: "run-1" }) }))
  })

  it("creates explainable auto matches and itemized suspense for orphan statement lines", async () => {
    mockedDb.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "payment-transaction-1",
        amount: amount(10000),
        currencyCode: "XAF",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        direction: PaymentDirection.INBOUND,
        state: PaymentTransactionState.CONFIRMED,
      },
    ])
    mockedDb.providerEvent.findMany.mockResolvedValue([
      {
        id: "provider-event-1",
        providerEventId: "evt-1",
        eventType: "PAYMENT_SUCCEEDED",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        amount: amount(10000),
        currencyCode: "XAF",
        direction: PaymentDirection.INBOUND,
        status: ProviderEventStatus.VERIFIED,
        signatureValid: true,
      },
    ])
    mockedDb.statementLine.findMany.mockResolvedValue([
      {
        id: "statement-line-1",
        fingerprint: "fp-1",
        providerTransactionId: "txn-2",
        providerReference: "ref-2",
        amount: amount(5000),
        currencyCode: "XAF",
        direction: StatementLineDirection.CREDIT,
        status: StatementLineStatus.UNMATCHED,
      },
    ])

    const result = await runPaymentReconciliation({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      businessDate: new Date("2026-06-14T09:00:00Z"),
      correlationId: "corr-1",
    })

    expect(result).toMatchObject({
      runId: "run-1",
      status: ReconciliationRunStatus.NEEDS_REVIEW,
      matchCount: 1,
      exceptionCount: 1,
      suspenseCount: 1,
      suspenseAmount: "5000.00",
      correlationId: "corr-1",
    })
    expect(recordCloseCertificationInvalidationsForSourceInTx).toHaveBeenCalledWith(mockedDb, "org-1", expect.objectContaining({
      sourceCode: "PAYMENT_RECONCILIATION_CREATED", sourceId: "run-1", periodIds: ["prior-period", "current-period"],
    }), expect.any(Object))
    expect((lockReconciliationClosePeriodsInTx as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(mockedDb.reconciliationRun.create.mock.invocationCallOrder[0])
    expect(mockedDb.matchRecord.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: MatchStatus.AUTO_MATCHED,
          paymentTransactionId: "payment-transaction-1",
          providerEventId: "provider-event-1",
        }),
      }),
    )
    expect(mockedDb.providerEvent.update).toHaveBeenCalledWith({
      where: { id: "provider-event-1" },
      data: expect.objectContaining({
        status: ProviderEventStatus.PROCESSED,
        processedAt: expect.any(Date),
      }),
    })
    expect(mockedDb.statementLine.update).not.toHaveBeenCalled()
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.MISSING_INTERNAL_PAYMENT,
          severity: ExceptionSeverity.HIGH,
          statementLineId: "statement-line-1",
        }),
      }),
    )
    expect(mockedDb.suspenseItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reconciliationRunId: "run-1",
          amount: amount(5000),
        }),
      }),
    )
  })

  it("blocks a duplicate same-day reconciliation run before creating new rows", async () => {
    mockedDb.reconciliationRun.findFirst.mockResolvedValue({
      id: "existing-run-1",
      status: ReconciliationRunStatus.READY_FOR_SIGNOFF,
      correlationId: "existing-corr",
    })

    await expect(
      runPaymentReconciliation({
        organizationId: "org-1",
        providerAccountId: "provider-account-1",
        businessDate: new Date("2026-06-14T09:00:00Z"),
        correlationId: "corr-duplicate",
      }),
    ).rejects.toThrow("already exists")

    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled()
    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
  })

  it("blocks reconciliation before row creation when the provider account is not ready", async () => {
    mockedDb.providerAccount.findFirst.mockResolvedValue({
      id: "provider-account-1",
      paymentRailId: "rail-1",
      currencyCode: "XAF",
      status: ProviderAccountStatus.SUSPENDED,
      settlementLedgerAccountId: "account-512",
      suspenseLedgerAccountId: "account-471",
      paymentRail: { id: "rail-1", isActive: true },
      settlementAccounts: [{ id: "settlement-1" }],
    })

    await expect(runPaymentReconciliation({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      businessDate: new Date("2026-06-14T09:00:00Z"),
    })).rejects.toThrow(/active provider account/i)

    expect(mockedDb.reconciliationRun.findFirst).not.toHaveBeenCalled()
    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled()
  })
  it("blocks concurrent same-day reconciliation when a run is already in progress", async () => {
    mockedDb.reconciliationRun.findFirst.mockResolvedValue({
      id: "running-run-1",
      status: ReconciliationRunStatus.RUNNING,
      correlationId: "running-corr",
    })

    await expect(
      runPaymentReconciliation({
        organizationId: "org-1",
        providerAccountId: "provider-account-1",
        businessDate: new Date("2026-06-14T09:00:00Z"),
      }),
    ).rejects.toThrow("already in progress")

    expect(mockedDb.reconciliationRun.create).not.toHaveBeenCalled()
  })

  it("converts unique-key races into a controlled duplicate-run conflict", async () => {
    mockedDb.reconciliationRun.create.mockRejectedValueOnce({ code: "P2002" })
    mockedDb.paymentTransaction.findMany.mockResolvedValue([])
    mockedDb.providerEvent.findMany.mockResolvedValue([])
    mockedDb.statementLine.findMany.mockResolvedValue([])

    await expect(
      runPaymentReconciliation({
        organizationId: "org-1",
        providerAccountId: "provider-account-1",
        businessDate: new Date("2026-06-14T09:00:00Z"),
      }),
    ).rejects.toThrow("already exists")
  })

  it("creates an amount-mismatch exception instead of auto-matching conflicting evidence", async () => {
    mockedDb.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "payment-transaction-1",
        amount: amount(10000),
        currencyCode: "XAF",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        direction: PaymentDirection.INBOUND,
        state: PaymentTransactionState.CONFIRMED,
      },
    ])
    mockedDb.providerEvent.findMany.mockResolvedValue([
      {
        id: "provider-event-1",
        providerEventId: "evt-1",
        eventType: "PAYMENT_SUCCEEDED",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        amount: amount(9000),
        currencyCode: "XAF",
        direction: PaymentDirection.INBOUND,
        status: ProviderEventStatus.VERIFIED,
        signatureValid: true,
      },
    ])
    mockedDb.statementLine.findMany.mockResolvedValue([])

    const result = await runPaymentReconciliation({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      businessDate: new Date("2026-06-14T09:00:00Z"),
    })

    expect(result).toMatchObject({
      status: ReconciliationRunStatus.NEEDS_REVIEW,
      matchCount: 0,
      exceptionCount: 1,
      suspenseCount: 1,
    })
    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.AMOUNT_MISMATCH,
        }),
      }),
    )
  })

  it("marks matched statement evidence as consumed after an auto match", async () => {
    mockedDb.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "payment-transaction-1",
        amount: amount(10000),
        currencyCode: "XAF",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        direction: PaymentDirection.INBOUND,
        state: PaymentTransactionState.CONFIRMED,
      },
    ])
    mockedDb.providerEvent.findMany.mockResolvedValue([])
    mockedDb.statementLine.findMany.mockResolvedValue([
      {
        id: "statement-line-1",
        fingerprint: "fp-1",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        amount: amount(10000),
        currencyCode: "XAF",
        direction: StatementLineDirection.CREDIT,
        status: StatementLineStatus.UNMATCHED,
      },
    ])

    const result = await runPaymentReconciliation({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      businessDate: new Date("2026-06-14T09:00:00Z"),
      correlationId: "corr-statement-match",
    })

    expect(result).toMatchObject({
      status: ReconciliationRunStatus.READY_FOR_SIGNOFF,
      matchCount: 1,
      exceptionCount: 0,
      suspenseCount: 0,
      suspenseAmount: "0.00",
      correlationId: "corr-statement-match",
    })
    expect(mockedDb.matchRecord.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: MatchStatus.AUTO_MATCHED,
          paymentTransactionId: "payment-transaction-1",
          statementLineId: "statement-line-1",
        }),
      }),
    )
    expect(mockedDb.statementLine.update).toHaveBeenCalledWith({
      where: { id: "statement-line-1" },
      data: { status: StatementLineStatus.MATCHED },
    })
    expect(mockedDb.providerEvent.update).not.toHaveBeenCalled()
    expect(mockedDb.paymentException.create).not.toHaveBeenCalled()
    expect(mockedDb.suspenseItem.create).not.toHaveBeenCalled()
  })

  it("creates an amount-mismatch exception for conflicting statement evidence", async () => {
    mockedDb.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "payment-transaction-1",
        amount: amount(10000),
        currencyCode: "XAF",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        direction: PaymentDirection.INBOUND,
        state: PaymentTransactionState.CONFIRMED,
      },
    ])
    mockedDb.providerEvent.findMany.mockResolvedValue([])
    mockedDb.statementLine.findMany.mockResolvedValue([
      {
        id: "statement-line-1",
        fingerprint: "fp-1",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        amount: amount(9000),
        currencyCode: "XAF",
        direction: StatementLineDirection.CREDIT,
        status: StatementLineStatus.UNMATCHED,
      },
    ])

    const result = await runPaymentReconciliation({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      businessDate: new Date("2026-06-14T09:00:00Z"),
      correlationId: "corr-statement-mismatch",
    })

    expect(result).toMatchObject({
      status: ReconciliationRunStatus.NEEDS_REVIEW,
      matchCount: 0,
      exceptionCount: 1,
      suspenseCount: 1,
      suspenseAmount: "10000.00",
      correlationId: "corr-statement-mismatch",
    })
    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
    expect(mockedDb.statementLine.update).not.toHaveBeenCalled()
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.AMOUNT_MISMATCH,
          paymentTransactionId: "payment-transaction-1",
          statementLineId: "statement-line-1",
          evidence: expect.objectContaining({
            transactionAmount: "10000.00",
            providerAmount: null,
            statementAmount: "9000.00",
            mismatchSource: "STATEMENT_LINE",
            mismatchReasons: ["STATEMENT_LINE_AMOUNT"],
            rule: "EXTERNAL_EVIDENCE_MISMATCH",
          }),
        }),
      }),
    )
    expect(mockedDb.suspenseItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentTransactionId: "payment-transaction-1",
          amount: amount(10000),
        }),
      }),
    )
  })

  it("creates an exception when external evidence uses a different currency", async () => {
    mockedDb.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "payment-transaction-1",
        amount: amount(10000),
        currencyCode: "XAF",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        direction: PaymentDirection.INBOUND,
        state: PaymentTransactionState.CONFIRMED,
      },
    ])
    mockedDb.providerEvent.findMany.mockResolvedValue([
      {
        id: "provider-event-1",
        providerEventId: "evt-1",
        eventType: "PAYMENT_SUCCEEDED",
        providerTransactionId: "txn-1",
        providerReference: "ref-1",
        amount: amount(10000),
        currencyCode: "EUR",
        direction: PaymentDirection.INBOUND,
        status: ProviderEventStatus.VERIFIED,
        signatureValid: true,
      },
    ])
    mockedDb.statementLine.findMany.mockResolvedValue([])

    const result = await runPaymentReconciliation({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      businessDate: new Date("2026-06-14T09:00:00Z"),
    })

    expect(result).toMatchObject({
      status: ReconciliationRunStatus.NEEDS_REVIEW,
      matchCount: 0,
      exceptionCount: 1,
      suspenseCount: 1,
    })
    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
    expect(mockedDb.paymentException.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: PaymentExceptionType.AMOUNT_MISMATCH,
          evidence: expect.objectContaining({
            mismatchReasons: ["PROVIDER_EVENT_CURRENCY"],
          }),
        }),
      }),
    )
  })

  it("requires maker-checker separation for manual match approval", async () => {
    const occurredAt = new Date("2026-06-14T08:00:00Z")
    mockedDb.paymentException.findMany.mockResolvedValue([{ id: "exception-1", sourceId: "run-1", reconciliationRunId: "run-1", updatedAt: occurredAt,
      reconciliationRun: { id: "run-1", providerAccountId: "provider-account-1", periodStart: new Date("2026-06-14"), periodEnd: new Date("2026-06-15"), updatedAt: occurredAt } }])
    mockedDb.paymentTransaction.findFirst.mockResolvedValue({ id: "payment-transaction-1", occurredAt, amount: amount(10000), currencyCode: "XAF", state: "CONFIRMED", direction: "INBOUND" })
    mockedDb.statementLine.findFirst.mockResolvedValue({ id: "statement-line-1", occurredAt, amount: amount(10000), currencyCode: "XAF", status: "UNMATCHED", direction: "CREDIT" })
    mockedDb.matchRecord.create.mockImplementationOnce(({ data }: { data: object }) => ({ ...data, id: "proposed-match-1" }))

    const proposed = await proposeManualMatch({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      paymentTransactionId: "payment-transaction-1",
      statementLineId: "statement-line-1",
      proposedById: "maker-1",
      amountMatched: amount(10000),
      idempotencyKey: "existing-maker-checker-test",
      control: { actorPermissions: ["payments.reconciliation.match"] },
      correlationId: "corr-manual",
    })

    expect(proposed).toMatchObject({ matchId: "proposed-match-1", correlationId: "corr-manual" })
    const proposalMetadata = mockedDb.matchRecord.create.mock.calls.at(-1)[0].data.metadata
    const approvalControl = { actorPermissions: ["payments.reconciliation.override"], lastAuthAt: new Date() }

    mockedDb.matchRecord.findFirst.mockResolvedValue({
      id: "proposed-match-1",
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      paymentTransactionId: "payment-transaction-1",
      providerEventId: null,
      statementLineId: "statement-line-1",
      reconciliationRunId: "run-1",
      ledgerPostingBatchId: null,
      confidence: amount(75),
      amountMatched: amount(10000),
      currencyCode: "XAF",
      matchedById: "maker-1",
      metadata: proposalMetadata,
    })

    await expect(
      approveManualMatch({
        organizationId: "org-1",
        proposedMatchId: "proposed-match-1",
        approvedById: "maker-1",
        expectedEvidenceRevision: proposalMetadata.evidenceRevision,
        control: approvalControl,
      }),
    ).rejects.toThrow("independent approval")

    mockedDb.matchRecord.create.mockImplementationOnce(({ data }: { data: object }) => ({ ...data, id: "approved-match-1" }))
    await expect(
      approveManualMatch({
        organizationId: "org-1",
        proposedMatchId: "proposed-match-1",
        approvedById: "checker-1",
        expectedEvidenceRevision: proposalMetadata.evidenceRevision,
        control: approvalControl,
        correlationId: "corr-approve",
      }),
    ).resolves.toMatchObject({ matchId: "approved-match-1", correlationId: "corr-approve" })
  })

  it("rejects manual match evidence outside the tenant-scoped provider account", async () => {
    mockedDb.statementLine.findFirst.mockResolvedValue(null)

    await expect(proposeManualMatch({
      organizationId: "org-1",
      providerAccountId: "provider-account-1",
      paymentTransactionId: "payment-transaction-1",
      statementLineId: "statement-line-from-another-tenant",
      proposedById: "maker-1",
      amountMatched: amount(10000),
      idempotencyKey: "existing-foreign-line-test",
      control: { actorPermissions: ["payments.reconciliation.match"] },
    })).rejects.toThrow("Statement line not found")

    expect(mockedDb.matchRecord.create).not.toHaveBeenCalled()
  })
})
