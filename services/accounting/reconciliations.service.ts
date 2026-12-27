import { JournalEntryStatus, LedgerPostingBatchStatus, Prisma } from "@prisma/client"

import { db } from "@/prisma/db"
import { BusinessRuleError, NotFoundError } from "@/services/_shared/action-errors"

export type ReconciliationFailureType =
  | "TRIAL_BALANCE_OUT_OF_BALANCE"
  | "POSTED_ENTRY_MISSING_LINES"
  | "POSTED_ENTRY_MISSING_TRACE"
  | "POSTING_BATCH_MISSING_JOURNAL_ENTRY"
  | "POSTING_BATCH_MISSING_SOURCE_LINK"
  | "SOURCE_LINK_MISSING_JOURNAL_ENTRY"
  | "SOURCE_LINK_IDENTITY_MISMATCH"
  | "JOURNAL_REVERSAL_MISMATCH"

export type ReconciliationFailure = {
  type: ReconciliationFailureType
  severity: "high" | "critical"
  message: string
  metadata?: Record<string, unknown>
}

export type LedgerReconciliationInput = {
  periodId?: string
  recordedThrough?: Date
}

export type LedgerReconciliationResult = {
  organizationId: string
  periodId?: string
  isClean: boolean
  totalsByCurrency: Array<{
    currency: string
    debit: string
    credit: string
    difference: string
  }>
  failures: ReconciliationFailure[]
}

const postedStatuses = [JournalEntryStatus.POSTED, JournalEntryStatus.REVERSED] as const

function zeroDecimal() {
  return new Prisma.Decimal(0)
}

function amount(value: Prisma.Decimal | number | string | null | undefined) {
  if (value === null || value === undefined || value === "") return zeroDecimal()
  return new Prisma.Decimal(value).toDecimalPlaces(2)
}

async function assertPeriodBelongsToOrg(
  organizationId: string,
  periodId: string | undefined,
  tx: Prisma.TransactionClient | typeof db,
) {
  if (!periodId) return null

  const period = await tx.accountingPeriod.findFirst({
    where: { id: periodId, organizationId },
    select: { id: true },
  })

  if (!period) throw new NotFoundError("Accounting period not found")
  return period
}

function formatMoney(value: Prisma.Decimal) {
  return value.toDecimalPlaces(2).toFixed(2)
}

function evidence(metadata: Prisma.JsonValue | null): Prisma.JsonObject {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}
}

export async function reconcileLedger(
  organizationId: string,
  input: LedgerReconciliationInput = {},
  tx: Prisma.TransactionClient | typeof db = db,
): Promise<LedgerReconciliationResult> {
  if (input.recordedThrough && !Number.isFinite(input.recordedThrough.getTime())) throw new BusinessRuleError("Invalid close evidence cutoff")
  if (tx === db) {
    return db.$transaction((snapshot) => reconcileSnapshot(organizationId, input, snapshot), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    })
  }
  return reconcileSnapshot(organizationId, input, tx)
}

async function reconcileSnapshot(
  organizationId: string,
  input: LedgerReconciliationInput,
  tx: Prisma.TransactionClient,
): Promise<LedgerReconciliationResult> {
  await assertPeriodBelongsToOrg(organizationId, input.periodId, tx)
  const recorded = input.recordedThrough ? { createdAt: { lte: input.recordedThrough } } : {}
  const posted = input.recordedThrough ? { postedAt: { lte: input.recordedThrough } } : {}
  // Missing timestamps must produce an exception even if the entire trace is missing.
  const eligible = input.recordedThrough ? { OR: [posted, { postedAt: null }] } : {}
  const period = input.periodId ? { periodId: input.periodId } : {}

  const journalEntryWhere: Prisma.JournalEntryWhereInput = {
    ...recorded,
    ...eligible,
    organizationId,
    ...period,
    status: { in: [...postedStatuses] },
  }

  const [lines, entries, postedBatches, sourceLinks] = await Promise.all([
    tx.journalEntryLine.findMany({
      where: {
        ...recorded,
        organizationId,
        journalEntry: journalEntryWhere,
      },
      select: { journalEntryId: true, debit: true, credit: true, currency: true },
    }),
    tx.journalEntry.findMany({
      where: journalEntryWhere,
      select: {
        id: true,
        organizationId: true,
        periodId: true,
        entryNumber: true,
        postedAt: true,
        postingBatchId: true,
        postingPurpose: true,
        reversalOfEntryId: true,
        sourceType: true,
        sourceId: true,
      },
    }),
    tx.ledgerPostingBatch.findMany({
      where: {
        ...recorded,
        ...eligible,
        organizationId,
        ...period,
        status: { in: [LedgerPostingBatchStatus.POSTED, LedgerPostingBatchStatus.REVERSED] },
      },
      select: {
        id: true,
        organizationId: true,
        periodId: true,
        sourceType: true,
        sourceId: true,
        sourceVersion: true,
        postedAt: true,
        metadata: true,
        postingPurpose: true,
      },
    }),
    tx.accountingSourceLink.findMany({
      where: {
        ...recorded,
        organizationId,
        ...(input.periodId ? { OR: [
          { postingBatch: { organizationId, ...period } },
          { journalEntry: { organizationId, ...period } },
        ] } : {}),
      },
      select: {
        id: true,
        organizationId: true,
        metadata: true,
        sourceType: true,
        sourceId: true,
        postingBatchId: true,
        journalEntryId: true,
      },
    }),
  ])

  const totals = new Map<string, { debit: Prisma.Decimal; credit: Prisma.Decimal }>()
  const lineCounts = new Map<string, number>()

  for (const line of lines) {
    lineCounts.set(line.journalEntryId, (lineCounts.get(line.journalEntryId) ?? 0) + 1)
    const currency = (line.currency || "XAF").trim().toUpperCase()
    const current = totals.get(currency) ?? { debit: zeroDecimal(), credit: zeroDecimal() }
    current.debit = current.debit.add(amount(line.debit))
    current.credit = current.credit.add(amount(line.credit))
    totals.set(currency, current)
  }

  const failures: ReconciliationFailure[] = []
  const totalsByCurrency = Array.from(totals.entries()).map(([currency, total]) => {
    const difference = total.debit.sub(total.credit)

    if (!difference.eq(0)) {
      failures.push({
        type: "TRIAL_BALANCE_OUT_OF_BALANCE",
        severity: "critical",
        message: `Trial balance is not balanced for ${currency}: debit ${formatMoney(total.debit)} credit ${formatMoney(total.credit)}`,
        metadata: { currency, debit: formatMoney(total.debit), credit: formatMoney(total.credit) },
      })
    }

    return {
      currency,
      debit: formatMoney(total.debit),
      credit: formatMoney(total.credit),
      difference: formatMoney(difference),
    }
  })

  const batchesById = new Map(postedBatches.map(batch => [batch.id, batch]))
  const entriesById = new Map(entries.map(entry => [entry.id, entry]))
  const tracedEntries = new Set<string>()
  const batchesWithEntries = new Set<string>()
  const batchesWithLinks = new Set<string>()
  const originalIds = entries.flatMap(entry => entry.reversalOfEntryId ? [entry.reversalOfEntryId] : [])
  // The original can belong to an earlier period. Never relax the tenant or cutoff.
  const originals = originalIds.length ? await tx.journalEntry.findMany({
    where: { organizationId, id: { in: originalIds }, ...recorded, postedAt: { not: null, ...posted.postedAt }, status: { in: [...postedStatuses] } },
    select: { id: true, sourceType: true, sourceId: true, postingPurpose: true, status: true },
  }) : []
  const originalsById = new Map(originals.map(entry => [entry.id, entry]))
  const openingIds = postedBatches.filter(batch => batch.sourceType === "OPENING_BALANCE").map(batch => batch.sourceId)
  const openings = openingIds.length ? await tx.financialOpeningExecution.findMany({
    where: {
      organizationId, ...period, id: { in: openingIds }, revision: { organizationId, ...recorded },
      ...(input.recordedThrough ? { approvedAt: { lte: input.recordedThrough } } : {}),
    },
    select: { id: true, periodId: true, revisionId: true, manifestDigest: true, revision: { select: { revision: true, manifestDigest: true } } },
  }) : []
  const openingsById = new Map(openings.map(opening => [opening.id, opening]))
  const drawerIds = postedBatches.flatMap(batch => {
    const eventId = evidence(batch.metadata).eventId
    return batch.sourceType === "CASH_DRAWER_CLOSE" && typeof eventId === "string" ? [eventId] : []
  })
  const drawerEvents = drawerIds.length ? await tx.businessEvent.findMany({
    where: {
      organizationId, id: { in: drawerIds }, sourceType: "CASH_DRAWER_CLOSE", eventType: "pos.shift.closed", eventSource: "POS",
      ...(input.recordedThrough ? { recordedAt: { lte: input.recordedThrough } } : {}),
    },
    select: { id: true, sourceId: true, schemaVersion: true, payloadHash: true },
  }) : []
  const drawerEventsById = new Map(drawerEvents.map(event => [event.id, event]))

  function matchesRevision(batch: (typeof postedBatches)[number], retained: Prisma.JsonObject, attached: Prisma.JsonObject) {
    // createLedgerPostingBatch uses implicit v1 for unversioned writers.
    const version = batch.sourceVersion ?? 1
    if (!Number.isSafeInteger(version) || version < 1 ||
        (retained.sourceVersion !== undefined && retained.sourceVersion !== version) ||
        (attached.sourceVersion !== undefined && attached.sourceVersion !== version)) return false
    if (batch.sourceType === "OPENING_BALANCE") {
      const opening = openingsById.get(batch.sourceId)
      return opening && opening.periodId === batch.periodId && opening.revision.revision === batch.sourceVersion &&
        opening.revisionId === attached.revisionId && opening.manifestDigest === opening.revision.manifestDigest &&
        opening.manifestDigest === retained.manifestDigest && opening.manifestDigest === attached.manifestDigest
    }
    if (batch.sourceType === "CASH_DRAWER_CLOSE") {
      const event = typeof retained.eventId === "string" && drawerEventsById.get(retained.eventId)
      return event && event.sourceId === batch.sourceId && event.schemaVersion === batch.sourceVersion &&
        event.id === attached.eventId && event.payloadHash === retained.eventHash && event.payloadHash === attached.eventHash
    }
    if (batch.sourceType.startsWith("POS_")) {
      return batch.sourceVersion === version && attached.sourceVersion === version && retained.sourceVersion === version
    }
    return version === 1 || attached.sourceVersion === version
  }

  for (const link of sourceLinks) {
    const entry = link.journalEntryId && entriesById.get(link.journalEntryId)
    const batch = batchesById.get(link.postingBatchId)
    if (entry && batch && entry.postedAt && batch.postedAt &&
        entry.organizationId === organizationId && batch.organizationId === organizationId &&
        link.organizationId === organizationId && entry.postingBatchId === batch.id &&
        entry.periodId === batch.periodId && entry.postingPurpose === batch.postingPurpose &&
        (entry.postingPurpose !== "MANUAL_JOURNAL" || (entry.sourceType === "MANUAL" && entry.sourceId === entry.id)) &&
        entry.sourceType === batch.sourceType && entry.sourceId === batch.sourceId && batch.sourceId.trim()) {
      const retained = evidence(batch.metadata)
      const attached = evidence(link.metadata)
      // Transfer loss retains a second link to the dispatch. It cannot prove the adjustment itself.
      if (batch.sourceType === "STOCK_ADJUSTMENT" && batch.postingPurpose === "INVENTORY_ADJUSTMENT" &&
          link.sourceType === "STOCK_TRANSFER" && retained.transferId === link.sourceId &&
          attached.transferId === link.sourceId && retained.adjustmentId === batch.sourceId &&
          attached.adjustmentId === batch.sourceId && retained.caseId && retained.caseId === attached.caseId) continue

      if (matchesRevision(batch, retained, attached) && link.sourceType === batch.sourceType && link.sourceId === batch.sourceId &&
          !tracedEntries.has(entry.id)) {
        tracedEntries.add(entry.id)
        batchesWithLinks.add(batch.id)
        continue
      }
    }
    failures.push({
      type: link.journalEntryId ? "SOURCE_LINK_IDENTITY_MISMATCH" : "SOURCE_LINK_MISSING_JOURNAL_ENTRY",
      severity: "critical",
      message: `Source link ${link.id} has no unique matching journal and source revision at the cutoff`,
      metadata: { sourceLinkId: link.id, postingBatchId: link.postingBatchId, journalEntryId: link.journalEntryId },
    })
  }

  for (const entry of entries) {
    if (entry.postingBatchId) batchesWithEntries.add(entry.postingBatchId)
    // An empty journal can disappear entirely from the currency totals.
    const eligibleLineCount = lineCounts.get(entry.id) ?? 0
    if (eligibleLineCount < 2) {
      failures.push({
        type: "POSTED_ENTRY_MISSING_LINES",
        severity: "critical",
        message: `Posted journal entry ${entry.entryNumber} has fewer than two lines at the cutoff`,
        metadata: { journalEntryId: entry.id, postingBatchId: entry.postingBatchId, eligibleLineCount },
      })
    }
    // A refused delivery posts against its own goods-issue source. Explicit
    // reversal pointers must resolve, including for domain correction purposes.
    if (entry.reversalOfEntryId || (entry.postingPurpose === "REVERSAL" && entry.sourceType !== "DELIVERY_GOODS_ISSUE")) {
      const original = entry.reversalOfEntryId && originalsById.get(entry.reversalOfEntryId)
      if (!original || original.id === entry.id ||
          (entry.sourceType === "MANUAL" &&
            (original.sourceType !== "MANUAL" || entry.sourceId !== original.id || original.status !== "REVERSED")) ||
          (entry.sourceType === "CUSTOMER_RECEIVABLE_DOCUMENT" &&
            (entry.postingPurpose !== "REVERSAL" || original.postingPurpose !== "ADJUSTMENT" ||
              original.sourceType !== entry.sourceType || original.sourceId !== entry.sourceId)) ||
          ((entry.sourceType === "CUSTOMER_SETTLEMENT" || entry.sourceType === "PAYMENT_SUSPENSE") &&
            (entry.sourceType !== original.sourceType || entry.sourceId !== original.sourceId))) {
        failures.push({
          type: "JOURNAL_REVERSAL_MISMATCH",
          severity: "critical",
          message: `Journal entry ${entry.entryNumber} has no matching original at the cutoff`,
          metadata: { journalEntryId: entry.id, postingBatchId: entry.postingBatchId },
        })
      }
    }
    if (tracedEntries.has(entry.id)) continue
    failures.push({
      type: "POSTED_ENTRY_MISSING_TRACE",
      severity: "critical",
      message: `Posted journal entry ${entry.entryNumber} is missing posting trace data`,
      metadata: {
        journalEntryId: entry.id,
        postingBatchId: entry.postingBatchId,
        sourceType: entry.sourceType,
        sourceId: entry.sourceId,
      },
    })
  }

  for (const batch of postedBatches) {
    if (!batchesWithEntries.has(batch.id)) {
      failures.push({
        type: "POSTING_BATCH_MISSING_JOURNAL_ENTRY",
        severity: "critical",
        message: `Posted batch ${batch.id} has no journal entry`,
        metadata: { postingBatchId: batch.id, sourceType: batch.sourceType, sourceId: batch.sourceId },
      })
    }

    if (!batchesWithLinks.has(batch.id)) {
      failures.push({
        type: "POSTING_BATCH_MISSING_SOURCE_LINK",
        severity: "critical",
        message: `Posted batch ${batch.id} has no verified source link at the cutoff`,
        metadata: {
          postingBatchId: batch.id,
          sourceType: batch.sourceType,
          sourceId: batch.sourceId,
          postingPurpose: batch.postingPurpose,
        },
      })
    }
  }

  return {
    organizationId,
    periodId: input.periodId,
    isClean: failures.length === 0,
    totalsByCurrency,
    failures,
  }
}

export async function assertLedgerReconciliationClean(
  organizationId: string,
  input: LedgerReconciliationInput = {},
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const result = await reconcileLedger(organizationId, input, tx)

  if (!result.isClean) {
    throw new BusinessRuleError(
      `Ledger reconciliation failed: ${result.failures.map((failure) => failure.message).join("; ")}`,
    )
  }

  return result
}
