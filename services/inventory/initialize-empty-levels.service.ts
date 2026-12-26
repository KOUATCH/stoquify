import type { Prisma } from "@prisma/client"
import { ConflictError, NotFoundError } from "@/services/_shared/action-errors"

/** Establish explicitly empty item/site pairs before their first movement.
 * Existing balances are never reset. A lost projection requires reconciliation. */
export async function initializeEmptyInventorySites(
  tx: Prisma.TransactionClient, organizationId: string, itemId: string, locationIds: string[],
) {
  const ids = [...new Set(locationIds)]
  if (!ids.length) return
  const item = await tx.item.findFirst({
    where: { id: itemId, organizationId, isActive: true, isDiscontinued: false, deletedAt: null, trackInventory: true },
    select: { inventoryLevels: { where: { locationId: { in: ids } }, select: { locationId: true } } },
  })
  if (!item) throw new NotFoundError("Tracked inventory item not found or inactive.")
  const sites = await tx.location.count({ where: { organizationId, id: { in: ids }, isActive: true, deletedAt: null } })
  if (sites !== ids.length) throw new NotFoundError("Inventory site not found or inactive.")

  const existing = new Set(item.inventoryLevels.map(level => level.locationId))
  const missing = ids.filter(id => !existing.has(id))
  if (!missing.length) return
  const movement = await tx.inventoryTransaction.findFirst({
    where: { itemId, locationId: { in: missing } }, select: { id: true },
  })
  if (movement) throw new ConflictError("Reconcile the missing stock balance against its recorded movements.")
  await tx.inventoryLevel.createMany({
    data: missing.map(locationId => ({ itemId, locationId })),
    skipDuplicates: true,
  })
}
