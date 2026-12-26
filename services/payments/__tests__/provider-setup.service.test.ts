import { db } from "@/prisma/db"
import { approveProviderSetup, proposeProviderSetup, proposeProviderSetupSchema } from "../provider-setup.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/reconciliation/reconciliation-source-locks", () => ({ lockReconciliationProviderInTx: jest.fn() }))

const organizationId = "test-organization"
const actor = (actorId: string) => ({
  organizationId, actorId, actorPermissions: ["payments.provider-account.manage"], lastAuthAt: new Date(),
})
const updatedAt = new Date("2026-10-20T10:00:00.000Z")
const provider = {
  id: "provider-1", organizationId, status: "DRAFT", updatedAt, currencyCode: "XAF",
  paymentRail: { id: "rail-1", organizationId, isActive: true, updatedAt, currencyCode: "XAF" },
}
const draft = { id: "settlement-1", providerAccount: provider, metadata: null, requestedById: null, updatedAt }
const validProposal = {
  settlementId: draft.id, settlementLedgerId: "settlement-ledger", suspenseLedgerId: "suspense-ledger",
  evidenceHash: "a".repeat(64), maskedReference: "****4829", effectiveFrom: "2026-10-20",
}
const ledgers = [
  { id: "settlement-ledger", type: "ASSET", normalBalance: "DEBIT", updatedAt },
  { id: "suspense-ledger", type: "LIABILITY", normalBalance: "CREDIT", updatedAt },
]
const tx = {
  settlementAccount: { findFirst: jest.fn(), updateMany: jest.fn() },
  providerAccount: { updateMany: jest.fn() },
  chartOfAccount: { findMany: jest.fn() },
  auditLog: { create: jest.fn() },
}

async function pendingProposal() {
  const hash = await proposeProviderSetup(actor("maker"), validProposal)
  const { metadata } = tx.settlementAccount.updateMany.mock.calls[0][0].data
  jest.clearAllMocks()
  tx.settlementAccount.findFirst.mockResolvedValue({ ...draft, requestedById: "maker", metadata })
  return { settlementId: draft.id, proposalHash: hash, reviewed: true as const }
}

beforeEach(() => {
  jest.resetAllMocks()
  ;(db.$transaction as jest.Mock).mockImplementation((run) => run(tx))
  tx.settlementAccount.findFirst.mockResolvedValue(draft)
  tx.settlementAccount.updateMany.mockResolvedValue({ count: 1 })
  tx.providerAccount.updateMany.mockResolvedValue({ count: 1 })
  tx.chartOfAccount.findMany.mockResolvedValue(ledgers)
})

it("takes only a masked account reference and a proof digest", () => {
  expect(proposeProviderSetupSchema.safeParse({ ...validProposal, maskedReference: "123456789012" }).success).toBe(false)
  expect(proposeProviderSetupSchema.safeParse({ ...validProposal, evidenceHash: "reviewed" }).success).toBe(false)
  expect(proposeProviderSetupSchema.safeParse({ ...validProposal, approvedById: "maker" }).success).toBe(false)
})

it("keeps the provider in draft while recording the maker's evidence and exact mappings", async () => {
  const hash = await proposeProviderSetup(actor("maker"), validProposal)

  expect(tx.settlementAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId, id: draft.id }) }))
  expect(tx.settlementAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: { requestedById: "maker", metadata: { providerSetupProposal: expect.objectContaining({
      evidenceHash: validProposal.evidenceHash, settlementLedgerId: validProposal.settlementLedgerId, suspenseLedgerId: validProposal.suspenseLedgerId, proposalHash: hash,
    }) } },
  }))
  expect(tx.providerAccount.updateMany).not.toHaveBeenCalled()
})

it("rejects a future effective date before changing the settlement or the provider", async () => {
  await expect(proposeProviderSetup(actor("maker"), { ...validProposal, effectiveFrom: "2999-01-01" })).rejects.toThrow(/today or earlier/)
  expect(tx.settlementAccount.updateMany).not.toHaveBeenCalled()
  expect(tx.providerAccount.updateMany).not.toHaveBeenCalled()
})

it("audits and denies self-approval without updating accounts", async () => {
  const review = await pendingProposal()

  await expect(approveProviderSetup(actor("maker"), review)).rejects.toThrow(/independent approval/)

  expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "PAYMENT_PROVIDER_ACCOUNT_MANAGE_CONTROL_DENIED" }) }))
  expect(tx.providerAccount.updateMany).not.toHaveBeenCalled()
  expect(tx.settlementAccount.updateMany).not.toHaveBeenCalled()
})

it("rejects stale evidence and ledger choices before approval", async () => {
  const review = await pendingProposal()
  await expect(approveProviderSetup(actor("reviewer"), { ...review, proposalHash: "f".repeat(64) })).rejects.toThrow(/changed after review/)

  tx.chartOfAccount.findMany.mockResolvedValue(ledgers.map((account) => ({ ...account, updatedAt: new Date() })))
  await expect(approveProviderSetup(actor("reviewer"), review)).rejects.toThrow(/changed after review/)
  expect(tx.providerAccount.updateMany).not.toHaveBeenCalled()
  expect(tx.settlementAccount.updateMany).not.toHaveBeenCalled()
})

it("records the independently reviewed settlement and activates its mapped provider pair", async () => {
  const review = await pendingProposal()
  await approveProviderSetup(actor("reviewer"), review)

  expect(tx.settlementAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ organizationId, approvalStatus: "PENDING" }),
    data: expect.objectContaining({ approvalStatus: "APPROVED", approvedById: "reviewer", ledgerAccountId: validProposal.settlementLedgerId, accountReferenceMasked: validProposal.maskedReference }),
  }))
  expect(tx.providerAccount.updateMany).toHaveBeenCalledWith({
    where: { organizationId, id: provider.id, status: "DRAFT", updatedAt },
    data: { status: "ACTIVE", settlementLedgerAccountId: "settlement-ledger", suspenseLedgerAccountId: "suspense-ledger" },
  })
})
