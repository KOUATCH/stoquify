import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { SiteProjectedSupply } from "@/types/siteProjectedSupply"
import type { SiteShortageReview, SiteShortageReviewInput } from "@/types/siteShortageReview"
import { classifySiteShortage } from "./site-shortage"
import { readSiteSupplyForReviewInTx, type SiteSupplyScope } from "./site-projected-supply.service"

/** The future firming command must recompute this review in the same transaction as the draft and decision link. */
export async function reviewSiteShortageInTx(tx: Prisma.TransactionClient, input: SiteShortageReviewInput, scope: SiteSupplyScope, options?: { cutoff: string }): Promise<SiteShortageReview> {
  const { projection, evidenceRevision, supplyAfterCutoff } = options
    ? await readSiteSupplyForReviewInTx(tx, input, scope, options.cutoff)
    : await readSiteSupplyForReviewInTx(tx, input, scope)
  const { organizationId } = scope
  const { itemId, locationId } = projection
  const item = await tx.item.findFirstOrThrow({
    where: { id: itemId, organizationId },
    select: { reorderLevel: true, reorderQuantity: true, trackSerialNumbers: true },
  })
  const level = await tx.inventoryLevel.findUnique({
    where: { itemId_locationId: { itemId, locationId } },
    select: { id: true, version: true, reorderPoint: true, reorderPointMode: true, reorderPointRevision: true },
  })
  const review = buildSiteShortageReview(projection, evidenceRevision, scope, item, level)
  return options ? { ...review, overdue: projection.summary.overdue, supplyAfterCutoff } : review
}

export function buildSiteShortageReview(
  projection: Pick<SiteProjectedSupply, "itemId" | "locationId" | "asOf" | "purchaseVisible" | "summary">,
  evidenceRevision: string,
  scope: Pick<SiteSupplyScope, "organizationId" | "actorId">,
  item: { reorderLevel: Prisma.Decimal; reorderQuantity: Prisma.Decimal | null; trackSerialNumbers: boolean },
  level: { id: string; version: number; reorderPoint: Prisma.Decimal; reorderPointMode: "INHERIT" | "OVERRIDE" | null; reorderPointRevision: number } | null,
): SiteShortageReview {
  const { organizationId } = scope
  const { itemId, locationId, summary } = projection
  const classification = level && summary.available !== null
    ? classifySiteShortage(summary.available, item.reorderLevel.toNumber(), level.reorderPoint.toNumber(), level.reorderPointMode)
    : null
  const policy = classification && level
    ? { source: classification.source, threshold: classification.threshold, revision: level.reorderPointRevision } : null
  const configuredOrderQuantity = item.reorderQuantity && item.reorderQuantity.gt(0) ? item.reorderQuantity.toNumber() : null
  let state: SiteShortageReview["state"]
  let shortfall: number | null = null
  if (!policy) state = "MISSING_SITE_LEVEL"
  else if (!projection.purchaseVisible || summary.projectedAvailable === null) state = "PURCHASING_UNAVAILABLE"
  else if (policy.source === "LEGACY_ZERO") state = "UNCONFIRMED_THRESHOLD"
  else {
    const gap = new Prisma.Decimal(policy.threshold).minus(summary.projectedAvailable)
    shortfall = Prisma.Decimal.max(0, gap).toNumber()
    state = gap.gt(0) ? "SHORTFALL" : gap.isZero() ? "AT_THRESHOLD" : "COVERED"
  }
  const revision = hashBusinessPayload({
    version: 1, organizationId, itemId, locationId, stockLevelId: level?.id ?? null, stockVersion: level?.version ?? null,
    policy, configuredOrderQuantity, serialTracked: item.trackSerialNumbers,
    available: summary.available, reserved: summary.reserved, transferInTransit: summary.transferInTransit,
    purchaseDue: summary.purchaseDue, held: summary.held, rejected: summary.rejected, transferUncertain: summary.transferUncertain, evidenceRevision,
  })
  return {
    organizationId, itemId, locationId, asOf: projection.asOf, reviewedBy: scope.actorId, revision, state, policy,
    configuredOrderQuantity, shortfall, available: summary.available, reserved: summary.reserved,
    projectedAvailable: summary.projectedAvailable, transferInTransit: summary.transferInTransit, purchaseDue: summary.purchaseDue,
    held: summary.held, rejected: summary.rejected, transferUncertain: summary.transferUncertain, unassignedPurchase: summary.unassignedPurchase,
  }
}

export async function reviewSiteShortage(input: SiteShortageReviewInput, scope: SiteSupplyScope) {
  return db.$transaction(tx => reviewSiteShortageInTx(tx, input, scope),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}
