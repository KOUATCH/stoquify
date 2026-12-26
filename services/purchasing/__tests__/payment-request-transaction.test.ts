jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))

import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import {
  ApplicationError,
  BusinessRuleError,
  RetryableConcurrencyError,
  toSafeActionError,
} from "@/services/_shared/action-errors"
import { supplierPaymentControlCodes } from "@/lib/error-handling/supplier-payment-codes"
import { paymentRequestTransaction } from "../payment-request-transaction"

const databaseError = (code: string, sqlState?: string) =>
  new Prisma.PrismaClientKnownRequestError("fixture transaction", {
    code,
    clientVersion: "test",
    meta: { code: sqlState },
  })

afterEach(() => jest.resetAllMocks())

it.each([
  ["P2034", undefined],
  ["P2010", "40001"],
  ["P2010", "40P01"],
])("preserves the command retry after %s / %s exhausts the transaction attempts", async (code, state) => {
  jest.mocked(db.$transaction).mockRejectedValue(databaseError(code!, state))
  await expect(paymentRequestTransaction(async () => true)).rejects.toMatchObject({
    code: "CONCURRENCY_CONFLICT",
    status: 409,
  })
  expect(db.$transaction).toHaveBeenCalledTimes(3)
})

it("distinguishes a genuine unique constraint collision from a serialization conflict", async () => {
  jest.mocked(db.$transaction).mockRejectedValue(databaseError("P2002"))
  await expect(paymentRequestTransaction(async () => true)).rejects.toMatchObject({
    code: "DUPLICATE_KEY_CONFLICT",
    status: 409,
  })
})

it("propagates unexpected SQL errors without retrying the command", async () => {
  const original = databaseError("P2010", "42P01")
  jest.mocked(db.$transaction).mockRejectedValue(original)
  await expect(paymentRequestTransaction(async () => true)).rejects.toBe(original)
  expect(db.$transaction).toHaveBeenCalledTimes(1)
})

it.each(supplierPaymentControlCodes)("retains the Treasury denial %s at the safe-action boundary", (code) => {
  expect(
    toSafeActionError(new BusinessRuleError("The reviewed payment evidence is unavailable.", code)),
  ).toMatchObject({ code, status: 422, retryable: false })
})

it("marks a serialization conflict as safely retryable for the original command", () => {
  expect(toSafeActionError(new RetryableConcurrencyError("Retry the same confirmation."))).toMatchObject({
    code: "CONCURRENCY_CONFLICT",
    status: 409,
    retryable: true,
  })
})

it("keeps unrelated application conflicts under their established retry policy", () => {
  expect(
    toSafeActionError(new ApplicationError("CONCURRENCY_CONFLICT", "Review the existing decision.", 409)),
  ).toMatchObject({ code: "CONCURRENCY_CONFLICT", retryable: false })
})
