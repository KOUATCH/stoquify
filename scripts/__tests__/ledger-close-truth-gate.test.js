const fs = require("fs")
const os = require("os")
const path = require("path")

const {
  buildLedgerCloseTruthReadiness,
  gateResultForReport,
} = require("../ledger-close-truth-gate")

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ledger-close-truth-gate-"))
}

function write(root, relativePath, source) {
  const target = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, source, "utf8")
}

function writeReadyFixture(root) {
  write(root, "services/accounting/journal-close-invalidation.service.ts", [
    "recordPostedJournalCloseInvalidationInTx",
    'sourceCode: "LEDGER_JOURNAL_POSTED"',
    "newEvidenceHash: input.journalEntryId",
    "recordReversedJournalCloseInvalidationsInTx",
    'sourceCode: "LEDGER_JOURNAL_REVERSED"',
    "new Set([input.originalPeriodId, input.reversalPeriodId])",
    "originalPeriodId reversalPeriodId",
    "export async function recordOrderedReversedJournalCloseInvalidationsInTx(",
    "new Set(input.affectedPeriodIds)].sort()",
    "[input.originalPeriodId, input.reversalPeriodId].every(id => periodIds.includes(id))",
    "throw new ConflictError(",
    "return recordCloseCertificationInvalidationsForSourceInTx(tx, organizationId, {",
    "sourceCode: \"LEDGER_JOURNAL_REVERSED\"",
    "sourceId: input.originalJournalEntryId,",
    "periodIds,",
    "newEvidenceHash: input.reversalJournalEntryId",
    "correlationId: input.correlationId",
  ].join("\n"))
  write(root, "services/accounting/posting.service.ts", [
    "await linkAccountingSource(",
    "await postingAudit(tx,",
    "await recordPostedJournalCloseInvalidationInTx(",
    "export async function reverseJournalEntry(",
    "const affectedPeriodIds = await lockJournalReversalClosePeriodsInTx(tx, organizationId, {",
    "originalPeriodId: original.periodId",
    "reversalPeriodId: period.id",
    "const reversal = await tx.journalEntry.create(",
    "await recordOrderedReversedJournalCloseInvalidationsInTx(tx, organizationId, {",
    "originalJournalEntryId: original.id",
    "reversalJournalEntryId: reversal.id",
    "originalPeriodId: original.periodId",
    "reversalPeriodId: period.id",
    "affectedPeriodIds,",
    "correlationId: postedBatch.id",
  ].join("\n"))
  for (const [file, audit] of [
    ["post-sale.ts", "salePostingAudit"],
    ["post-payment.ts", "paymentPostingAudit"],
    ["pos-reversal-helpers.ts", "reversalPostingAudit"],
  ]) {
    write(root, "services/accounting/postings/" + file, [
      "await createAccountingSourceLink(",
      "await " + audit + "(tx,",
      "await recordPostedJournalCloseInvalidationInTx(",
      "periodId: period.id",
      "entryDate",
      "correlationId: postedBatch.id",
    ].join("\n"))
  }
}

describe("ledger close truth gate", () => {
  it("passes complete manual and POS close-invalidation coverage", () => {
    const root = makeTempRepo()
    writeReadyFixture(root)

    const report = buildLedgerCloseTruthReadiness(root, { mode: "fail" })

    expect(report.summary).toMatchObject({ status: "ready", readyCount: 10, blockerCount: 0 })
    expect(gateResultForReport(report, "fail").exitCode).toBe(0)
  })

  it("blocks when POS payment loses its close-invalidation seam", () => {
    const root = makeTempRepo()
    writeReadyFixture(root)
    write(root, "services/accounting/postings/post-payment.ts", [
      "await createAccountingSourceLink(",
      "await paymentPostingAudit(tx,",
      "periodId: period.id",
      "entryDate",
      "correlationId: postedBatch.id",
    ].join("\n"))

    const report = buildLedgerCloseTruthReadiness(root, { mode: "fail" })

    expect(report.blockers).toContain("pos_payment_invalidation")
    expect(gateResultForReport(report, "fail").exitCode).toBe(1)
  })

  it("blocks when reversal targeting loses same-period deduplication", () => {
    const root = makeTempRepo()
    writeReadyFixture(root)
    write(root, "services/accounting/journal-close-invalidation.service.ts", [
      "recordPostedJournalCloseInvalidationInTx",
      'sourceCode: "LEDGER_JOURNAL_POSTED"',
      "newEvidenceHash: input.journalEntryId",
      "recordReversedJournalCloseInvalidationsInTx",
      'sourceCode: "LEDGER_JOURNAL_REVERSED"',
      "originalPeriodId reversalPeriodId",
    ].join("\n"))

    const report = buildLedgerCloseTruthReadiness(root, { mode: "fail" })

    expect(report.blockers).toContain("same_period_reversal_deduplication")
  })
})

describe("ordered manual reversal evidence", () => {
  it.each([
    ["posting", "await lockJournalReversalClosePeriodsInTx("],
    ["posting", "await recordOrderedReversedJournalCloseInvalidationsInTx("],
    ["posting", "affectedPeriodIds,"],
    ["journal-close-invalidation", "new Set(input.affectedPeriodIds)"],
    ["journal-close-invalidation", "periodIds.includes(id)"],
    ["journal-close-invalidation", "return recordCloseCertificationInvalidationsForSourceInTx("],
  ])("rejects %s without %s", (name, marker) => {
    const root = makeTempRepo()
    try {
      writeReadyFixture(root)
      const file = "services/accounting/" + name + ".service.ts"
      write(root, file, fs.readFileSync(path.join(root, file), "utf8").replace(marker, ""))
      expect(buildLedgerCloseTruthReadiness(root).blockers).toContain("manual_reversal_invalidation")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
