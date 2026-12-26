import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { approveExpenseAccrual, previewExpenseAccrual, submitExpenseAccrual } from "../expense-accrual.service"
import { lockCloseAssessmentPeriodsInTx } from "../close-assessment-order.service"
import { recordPostedJournalCloseInvalidationInTx } from "../journal-close-invalidation.service"
import { getOpenPeriodForDate } from "../periods.service"
import { requireActivePostingRule } from "../posting-rules.service"
import { createLedgerPostingBatch, linkAccountingSource } from "../posting.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/events/business-event.service", () => ({
  hashBusinessPayload: (payload: unknown) => require("node:crypto").createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  markBusinessEventAppliedInTx: jest.fn(),
  recordBusinessEventInTx: jest.fn(),
}))
jest.mock("@/services/modules/module-admission.service", () => ({ assertModuleNewWorkInTx: jest.fn() }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ evaluateModuleAccessInTx: jest.fn() }))
jest.mock("../close-assessment-order.service", () => ({ lockCloseAssessmentPeriodsInTx: jest.fn() }))
jest.mock("../journal-close-invalidation.service", () => ({ recordPostedJournalCloseInvalidationInTx: jest.fn() }))
jest.mock("../periods.service", () => ({ getOpenPeriodForDate: jest.fn() }))
jest.mock("../posting-rules.service", () => ({ requireActivePostingRule: jest.fn() }))
jest.mock("../posting.service", () => ({ createLedgerPostingBatch: jest.fn(), linkAccountingSource: jest.fn() }))

const draftInput = {
  reference: "OP-100", description: "Verified operating charge", amount: "125.50", expenseDate: "2026-05-04",
  evidenceDigest: "1".repeat(64), unpaidOperatingExpense: true,
}
const draftPayload = { ...draftInput, currency: "XAF", makerId: "maker" }
const draft = {
  id: "draft-1", organizationId: "tenant-a", actorId: "maker", eventSource: "INTERNAL", schemaVersion: 1, status: "APPLIED",
  eventType: "accounting.expense_accrual.submitted", sourceType: "EXPENSE", sourceId: draftInput.reference, documentHash: draftInput.evidenceDigest,
  payload: draftPayload, payloadHash: hashBusinessPayload(draftPayload),
}
const reviewer = { organizationId: "tenant-a", actorId: "reviewer" }
const command = { draftId: draft.id, reviewHash: draft.payloadHash, planHash: "", verifiedUnpaidAndUnrecorded: true }
const posted = { journalEntryId: "journal-1", journalEntryNumber: "EXP-draft-1" }
const revisedAt = new Date("2026-05-04T11:00:00.000Z")
const postingRule = {
  id: "rule-1", code: "EXPENSE-APPROVAL", updatedAt: revisedAt, effectiveFrom: null, effectiveTo: null,
  lines: [
    { id: "debit-line", side: "DEBIT", accountId: "expense", mappingKey: null, amountSource: "SOURCE_AMOUNT", multiplier: new Prisma.Decimal(1), condition: null },
    { id: "credit-line", side: "CREDIT", accountId: "liability", mappingKey: null, amountSource: "SOURCE_AMOUNT", multiplier: new Prisma.Decimal(1), condition: null },
  ],
}
const accounts = [
  { id: "expense", code: "630", nameEn: "Operating expense", nameFr: null, updatedAt: revisedAt, type: "EXPENSE", mappingKey: null },
  { id: "liability", code: "480", nameEn: "Operating accrual", nameFr: null, updatedAt: revisedAt, type: "LIABILITY", mappingKey: "EXPENSE_ACCRUAL" },
]

function transaction() {
  return {
    $queryRaw: jest.fn().mockResolvedValue([{ id: "locked", updatedAt: revisedAt }]),
    organizationAccountingSettings: { findUnique: jest.fn().mockResolvedValue({ accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2 }) },
    expense: { findFirst: jest.fn().mockResolvedValue(null) },
    businessEvent: { findFirst: jest.fn().mockResolvedValue(draft), findUnique: jest.fn().mockResolvedValue(null) },
    journal: { findFirst: jest.fn().mockResolvedValue({ id: "general", code: "OD", nameEn: "General", nameFr: null, updatedAt: revisedAt }) },
    chartOfAccount: { findMany: jest.fn().mockResolvedValue(accounts) },
    ledgerPostingBatch: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
    journalEntry: { create: jest.fn().mockResolvedValue({ id: posted.journalEntryId, entryNumber: posted.journalEntryNumber }), findFirst: jest.fn() },
    accountingSourceLink: { findFirst: jest.fn() },
  }
}

let tx: ReturnType<typeof transaction>
let currentPlan: Awaited<ReturnType<typeof previewExpenseAccrual>>["plan"]
const assertAuthority = jest.fn().mockResolvedValue(undefined)

beforeEach(async () => {
  jest.clearAllMocks()
  assertAuthority.mockResolvedValue(undefined)
  tx = transaction()
  ;(db.$transaction as jest.Mock).mockImplementation((run) => run(tx))
  ;(getOpenPeriodForDate as jest.Mock).mockResolvedValue({ id: "period-1", name: "May", controlVersion: 1, startDate: new Date("2026-05-01"), endDate: new Date("2026-05-31") })
  ;(requireActivePostingRule as jest.Mock).mockResolvedValue(postingRule)
  ;(evaluateModuleAccessInTx as jest.Mock).mockResolvedValue({ allowed: true })
  ;(createLedgerPostingBatch as jest.Mock).mockResolvedValue({ id: "batch-1" })
  ;(recordBusinessEventInTx as jest.Mock).mockResolvedValue({ created: true, event: { id: "approval-1" } })
  const preview = await previewExpenseAccrual(reviewer, draft.id)
  currentPlan = preview.plan
  command.planHash = preview.planHash
  jest.clearAllMocks()
})

it("freezes documents as unpaid base-currency accrual proposals without ledger effects", async () => {
  tx.businessEvent.findFirst.mockResolvedValue(null)
  await submitExpenseAccrual({ organizationId: "tenant-a", actorId: "maker" }, { ...draftInput, amount: "125,50" })
  expect(assertModuleNewWorkInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ organizationId: "tenant-a", moduleSlug: "accounting" }))
  expect(recordBusinessEventInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
    idempotencyKey: "expense-accrual:submit:OP-100", documentHash: draftInput.evidenceDigest, payload: draftPayload,
  }))
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
})

it.each(["duplicate evidence", "legacy reference"])("does not submit %s", async kind => {
  tx.businessEvent.findFirst.mockResolvedValue(kind === "duplicate evidence" ? { id: "earlier-draft" } : null)
  tx.expense.findFirst.mockResolvedValue(kind === "legacy reference" ? { id: "legacy-expense" } : null)
  await expect(submitExpenseAccrual({ organizationId: "tenant-a", actorId: "maker" }, draftInput)).rejects.toThrow()
  expect(recordBusinessEventInTx).not.toHaveBeenCalled()
})

it("rejects a future expense even when period lookup would return an open period", async () => {
  const future = { ...draftPayload, expenseDate: "9999-05-04" }
  tx.businessEvent.findFirst.mockResolvedValue({ ...draft, payload: future, payloadHash: hashBusinessPayload(future) })
  await expect(previewExpenseAccrual(reviewer, draft.id)).rejects.toThrow(/future expense date/)
  expect(getOpenPeriodForDate).not.toHaveBeenCalled()
})

it("rejects fractional amounts beyond the configured Accounting scale", async () => {
  tx.businessEvent.findFirst.mockResolvedValue(null)
  tx.organizationAccountingSettings.findUnique.mockResolvedValue({ accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 0 })
  await expect(submitExpenseAccrual({ organizationId: "tenant-a", actorId: "maker" }, draftInput)).rejects.toThrow(/precision/)
  expect(recordBusinessEventInTx).not.toHaveBeenCalled()
})

it("posts the configured accrual for an independent reviewer and connects immutable evidence and close", async () => {
  await expect(approveExpenseAccrual(reviewer, command, assertAuthority)).resolves.toEqual(posted)
  expect(getOpenPeriodForDate).toHaveBeenCalledWith("tenant-a", new Date(draftInput.expenseDate), tx)
  expect(lockCloseAssessmentPeriodsInTx).toHaveBeenCalledWith(tx, "tenant-a", ["period-1"])
  expect(assertAuthority.mock.invocationCallOrder[0]).toBeLessThan(tx.journalEntry.create.mock.invocationCallOrder[0])
  const { data } = tx.journalEntry.create.mock.calls[0][0]
  expect(data).toMatchObject({ organizationId: "tenant-a", sourceType: "EXPENSE", postingPurpose: "EXPENSE_APPROVAL",
    sourceId: draft.id, journalId: "general", postingBatchId: "batch-1", currency: "XAF", createdById: "maker", postedById: "reviewer" })
  expect(data.lines.create.map((line: { accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal }) =>
    [line.accountId, line.debit.toFixed(2), line.credit.toFixed(2)],
  )).toEqual([["expense", "125.50", "0.00"], ["liability", "0.00", "125.50"]])
  expect(linkAccountingSource).toHaveBeenCalledWith(expect.objectContaining({ sourceId: draft.id, journalEntryId: posted.journalEntryId }), tx)
  expect(recordBusinessEventInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
    actorId: "reviewer", documentHash: draftInput.evidenceDigest, postingBatchId: "batch-1", payload: { ...command, ...posted, approverId: "reviewer", postingPlan: currentPlan },
  }))
  expect(markBusinessEventAppliedInTx).toHaveBeenCalledWith(tx, "tenant-a", "approval-1")
  expect(recordPostedJournalCloseInvalidationInTx).toHaveBeenCalledWith(tx, "tenant-a", expect.objectContaining({ journalEntryId: posted.journalEntryId }), { actorId: "reviewer" })
})

it.each(["maker", "missing expense", "stale review", "wrong liability", "stale authority", "revoked module", "closed period"])(
  "blocks %s before journal writes", async kind => {
    if (kind === "missing expense") tx.businessEvent.findFirst.mockResolvedValue(null)
    if (kind === "wrong liability") tx.chartOfAccount.findMany.mockResolvedValue([{ id: "expense", type: "EXPENSE", mappingKey: null }, { id: "liability", type: "LIABILITY", mappingKey: "ACCOUNTS_PAYABLE" }])
    if (kind === "stale authority") assertAuthority.mockRejectedValue(new Error("stale authority"))
    if (kind === "revoked module") (evaluateModuleAccessInTx as jest.Mock).mockResolvedValue({ allowed: false })
    if (kind === "closed period") (getOpenPeriodForDate as jest.Mock).mockRejectedValue(new Error("closed period"))
    await expect(approveExpenseAccrual(kind === "maker" ? { ...reviewer, actorId: "maker" } : reviewer,
      kind === "stale review" ? { ...command, reviewHash: "2".repeat(64) } : command, assertAuthority,
    )).rejects.toThrow()
    expect(tx.journalEntry.create).not.toHaveBeenCalled()
    expect(recordBusinessEventInTx).not.toHaveBeenCalled()
  },
)

it("rejects a changed account revision after review even when the amount and account IDs match", async () => {
  tx.chartOfAccount.findMany.mockResolvedValue([{ ...accounts[0], updatedAt: new Date("2026-05-04T11:00:01Z") }, accounts[1]])
  await expect(approveExpenseAccrual(reviewer, command, assertAuthority)).rejects.toThrow(/posting plan changed/)
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
})

it.each([true, false])("replays an approval only when retained journal evidence is complete (%s)", async linkExists => {
  const payload = { ...command, ...posted, approverId: "reviewer", postingPlan: currentPlan }
  tx.businessEvent.findUnique.mockResolvedValue({ ...draft, actorId: "reviewer", eventType: "accounting.expense_accrual.approved", sourceId: draft.id,
    postingBatchId: "batch-1", payload, payloadHash: hashBusinessPayload(payload) })
  tx.journalEntry.findFirst.mockResolvedValue({ id: posted.journalEntryId, entryNumber: posted.journalEntryNumber })
  tx.accountingSourceLink.findFirst.mockResolvedValue(linkExists ? { id: "link-1" } : null)
  const result = approveExpenseAccrual(reviewer, command, assertAuthority)
  if (linkExists) await expect(result).resolves.toEqual(posted)
  else await expect(result).rejects.toThrow(/reconciliation/)
  expect(tx.journalEntry.create).not.toHaveBeenCalled()
  expect(recordBusinessEventInTx).not.toHaveBeenCalled()
})
