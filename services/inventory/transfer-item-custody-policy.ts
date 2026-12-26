import { Prisma } from "@prisma/client"
import { BusinessRuleError } from "@/services/_shared/action-errors"

export type TransferItemPolicy = {
  id: string
  sku: string
  trackInventory?: boolean
  trackSerialNumbers: boolean
  trackBatches: boolean
  trackExpiry: boolean
}
type TransferScope = { id: string; organizationId: string; fromLocationId: string; toLocationId: string }

/** Identity evidence retained by the serial register, dispatch or unconsumed source lot. */
export async function readRetainedTransferItemIds(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  { id, organizationId, fromLocationId }: Omit<TransferScope, "toLocationId">,
  itemIds: readonly string[],
): Promise<Set<string>> {
  if (!itemIds.length) return new Set()
  const selected = Prisma.join(itemIds)
  const retained = await tx.$queryRaw<{ itemId: string }[]>(Prisma.sql`
    SELECT "itemId" FROM serial_numbers
    WHERE "organizationId" = ${organizationId} AND "itemId" IN (${selected})
      AND "locationId" = ${fromLocationId} AND status IN ('AVAILABLE', 'RESERVED', 'DAMAGED', 'EXPIRED')
    UNION
    SELECT "itemId" FROM inventory_transactions
    WHERE "organizationId" = ${organizationId} AND "itemId" IN (${selected}) AND "locationId" = ${fromLocationId}
      AND "referenceId" = ${id} AND "referenceType" = 'STOCK_TRANSFER' AND type = 'TRANSFER_OUT'
      AND (cardinality("serialNumbers") > 0 OR "batchNumber" IS NOT NULL OR "expiryDate" IS NOT NULL)
    UNION
    SELECT "itemId" FROM inventory_transactions
    WHERE "organizationId" = ${organizationId} AND "itemId" IN (${selected}) AND "locationId" = ${fromLocationId}
      AND ("batchNumber" IS NOT NULL OR "expiryDate" IS NOT NULL)
    GROUP BY "itemId", "batchNumber", "expiryDate" HAVING SUM(quantity) > 0
  `)
  return new Set(retained.map(row => row.itemId))
}

export async function lockTransferItemPoliciesInTx(
  tx: Prisma.TransactionClient,
  transfer: TransferScope,
  lines: ReadonlyArray<{ itemId: string }>,
) {
  const { organizationId, fromLocationId, toLocationId } = transfer
  const itemIds = [...new Set(lines.map(line => line.itemId))]
  const selected = Prisma.join(itemIds)
  const policies = await tx.$queryRaw<TransferItemPolicy[]>(Prisma.sql`
    SELECT "id", "sku", "trackInventory", "trackSerialNumbers", "trackBatches", "trackExpiry"
    FROM "items"
    WHERE "organizationId" = ${organizationId} AND "id" IN (${selected})
    ORDER BY "id" FOR SHARE
  `)
  if (policies.length !== itemIds.length) {
    throw new BusinessRuleError("One or more transfer items are unavailable in this organization.")
  }
  // Serialize both sites in a stable order. A receipt or sale changing these balances
  // must finish before we inspect the associated stock evidence.
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM inventory_levels WHERE "itemId" IN (${selected})
      AND "locationId" IN (${fromLocationId}, ${toLocationId}) ORDER BY "itemId", "locationId" FOR UPDATE
  `)
  const traced = await readRetainedTransferItemIds(tx, transfer, itemIds)
  return { policies, traced }
}

export function requireCustodyForUnallocatedLines(
  policies: TransferItemPolicy[],
  traced: Set<string>,
  unallocatedItemIds: ReadonlySet<string>,
) {
  const blocked = policies.filter(item => unallocatedItemIds.has(item.id) &&
    (item.trackSerialNumbers || item.trackBatches || item.trackExpiry || traced.has(item.id)))
  if (blocked.length) {
    throw new BusinessRuleError(
      `Stock transfer blocked for ${blocked.map(item => item.sku).join(", ")}. These items require serial, lot or expiry custody evidence. Contact the inventory supervisor.`,
    )
  }
}

/** The compatibility writer never admits a tracked allocation. */
export async function assertQuantityOnlyTransferInTx(
  tx: Prisma.TransactionClient,
  transfer: TransferScope,
  lines: ReadonlyArray<{ itemId: string }>,
) {
  const { policies, traced } = await lockTransferItemPoliciesInTx(tx, transfer, lines)
  requireCustodyForUnallocatedLines(policies, traced, new Set(lines.map(line => line.itemId)))
}
