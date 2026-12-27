const payablesPath = "/dashboard/purchases/payables"

export function purchaseReceiptHref(orderId: string, receiptId: string) {
  const query = new URLSearchParams({ tab: "receipts", receipt: receiptId })
  return `/dashboard/purchase-orders/${encodeURIComponent(orderId)}?${query}`
}

export function prepareReceiptInvoiceHref(supplierId: string, receiptId: string) {
  const query = new URLSearchParams({ supplier: supplierId, receipt: receiptId })
  return `${payablesPath}/prepare?${query}`
}

export function supplierInvoiceExceptionHref(invoiceId: string, mode: "request" | "review") {
  const query = new URLSearchParams({ invoice: invoiceId })
  return `${payablesPath}/exceptions/${mode}?${query}`
}

export function supplierInvoiceHistoryHref(invoiceId: string) {
  const query = new URLSearchParams({ lane: "invoice", invoiceId, selected: `supplier-invoice:${invoiceId}` })
  return `${payablesPath}/history?${query}`
}
