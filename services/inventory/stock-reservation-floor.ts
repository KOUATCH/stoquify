import type { InventoryLevel } from "@prisma/client"
import { InventoryReconciliationDriftError } from "./inventory-errors"

// Reservations already include device grants. Never subtract them from
// quantityAvailable a second time or repair a mismatch through a receipt.
export function assertStockReservationFloor(
  level: Pick<InventoryLevel, "quantityReserved" | "quantityAvailable" | "quantityOnHand">,
) {
  const { quantityReserved: protectedUnits, quantityOnHand, quantityAvailable } = level
  if (protectedUnits.isZero()) return
  if (protectedUnits.lt(0) || quantityAvailable.lt(0) || !quantityOnHand.eq(protectedUnits.plus(quantityAvailable))) {
    throw new InventoryReconciliationDriftError("Reconcile the protected stock balance before posting this movement.")
  }
}
