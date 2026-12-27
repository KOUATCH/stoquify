import "server-only"

export function siteShortagePolicyEnabled(): boolean {
  return process.env.SITE_SHORTAGE_POLICY_ENABLED === "true"
}

export function siteSupplyProjectionEnabled(): boolean {
  return process.env.SITE_SUPPLY_PROJECTION_ENABLED === "true"
}
