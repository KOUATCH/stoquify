/** Pausing new tracked shipments must leave proven in-flight receipts available. */
export function trackedTransferDispatchEnabled() {
  return process.env.STOCK_TRANSFER_TRACKED_DISPATCH_ENABLED === "true"
}

export function transferShortagesEnabled() {
  return process.env.TRACKED_TRANSFER_SHORTAGES_ENABLED === "true"
}

export function transferDamageIntakeEnabled() {
  return process.env.TRACKED_TRANSFER_DAMAGE_ENABLED === "true"
}
