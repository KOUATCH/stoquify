import type { SiteShortageReview, SiteShortageReviewInput } from "./siteShortageReview"

export type SiteShortageFirmingInput = SiteShortageReviewInput & { supplierSearch?: string; sourceSearch?: string }
export type SiteShortageFirmCommand = SiteShortageReviewInput & {
  requestId: string
  expectedRevision: string
  previousDecisionId: string | null
  quantity: string
  expectedDate: string
} & (
  | { kind: "PURCHASE_ORDER"; supplierId: string; unitPrice: string; taxRate: string; expectedCurrency: string }
  | { kind: "TRANSFER"; fromLocationId: string }
)
export type SiteShortageDraft = {
  id: string
  kind: SiteShortageFirmCommand["kind"]
  documentId: string
  documentNumber: string
  documentStatus: string
  state: "PENDING" | "COMMITTED" | "CANCELLED" | "CHANGED"
  quantity: string
  actorId: string
  createdAt: string
}
export type SiteShortageFirmingView = {
  currency: string
  enabled: boolean
  review: SiteShortageReview
  previousDecisionId: string | null
  active: SiteShortageDraft | null
  history: SiteShortageDraft[]
  canPurchase: boolean
  canTransfer: boolean
  suppliers: { id: string; name: string }[]
  sources: { id: string; name: string; available: number }[]
}
export type SiteShortageFirmResult = { decision: SiteShortageDraft; replayed: boolean }

export type SiteShortageGroupLine = Pick<SiteShortageFirmCommand, "itemId" | "expectedRevision" | "previousDecisionId" | "quantity">
export type SiteShortageGroupCommand = Pick<SiteShortageFirmCommand, "organizationId" | "locationId" | "requestId" | "expectedDate"> & {
  planningCutoff: string
} & (
  | { kind: "PURCHASE_ORDER"; supplierId: string; expectedCurrency: string; lines: (SiteShortageGroupLine & { unitPrice: string; taxRate: string })[] }
  | { kind: "TRANSFER"; fromLocationId: string; lines: SiteShortageGroupLine[] }
)

export type SiteShortageGroupResult = {
  kind: SiteShortageGroupCommand["kind"]
  documentId: string
  documentNumber: string
  lines: { itemId: string; decisionId: string; nativeLineId: string }[]
  replayed: boolean
}
