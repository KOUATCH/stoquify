import "server-only"

import type { Prisma } from "@prisma/client"
import { NotFoundError } from "@/services/_shared/action-errors"

export class PurchaseReceivingDestinationUnavailableError extends NotFoundError {
  constructor() { super("The receiving location is unavailable in this organization.") }
}

export function purchaseReceivingDestinationWhere(organizationId: string, plannedLocationId: string): Prisma.LocationWhereInput {
  return {
    organizationId,
    isActive: true,
    deletedAt: null,
    OR: [
      { id: plannedLocationId },
      { type: { in: ["WAREHOUSE", "STORE", "DISTRIBUTION_CENTER", "MANUFACTURING"] } },
    ],
  }
}

export async function requirePurchaseReceivingDestination(
  tx: Prisma.TransactionClient,
  organizationId: string,
  plannedLocationId: string,
  selectedLocationId: string,
  lock: boolean,
) {
  if (lock) {
    await tx.$queryRaw`SELECT id FROM locations WHERE id = ${selectedLocationId} AND "organizationId" = ${organizationId} FOR SHARE`
  }
  const location = await tx.location.findFirst({
    where: { ...purchaseReceivingDestinationWhere(organizationId, plannedLocationId), id: selectedLocationId },
    select: { id: true, name: true, updatedAt: true },
  })
  if (!location) throw new PurchaseReceivingDestinationUnavailableError()
  return location
}
