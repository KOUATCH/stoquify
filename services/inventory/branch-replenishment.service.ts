import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { branchReplenishmentPurchaseConfirmationEnabled, branchReplenishmentReviewEnabled, branchReplenishmentTransferConfirmationEnabled } from "./branch-replenishment-feature"
import { BRANCH_REPLENISHMENT_PAGE_SIZE, branchReplenishmentQuerySchema, type BranchReplenishmentQuery, type BranchReplenishmentResult } from "./branch-replenishment.contracts"
import { buildBranchReplenishmentGroups, buildBranchReplenishmentRow } from "./branch-replenishment-preview"
import { readBranchDonorOptions, readBranchDraftHeads, readBranchSupplierOptions, replenishmentProductsSql } from "./branch-replenishment-sources"
import { readSiteSupplyScopeInTx, siteProjection, siteSupplySnapshotSql, type SiteSupplyScope, type SiteSupplySnapshot } from "./site-projected-supply.service"
import { buildSiteShortageReview } from "./site-shortage-review.service"
import { readableStockLocation } from "./site-shortage-scope"

const maxLocations = 100
type Counts = BranchReplenishmentResult["counts"]

function emptyCounts(): Counts {
  return { SHORTFALL: 0, AT_THRESHOLD: 0, COVERED: 0, MISSING_SITE_LEVEL: 0, PURCHASING_UNAVAILABLE: 0, UNCONFIRMED_THRESHOLD: 0 }
}

function defaultCutoff(businessDay: string) {
  const date = new Date(businessDay + "T00:00:00Z")
  date.setUTCDate(date.getUTCDate() + 14)
  return date.toISOString().slice(0, 10)
}

export async function readBranchReplenishment(input: BranchReplenishmentQuery, scope: SiteSupplyScope): Promise<BranchReplenishmentResult> {
  const selection = branchReplenishmentQuerySchema.parse(input)
  if (!branchReplenishmentReviewEnabled()) throw new BusinessRuleError("Branch replenishment review is paused.")
  return db.$transaction(async tx => {
    const { organizationId } = scope
    const asOf = new Date()
    const access = await readSiteSupplyScopeInTx(tx, scope, asOf)
    if (!access.canPlan || !hasRbacPermission(access.permissions, "inventory.items.read")) {
      throw new ForbiddenError("Current replenishment planning access is required.")
    }
    const { sites, purchaseVisible, timeZone, currency } = access
    const businessDay = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(asOf)
    const cutoff = selection.cutoff ?? defaultCutoff(businessDay)
    if (cutoff < businessDay) throw new BusinessRuleError("Choose a planning cutoff on or after the current business date.")

    const locationWhere = readableStockLocation(organizationId, sites)
    const visibleLocations = await tx.location.findMany({
      where: locationWhere, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: maxLocations + 1,
    })
    const locations = visibleLocations.slice(0, maxLocations)
    const locationsLimited = visibleLocations.length > locations.length
    let destination = selection.locationId ? locations.find(row => row.id === selection.locationId) : visibleLocations.length === 1 ? locations[0] : undefined
    if (!destination && selection.locationId) {
      destination = await tx.location.findFirst({
        where: { ...locationWhere, id: selection.locationId }, select: { id: true, name: true },
      }) ?? undefined
      if (!destination) throw new NotFoundError("This inventory site is unavailable.")
      locations.push(destination)
    }
    const result: BranchReplenishmentResult = {
      asOf: asOf.toISOString(), businessDay, timeZone, currency, cutoff, locations, locationsLimited, destination: destination ?? null,
      rows: [], groups: [], counts: emptyCounts(), next: null,
    }
    if (!destination) return result
    const canBuy = purchaseVisible && hasRbacPermission(access.permissions, "purchases.orders.create")
    const canTransfer = purchaseVisible && hasRbacPermission(access.permissions, "inventory.stock.transfer")
    if (canBuy || canTransfer) {
      result.draftConfirmation = { organizationId, actorId: scope.actorId, purchaseEnabled: false, transferEnabled: false, heads: {} }
    }

    const products = await tx.item.findMany({
      where: {
        organizationId, isActive: true, isDiscontinued: false, trackInventory: true, deletedAt: null,
        ...(selection.itemIds ? { id: { in: selection.itemIds } } : selection.after ? { id: { gt: selection.after } } : {}),
        ...(selection.search ? { OR: (["sku", "nameEn", "nameFr"] as const).map(field => ({
          [field]: { contains: selection.search, mode: "insensitive" as const },
        })) } : {}),
      },
      select: { id: true, sku: true, nameEn: true, nameFr: true, unit: { select: { symbol: true, isActive: true, organizationId: true } },
        reorderLevel: true, reorderQuantity: true, trackSerialNumbers: true, trackBatches: true, trackExpiry: true },
      orderBy: { id: "asc" }, take: selection.itemIds ? BRANCH_REPLENISHMENT_PAGE_SIZE : BRANCH_REPLENISHMENT_PAGE_SIZE + 1,
    })
    if (selection.itemIds && products.length !== selection.itemIds.length) throw new NotFoundError("One or more selected products are unavailable.")
    const page = products.slice(0, BRANCH_REPLENISHMENT_PAGE_SIZE)
    const productIds = page.map(item => item.id)
    if (!productIds.length) return result

    const locationId = destination.id
    const levels = await tx.inventoryLevel.findMany({
      where: { itemId: { in: productIds }, locationId },
      select: { itemId: true, id: true, version: true, reorderPoint: true, reorderPointMode: true, reorderPointRevision: true },
    })
    const levelById = new Map(levels.map(level => [level.itemId, level]))
    const supply = await tx.$queryRaw<(SiteSupplySnapshot & { itemId: string })[]>`
      WITH products(id) AS (${replenishmentProductsSql(productIds)})
      SELECT products.id AS "itemId", snapshot.*
      FROM products CROSS JOIN LATERAL (${siteSupplySnapshotSql({
        organizationId, itemId: Prisma.sql`products.id`, locationId, managerId: sites.managerId,
        purchaseVisible, businessDay, asOf, review: true, cutoff,
      })}) snapshot
    `
    const supplyById = new Map(supply.map(snapshot => [snapshot.itemId, snapshot]))
    const potential = page.map(item => {
      const snapshot = supplyById.get(item.id)
      if (!snapshot?.evidenceRevision) throw new Error("Missing branch supply review evidence.")
      const summary = siteProjection(snapshot, purchaseVisible, sites.managerId === null)
      const review = buildSiteShortageReview({
        itemId: item.id, locationId, asOf: result.asOf, purchaseVisible, summary,
      }, snapshot.evidenceRevision, scope, item, levelById.get(item.id) ?? null)
      const unit = item.unit?.isActive && item.unit.organizationId === organizationId ? item.unit.symbol || null : null
      return { item, unit, review, overdue: summary.overdue, supplyAfterCutoff: purchaseVisible ? snapshot.supplyAfterCutoff?.toNumber() ?? null : null }
    })
    const need = potential.filter(({ review, item, unit }) => review.state === "SHORTFALL" && unit &&
      !item.trackBatches && !item.trackExpiry && !item.trackSerialNumbers).map(({ item }) => item.id)
    const suppliers = need.length && purchaseVisible && hasRbacPermission(access.permissions, "purchases.suppliers.read")
      ? await readBranchSupplierOptions(tx, organizationId, need) : new Map()
    const donors = need.length && hasRbacPermission(access.permissions, "inventory.stock.transfer")
      ? await readBranchDonorOptions(tx, organizationId, locationId, sites, need) : new Map()
    result.rows = potential.map(({ item, unit, review, overdue, supplyAfterCutoff }) => {
      result.counts[review.state]++
      return buildBranchReplenishmentRow({
        id: item.id, sku: item.sku, nameEn: item.nameEn, nameFr: item.nameFr, unit,
        review, overdue, supplyAfterCutoff, donors: donors.get(item.id) ?? [],
      }, suppliers.get(item.id) ?? [], item.trackSerialNumbers || item.trackBatches || item.trackExpiry, businessDay, cutoff)
    })
    result.next = products.length > page.length ? page[page.length - 1].id : null
    const confirmation = result.draftConfirmation
    const purchaseEnabled = canBuy && branchReplenishmentPurchaseConfirmationEnabled(organizationId, locationId)
    const transferEnabled = canTransfer && branchReplenishmentTransferConfirmationEnabled(organizationId, locationId)
    const proposedIds = result.rows.filter(row => row.proposal &&
      (row.proposal.kind === "PURCHASE_ORDER" ? purchaseEnabled : transferEnabled)).map(row => row.id)
    if (confirmation && proposedIds.length) {
      const heads = await readBranchDraftHeads(tx, organizationId, locationId, proposedIds)
      if (heads) {
        confirmation.purchaseEnabled = purchaseEnabled
        confirmation.transferEnabled = transferEnabled
        confirmation.heads = heads
        result.rows = result.rows.map(row => heads[row.id]?.openDraft
          ? { ...row, proposal: null, exceptions: [...row.exceptions, "PENDING_DRAFT"] }
          : row)
      }
    }
    result.groups = buildBranchReplenishmentGroups(result.rows, locationId, currency)
    return result
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15000 })
}
