export type SupplierPaymentReturnAllocation = { invoiceId: string; invoiceNumber: string; amount: string }
export type SupplierPaymentReturnReview = {
  id: string
  organizationId: string
  paymentId: string
  paymentNumber: string
  supplierName: string
  status: "FINANCE_REVIEW"
  amount: string
  currency: string
  statementLineId: string
  originalDebitLineId: string
  originalReceiptId: string
  originalJournalId: string
  originalPeriodId: string
  originalPeriodStatus: string
  originalPeriodName: string
  returnPeriodId: string | null
  returnPeriodName: string | null
  originalBankReference: string | null
  originalBankTransactionId: string | null
  originalDebitAt: string
  returnBankReference: string | null
  returnTransactionId: string
  returnedAt: string
  allocations: SupplierPaymentReturnAllocation[]
  actorId: string
  actorName: string
  recordedAt: string
}
export type SupplierPaymentReturnCandidate = {
  statementLineId: string; amount: string; currency: string; occurredAt: string; returnTransactionId: string; revision: string
}
export type SupplierPaymentReturnView = {
  enabled: boolean; paymentId: string; eligible: boolean; canPrepare: boolean; ambiguous: boolean
  original: Pick<SupplierPaymentReturnReview, "originalDebitLineId"|"originalBankReference"|"originalBankTransactionId"|"originalDebitAt"|"originalPeriodName"|"allocations"> | null
  candidates: SupplierPaymentReturnCandidate[]; review: SupplierPaymentReturnReview | null
}
export type SupplierPaymentReturnCommand = { paymentId: string; statementLineId: string; expectedRevision: string; idempotencyKey: string }
