import {
  ExceptionSeverity,
  PaymentExceptionStatus,
  PaymentExceptionType,
  PaymentReconciliationInboxSource,
  PaymentReconciliationInboxStatus,
  ProviderAccountStatus,
  StatementFileStatus,
  StatementLineStatus,
  Prisma,
} from "@prisma/client"
import { randomUUID } from "node:crypto"

import { logger } from "@/lib/logger"
import { db } from "@/prisma/db"
import { recordCloseCertificationInvalidationsForSourceInTx } from "@/services/accounting/close-assurance-pack.service"
import { recordBusinessEventInTx } from "@/services/events/business-event.service"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { lockReconciliationCloseCatalogInTx, lockReconciliationClosePeriodsInTx } from "@/services/reconciliation/reconciliation-close-order.service"

import type { ParsedStatementLine, PaymentProviderAdapter } from "./payment-ingestion.types"
import { PaymentIngestionError } from "./payment-ingestion.types"
import { STATEMENT_MAX_BYTES } from "./adapters/statement-pilot-format"
import { sha256, StandardStatementAdapter } from "./adapters/mobile-money-hmac.adapter"

export type ImportProviderStatementInput = {
  organizationId: string
  providerAccountId: string
  adapter?: Pick<PaymentProviderAdapter, "providerCode" | "parseStatement" | "fingerprintStatementLine">
  providerCode?: string
  rawContent: string
  fileName?: string
  importedById?: string
  correlationId?: string
  maxFileBytes?: number
}

export type ImportProviderStatementResult = {
  status: "IMPORTED" | "DUPLICATE_FILE" | "DUPLICATE_LINE" | "TAMPERED_LINE"
  statementFileId?: string
  importedLineCount: number
  duplicateLineCount: number
  fileHash: string
  inboxItemId?: string
  exceptionId?: string
  correlationId: string
}

function payloadSize(rawContent: string) {
  return Buffer.byteLength(rawContent, "utf8")
}

function toDecimal(value: Prisma.Decimal.Value | null | undefined) {
  return value === null || value === undefined ? null : new Prisma.Decimal(value)
}

function lineHash(line: ParsedStatementLine, fingerprint: string) {
  return sha256(
    JSON.stringify({
      fingerprint,
      providerTransactionId: line.providerTransactionId,
      providerReference: line.providerReference,
      amount: String(line.amount),
      currencyCode: line.currencyCode ?? "XAF",
      occurredAt: line.occurredAt.toISOString(),
    }),
  )
}

function duplicateFingerprints(lines: Array<{ fingerprint: string; line: ParsedStatementLine }>) {
  const seen = new Set<string>()
  const duplicates = new Set<string>()

  for (const line of lines) {
    const identity = JSON.stringify([line.line.providerTransactionId ? "transaction" : "reference",
      line.line.providerTransactionId ?? line.line.providerReference, line.line.direction])
    if (seen.has(line.fingerprint) || seen.has(identity)) duplicates.add(line.fingerprint)
    seen.add(line.fingerprint)
    seen.add(identity)
  }

  return duplicates
}

type PreparedStatementLine = {
  line: ParsedStatementLine
  fingerprint: string
  rawLineHash: string
}

type ExistingStatementLineEvidence = {
  id: string
  fingerprint: string
  providerTransactionId: string | null
  providerReference: string | null
  amount: Prisma.Decimal
  rawLineHash: string | null
}

function statementLineConflictFilters(lines: PreparedStatementLine[]) {
  const providerTransactionIds = Array.from(
    new Set(lines.map((item) => item.line.providerTransactionId).filter((value): value is string => Boolean(value))),
  )
  const providerReferences = Array.from(
    new Set(lines.map((item) => item.line.providerReference).filter((value): value is string => Boolean(value))),
  )

  return [
    ...(providerTransactionIds.length > 0 ? [{ providerTransactionId: { in: providerTransactionIds } }] : []),
    ...(providerReferences.length > 0 ? [{ providerReference: { in: providerReferences } }] : []),
  ]
}

function amountsMatch(left: Prisma.Decimal.Value, right: Prisma.Decimal.Value) {
  return new Prisma.Decimal(left).equals(new Prisma.Decimal(right))
}

function findTamperedStatementLine(
  incomingLines: PreparedStatementLine[],
  existingLines: ExistingStatementLineEvidence[],
) {
  for (const incoming of incomingLines) {
    const match = existingLines.find(
      (line) =>
        (incoming.line.providerTransactionId && line.providerTransactionId === incoming.line.providerTransactionId) ||
        (incoming.line.providerReference && line.providerReference === incoming.line.providerReference),
    )

    if (match && !amountsMatch(match.amount, incoming.line.amount)) {
      return { incoming, existing: match }
    }
  }

  return null
}

export async function importProviderStatement(
  input: ImportProviderStatementInput,
): Promise<ImportProviderStatementResult> {
  const correlationId = input.correlationId ?? randomUUID()
  const maxFileBytes = Math.min(input.maxFileBytes ?? STATEMENT_MAX_BYTES, STATEMENT_MAX_BYTES)
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) throw new PaymentIngestionError("INVALID_PAYLOAD", "Invalid statement size limit.")

  if (payloadSize(input.rawContent) > maxFileBytes) {
    throw new PaymentIngestionError("PAYLOAD_TOO_LARGE", "Statement file exceeds the allowed size.", {
      correlationId,
      maxFileBytes,
    })
  }

  const fileHash = sha256(input.rawContent)

  return db.$transaction(async (tx) => {
    // Resolve retained work before admission, then acquire admission ahead of
    // catalog/assessment/source locks. Recheck duplicates under the provider
    // lock below; Read Committed observes a competing import's committed result.
    const retainedFile = await tx.statementFile.findFirst({ where: { organizationId: input.organizationId, providerAccountId: input.providerAccountId, fileHash }, select: { id: true } })
    const retainedDuplicate = await tx.paymentException.findFirst({ where: { organizationId: input.organizationId, providerAccountId: input.providerAccountId,
      type: PaymentExceptionType.DUPLICATE_PROVIDER_REFERENCE, sourceType: { in: ["StatementFile", "StatementLine"] }, evidence: { path: ["fileHash"], equals: fileHash } }, select: { id: true } })
    const newWorkAdmitted = !retainedFile && !retainedDuplicate
    if (newWorkAdmitted) await assertModuleNewWorkInTx(tx, { organizationId: input.organizationId, moduleSlug: "payment_reconciliation", operation: "payment.statement.import" })
    await lockReconciliationCloseCatalogInTx(tx, input.organizationId)
    const lockedPeriodIds = await lockReconciliationClosePeriodsInTx(tx, input.organizationId)
    // Read provider status after acquiring the lock, including when another import held it.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "provider_accounts" WHERE "id" = ${input.providerAccountId} AND "organizationId" = ${input.organizationId} FOR UPDATE`)
    const providerAccount = await tx.providerAccount.findFirst({
      where: {
        id: input.providerAccountId,
        organizationId: input.organizationId,
      },
      select: { id: true, status: true, providerCode: true, currencyCode: true, paymentRail:{select:{type:true}} },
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

    // Serialize imports for this provider, including rejected duplicate files, so retries cannot create duplicate cases.
    const priorDuplicate = await tx.paymentException.findFirst({ where: { organizationId: input.organizationId, providerAccountId: providerAccount.id,
      type: PaymentExceptionType.DUPLICATE_PROVIDER_REFERENCE, sourceType: { in: ["StatementFile", "StatementLine"] }, evidence: { path: ["fileHash"], equals: fileHash } },
      select: { id: true, evidence: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
    if (priorDuplicate) {
      const evidence = priorDuplicate.evidence as { duplicateFingerprints?: unknown }
      if (!Array.isArray(evidence?.duplicateFingerprints) || !evidence.duplicateFingerprints.length || evidence.duplicateFingerprints.some(value => typeof value !== "string"))
        throw new PaymentIngestionError("INVALID_PAYLOAD", "Retained duplicate statement evidence requires review.")
      return { status: "DUPLICATE_LINE", importedLineCount: 0, duplicateLineCount: evidence.duplicateFingerprints.length,
        fileHash, exceptionId: priorDuplicate.id, correlationId }
    }
    const existingFile = await tx.statementFile.findFirst({
      where: {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        fileHash,
      },
      select: { id: true, sourceType: true, _count: { select: { lines: true } } },
    })

    if (existingFile) {
      const retainedReceipt = await tx.paymentReconciliationInboxItem.findFirst({
        where: { organizationId: input.organizationId, providerAccountId: providerAccount.id,
          source: PaymentReconciliationInboxSource.STATEMENT_FILE, payloadHash: fileHash },
        select: { idempotencyKey: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
      const receiptKey = retainedReceipt?.idempotencyKey ?? `statement:${providerAccount.id}:${fileHash}`
      const inbox = await tx.paymentReconciliationInboxItem.upsert({
        where: {
          organizationId_source_idempotencyKey: {
            organizationId: input.organizationId,
            source: PaymentReconciliationInboxSource.STATEMENT_FILE,
            idempotencyKey: receiptKey,
          },
        },
        create: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          source: PaymentReconciliationInboxSource.STATEMENT_FILE,
          status: PaymentReconciliationInboxStatus.IGNORED,
          idempotencyKey: receiptKey,
          externalId: input.fileName,
          payloadHash: fileHash,
          payloadSummary: {
            fileName: input.fileName ?? null,
            sourceType: existingFile.sourceType,
            lineCount: existingFile._count.lines,
          },
          processedAt: new Date(),
          correlationId,
        },
        update: {
          attempts: { increment: 1 },
          processedAt: new Date(),
          correlationId,
        },
        select: { id: true },
      })

      logger.info("payment-reconciliation.statement.duplicate-file", {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        fileName: input.fileName,
        correlationId,
      })

      return {
        status: "DUPLICATE_FILE",
        statementFileId: existingFile.id,
        importedLineCount: 0,
        duplicateLineCount: existingFile._count.lines,
        fileHash,
        inboxItemId: inbox.id,
        correlationId,
      }
    }

    if (!newWorkAdmitted) throw new PaymentIngestionError("INVALID_PAYLOAD", "Retained statement evidence changed while waiting; refresh and retry.")
    // The normal upload resolves statement provenance from the account inside the import transaction.
    if (providerAccount.paymentRail?.type === "BANK_TRANSFER" && input.providerCode && input.providerCode !== providerAccount.providerCode)
      throw new PaymentIngestionError("INVALID_PAYLOAD", "The statement provider does not match the selected paying account.")
    const adapter = input.adapter ?? new StandardStatementAdapter(input.providerCode ?? providerAccount.providerCode,
      providerAccount.paymentRail.type === "BANK_TRANSFER" ? "BANK_STATEMENT" : "MOBILE_MONEY_STATEMENT")
    const parsed = adapter.parseStatement({
      rawContent: input.rawContent,
      fileName: input.fileName,
    })
    if (parsed.lines.length === 0) {
      throw new PaymentIngestionError(
        "INVALID_PAYLOAD",
        "Statement file did not contain importable lines.",
        {
          correlationId,
          providerCode: adapter.providerCode,
          fileHash,
        },
      )
    }
    const observedPeriodStart = parsed.lines.reduce((first, line) => line.occurredAt < first ? line.occurredAt : first, parsed.lines[0].occurredAt)
    const observedPeriodEnd = parsed.lines.reduce((last, line) => line.occurredAt > last ? line.occurredAt : last, parsed.lines[0].occurredAt)
    const declared = parsed.declaredCoverage
    if (declared && (declared.providerAccountId !== providerAccount.id || declared.providerCode !== providerAccount.providerCode ||
      declared.providerCode !== adapter.providerCode || declared.currencyCode !== providerAccount.currencyCode ||
      !Number.isFinite(+declared.periodStart) || !Number.isFinite(+declared.periodEnd) || declared.periodStart > declared.periodEnd ||
      parsed.lines.some(line => line.currencyCode !== declared.currencyCode || line.occurredAt < declared.periodStart || line.occurredAt > declared.periodEnd))) {
      throw new PaymentIngestionError("INVALID_PAYLOAD", "Declared statement coverage does not match the provider account, currency or line dates.")
    }
    const periodStart = declared?.periodStart ?? observedPeriodStart
    const periodEnd = declared?.periodEnd ?? observedPeriodEnd
    const coverageMetadata = {
      coverageKind: declared ? "DECLARED" : "OBSERVED",
      observedPeriodStart: observedPeriodStart.toISOString(), observedPeriodEnd: observedPeriodEnd.toISOString(),
      ...(declared ? { declaredCoverage: { formatVersion: declared.formatVersion, providerCode: declared.providerCode,
        providerAccountId: declared.providerAccountId, currencyCode: declared.currencyCode,
        periodStart: declared.periodStart.toISOString(), periodEnd: declared.periodEnd.toISOString(), sourceFileHash: fileHash } } : {}),
    }
    const preparedLines = parsed.lines.map((line) => {
      const fingerprint = adapter.fingerprintStatementLine(line)
      return {
        line,
        fingerprint,
        rawLineHash: line.rawLineHash ?? lineHash(line, fingerprint),
      }
    })
    const duplicateInFile = duplicateFingerprints(preparedLines)

    if (duplicateInFile.size > 0) {
      const exception = await tx.paymentException.create({
        data: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          type: PaymentExceptionType.DUPLICATE_PROVIDER_REFERENCE,
          severity: ExceptionSeverity.HIGH,
          status: PaymentExceptionStatus.OPEN,
          sourceType: "StatementFile",
          sourceId: input.fileName ?? fileHash,
          evidence: {
            fileHash,
            duplicateFingerprints: [...duplicateInFile],
            correlationId,
          },
          correlationId,
        },
        select: { id: true },
      })

      return {
        status: "DUPLICATE_LINE",
        importedLineCount: 0,
        duplicateLineCount: duplicateInFile.size,
        fileHash,
        exceptionId: exception.id,
        correlationId,
      }
    }

    // Group identities by direction, keeping the SQL expression bounded even at
    // the format's 1000-row limit. Fees/reversals may share the original ID.
    const identities = new Map<NonNullable<ParsedStatementLine["direction"]>, { transactions: string[]; references: string[] }>()
    for (const { line } of preparedLines) {
      const direction = line.direction ?? "UNKNOWN"
      const group = identities.get(direction) ?? { transactions: [], references: [] }
      if (line.providerTransactionId) group.transactions.push(line.providerTransactionId)
      else if (line.providerReference) group.references.push(line.providerReference)
      identities.set(direction, group)
    }
    const existingLines = await tx.statementLine.findMany({
      where: {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        OR: [
          { fingerprint: { in: preparedLines.map((line) => line.fingerprint) } },
          ...[...identities].flatMap(([direction, group]) => [
            { providerTransactionId: { in: group.transactions }, direction },
            { providerTransactionId: null, providerReference: { in: group.references }, direction },
          ]),
        ],
      },
      select: { fingerprint: true },
    })

    if (existingLines.length > 0) {
      const exception = await tx.paymentException.create({
        data: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          type: PaymentExceptionType.DUPLICATE_PROVIDER_REFERENCE,
          severity: ExceptionSeverity.HIGH,
          status: PaymentExceptionStatus.OPEN,
          sourceType: "StatementLine",
          sourceId: input.fileName ?? fileHash,
          evidence: {
            fileHash,
            duplicateFingerprints: existingLines.map((line) => line.fingerprint),
            correlationId,
          },
          correlationId,
        },
        select: { id: true },
      })

      return {
        status: "DUPLICATE_LINE",
        importedLineCount: 0,
        duplicateLineCount: existingLines.length,
        fileHash,
        exceptionId: exception.id,
        correlationId,
      }
    }

    const conflictFilters = statementLineConflictFilters(preparedLines)
    const conflictingLines = conflictFilters.length > 0
      ? await tx.statementLine.findMany({
          where: {
            organizationId: input.organizationId,
            providerAccountId: providerAccount.id,
            OR: conflictFilters,
          },
          select: {
            id: true,
            fingerprint: true,
            providerTransactionId: true,
            providerReference: true,
            amount: true,
            rawLineHash: true,
          },
        })
      : []
    const tamperedLine = findTamperedStatementLine(preparedLines, conflictingLines)

    if (tamperedLine) {
      logger.warn("payment-reconciliation.statement.tampered-line", {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        existingStatementLineId: tamperedLine.existing.id,
        fileName: input.fileName,
        correlationId,
      })

      const exception = await tx.paymentException.create({
        data: {
          organizationId: input.organizationId,
          providerAccountId: providerAccount.id,
          type: PaymentExceptionType.TAMPER_SIGNAL,
          severity: ExceptionSeverity.CRITICAL,
          status: PaymentExceptionStatus.OPEN,
          sourceType: "StatementLine",
          sourceId: tamperedLine.existing.id,
          evidence: {
            fileHash,
            fileName: input.fileName ?? null,
            existingStatementLineId: tamperedLine.existing.id,
            existingFingerprint: tamperedLine.existing.fingerprint,
            incomingFingerprint: tamperedLine.incoming.fingerprint,
            existingRawLineHash: tamperedLine.existing.rawLineHash,
            incomingRawLineHash: tamperedLine.incoming.rawLineHash,
            providerTransactionIdHash: tamperedLine.incoming.line.providerTransactionId
              ? sha256(tamperedLine.incoming.line.providerTransactionId)
              : null,
            providerReferenceHash: tamperedLine.incoming.line.providerReference
              ? sha256(tamperedLine.incoming.line.providerReference)
              : null,
            existingAmount: String(tamperedLine.existing.amount),
            incomingAmount: String(tamperedLine.incoming.line.amount),
            correlationId,
          },
          correlationId,
        },
        select: { id: true },
      })

      return {
        status: "TAMPERED_LINE",
        importedLineCount: 0,
        duplicateLineCount: 1,
        fileHash,
        exceptionId: exception.id,
        correlationId,
      }
    }

    const statementFile = await tx.statementFile.create({
      data: {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        sourceType: parsed.sourceType,
        fileName: input.fileName,
        fileHash,
        periodStart,
        periodEnd,
        status: StatementFileStatus.IMPORTED,
        importedById: input.importedById,
        correlationId,
        metadata: {
          lineCount: parsed.lines.length,
          adapter: adapter.providerCode,
          ...coverageMetadata,
        },
      },
      select: { id: true },
    })

    await tx.statementLine.createMany({
      data: preparedLines.map(({ line, fingerprint, rawLineHash }) => ({
        organizationId: input.organizationId,
        statementFileId: statementFile.id,
        providerAccountId: providerAccount.id,
        fingerprint,
        lineNumber: line.lineNumber,
        providerTransactionId: line.providerTransactionId,
        providerReference: line.providerReference,
        direction: line.direction ?? "UNKNOWN",
        status: StatementLineStatus.UNMATCHED,
        amount: new Prisma.Decimal(line.amount),
        feeAmount: toDecimal(line.feeAmount),
        currencyCode: line.currencyCode ?? "XAF",
        occurredAt: line.occurredAt,
        postedAt: line.postedAt,
        description: line.description,
        counterpartyMasked: line.counterpartyMasked,
        counterpartyHash: line.counterpartyHash,
        rawLineHash,
        metadata: line.metadata ?? Prisma.JsonNull,
      })),
    })

    const inbox = await tx.paymentReconciliationInboxItem.upsert({
      where: {
        organizationId_source_idempotencyKey: {
          organizationId: input.organizationId,
          source: PaymentReconciliationInboxSource.STATEMENT_FILE,
          idempotencyKey: `statement:${providerAccount.id}:${fileHash}`,
        },
      },
      create: {
        organizationId: input.organizationId,
        providerAccountId: providerAccount.id,
        source: PaymentReconciliationInboxSource.STATEMENT_FILE,
        status: PaymentReconciliationInboxStatus.RECEIVED,
        idempotencyKey: `statement:${providerAccount.id}:${fileHash}`,
        externalId: input.fileName,
        payloadHash: fileHash,
        payloadSummary: {
          fileName: input.fileName ?? null,
          sourceType: parsed.sourceType,
          lineCount: parsed.lines.length,
        },
        correlationId,
      },
      update: {
        attempts: { increment: 1 },
        correlationId,
      },
      select: { id: true },
    })

    logger.info("payment-reconciliation.statement.imported", {
      organizationId: input.organizationId,
      providerAccountId: providerAccount.id,
      statementFileId: statementFile.id,
      lineCount: parsed.lines.length,
      correlationId,
    })

    await recordBusinessEventInTx(tx, {
      organizationId: input.organizationId,
      correlationId,
      eventType: "payment.statement.imported",
      eventSource: "IMPORT",
      idempotencyKey: `statement-file:${statementFile.id}:imported`,
      actorId: input.importedById,
      sourceType: "PAYMENT_RECONCILIATION",
      sourceId: statementFile.id,
      documentHash: fileHash,
      payload: {
        statementFileId: statementFile.id,
        providerAccountId: providerAccount.id,
        inboxItemId: inbox.id,
        sourceType: parsed.sourceType,
        fileName: input.fileName ?? null,
        fileHash,
        lineCount: parsed.lines.length,
        periodStart,
        periodEnd,
        coverageKind: coverageMetadata.coverageKind,
        observedPeriodStart,
        observedPeriodEnd,
        adapter: adapter.providerCode,
        correlationId,
      },
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: "payment.statement.imported",
          payload: {
            statementFileId: statementFile.id,
            providerAccountId: providerAccount.id,
            inboxItemId: inbox.id,
            fileName: input.fileName ?? null,
            lineCount: parsed.lines.length,
            correlationId,
          },
        },
      ],
    })
    await recordCloseCertificationInvalidationsForSourceInTx(tx, input.organizationId, {
      sourceCode: "PAYMENT_STATEMENT_IMPORT",
      sourceId: statementFile.id,
      ...(providerAccount.paymentRail?.type === "BANK_TRANSFER" && parsed.sourceType === "BANK_STATEMENT"
        ? { periodStart, periodEnd } : { periodIds: lockedPeriodIds }),
      staleReason: "Provider statement import changed payment evidence after close certification.",
      newEvidenceHash: fileHash,
      correlationId,
    }, {
      actorId: input.importedById ?? null,
    })

    return {
      status: "IMPORTED",
      statementFileId: statementFile.id,
      importedLineCount: parsed.lines.length,
      duplicateLineCount: 0,
      fileHash,
      inboxItemId: inbox.id,
      correlationId,
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
