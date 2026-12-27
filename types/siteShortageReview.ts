export type SiteShortageReviewInput = { organizationId: string; itemId: string; locationId: string }

export type SiteShortageReview = {
  asOf: string
  organizationId: string
  itemId: string
  locationId: string
  reviewedBy: string
  revision: string
  state: "SHORTFALL" | "AT_THRESHOLD" | "COVERED" | "MISSING_SITE_LEVEL" | "PURCHASING_UNAVAILABLE" | "UNCONFIRMED_THRESHOLD"
  policy: {
    source: "ITEM_DEFAULT" | "SITE_OVERRIDE" | "LEGACY_SITE" | "LEGACY_ZERO"
    threshold: number
    revision: number
  } | null
  configuredOrderQuantity: number | null
  available: number | null
  reserved: number | null
  transferInTransit: number
  purchaseDue: number | null
  projectedAvailable: number | null
  /** Planning-only detail, supplied by the branch cutoff review. */
  overdue?: number | null
  supplyAfterCutoff?: number | null
  /** Distance below the threshold. The ordering quantity is a separate planner decision. */
  shortfall: number | null
  held: number | null
  rejected: number | null
  transferUncertain: number
  unassignedPurchase: number | null
}
