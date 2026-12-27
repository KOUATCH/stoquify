import type { PaymentMethod } from "@prisma/client"

export function postedPaymentFollowUp(method: PaymentMethod) {
  if (method === "CASH") {
    return { exceptionType: "MANUAL_REVIEW_REQUIRED", reconciliationStatus: "AWAITING_CASH_VOUCHER" } as const
  }
  return {
    exceptionType: "MISSING_STATEMENT_LINE",
    reconciliationStatus: "AWAITING_STATEMENT_MATCH",
  } as const
}
