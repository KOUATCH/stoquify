import { Prisma } from "@prisma/client"

jest.mock("@/prisma/db", () => ({
  db: {
    $transaction: jest.fn(),
    accountingPeriod: { findFirst: jest.fn() },
    journalEntryLine: { findMany: jest.fn() },
    journalEntry: { findMany: jest.fn() },
    ledgerPostingBatch: { findMany: jest.fn() },
    accountingSourceLink: { findMany: jest.fn() },
    financialOpeningExecution: { findMany: jest.fn() },
    businessEvent: { findMany: jest.fn() },
  },
}))

import { db } from "@/prisma/db"
import {
  assertLedgerReconciliationClean,
  reconcileLedger,
} from "../reconciliations.service"

const mockDb = db as unknown as {
  $transaction: jest.Mock
  accountingPeriod: { findFirst: jest.Mock }
  journalEntryLine: { findMany: jest.Mock }
  journalEntry: { findMany: jest.Mock }
  ledgerPostingBatch: { findMany: jest.Mock }
  accountingSourceLink: { findMany: jest.Mock }
  financialOpeningExecution: { findMany: jest.Mock }
  businessEvent: { findMany: jest.Mock }
}

const source = { organizationId: "org-1", sourceType: "POS_SALE", sourceId: "sale-1" }
const posting = { ...source, periodId: "period-1", postingPurpose: "SALE_COMPLETION", postedAt: new Date("2026-09-10") }
const batch = { ...posting, id: "batch-1", sourceVersion: 2, metadata: { sourceVersion: 2 } }
const entry = { ...posting, id: "je-1", entryNumber: "JE-1", postingBatchId: batch.id, reversalOfEntryId: null }
const link = { ...source, id: "link-1", postingBatchId: batch.id, journalEntryId: entry.id, metadata: { sourceVersion: 2 } }
const scope = { periodId: posting.periodId }

function journalLines(journalEntryId: string, credit = 100) {
  return [
    { journalEntryId, debit: new Prisma.Decimal(100), credit: new Prisma.Decimal(0), currency: "XAF" },
    { journalEntryId, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(credit), currency: "XAF" },
  ]
}

describe("ledger reconciliations", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDb.$transaction.mockImplementation(read => read(mockDb))
    mockDb.accountingPeriod.findFirst.mockResolvedValue({ id: "period-1" })
    mockDb.journalEntryLine.findMany.mockResolvedValue(journalLines(entry.id))
    mockDb.journalEntry.findMany.mockResolvedValue([entry])
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([batch])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([link])
  })

  it("returns a clean reconciliation when trial balance and traceability pass", async () => {
    const result = await reconcileLedger("org-1", { periodId: "period-1" })

    expect(result).toMatchObject({
      organizationId: "org-1",
      periodId: "period-1",
      isClean: true,
      failures: [],
    })
    expect(result.totalsByCurrency).toEqual([
      { currency: "XAF", debit: "100.00", credit: "100.00", difference: "0.00" },
    ])
  })

  it("reports trial balance failures", async () => {
    mockDb.journalEntryLine.findMany.mockResolvedValue(journalLines(entry.id, 90))

    const result = await reconcileLedger("org-1", { periodId: "period-1" })

    expect(result.isClean).toBe(false)
    expect(result.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "TRIAL_BALANCE_OUT_OF_BALANCE",
          severity: "critical",
        }),
      ]),
    )
  })

  it("applies one inclusive cutoff to lines, journals, batches and links in a single snapshot", async () => {
    const cutoff = new Date("2026-09-30T23:59:59.999Z")
    const later = new Date(cutoff.getTime() + 1)
    mockDb.accountingSourceLink.findMany.mockImplementation(({ where }) => later <= where.createdAt.lte ? [link] : [])
    const result = await reconcileLedger("org-1", { ...scope, recordedThrough: cutoff })
    expect(result.failures.map(row => row.type)).toEqual(expect.arrayContaining([
      "POSTED_ENTRY_MISSING_TRACE", "POSTING_BATCH_MISSING_SOURCE_LINK",
    ]))
    expect(mockDb.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" })
    for (const model of [mockDb.journalEntryLine, mockDb.journalEntry, mockDb.ledgerPostingBatch, mockDb.accountingSourceLink]) {
      expect(model.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: "org-1", createdAt: { lte: cutoff } })
    }
    for (const model of [mockDb.journalEntry, mockDb.ledgerPostingBatch]) {
      expect(model.findMany.mock.calls[0][0].where).toMatchObject({ ...scope, OR: [{ postedAt: { lte: cutoff } }, { postedAt: null }] })
    }
    expect((await reconcileLedger("org-1", { ...scope, recordedThrough: later })).isClean).toBe(true)
  })

  it("blocks otherwise valid posted headers whose lines were recorded after the cutoff", async () => {
    const cutoff = new Date("2026-09-30T23:59:59.999Z")
    const later = new Date(cutoff.getTime() + 1)
    mockDb.journalEntryLine.findMany.mockImplementation(({ where }) => later <= where.createdAt.lte ? journalLines(entry.id) : [])
    const result = await reconcileLedger("org-1", { ...scope, recordedThrough: cutoff })
    expect(result.failures).toEqual([expect.objectContaining({
      type: "POSTED_ENTRY_MISSING_LINES", severity: "critical",
      metadata: expect.objectContaining({ journalEntryId: entry.id, eligibleLineCount: 0 }),
    })])
    expect((await reconcileLedger("org-1", { ...scope, recordedThrough: later })).isClean).toBe(true)
  })

  it("does not accept an undated posting as cutoff evidence", async () => {
    mockDb.journalEntry.findMany.mockResolvedValue([{ ...entry, postedAt: null }])
    expect((await reconcileLedger("org-1", { ...scope, recordedThrough: new Date("2026-10-01") })).isClean).toBe(false)
  })

  it.each([
    { organizationId: "other-org" },
    { postingBatchId: "other-batch" },
    { journalEntryId: "other-journal" },
    { sourceType: "POS_PAYMENT" },
    { sourceId: "another-sale" },
    { metadata: { sourceVersion: 1 } },
    { metadata: {} },
  ])("blocks source proof with incompatible link %j", async change => {
    mockDb.accountingSourceLink.findMany.mockResolvedValue([{ ...link, ...change }])
    await expect(assertLedgerReconciliationClean("org-1", scope)).rejects.toThrow("no unique matching journal")
  })

  it("rejects swapped entries even with one non-null link per posted batch", async () => {
    const other = { sourceId: "sale-2", postingBatchId: "batch-2" }
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([batch, { ...batch, id: other.postingBatchId, sourceId: other.sourceId }])
    mockDb.journalEntry.findMany.mockResolvedValue([entry, { ...entry, ...other, id: "je-2" }])
    mockDb.journalEntryLine.findMany.mockResolvedValue([...journalLines(entry.id), ...journalLines("je-2")])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([
      { ...link, journalEntryId: "je-2" }, { ...link, ...other, id: "link-2", journalEntryId: entry.id },
    ])
    const result = await reconcileLedger("org-1", scope)
    expect(result.failures.filter(row => row.type === "SOURCE_LINK_IDENTITY_MISMATCH")).toHaveLength(2)
  })

  it("requires a distinct matching source link for every journal in the same batch", async () => {
    mockDb.journalEntry.findMany.mockResolvedValue([entry, { ...entry, id: "je-2" }])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(false)
    mockDb.accountingSourceLink.findMany.mockResolvedValue([link, { ...link, id: "link-2", journalEntryId: "je-2" }])
    const incomplete = await reconcileLedger("org-1", scope)
    expect(incomplete.failures).toEqual([expect.objectContaining({
      type: "POSTED_ENTRY_MISSING_LINES", metadata: expect.objectContaining({ journalEntryId: "je-2" }),
    })])
    mockDb.journalEntryLine.findMany.mockResolvedValue([journalLines(entry.id)[0], journalLines("je-2")[1]])
    const splitPair = await reconcileLedger("org-1", scope)
    expect(splitPair.failures.map(row => row.type)).toEqual(["POSTED_ENTRY_MISSING_LINES", "POSTED_ENTRY_MISSING_LINES"])
    mockDb.journalEntryLine.findMany.mockResolvedValue([...journalLines(entry.id), ...journalLines("je-2")])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(true)
    mockDb.accountingSourceLink.findMany.mockResolvedValue([link, { ...link, id: "link-2" }])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(false)
  })

  it("requires the manual reversal's own evidence and its original across periods", async () => {
    const reversal = { sourceType: "MANUAL", sourceId: "earlier", postingPurpose: "REVERSAL", metadata: null }
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([{ ...batch, ...reversal, sourceVersion: null }])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([{ ...link, ...reversal }])
    mockDb.journalEntry.findMany.mockResolvedValueOnce([{ ...entry, ...reversal, reversalOfEntryId: "earlier" }])
      .mockResolvedValueOnce([{ id: "earlier", sourceType: "MANUAL", status: "REVERSED" }])
    const recordedThrough = new Date("2026-10-31")
    expect((await reconcileLedger("org-1", { ...scope, recordedThrough })).isClean).toBe(true)
    const originalWhere = mockDb.journalEntry.findMany.mock.calls[1][0].where
    expect(originalWhere).toMatchObject({ organizationId: "org-1", id: { in: ["earlier"] }, postedAt: { lte: recordedThrough } })
    expect(originalWhere).not.toHaveProperty("periodId")
    mockDb.journalEntry.findMany.mockResolvedValueOnce([{ ...entry, ...reversal, reversalOfEntryId: "swapped" }])
      .mockResolvedValueOnce([{ id: "swapped", sourceType: "MANUAL", status: "REVERSED" }])
    await expect(assertLedgerReconciliationClean("org-1", scope)).rejects.toThrow("no matching original")
    mockDb.journalEntry.findMany.mockResolvedValueOnce([{ ...entry, ...reversal, reversalOfEntryId: "earlier" }])
      .mockResolvedValueOnce([{ id: "earlier", sourceType: "POS_SALE", status: "REVERSED" }])
    await expect(assertLedgerReconciliationClean("org-1", scope)).rejects.toThrow("no matching original")
  })

  it("accepts a credit undo only against the original receivable adjustment for the same application", async () => {
    const source = { sourceType: "CUSTOMER_RECEIVABLE_DOCUMENT", sourceId: "application", metadata: null }
    const reversal = { ...source, postingPurpose: "REVERSAL" }
    const original = { ...source, id: "adjustment", postingPurpose: "ADJUSTMENT", status: "POSTED" }
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([{ ...batch, ...reversal, sourceVersion: 1 }])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([{ ...link, ...source }])
    const check = (change: Partial<typeof original>) => {
      mockDb.journalEntry.findMany.mockResolvedValueOnce([{ ...entry, ...reversal, reversalOfEntryId: original.id }])
        .mockResolvedValueOnce([{ ...original, ...change }])
      return assertLedgerReconciliationClean("org-1", scope)
    }
    await expect(check({})).resolves.toMatchObject({ isClean: true })
    await expect(check({ sourceType: "POS_SALE" })).rejects.toThrow("no matching original")
    await expect(check({ sourceId: "different-application" })).rejects.toThrow("no matching original")
    await expect(check({ postingPurpose: "REVERSAL" })).rejects.toThrow("no matching original")
  })

  it("binds opening balances to the retained execution revision and manifest", async () => {
    const opening = { sourceType: "OPENING_BALANCE", sourceId: "execution", postingPurpose: "OPENING_BALANCE" }
    const metadata = { manifestDigest: "digest", revisionId: "rev" }
    mockDb.journalEntry.findMany.mockResolvedValue([{ ...entry, ...opening }])
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([{ ...batch, ...opening, metadata }])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([{ ...link, ...opening, metadata }])
    const execution = { id: "execution", ...metadata, ...scope, revision: { revision: 2, manifestDigest: "digest" } }
    mockDb.financialOpeningExecution.findMany.mockResolvedValue([execution])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(true)
    mockDb.financialOpeningExecution.findMany.mockResolvedValue([{ ...execution, revisionId: "other" }])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(false)
  })

  it("checks the retained cash drawer event, version and hash as of close", async () => {
    const recordedThrough = new Date("2026-10-01")
    const drawer = { sourceType: "CASH_DRAWER_CLOSE", sourceId: "session", postingPurpose: "CASH_DRAWER_CLOSE" }
    const metadata = { eventId: "event", eventHash: "digest" }
    mockDb.journalEntry.findMany.mockResolvedValue([{ ...entry, ...drawer }])
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([{ ...batch, ...drawer, sourceVersion: 1, metadata }])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([{ ...link, ...drawer, metadata }])
    const event = { id: "event", sourceId: "session", schemaVersion: 1, payloadHash: "digest" }
    mockDb.businessEvent.findMany.mockResolvedValue([event])
    expect((await reconcileLedger("org-1", { ...scope, recordedThrough })).isClean).toBe(true)
    expect(mockDb.businessEvent.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: "org-1", recordedAt: { lte: recordedThrough } })
    mockDb.businessEvent.findMany.mockResolvedValue([{ ...event, payloadHash: "changed" }])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(false)
  })

  it("accepts a matching dispatch link only alongside the primary transfer loss adjustment", async () => {
    const metadata = { adjustmentId: "adjust", transferId: "transfer", caseId: "case" }
    const adjustment = { sourceType: "STOCK_ADJUSTMENT", sourceId: "adjust", postingPurpose: "INVENTORY_ADJUSTMENT", metadata }
    const dispatch = { ...link, sourceType: "STOCK_TRANSFER", sourceId: "transfer", id: "dispatch", metadata }
    mockDb.journalEntry.findMany.mockResolvedValue([{ ...entry, ...adjustment }])
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([{ ...batch, ...adjustment, sourceVersion: 1 }])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([{ ...link, ...adjustment }, dispatch])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(true)
    mockDb.accountingSourceLink.findMany.mockResolvedValue([dispatch])
    expect((await reconcileLedger("org-1", scope)).isClean).toBe(false)
  })

  it("reports traceability failures for posted entries, batches, and source links", async () => {
    mockDb.journalEntry.findMany.mockResolvedValue([
      {
        id: "je-1",
        entryNumber: "JE-1",
        postingBatchId: null,
        sourceType: null,
        sourceId: null,
      },
    ])
    mockDb.ledgerPostingBatch.findMany.mockResolvedValue([
      {
        id: "batch-1",
        sourceType: "POS_SALE",
        sourceId: "sale-1",
        postingPurpose: "SALE_COMPLETION",
      },
    ])
    mockDb.accountingSourceLink.findMany.mockResolvedValue([
      {
        id: "link-1",
        postingBatchId: "batch-1",
        journalEntryId: null,
        sourceType: "POS_SALE",
        sourceId: "sale-1",
      },
    ])

    const result = await reconcileLedger("org-1", { periodId: "period-1" })

    expect(result.failures.map((failure) => failure.type)).toEqual(
      expect.arrayContaining([
        "POSTED_ENTRY_MISSING_TRACE",
        "POSTING_BATCH_MISSING_JOURNAL_ENTRY",
        "POSTING_BATCH_MISSING_SOURCE_LINK",
        "SOURCE_LINK_MISSING_JOURNAL_ENTRY",
      ]),
    )
    await expect(assertLedgerReconciliationClean("org-1", { periodId: "period-1" })).rejects.toThrow(
      /ledger reconciliation failed/i,
    )
  })
})
