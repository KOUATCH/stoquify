export type PublishedQuote = {
  quoteId: string
  version: number
  merchantName: string
  branchName: string
  customerName: string
  currency: string
  timezone: string
  issuedAt: string
  expiresAt: string
  subtotal: string
  tax: string
  total: string
  lines: {
    sku: string
    nameEn: string
    nameFr: string | null
    unitSymbol: string | null
    quantity: string
    unitPrice: string
    net: string
    tax: string
    total: string
    taxRate: string
    taxInclusive: boolean
  }[]
}
export type QuoteDecision = "ACCEPT" | "DECLINE" | "REQUEST_CHANGE"
