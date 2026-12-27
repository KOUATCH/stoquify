import "server-only"
import { Prisma } from "@prisma/client"
import type { BranchReplenishmentException, BranchReplenishmentGroup, BranchReplenishmentProposal, BranchReplenishmentRow, BranchReplenishmentSupplier } from "./branch-replenishment.contracts"

function addDays(date: string, days: number) {
  const result = new Date(date + "T00:00:00Z")
  result.setUTCDate(result.getUTCDate() + days)
  return result.toISOString().slice(0, 10)
}

export function branchReplenishmentSupplyExceptions(
  review: Pick<BranchReplenishmentRow["review"], "transferUncertain" | "unassignedPurchase" | "held">,
  overdue?: number | null, supplyAfterCutoff?: number | null,
): BranchReplenishmentException[] {
  const exceptions: BranchReplenishmentException[] = []
  if ((overdue ?? 0) > 0) exceptions.push("OVERDUE_INBOUND")
  if ((supplyAfterCutoff ?? 0) > 0) exceptions.push("AFTER_CUTOFF")
  if (review.transferUncertain > 0 || (review.unassignedPurchase ?? 0) > 0 || (review.held ?? 0) > 0) exceptions.push("UNCERTAIN_INBOUND")
  return exceptions
}

export function buildBranchReplenishmentRow(
  source: Omit<BranchReplenishmentRow, "supplier" | "exceptions" | "proposal">,
  suppliers: BranchReplenishmentSupplier[],
  tracked: boolean,
  businessDay: string,
  cutoff: string,
): BranchReplenishmentRow {
  const { review, donors, overdue, supplyAfterCutoff, unit } = source
  const row: BranchReplenishmentRow = { ...source, supplier: null,
    exceptions: branchReplenishmentSupplyExceptions(review, overdue, supplyAfterCutoff), proposal: null }
  const [first, second] = suppliers
  const ambiguous = !!second && first.preferred === second.preferred
  const supplier = ambiguous ? undefined : first
  row.supplier = supplier ?? null

  if (tracked) row.exceptions.push("TRACKED_STOCK")
  if (review.state !== "SHORTFALL" || row.exceptions.length || review.shortfall === null) return row
  if (!unit) { row.exceptions.push("NO_SOURCE"); return row }

  const shortage = new Prisma.Decimal(review.shortfall)
  const donor = donors.find(option => option.headroom > 0)
  const transfer = (): BranchReplenishmentProposal | null => {
    if (!donor) return null
    const quantity = Prisma.Decimal.min(shortage, donor.headroom)
    return { kind: "TRANSFER", sourceId: donor.id, sourceName: donor.name, date: cutoff, quantity: quantity.toNumber(),
      remaining: shortage.minus(quantity).toNumber(), unitCost: null, estimatedSubtotal: null }
  }
  if (donor && shortage.lte(donor.headroom)) { row.proposal = transfer(); return row }

  if (ambiguous) row.exceptions.push("SUPPLIER_AMBIGUOUS")
  else if (supplier) {
    if (supplier.minOrderQuantity !== null && shortage.lt(supplier.minOrderQuantity)) row.exceptions.push("SUPPLIER_MINIMUM")
    else if (supplier.unitCost === null || !supplier.lastPurchaseDate || supplier.leadTimeDays === null ||
      supplier.leadTimeDays < 0 || supplier.leadTimeDays > 365 || new Prisma.Decimal(supplier.unitCost).lte(0)) row.exceptions.push("SUPPLIER_TERMS")
    else {
      const date = addDays(businessDay, supplier.leadTimeDays)
      if (date > cutoff) row.exceptions.push("SUPPLIER_TERMS")
      else row.proposal = { kind: "PURCHASE_ORDER", sourceId: supplier.id, sourceName: supplier.name, date,
        quantity: shortage.toNumber(), remaining: 0, unitCost: supplier.unitCost,
        estimatedSubtotal: shortage.times(supplier.unitCost).toFixed(2) }
    }
  }
  row.proposal ??= transfer()
  if (!row.proposal && !row.exceptions.length) row.exceptions.push("NO_SOURCE")
  return row
}

export function buildBranchReplenishmentGroups(rows: BranchReplenishmentRow[], destinationId: string, currency: string) {
  const groups = new Map<string, BranchReplenishmentGroup>()
  for (const row of rows) {
    const proposal = row.proposal
    if (!proposal) continue
    const { kind, sourceId, sourceName, date, estimatedSubtotal } = proposal
    const key = JSON.stringify([kind, sourceId, destinationId, currency, date])
    const group = groups.get(key) ?? { key, kind, sourceId, sourceName, date, lines: [],
      estimatedSubtotal: kind === "PURCHASE_ORDER" ? "0.00" : null }
    group.lines.push({ itemId: row.id, sku: row.sku, unit: row.unit, quantity: proposal.quantity, remaining: proposal.remaining,
      revision: row.review.revision })
    if (estimatedSubtotal !== null && group.estimatedSubtotal !== null) {
      group.estimatedSubtotal = new Prisma.Decimal(group.estimatedSubtotal).plus(estimatedSubtotal).toFixed(2)
    }
    groups.set(key, group)
  }
  return [...groups.values()]
}
