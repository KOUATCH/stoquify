import { db } from "@/prisma/db"
import { createPostingRule } from "../posting-rules.service"
import { installOperationalPostingRule } from "../operational-posting-setup.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("../posting-rules.service", () => ({ createPostingRule: jest.fn() }))

const tx = {
  postingRule: { findFirst: jest.fn() },
  chartOfAccount: { findMany: jest.fn() },
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(db.$transaction as jest.Mock).mockImplementation((write) => write(tx))
  tx.postingRule.findFirst.mockResolvedValue(null)
  jest.mocked(createPostingRule).mockResolvedValue({ code: "created" } as never)
})

it("installs both signed cash-variance directions through the audited posting-rule writer", async () => {
  tx.chartOfAccount.findMany.mockResolvedValue([
    { id: "shortage", type: "EXPENSE", mappingKey: null },
    { id: "overage", type: "REVENUE", mappingKey: null },
  ])

  await installOperationalPostingRule("tenant", "reviewer", {
    kind: "drawer-close", firstAccountId: "shortage", secondAccountId: "overage",
  })

  expect(createPostingRule).toHaveBeenCalledWith("tenant", expect.objectContaining({
    sourceType: "CASH_DRAWER_CLOSE", postingPurpose: "CASH_DRAWER_CLOSE", effectiveFrom: expect.any(Date),
    lines: [
      { side: "DEBIT", accountId: "shortage", amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "SHORTAGE" } },
      { side: "CREDIT", mappingKey: "CASH_ON_HAND", amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "SHORTAGE" } },
      { side: "DEBIT", mappingKey: "CASH_ON_HAND", amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "OVERAGE" } },
      { side: "CREDIT", accountId: "overage", amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "OVERAGE" } },
    ],
  }), "reviewer", tx)
})

it("creates a balanced unpaid expense rule against a dedicated liability", async () => {
  tx.chartOfAccount.findMany.mockResolvedValue([
    { id: "expense", type: "EXPENSE", mappingKey: null },
    { id: "accrual", type: "LIABILITY", mappingKey: "EXPENSE_ACCRUAL" },
  ])

  await installOperationalPostingRule("tenant", "reviewer", {
    kind: "expense-approval", firstAccountId: "expense", secondAccountId: "accrual",
  })

  expect(createPostingRule).toHaveBeenCalledWith("tenant", expect.objectContaining({
    sourceType: "EXPENSE", postingPurpose: "EXPENSE_APPROVAL",
    lines: [
      { side: "DEBIT", accountId: "expense", amountSource: "SOURCE_AMOUNT" },
      { side: "CREDIT", accountId: "accrual", amountSource: "SOURCE_AMOUNT" },
    ],
  }), "reviewer", tx)
})

it("rejects a supplier payable account and scopes account reads to the authorized tenant", async () => {
  tx.chartOfAccount.findMany.mockResolvedValue([
    { id: "expense", type: "EXPENSE", mappingKey: null },
    { id: "liability", type: "LIABILITY", mappingKey: "ACCOUNTS_PAYABLE" },
  ])

  await expect(installOperationalPostingRule("tenant", "reviewer", {
    kind: "expense-approval", firstAccountId: "expense", secondAccountId: "liability",
  })).rejects.toThrow("eligible accounts")
  expect(tx.chartOfAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ organizationId: "tenant", isControlAccount: false, children: { none: {} } }),
  }))
  expect(createPostingRule).not.toHaveBeenCalled()
})

it("rejects the sales revenue account for cash overages", async () => {
  tx.chartOfAccount.findMany.mockResolvedValue([
    { id: "shortage", type: "EXPENSE", mappingKey: "CASH_VARIANCE" },
    { id: "sales", type: "REVENUE", mappingKey: "SALES_REVENUE" },
  ])

  await expect(installOperationalPostingRule("tenant", "reviewer", {
    kind: "drawer-close", firstAccountId: "shortage", secondAccountId: "sales",
  })).rejects.toThrow("eligible accounts")
  expect(createPostingRule).not.toHaveBeenCalled()
})

it("preserves an existing rule when configuration changes after opening setup", async () => {
  tx.postingRule.findFirst.mockResolvedValue({ id: "existing" })
  await expect(installOperationalPostingRule("tenant", "reviewer", {
    kind: "drawer-close", firstAccountId: "shortage", secondAccountId: "overage",
  })).rejects.toThrow("already exists")
  expect(createPostingRule).not.toHaveBeenCalled()
})
