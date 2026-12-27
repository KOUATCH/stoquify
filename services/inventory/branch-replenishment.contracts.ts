import { z } from "zod"
import type { SiteShortageReview } from "@/types/siteShortageReview"

export const BRANCH_REPLENISHMENT_PAGE_SIZE = 100
const id = z.string().trim().min(1).max(191)
const businessDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(value + "T00:00:00Z")
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
})

export const branchReplenishmentQuerySchema = z.object({
  locationId: id.optional(),
  after: id.optional(),
  itemIds: z.array(id).min(1).max(BRANCH_REPLENISHMENT_PAGE_SIZE).optional(),
  search: z.string().trim().max(120).default(""),
  cutoff: businessDate.optional(),
}).strict().superRefine(({ itemIds, after, search }, ctx) => {
  if (itemIds && (new Set(itemIds).size !== itemIds.length || after || search)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["itemIds"], message: "Choose unique products or use catalogue paging." })
  }
})

export type BranchReplenishmentQuery = z.input<typeof branchReplenishmentQuerySchema>
export type BranchReplenishmentLocation = { id: string; name: string }
export type BranchReplenishmentSupplier = {
  id: string; name: string; preferred: boolean
  unitCost: string | null; lastPurchaseDate: string | null
  leadTimeDays: number | null; minOrderQuantity: number | null
}
export type BranchReplenishmentDonor = BranchReplenishmentLocation & {
  quantityAvailable: number; floor: number; pending: number; headroom: number
}
export type BranchReplenishmentProposal = {
  kind: "PURCHASE_ORDER" | "TRANSFER"; sourceId: string; sourceName: string; date: string
  quantity: number; remaining: number; unitCost: string | null; estimatedSubtotal: string | null
}
export type BranchReplenishmentException =
  | "OVERDUE_INBOUND" | "AFTER_CUTOFF" | "UNCERTAIN_INBOUND" | "TRACKED_STOCK"
  | "SUPPLIER_AMBIGUOUS" | "SUPPLIER_TERMS" | "SUPPLIER_MINIMUM" | "NO_SOURCE" | "PENDING_DRAFT"
export type BranchReplenishmentRow = {
  id: string; sku: string; nameEn: string; nameFr: string | null; unit: string | null
  review: SiteShortageReview; overdue: number | null; supplyAfterCutoff: number | null
  supplier: BranchReplenishmentSupplier | null; donors: BranchReplenishmentDonor[]
  exceptions: BranchReplenishmentException[]; proposal: BranchReplenishmentProposal | null
}
export type BranchReplenishmentGroup = {
  key: string; kind: BranchReplenishmentProposal["kind"]; sourceId: string; sourceName: string; date: string
  lines: Array<{ itemId: string; sku: string; quantity: number; unit: string | null; remaining: number; revision: string }>
  estimatedSubtotal: string | null
}
export type BranchReplenishmentResult = {
  asOf: string; timeZone: string; businessDay: string; cutoff: string; currency: string
  locations: BranchReplenishmentLocation[]; locationsLimited: boolean; destination: BranchReplenishmentLocation | null
  rows: BranchReplenishmentRow[]; groups: BranchReplenishmentGroup[]; next: string | null
  counts: Record<SiteShortageReview["state"], number>
  draftConfirmation?: {
    organizationId: string; actorId: string; purchaseEnabled: boolean; transferEnabled: boolean
    heads: Record<string, { previousDecisionId: string | null; openDraft: boolean }>
  }
}
