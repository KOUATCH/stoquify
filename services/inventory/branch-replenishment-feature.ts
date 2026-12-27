import "server-only"
import { siteShortagePolicyEnabled, siteSupplyProjectionEnabled } from "./site-shortage-feature"

export function branchReplenishmentReviewEnabled() {
  return process.env.BRANCH_REPLENISHMENT_REVIEW_ENABLED === "true" &&
    siteShortagePolicyEnabled() && siteSupplyProjectionEnabled()
}

function branchReplenishmentGroupScopeEnabled(organizationId: string, locationId: string) {
  return branchReplenishmentReviewEnabled() && process.env.SITE_SHORTAGE_FIRMING_ENABLED === "true" &&
    process.env.BRANCH_REPLENISHMENT_GROUP_WRITES_ENABLED === "true" &&
    process.env.BRANCH_REPLENISHMENT_PILOT_ORGANIZATION_ID === organizationId &&
    process.env.BRANCH_REPLENISHMENT_PILOT_LOCATION_ID === locationId
}

export function branchReplenishmentPurchaseConfirmationEnabled(organizationId: string, locationId: string) {
  return branchReplenishmentGroupScopeEnabled(organizationId, locationId) &&
    process.env.PURCHASE_ORDER_AUTHORING_WRITES_ENABLED === "true"
}

export function branchReplenishmentTransferConfirmationEnabled(organizationId: string, locationId: string) {
  return branchReplenishmentGroupScopeEnabled(organizationId, locationId) &&
    process.env.BRANCH_REPLENISHMENT_GROUP_TRANSFERS_ENABLED === "true"
}
