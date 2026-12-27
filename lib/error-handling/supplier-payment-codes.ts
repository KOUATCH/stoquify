export const supplierPaymentControlCodes = [
  "UNSUPPORTED_METHOD",
  "CURRENCY_UNSUPPORTED",
  "EVIDENCE_MODULE_UNAVAILABLE",
  "BANK_POSTING_RULE_UNAVAILABLE",
  "BANK_CREDIT_UNAVAILABLE",
  "BANK_SETTLEMENT_UNAVAILABLE",
  "BANK_SETTLEMENT_AMBIGUOUS",
  "BANK_ROUTE_APPROVAL_REQUIRED",
  "EXECUTION_EVIDENCE_REQUIRED",
  "PERIOD_UNAVAILABLE",
] as const

export type SupplierPaymentControlCode = (typeof supplierPaymentControlCodes)[number]

const knownCodes = new Set<string>(supplierPaymentControlCodes)
export function isSupplierPaymentControlCode(code: string | undefined): code is SupplierPaymentControlCode {
  return code !== undefined && knownCodes.has(code)
}
