import {
  MatchStatus,
  PaymentTransactionState,
  ProviderAccountStatus,
  ProviderEventStatus,
  Prisma,
} from "@prisma/client"
import { createHash } from "node:crypto"

import { reconciliationAmountSummary, type ReconciliationAmountSummary } from "./reconciliation-amount-summary"
import { suspenseMetadata } from "./payment-suspense-evidence"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { suspenseResolutionManifestEvidenceInTx } from "./payment-suspense-resolution-evidence.service"
import { exceptionClosureManifestEvidenceInTx } from "./payment-exception-closure-evidence.service"

export class UnreconciledSourcesError extends BusinessRuleError {
  constructor() {
    super("Current payment or provider evidence is not covered by this reconciliation run. Additional sources require reconciliation before preparing or signing.")
  }
}

export type ProviderAccountReconciliationContext = {
  id: string
  status: ProviderAccountStatus
  settlementLedgerAccountId: string | null
  suspenseLedgerAccountId: string | null
  paymentRail: {
    id: string
    isActive: boolean
  }
  settlementAccounts: Array<{ id: string }>
}

export type ReconciliationEvidenceManifestResult = {
  version: 1
  sourceHash: string
  amountSummary?: ReconciliationAmountSummary
  counts: {
    paymentTransactionCount: number
    providerEventCount: number
    statementFileCount: number
    statementLineCount: number
    matchRecordCount: number
    exceptionCount: number
    suspenseCount: number
  }
}

function iso(value: Date | null | undefined) {
  return value?.toISOString() ?? null
}

function decimal(value: Prisma.Decimal | null | undefined) {
  return value?.toDecimalPlaces(2).toFixed(2) ?? null
}

function sortedById<T extends { id: string }>(rows: T[]) {
  return [...rows].sort((left, right) => left.id.localeCompare(right.id))
}

export function stableReconciliationEvidenceStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableReconciliationEvidenceStringify).join(",")}]`

  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableReconciliationEvidenceStringify((value as Record<string, unknown>)[key])}`)
    .join(",")}}`
}

export function reconciliationCertificateSourceEvidenceHash(payload: unknown) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const evidence = (payload as Record<string, unknown>).evidence
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return null
  const sourceHash = (evidence as Record<string, unknown>).sourceHash
  return typeof sourceHash === "string" && sourceHash.length > 0 ? sourceHash : null
}
export function assertProviderAccountReconciliationReady(
  providerAccount: ProviderAccountReconciliationContext,
) {
  if (providerAccount.status !== ProviderAccountStatus.ACTIVE) {
    throw new BusinessRuleError("An active provider account is required for payment reconciliation.")
  }
  if (!providerAccount.paymentRail.isActive) {
    throw new BusinessRuleError("An active payment rail is required for payment reconciliation.")
  }
  if (!providerAccount.settlementLedgerAccountId || !providerAccount.suspenseLedgerAccountId) {
    throw new BusinessRuleError("Provider settlement and suspense ledger mappings are required for payment reconciliation.")
  }
  if (providerAccount.settlementAccounts.length === 0) {
    throw new BusinessRuleError("An approved effective settlement account is required for payment reconciliation.")
  }
}

function unlinkedManualAllocations({ organizationId, providerAccountId, periodStart, periodEnd }: {
  organizationId: string; providerAccountId: string; periodStart: Date; periodEnd: Date
}): Prisma.MatchRecordWhereInput {
  const scope = { organizationId, providerAccountId }
  const period = { gte: periodStart, lt: periodEnd }
  return { ...scope, reconciliationRunId: null, rule: "MANUAL", status: { in: ["APPROVED", "CORRECTED"] },
    OR: [
      { paymentTransaction: { is: { ...scope, occurredAt: period } } },
      { statementLine: { is: { ...scope, occurredAt: period } } },
      { providerEvent: { is: { ...scope, OR: [{ occurredAt: period }, { receivedAt: period }] } } },
    ] }
}

export async function buildReconciliationEvidenceManifestInTx(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    providerAccountId: string
    reconciliationRunId: string
    periodStart: Date
    periodEnd: Date
    includeAmountSummary?: boolean
    requireCompleteCoverage?: boolean
  },
): Promise<ReconciliationEvidenceManifestResult> {
  const [
    paymentTransactions,
    providerEvents,
    statementFiles,
    statementLines,
    matchRecords,
    exceptions,
    suspenseItems,
  ] = await Promise.all([
    tx.paymentTransaction.findMany({
      where: {
        organizationId: input.organizationId,
        providerAccountId: input.providerAccountId,
        state: { in: [PaymentTransactionState.CONFIRMED, PaymentTransactionState.SETTLED] },
        occurredAt: { gte: input.periodStart, lt: input.periodEnd },
      },
      select: {
        id: true,
        state: true,
        amount: true,
        feeAmount: true,
        currencyCode: true,
        payloadHash: true,
        ledgerPostingBatchId: true,
        occurredAt: true,
      },
    }),
    tx.providerEvent.findMany({
      where: {
        organizationId: input.organizationId,
        providerAccountId: input.providerAccountId,
        status: { in: [ProviderEventStatus.VERIFIED, ProviderEventStatus.PROCESSED] },
        OR: [
          { occurredAt: { gte: input.periodStart, lt: input.periodEnd } },
          { receivedAt: { gte: input.periodStart, lt: input.periodEnd } },
        ],
      },
      select: {
        id: true,
        status: true,
        rawPayloadHash: true,
        signatureValid: true,
        amount: true,
        currencyCode: true,
        occurredAt: true,
        receivedAt: true,
      },
    }),
    tx.statementFile.findMany({
      where: {
        organizationId: input.organizationId,
        providerAccountId: input.providerAccountId,
        lines: {
          some: { occurredAt: { gte: input.periodStart, lt: input.periodEnd } },
        },
      },
      select: {
        id: true,
        fileHash: true,
        status: true,
        _count: { select: { lines: true } },
        periodStart: true,
        periodEnd: true,
      },
    }),
    tx.statementLine.findMany({
      where: {
        organizationId: input.organizationId,
        providerAccountId: input.providerAccountId,
        occurredAt: { gte: input.periodStart, lt: input.periodEnd },
      },
      select: {
        id: true,
        statementFileId: true,
        fingerprint: true,
        status: true,
        direction: true,
        amount: true,
        currencyCode: true,
        occurredAt: true,
      },
    }),
    tx.matchRecord.findMany({
      where: { organizationId: input.organizationId, OR: [
        { reconciliationRunId: input.reconciliationRunId },
        // Legacy approvals can block a new signature, never become allocations
        // of this run or change its retained historical evidence.
        ...(input.requireCompleteCoverage ? [unlinkedManualAllocations(input)] : []),
      ] },
      select: {
        id: true,
        providerAccountId: true,
        reconciliationRunId: true,
        correctionOfId: true,
        matchedById: true,
        metadata: true,
        status: true,
        rule: true,
        paymentTransactionId: true,
        providerEventId: true,
        statementLineId: true,
        ledgerPostingBatchId: true,
        amountMatched: true,
        currencyCode: true,
      },
    }),
    tx.paymentException.findMany({
      where: { organizationId: input.organizationId, reconciliationRunId: input.reconciliationRunId },
      select: {
        id: true,
        providerAccountId: true,
        sourceId: true,
        sourceType: true,
        type: true,
        severity: true,
        status: true,
        paymentTransactionId: true,
        providerEventId: true,
        statementLineId: true,
        suspenseItemId: true,
        resolvedAt: true,
      },
    }),
    tx.suspenseItem.findMany({
      where: { organizationId: input.organizationId, reconciliationRunId: input.reconciliationRunId },
      select: {
        id: true,
        type: true,
        severity: true,
        status: true,
        amount: true,
        currencyCode: true,
        ledgerPostingBatchId: true,
        resolvedAt: true,
        metadata: true,
      },
    }),
  ])

  const exceptionDecisions = new Map(await Promise.all(exceptions.map(async row =>
    [row.id, await exceptionClosureManifestEvidenceInTx(tx, input.organizationId, row)] as const)))
  const resolutionEvidence = new Map<string, Awaited<ReturnType<typeof suspenseResolutionManifestEvidenceInTx>> | { nonfinancialClosure: NonNullable<Awaited<ReturnType<typeof exceptionClosureManifestEvidenceInTx>>> }>(await Promise.all(suspenseItems.map(async row => {
    const exceptionId = suspenseMetadata(row.metadata).nonfinancialExceptionId
    if (exceptionId !== undefined) {
      const proof = typeof exceptionId === "string" ? exceptionDecisions.get(exceptionId) : null
      if (!proof?.sourceReview || proof.suspenseItemId !== row.id || row.status !== "RESOLVED")
        throw new ConflictError("Nonfinancial investigation evidence requires review.")
      return [row.id, { nonfinancialClosure: proof }] as const
    }
    return [row.id, await suspenseResolutionManifestEvidenceInTx(tx, input.organizationId, row)] as const
  })))
  if (input.requireCompleteCoverage) {
    // A new source can arrive after matching without creating a run exception.
    // Signing requires every current source to have a retained disposition.
    const completedMatches = matchRecords.filter(row =>
      ([MatchStatus.AUTO_MATCHED, MatchStatus.APPROVED, MatchStatus.CORRECTED] as MatchStatus[]).includes(row.status))
    const byId = new Map(matchRecords.map(row => [row.id, row]))
    const byException = new Map(exceptions.map(row => [row.id, row]))
    const decided = new Set<string>()
    const manualPayments = new Set<string>(), manualEvents = new Set<string>(), manualLines = new Set<string>()
    for (const row of completedMatches) {
      if (row.rule !== "MANUAL") continue
      const proposal = row.correctionOfId && byId.get(row.correctionOfId)
      const { exceptionId, evidenceRevision } = suspenseMetadata(row.metadata)
      const exception = typeof exceptionId === "string" && byException.get(exceptionId)
      if (!row.reconciliationRunId || row.reconciliationRunId !== input.reconciliationRunId || row.providerAccountId !== input.providerAccountId
        || !proposal || proposal.rule !== "MANUAL" || proposal.status !== "PROPOSED" || decided.has(proposal.id)
        || proposal.providerAccountId !== input.providerAccountId || proposal.reconciliationRunId !== row.reconciliationRunId
        || !row.matchedById || !proposal.matchedById || row.matchedById === proposal.matchedById
        || !row.amountMatched?.gt(0) || !proposal.amountMatched?.eq(row.amountMatched)
        || proposal.currencyCode !== row.currencyCode || typeof evidenceRevision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(evidenceRevision)
        || suspenseMetadata(proposal.metadata).evidenceRevision !== evidenceRevision || suspenseMetadata(proposal.metadata).exceptionId !== exceptionId
        || !exception || exception.providerAccountId !== input.providerAccountId || exception.sourceType !== "ReconciliationRun"
        || exception.sourceId !== input.reconciliationRunId || !row.paymentTransactionId || Boolean(row.providerEventId) === Boolean(row.statementLineId)
        || [proposal, exception].some(source => source.paymentTransactionId !== row.paymentTransactionId
          || source.providerEventId !== row.providerEventId || source.statementLineId !== row.statementLineId)) {
        throw new ConflictError("Manual allocation history requires review before signing.")
      }
      decided.add(proposal.id)
      manualPayments.add(row.paymentTransactionId)
      if (row.providerEventId) manualEvents.add(row.providerEventId)
      if (row.statementLineId) manualLines.add(row.statementLineId)
    }
    // A closed exception alone cannot prove the residual was allocated.
    const assertAllocated = (ids: Set<string>, key: "paymentTransactionId" | "providerEventId" | "statementLineId",
      sources: Array<{ id: string; currencyCode: string; amount: Prisma.Decimal | null }>) => {
      if (!ids.size) return
      const outstanding = new Map(sources.filter(row => ids.has(row.id)).map(row => [row.id, { ...row }]))
      for (const match of completedMatches) {
        const id = match[key]
        if (!id || !ids.has(id)) continue
        const source = outstanding.get(id)
        if (!source?.amount || source.currencyCode !== match.currencyCode || !match.amountMatched?.gt(0)) throw new UnreconciledSourcesError()
        source.amount = source.amount.minus(match.amountMatched)
      }
      if (outstanding.size !== ids.size || [...outstanding.values()].some(source => !source.amount?.isZero())) throw new UnreconciledSourcesError()
    }
    assertAllocated(manualPayments, "paymentTransactionId", paymentTransactions)
    assertAllocated(manualEvents, "providerEventId", providerEvents)
    assertAllocated(manualLines, "statementLineId", statementLines)
    const closedExceptions = exceptions.filter(row => exceptionDecisions.get(row.id))
    const dispositions = [...completedMatches, ...closedExceptions]
    const coveredPayments = new Set(dispositions.map(row => row.paymentTransactionId).filter(Boolean))
    const coveredEvents = new Set(dispositions.map(row => row.providerEventId).filter(Boolean))
    const coveredLines = new Set(dispositions.map(row => row.statementLineId).filter(Boolean))
    if (paymentTransactions.some(row => !coveredPayments.has(row.id))
      || providerEvents.some(row => !coveredEvents.has(row.id))
      || statementLines.some(row => !coveredLines.has(row.id))) {
      throw new UnreconciledSourcesError()
    }
  }
  const manifest = {
    version: 1,
    providerAccountId: input.providerAccountId,
    reconciliationRunId: input.reconciliationRunId,
    periodStart: input.periodStart.toISOString(),
    periodEnd: input.periodEnd.toISOString(),
    paymentTransactions: sortedById(paymentTransactions).map((row) => ({
      id: row.id,
      state: row.state,
      amount: decimal(row.amount),
      feeAmount: decimal(row.feeAmount),
      currencyCode: row.currencyCode,
      payloadHash: row.payloadHash,
      ledgerPostingBatchId: row.ledgerPostingBatchId,
      occurredAt: iso(row.occurredAt),
    })),
    providerEvents: sortedById(providerEvents).map((row) => ({
      id: row.id,
      status: row.status,
      payloadHash: row.rawPayloadHash,
      signatureValid: row.signatureValid,
      amount: decimal(row.amount),
      currencyCode: row.currencyCode,
      occurredAt: iso(row.occurredAt),
      receivedAt: row.receivedAt.toISOString(),
    })),
    statementFiles: sortedById(statementFiles).map((row) => ({
      id: row.id,
      fileHash: row.fileHash,
      status: row.status,
      lineCount: row._count.lines,
      periodStart: iso(row.periodStart),
      periodEnd: iso(row.periodEnd),
    })),
    statementLines: sortedById(statementLines).map((row) => ({
      id: row.id,
      statementFileId: row.statementFileId,
      fingerprint: row.fingerprint,
      status: row.status,
      direction: row.direction,
      amount: decimal(row.amount),
      currencyCode: row.currencyCode,
      occurredAt: row.occurredAt.toISOString(),
    })),
    matchRecords: sortedById(matchRecords).map((row) => ({
      id: row.id,
      status: row.status,
      rule: row.rule,
      paymentTransactionId: row.paymentTransactionId,
      providerEventId: row.providerEventId,
      statementLineId: row.statementLineId,
      ledgerPostingBatchId: row.ledgerPostingBatchId,
      amountMatched: decimal(row.amountMatched),
      currencyCode: row.currencyCode,
      ...(row.rule === "MANUAL" ? { history: {
        correctionOfId: row.correctionOfId, matchedById: row.matchedById,
        exceptionId: suspenseMetadata(row.metadata).exceptionId ?? null,
        evidenceRevision: suspenseMetadata(row.metadata).evidenceRevision ?? null,
        supersedesProposalId: suspenseMetadata(row.metadata).supersedesProposalId ?? null,
        replacementProposalId: suspenseMetadata(row.metadata).replacementProposalId ?? null,
      } } : {}),
    })),
    exceptions: sortedById(exceptions).map((row) => ({
      id: row.id,
      type: row.type,
      severity: row.severity,
      status: row.status,
      paymentTransactionId: row.paymentTransactionId,
      providerEventId: row.providerEventId,
      statementLineId: row.statementLineId,
      suspenseItemId: row.suspenseItemId,
      resolvedAt: iso(row.resolvedAt),
      ...(exceptionDecisions.get(row.id) ? { closureEvidence: exceptionDecisions.get(row.id) } : {}),
    })),
    suspenseItems: sortedById(suspenseItems).map((row) => ({
      id: row.id,
      type: row.type,
      severity: row.severity,
      status: row.status,
      amount: decimal(row.amount),
      currencyCode: row.currencyCode,
      ledgerPostingBatchId: row.ledgerPostingBatchId,
      resolvedAt: iso(row.resolvedAt),
      ...(resolutionEvidence.get(row.id) ? { resolutionEvidence: resolutionEvidence.get(row.id) } : {}),
    })),
  }

  return {
    version: 1,
    ...(input.includeAmountSummary ? { amountSummary: reconciliationAmountSummary({ paymentTransactions, providerEvents, statementLines, matchRecords, suspenseItems }) } : {}),
    sourceHash: createHash("sha256").update(stableReconciliationEvidenceStringify(manifest)).digest("hex"),
    counts: {
      paymentTransactionCount: paymentTransactions.length,
      providerEventCount: providerEvents.length,
      statementFileCount: statementFiles.length,
      statementLineCount: statementLines.length,
      matchRecordCount: matchRecords.length,
      exceptionCount: exceptions.length,
      suspenseCount: suspenseItems.length,
    },
  }
}
