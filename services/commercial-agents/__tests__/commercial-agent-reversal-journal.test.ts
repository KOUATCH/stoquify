/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { postAgentControlJournal, reverseAgentJournalInTx } from "../commercial-agent-control-journal"

jest.mock("@/services/accounting/journal-close-invalidation.service", () => ({ recordPostedJournalCloseInvalidationInTx: jest.fn() }))
jest.mock("@/services/accounting/journal-posting-order.service", () => ({
  lockJournalPostingCatalogInTx: jest.fn(), lockJournalPostingClosePeriodsInTx: jest.fn(async () => ["open"]),
}))
jest.mock("@/services/accounting/periods.service", () => ({ getOpenPeriodForDate: jest.fn(async () => ({ id: "open" })) }))
jest.mock("@/services/accounting/posting.service", () => ({ createLedgerPostingBatch: jest.fn(), assertEntryAccountsPostable: jest.fn() }))
jest.mock("@/services/accounting/source-link.service", () => ({ createAccountingSourceLink: jest.fn() }))

const D = Prisma.Decimal
const organizationId = "org", settlementId = "settlement", currency = "XAF", locationId = "site"
const at = new Date("2026-12-15T09:00:00Z")
const now = new Date("2026-12-17T09:00:00Z")

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(createLedgerPostingBatch).mockImplementation(async data => ({
    ...data, id: "batch", status: "PENDING",
  }) as Awaited<ReturnType<typeof createLedgerPostingBatch>>)
})

function fixture(operation: "DISPOSE" | "WRITE_OFF" | "CHARGE" | "REPAY", value = 60) {
  const disposal = operation === "DISPOSE", debt = operation === "CHARGE" || operation === "REPAY"
  const caseOperation = debt ? "CHARGE" : operation
  const command = {
    organizationId, actorId: "reviewer", agentId: "agent", reversalId: "inverse", settlementId, operation, now, reference: "REV-1",
    changeId: disposal ? "case" : null, shortageId: disposal ? null : operation === "REPAY" ? "payment" : "case",
  }
  const source = {
    id: "case", operation: caseOperation, organizationId, settlementId, status: "APPROVED", adjustmentId: "adjustment",
    journalEntryId: value ? "original" : null, carryingValue: new D(value), stockEventId: "event",
    dispatchLineId: "line", sourceTransactionId: "movement", quantity: new D(3), reference: "DEBT-01",
    reviewedById: "controller", reviewedAt: at, requestedById: "submitter", receivableAccountId: debt ? "ar" : null,
    acknowledged: debt, evidenceReference: "signed", amount: debt ? new D(value) : null,
  }
  const payment = { id: "payment", operation: "REPAY", status: "APPROVED", organizationId, settlementId,
    chargeId: "case", receiptLineId: "credit", proposedReceiptLineId: "credit", amount: new D(20),
    reviewedById: "verifier", reviewedAt: at }
  const request = { change: disposal ? source : null, shortage: disposal ? null : operation === "REPAY" ? payment : source,
    settlement: { currency, locationId, submittedById: "cashier" } }
  const metadata = {
    caseId: "case", source: disposal ? "COMMERCIAL_AGENT_DISPOSAL" : "COMMERCIAL_AGENT_SHORTAGE",
    settlementId, dispatchLineId: "line", sourceTransactionId: "movement", stockEventId: "event",
    custody: disposal ? "AGENT_QUARANTINE" : "AGENT_CUSTODY", adjustmentId: "adjustment", currency,
    originalValue: value.toFixed(2), periodId: "old", sourcePeriodId: "old", dispatchedAt: at.toISOString(),
    disposition: value ? "JOURNAL_POSTED" : "ZERO_CARRYING_VALUE",
    ...(disposal ? {} : { commercialAgentId: "agent", operation: caseOperation, receivableAccountId: source.receivableAccountId }),
  }
  const line = (accountId: string, mappingKey: string, dr: number, cr: number, receipt = false) => ({
    organizationId, accountId, currency, debit: new D(dr), credit: new D(cr), baseDebit: new D(dr), baseCredit: new D(cr),
    exchangeRate: new D(1), locationId: receipt ? null : locationId, itemId: receipt ? null : "item", metadata,
    dimensions: accountId === "ar" ? { commercialAgentId: "agent" } : { businessUnit: "bakery" },
    account: { organizationId, mappingKey, type: accountId === "loss" ? "EXPENSE" : "ASSET", normalBalance: "DEBIT" },
  })
  const posted = { organizationId, periodId: "old", status: "POSTED", postedAt: at }
  const stock = { ...posted, sourceType: "STOCK_ADJUSTMENT", sourceId: "adjustment", postingPurpose: "INVENTORY_ADJUSTMENT" }
  const number = disposal ? "AGENT-DISPOSE-case" : "AGENT-SHORTAGE-case"
  const original = { ...stock, id: "original", currency, entryDate: at, reversedByEntries: [] as { id: string }[],
    journal: { type: "INVENTORY", organizationId }, entryNumber: disposal ? "AD-case" : "AS-case", reference: number,
    createdById: "controller", postedById: "controller", postingBatchId: "loss",
    postingBatch: { ...stock, id: "loss", metadata: { ...metadata, postingRuleId: "rule" },
      idempotencyKey: disposal ? "commercial-agent-disposal:case" : "commercial-agent-shortage:case" },
    sourceLinks: [{ ...stock, sourceDate: at, sourceNumber: number, postingBatchId: "loss", metadata }],
    lines: [debt ? line("ar", "ACCOUNTS_RECEIVABLE", value, 0) : line("loss", "INVENTORY_VARIANCE", value, 0),
      line("stock", "INVENTORY", 0, value)],
  }
  const manual = { ...posted, sourceType: "MANUAL", sourceId: "receipt", postingPurpose: "MANUAL_JOURNAL" }
  const receipt = { ...manual, id: "receipt", currency, entryDate: at, reversedByEntries: [] as { id: string }[],
    journal: { type: "BANK", organizationId }, entryNumber: "REC-1", reference: source.reference,
    createdById: "preparer", postedById: "poster", postingBatchId: "bank", postingBatch: { ...manual, id: "bank" },
    sourceLinks: [{ ...manual, sourceDate: at, sourceNumber: "REC-1", postingBatchId: "bank" }],
    lines: [{ ...line("bank", "BANK", 20, 0, true), id: "debit" },
      { ...line("ar", "ACCOUNTS_RECEIVABLE", 0, 20, true), id: "credit", commercialAgentRepaymentProof: { id: "payment" } }],
  }
  const tx = {
    organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ timezone: "Africa/Douala" }) },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray, ...params: unknown[]) => {
      const query = sql.join(" ")
      if (query.includes("FROM ledger_audit_events")) return params.includes("payment")
        ? [{ journalEntryId: "receipt", postingBatchId: "bank", metadata: {
          chargeId: "case", receiptLineId: "credit", amount: "20.00", currency, locationId, settlementId,
        } }] : [{ journalEntryId: source.journalEntryId, postingBatchId: value ? "loss" : null, metadata }]
      if (query.includes("FROM stock_adjustments")) return [{ itemId: "item", dispatchedAt: at }]
      if (query.includes("FROM chart_of_accounts")) return [{ currency }, { currency }]
      if (query.includes("FROM organization_accounting_settings")) return [{ roundingScale: 2 }]
      return [{ id: "proof" }]
    }),
    commercialAgentReversal: { findFirst: jest.fn().mockResolvedValueOnce(request).mockResolvedValue(null) },
    commercialAgentShortage: { findFirst: jest.fn().mockResolvedValue(operation === "REPAY" ? source : null) },
    journalEntry: { findUnique: jest.fn(async ({ where }) => where.id === "receipt" ? receipt : original),
      findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: "inverse-entry" }) },
    ledgerPostingBatch: { update: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    accountingSourceLink: { findFirst: jest.fn().mockResolvedValue(null) },
  }
  return { original, source, receipt, tx, command,
    run: () => reverseAgentJournalInTx(tx as unknown as Prisma.TransactionClient, command) }
}

test.each(["DISPOSE", "WRITE_OFF", "CHARGE"] as const)("reverses the exact %s submission with native dimensions", async operation => {
  const { run, tx, original } = fixture(operation)
  expect(await run()).toEqual({ journalEntryId: "inverse-entry" })
  const posted = tx.journalEntry.create.mock.calls[0][0].data
  expect(posted).toMatchObject({ sourceType: "COMMERCIAL_AGENT_CONTROL", sourceId: "stock-reversal:inverse:" + operation,
    postingPurpose: "REVERSAL", reversalOfEntryId: "original", periodId: "open", entryDate: new Date("2026-12-17"), postedAt: now })
  expect(posted.lines.create).toMatchObject(original.lines.map(l => ({ accountId: l.accountId, itemId: "item", locationId,
    debit: l.credit, credit: l.debit, baseDebit: l.credit, baseCredit: l.debit, dimensions: l.dimensions })))
  expect(createAccountingSourceLink).toHaveBeenCalledTimes(1)
  expect(recordPostedJournalCloseInvalidationInTx).toHaveBeenCalledTimes(1)
})

test("a zero-cost loss requires explicit retained evidence and no stray posting", async () => {
  expect(await fixture("DISPOSE", 0).run()).toEqual({ journalEntryId: null })
  const bad = fixture("WRITE_OFF", 0)
  bad.tx.ledgerPostingBatch.findFirst.mockResolvedValue({ id: "stray" })
  await expect(bad.run()).rejects.toThrow(/evidence/)
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
})

test("reserves the stock reversal source for an independent review of the original decision", async () => {
  const { command, tx, run } = fixture("CHARGE")
  command.actorId = "controller"
  await expect(run()).rejects.toThrow(/independent reviewer/)
  await expect(postAgentControlJournal(tx as unknown as Prisma.TransactionClient, {
    ...command, currency, controlId: "stock-reversal:inverse", leg: "CHARGE", reverseJournalId: "original",
  })).rejects.toThrow(/Incomplete agent posting/)
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
})

test("reverses only the verified partial receipt, preserving its site-neutral native legs", async () => {
  const { run, tx } = fixture("REPAY")
  await run()
  expect(tx.journalEntry.create).toHaveBeenCalledTimes(1)
  expect(tx.journalEntry.create.mock.calls[0][0].data).toMatchObject({
    reversalOfEntryId: "receipt", lines: { create: [
      { accountId: "bank", credit: new D(20), locationId: null }, { accountId: "ar", debit: new D(20), locationId: null },
    ] },
  })
})

test("rejects a live repayment, compensated charge, or substituted inventory evidence", async () => {
  const live = fixture("CHARGE")
  live.tx.commercialAgentShortage.findFirst.mockResolvedValue({ id: "payment" })
  await expect(live.run()).rejects.toThrow(/repayments/)
  const stale = fixture("REPAY")
  stale.original.reversedByEntries.push({ id: "compensation" })
  await expect(stale.run()).rejects.toThrow(/source evidence/)
  const wrongItem = fixture("WRITE_OFF")
  wrongItem.original.lines[0].itemId = "other"
  await expect(wrongItem.run()).rejects.toThrow(/evidence/)
  const wrongAgent = fixture("CHARGE")
  wrongAgent.original.lines[0].dimensions.commercialAgentId = "other"
  await expect(wrongAgent.run()).rejects.toThrow(/evidence/)
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
})

test("blocks a receipt signed by its preparer or poster, reused proof, altered bank and missing source link", async () => {
  for (const actorId of ["preparer", "poster"]) {
    const f = fixture("REPAY")
    f.command.actorId = actorId
    await expect(f.run()).rejects.toThrow(/receipt preparer/)
  }
  const reused = fixture("REPAY")
  Object.assign(reused.receipt.lines[1], { commercialAgentRepaymentProof: { id: "other" } })
  await expect(reused.run()).rejects.toThrow(/evidence/)
  const changed = fixture("REPAY")
  changed.receipt.lines[0].account.mappingKey = "BANK_CLEARING"
  await expect(changed.run()).rejects.toThrow(/evidence/)
  const unlinked = fixture("REPAY")
  unlinked.receipt.sourceLinks.length = 0
  await expect(unlinked.run()).rejects.toThrow(/source evidence/)
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
})
