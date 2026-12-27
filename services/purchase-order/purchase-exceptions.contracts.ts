export type PurchaseExceptionKind =
  | "lateDelivery"
  | "awaitingAcknowledgment"
  | "heldReceipt"
  | "invoiceMismatch"
  | "receiptToInvoice"

export type PurchaseExceptionRow = {
  kind: PurchaseExceptionKind
  id: string
  reference: string
  supplierName: string
  supplierId?: string
  since: string | null
  ownerName: string | null
  orderId?: string
  invoiceId?: string
  reviewRequested?: true
  canReview?: true
  canRequestReview?: true
  receiptId?: string
  amount?: { value: string; currency: string }
  quantity?: string
  itemName?: { en: string; fr: string | null }
}

export type PurchaseExceptionQueue = {
  kind: PurchaseExceptionKind
  rows: PurchaseExceptionRow[]
  hasMore: boolean
  unverifiedCount?: number
}

export type PurchaseExceptionsSnapshot = {
  asOf: string
  queues: PurchaseExceptionQueue[]
}
