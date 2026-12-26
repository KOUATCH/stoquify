jest.mock("@/services/modules/module-entitlement.service", () => ({ evaluateModuleAccessInTx: jest.fn() }))
jest.mock("@/services/accounting/posting-rules.service", () => ({ getActivePostingRule: jest.fn() }))
import { PaymentMethod, Prisma } from "@prisma/client"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { getActivePostingRule } from "@/services/accounting/posting-rules.service"
import {
  listSupplierPaymentEligibilityInTx,
  requireSupplierPaymentRouteInTx,
  unsupportedSupplierPaymentMethods,
} from "../payment-method-eligibility"

const tx = {
  $queryRaw: jest.fn(),
  journal: { findFirst: jest.fn() },
  organization: { findUniqueOrThrow: jest.fn() },
}
const db = tx as unknown as Prisma.TransactionClient
const scope = { organizationId: "org", currency: "XAF", paymentDate: new Date("2026-11-20") }
const route = {
  railId: "rail",
  providerAccountId: "provider",
  settlementAccountId: "settlement",
  ledgerAccountId: "bank",
}
const credit = {
  side: "CREDIT",
  mappingKey: "BANK",
  amountSource: "SOURCE_AMOUNT",
  multiplier: new Prisma.Decimal(1),
  condition: { paymentMethod: "BANK_TRANSFER" },
}
beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(evaluateModuleAccessInTx).mockResolvedValue({ allowed: true } as never)
  tx.organization.findUniqueOrThrow.mockResolvedValue({ currency: "XAF" })
  tx.journal.findFirst.mockResolvedValue({ id: "journal" })
  jest.mocked(getActivePostingRule).mockResolvedValue({ id: "rule", lines: [credit] } as never)
})
function config(routes: (typeof route)[]) {
  tx.$queryRaw.mockResolvedValueOnce([{ id: "bank" }]).mockResolvedValueOnce(routes)
}
it("returns all eight decisions, with distinct bank and cash evidence", async () => {
  config([route])
  const choices = await listSupplierPaymentEligibilityInTx(db, scope)
  expect(choices.map((c) => c.method).sort()).toEqual(Object.values(PaymentMethod).sort())
  expect(
    choices
      .filter((c) => c.eligible)
      .map((c) => c.proof)
      .sort(),
  ).toEqual(["BANK_STATEMENT", "CASH_VOUCHER"])
  expect(choices.filter((c) => !c.eligible)).toHaveLength(6)
})
it.each(unsupportedSupplierPaymentMethods)("denies %s before querying a bank route", async (method) => {
  await expect(requireSupplierPaymentRouteInTx(db, { ...scope, method })).rejects.toMatchObject({
    code: "UNSUPPORTED_METHOD",
  })
  expect(tx.$queryRaw).not.toHaveBeenCalled()
})
it("allows cash with recipient evidence independently of any bank provider", async () => {
  expect(await requireSupplierPaymentRouteInTx(db, { ...scope, method: "CASH" })).toBeNull()
  expect(getActivePostingRule).not.toHaveBeenCalled()
})
it.each([
  ["revoked", [], "BANK_SETTLEMENT_UNAVAILABLE"],
  ["duplicate", [route, { ...route, settlementAccountId: "another" }], "BANK_SETTLEMENT_AMBIGUOUS"],
] as const)("denies a %s bank settlement", async (_name, rows, code) => {
  config([...rows])
  await expect(
    requireSupplierPaymentRouteInTx(db, { ...scope, method: "BANK_TRANSFER" }, { retained: route }),
  ).rejects.toMatchObject({ code })
})
it("requires the original settlement identity even if its replacement uses the same GL", async () => {
  config([{ ...route, providerAccountId: "replacement" }])
  await expect(
    requireSupplierPaymentRouteInTx(db, { ...scope, method: "BANK_TRANSFER" }, { retained: route }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
})
it("fails closed when the evidence module is unavailable, including cash", async () => {
  jest.mocked(evaluateModuleAccessInTx).mockResolvedValue({ allowed: false } as never)
  await expect(requireSupplierPaymentRouteInTx(db, { ...scope, method: "CASH" })).rejects.toMatchObject({
    code: "EVIDENCE_MODULE_UNAVAILABLE",
  })
})
it("requires the payment currency and a full-value posting credit", async () => {
  await expect(
    requireSupplierPaymentRouteInTx(db, { ...scope, currency: "USD", method: "CASH" }),
  ).rejects.toMatchObject({ code: "CURRENCY_UNSUPPORTED" })
  jest
    .mocked(getActivePostingRule)
    .mockResolvedValue({ id: "rule", lines: [{ ...credit, multiplier: new Prisma.Decimal(".5") }] } as never)
  await expect(
    requireSupplierPaymentRouteInTx(db, { ...scope, method: "BANK_TRANSFER" }),
  ).rejects.toMatchObject({ code: "BANK_CREDIT_UNAVAILABLE" })
})
