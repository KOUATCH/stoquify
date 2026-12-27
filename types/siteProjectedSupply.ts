export type SiteProjectedSupplyInput = {
  organizationId: string
  itemId: string
  locationId: string
  page?: number
  pageSize?: number
}

export type SiteSupplyReason =
  | "PURCHASE_DUE" | "PURCHASE_OVERDUE" | "DESTINATION_UNCERTAIN" | "PURCHASE_CANCELLED"
  | "ACCEPTED" | "HELD" | "REJECTED" | "RECEIPT_CANCELLED" | "RECEIPT_UNVERIFIED"
  | "TRANSFER_IN_TRANSIT" | "TRANSFER_SHORTAGE" | "TRANSFER_EXPIRED" | "TRANSFER_CURRENCY_CHANGED"
  | "TRANSFER_UNVERIFIED" | "UNEXPLAINED_TRANSIT"

export type SiteSupplyRow = {
  id: string
  kind: "PURCHASE_ORDER" | "GOODS_RECEIPT" | "TRANSFER" | "SITE_BALANCE"
  documentId: string | null
  reference: string | null
  /** Locale-relative. No link if the parent document is outside the viewer's site scope. */
  href: string | null
  status: string
  reason: SiteSupplyReason
  quantity: number
  contributes: boolean
  dueDate: string | null
  occurredAt: string
}

export type SiteProjectedSupply = {
  asOf: string
  itemId: string
  locationId: string
  purchaseVisible: boolean
  summary: {
    available: number | null
    reserved: number | null
    /** Credible inbound supply after known receipt blocks and shortages. */
    transferInTransit: number
    transferUncertain: number
    purchaseDue: number | null
    accepted: number | null
    held: number | null
    rejected: number | null
    overdue: number | null
    /** Organization-wide unassigned PO remainder. Only visible to tenant-wide purchasing readers. */
    unassignedPurchase: number | null
    /** Visible transfer exceptions plus unassigned PO supply where the full exception scope is visible. */
    uncertain: number | null
    projectedAvailable: number | null
  }
  rows: SiteSupplyRow[]
  page: number
  pageSize: number
  totalRows: number
}
