/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { lockJournalPostingClosePeriodsInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { postAgentControlJournal } from "../commercial-agent-control-journal"

jest.mock("@/services/accounting/journal-close-invalidation.service", () => ({ recordPostedJournalCloseInvalidationInTx: jest.fn() }))
jest.mock("@/services/accounting/journal-posting-order.service", () => ({ lockJournalPostingCatalogInTx: jest.fn(), lockJournalPostingClosePeriodsInTx: jest.fn() }))
jest.mock("@/services/accounting/periods.service", () => ({ getOpenPeriodForDate: jest.fn() }))
jest.mock("@/services/accounting/posting.service", () => ({ createLedgerPostingBatch: jest.fn(), assertEntryAccountsPostable: jest.fn() }))
jest.mock("@/services/accounting/source-link.service", () => ({ createAccountingSourceLink: jest.fn() }))

const D = Prisma.Decimal
const input = {
  organizationId: "org", actorId: "approver", agentId: "agent", leg: "PAYMENT", controlId: "control",
  reference: "PAY-12", currency: "XAF", now: new Date("2026-12-15T09:00:00Z"),
}
function fixture() {
  const accounts = [
    { id: "payable", currency: "XAF", syscohadaClass: "42", type: "LIABILITY", normalBalance: "CREDIT", allowManualPost: true },
    { id: "bank", currency: "XAF", syscohadaClass: "57", type: "ASSET", normalBalance: "DEBIT", mappingKey: "BANK", allowManualPost: true },
  ]
  const lines = [
    { accountId: "payable", debit: new D("125.25"), credit: new D(0), locationId: null },
    { accountId: "bank", debit: new D(0), credit: new D("125.25"), locationId: null },
  ]
  const tx = {
    organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ timezone: "Africa/Douala" }) },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      const query = sql.join(" ")
      if (query.includes("chart_of_accounts")) return accounts
      if (query.includes("organization_accounting_settings")) return [{ roundingScale: 2 }]
      return [{ id: "proof" }]
    }),
    journalEntry: {
      findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "entry" }),
    },
    ledgerPostingBatch: { update: jest.fn() },
    commercialAgentFinanceControl: { findFirst: jest.fn(async ({ where }: { where: { status: string } }) => where.status === "PENDING"
      ? { operation: "REVERSE_PAYMENT", previousId: "control", statementId: "statement" }
      : { operation: "PAY" }) },
  }
  return { tx, accounts, lines, client: tx as unknown as Prisma.TransactionClient }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getOpenPeriodForDate).mockResolvedValue({ id: "open" } as Awaited<ReturnType<typeof getOpenPeriodForDate>>)
  jest.mocked(lockJournalPostingClosePeriodsInTx).mockResolvedValue(["open"])
  jest.mocked(createLedgerPostingBatch).mockImplementation(async data => ({
    ...data, id: "batch", status: "PENDING",
  }) as Awaited<ReturnType<typeof createLedgerPostingBatch>>)
})

test("posts a payout in the organization's new month and keeps the authorization instant", async () => {
  const { client, tx, lines } = fixture()
  const now = new Date("2026-11-30T23:05:00Z")
  await postAgentControlJournal(client, { ...input, now, lines })
  const date = new Date("2026-12-01")
  expect(getOpenPeriodForDate).toHaveBeenCalledWith("org", date, client)
  expect(tx.journalEntry.create.mock.calls[0][0].data).toMatchObject({ entryDate: date, postedAt: now })
})

test("links an exact payout and its independently authorized inverse without editing the original", async () => {
  const { client, tx, lines } = fixture()
  expect(await postAgentControlJournal(client, { ...input, lines })).toEqual({ journalEntryId: "entry", postingBatchId: "batch" })
  const posted = tx.journalEntry.create.mock.calls[0][0].data
  const batch = jest.mocked(createLedgerPostingBatch).mock.calls[0][0]
  expect(posted).toMatchObject({ sourceType: "COMMERCIAL_AGENT_CONTROL", sourceId: "control:PAYMENT", postingPurpose: "ADJUSTMENT",
    periodId: "open", status: "POSTED", postedById: "approver" })
  expect(createAccountingSourceLink).toHaveBeenCalledWith(expect.objectContaining({ journalEntryId: "entry", postingBatchId: "batch" }),
    client, { actorId: "approver" })
  const evidence = {
    ...posted, id: "entry", lines: posted.lines.create.map((line: Prisma.JournalEntryLineUncheckedCreateInput) => ({
      ...line, exchangeRate: new D(1),
    })), journal: { organizationId: "org" }, reversedByEntries: [],
    postingBatch: { ...batch, postedAt: input.now, id: "batch", status: "POSTED" }, sourceLinks: [{ ...batch, postingBatchId: "batch" }],
  }
  const inverse = { ...input, controlId: "second", leg: "REVERSE_PAYMENT", reverseJournalId: "entry" }
  tx.journalEntry.findUnique.mockResolvedValue(evidence)
  await postAgentControlJournal(client, inverse)
  const reversed = tx.journalEntry.create.mock.calls[1][0].data
  expect(reversed).toMatchObject({ reversalOfEntryId: "entry", sourceId: "second:REVERSE_PAYMENT", postingPurpose: "REVERSAL" })
  expect(reversed.lines.create).toMatchObject([
    { accountId: "payable", credit: lines[0].debit, baseCredit: lines[0].debit, dimensions: { commercialAgentId: "agent" } },
    { accountId: "bank", debit: lines[1].credit, baseDebit: lines[1].credit, dimensions: { commercialAgentId: "agent" } },
  ])
  expect(recordPostedJournalCloseInvalidationInTx).toHaveBeenCalledTimes(2)
  tx.commercialAgentFinanceControl.findFirst.mockResolvedValueOnce({ operation: "REVERSE_PAYMENT", previousId: "other", statementId: "statement" })
  await expect(postAgentControlJournal(client, inverse)).rejects.toThrow(/source evidence/i)
  for (const stale of [
    { reversedByEntries: [{ id: "earlier" }] }, { sourceLinks: [] }, { postedAt: null }, { currency: "EUR" },
    { lines: [{ ...evidence.lines[0], accountId: "other" }, evidence.lines[1]] },
    { lines: [{ ...evidence.lines[0], baseDebit: new D("125.26") }, evidence.lines[1]] },
  ]) {
    tx.journalEntry.findUnique.mockResolvedValueOnce({ ...evidence, ...stale })
    await expect(postAgentControlJournal(client, inverse)).rejects.toThrow(/source evidence/i)
  }
  expect(tx.journalEntry.create).toHaveBeenCalledTimes(2)
})

test("blocks empty, repeated, negative, unbalanced, imprecise or foreign currency legs", async () => {
  const { client, lines, accounts } = fixture()
  const [debit, credit] = lines
  for (const invalid of [[], [debit], [debit, { ...credit, accountId: debit.accountId }],
    ...["0", "-1", "NaN", "125.24", "125.251"].map(value => [{ ...debit, debit: new D(value) }, credit]),
  ]) {
    await expect(postAgentControlJournal(client, { ...input, lines: invalid })).rejects.toThrow()
  }
  accounts[0].currency = "USD"
  await expect(postAgentControlJournal(client, { ...input, lines })).rejects.toThrow(/currency/i)
  await expect(postAgentControlJournal(client, { ...input, lines, reverseJournalId: "entry" })).rejects.toThrow()
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
})

test("never writes a second journal against an existing control batch", async () => {
  const { client, tx, lines } = fixture()
  tx.journalEntry.findFirst.mockResolvedValueOnce({ id: "retained" })
  await expect(postAgentControlJournal(client, { ...input, lines })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
})

test("revalidates commission account roles under the journal lock", async () => {
  const { client, accounts, lines } = fixture()
  accounts[1].mappingKey = "INVENTORY"
  await expect(postAgentControlJournal(client, { ...input, lines })).rejects.toThrow(/mapping/)
  await expect(postAgentControlJournal(client, { ...input, leg: "ACCRUAL", lines })).rejects.toThrow(/mapping/)
  expect(createLedgerPostingBatch).not.toHaveBeenCalled()
})
