export type QuoteTarget = { locationId: string; quoteId: string; version: number }
export type QuoteLine = { itemId: string; quantity: string; unitPrice: string; tax: string }
export type QuoteDraft = {
  locationId: string
  quoteId: string
  expectedVersion: number
  customerId: string
  currency: string
  commandId: string
  reason?: string
  lines: QuoteLine[]
}
export type QuoteAmounts = { subtotal: string; tax: string; total: string }
export type QuotePreview = QuoteAmounts & { pricingHash: string; lines: (QuoteLine & { net: string })[] }
export type QuoteReview = QuoteAmounts & {
  pricingHash: string
  reason: string
  currency: string
  validUntil: string
  lines: (QuoteLine & { net: string; costPrice: string; marginPercent: string; standardPrice: string; floorPrice: string })[]
}
export type QuoteLossReason = "PRICE" | "TIMING" | "COMPETITOR" | "NO_RESPONSE" | "OTHER"
export type QuoteStage = "PENDING" | "APPROVED" | "EXPIRED" | "REVOKED" | "ACCEPTED" | "CONVERTED" | "DECLINED" | "CHANGES_REQUESTED" | "LOST" | "REPRICE"
export type QuoteRevision = QuoteAmounts & {
  version: number
  createdAt: string
  reason: string
  lines: (QuoteLine & { net: string })[]
}
export type WorkbenchQuote = QuoteTarget & {
  customerId: string
  customerName: string
  currency: string
  authorName: string
  stage: QuoteStage
  expiresAt: string | null
  lossReason: QuoteLossReason | null
  expiringSoon: boolean
  publication?: "ISSUER" | "VERIFIER"
  publicationIssued?: boolean
  canConvert?: boolean
  convertedOrder?: { id: string; orderNumber: string }
  canReview: boolean
  canRevise: boolean
  canLose: boolean
  revisions: QuoteRevision[] // newest first
}
export type QuoteWorkbench = {
  operations?: import("./trade-quote-operations").QuoteOperations
  locationId: string
  locations: { id: string; name: string }[]
  currency: string
  timezone: string
  canCreate: boolean
  customers: { id: string; name: string }[]
  items: { id: string; nameEn: string; nameFr: string | null; sku: string; unitPrice: string }[]
  quotes: WorkbenchQuote[]
}
