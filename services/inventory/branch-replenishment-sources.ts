import "server-only"
import { Prisma } from "@prisma/client"
import type { BranchReplenishmentDonor, BranchReplenishmentSupplier } from "./branch-replenishment.contracts"
import { shortageSitesSql } from "./site-shortage-query"
import type { StockSiteAccess } from "./site-shortage-scope"

export function replenishmentProductsSql(ids: string[]) {
  return Prisma.sql`VALUES ${Prisma.join(ids.map(id => Prisma.sql`(${id}::text)`))}`
}

export async function readBranchSupplierOptions(
  tx: Prisma.TransactionClient, organizationId: string, productIds: string[],
) {
  const rows = await tx.$queryRaw<Array<{
    itemId: string; id: string; name: string; preferred: boolean
    unitCost: Prisma.Decimal | null; lastPurchaseDate: Date | null; leadTimeDays: number | null
    minOrderQuantity: Prisma.Decimal | null
  }>>`
    WITH products(id) AS (${replenishmentProductsSql(productIds)})
    SELECT products.id AS "itemId", choice.*
    FROM products CROSS JOIN LATERAL (
      SELECT s.id, s.name, rel."isPreferred" AS preferred, rel."unitCost", rel."lastPurchaseDate",
        rel."leadTimeDays", rel."minOrderQuantity"
      FROM item_suppliers rel JOIN suppliers s ON s.id = rel."supplierId"
      WHERE rel."itemId" = products.id AND s."organizationId" = ${organizationId}
        AND s."isActive" AND s."deletedAt" IS NULL
      ORDER BY rel."isPreferred" DESC, s.id LIMIT 2
    ) choice
    ORDER BY products.id, choice.preferred DESC, choice.id
  `
  const result = new Map<string, BranchReplenishmentSupplier[]>()
  for (const { itemId, unitCost, lastPurchaseDate, minOrderQuantity, ...supplier } of rows) {
    const option = { ...supplier, unitCost: unitCost?.toFixed(2) ?? null,
      lastPurchaseDate: lastPurchaseDate?.toISOString() ?? null, minOrderQuantity: minOrderQuantity?.toNumber() ?? null }
    result.set(itemId, [...(result.get(itemId) ?? []), option])
  }
  return result
}

export async function readBranchDonorOptions(
  tx: Prisma.TransactionClient, organizationId: string, destinationId: string, sites: StockSiteAccess, productIds: string[],
) {
  const rows = await tx.$queryRaw<Array<{
    itemId: string; id: string; name: string
    quantityAvailable: Prisma.Decimal; floor: Prisma.Decimal; pending: Prisma.Decimal; headroom: Prisma.Decimal
  }>>`
    WITH products(id) AS (${replenishmentProductsSql(productIds)}), authorized_sites AS (${shortageSitesSql(organizationId, sites)})
    SELECT products.id AS "itemId", donor.*
    FROM products CROSS JOIN LATERAL (
      SELECT l.id, l.name, level."quantityAvailable", policy.floor, planning.pending,
        greatest(level."quantityAvailable" - policy.floor - planning.pending, 0) AS headroom
      FROM inventory_levels level JOIN authorized_sites l ON l.id = level."locationId"
      JOIN items i ON i.id = level."itemId" AND i."organizationId" = ${organizationId}
      CROSS JOIN LATERAL (
        SELECT CASE WHEN level."reorderPointMode" = 'INHERIT' THEN i."reorderLevel" ELSE level."reorderPoint" END AS floor
      ) policy
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(line."requestedQuantity"), 0) AS pending
        FROM stock_transfer_lines line JOIN stock_transfers transfer ON transfer.id = line."transferId"
        WHERE transfer."organizationId" = ${organizationId} AND transfer."fromLocationId" = l.id
          AND transfer."deletedAt" IS NULL AND transfer.status IN ('DRAFT','SUBMITTED','APPROVED')
          AND line."itemId" = products.id
      ) planning
      WHERE level."itemId" = products.id AND l.id <> ${destinationId} AND level."quantityAvailable" > 0
        AND policy.floor >= 0 AND NOT (level."reorderPointMode" IS NULL AND level."reorderPoint" = 0)
      ORDER BY headroom DESC, l.id LIMIT 3
    ) donor ORDER BY products.id, donor.headroom DESC, donor.id
  `
  const result = new Map<string, BranchReplenishmentDonor[]>()
  for (const { itemId, id, name, quantityAvailable, floor, pending, headroom } of rows) {
    result.set(itemId, [...(result.get(itemId) ?? []), { id, name,
      quantityAvailable: quantityAvailable.toNumber(), floor: floor.toNumber(),
      pending: pending.toNumber(), headroom: headroom.toNumber() }])
  }
  return result
}

export async function readBranchDraftHeads(
  tx: Prisma.TransactionClient, organizationId: string, locationId: string, productIds: string[],
) {
  const [storage] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('site_shortage_draft_requests') IS NOT NULL AS ready
  `
  if (!storage?.ready) return null
  const rows = await tx.$queryRaw<{ itemId: string; previousDecisionId: string | null; openDraft: boolean }[]>`
    WITH products(id) AS (${replenishmentProductsSql(productIds)})
    SELECT products.id AS "itemId", head.id AS "previousDecisionId",
      EXISTS (
        SELECT 1 FROM purchase_order_lines line JOIN purchase_orders p ON p.id = line."purchaseOrderId"
        WHERE line."itemId" = products.id AND p."organizationId" = ${organizationId} AND p."locationId" = ${locationId}
          AND p."deletedAt" IS NULL AND p.status IN ('DRAFT','SUBMITTED')
        UNION ALL
        SELECT 1 FROM stock_transfer_lines line JOIN stock_transfers t ON t.id = line."transferId"
        WHERE line."itemId" = products.id AND t."organizationId" = ${organizationId} AND t."toLocationId" = ${locationId}
          AND t."deletedAt" IS NULL AND t.status IN ('DRAFT','SUBMITTED','APPROVED')
      ) AS "openDraft"
    FROM products LEFT JOIN LATERAL (
      SELECT d.id FROM site_shortage_decisions d
      WHERE d."organizationId" = ${organizationId} AND d."locationId" = ${locationId} AND d."itemId" = products.id
      ORDER BY d.generation DESC LIMIT 1
    ) head ON true
  `
  return Object.fromEntries(rows.map(({ itemId, ...evidence }) => [itemId, evidence]))
}
