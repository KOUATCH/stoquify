export type InvoiceMatchComparison = {
  kind: "PRICE" | "DISCOUNT" | "FREIGHT" | "TAX"
  expected: string
  invoiced: string
  difference: string
}
