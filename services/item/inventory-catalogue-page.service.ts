import "server-only"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { type OperatingAccessContext } from "@/services/operating-access/operating-access-scope-contracts"
import { siteShortagePolicyEnabled } from "@/services/inventory/site-shortage-feature"
import { stockSiteAccess } from "@/services/inventory/site-shortage-scope"
import { shortageRowsSql, shortageSitesSql } from "@/services/inventory/site-shortage-query"
import type { ItemWithInventoryLevelsPayload, SiteStockSummary } from "@/types/itemTypes"
import { listItemsWithInventoryLevels } from "./item.service"

const filters = {
  all: Prisma.sql`TRUE`,
  "in-stock": Prisma.sql`normal > 0 AND ("maxStockLevel" IS NULL OR "maxStockLevel" <= 0 OR stock < "maxStockLevel")`,
  "low-stock": Prisma.sql`low > 0`,
  "out-of-stock": Prisma.sql`stockouts > 0`,
  overstock: Prisma.sql`"maxStockLevel" > 0 AND stock >= "maxStockLevel"`,
  reorder: Prisma.sql`low + stockouts > 0`,
  available: Prisma.sql`available > 0`,
  reserved: Prisma.sql`reserved > 0`,
}
export type CatalogueStockFilter = keyof typeof filters
const querySchema = z.object({
  q: z.string().trim().max(500),
  stock: z.enum(["all", "in-stock", "low-stock", "out-of-stock", "overstock", "reorder", "available", "reserved"]),
  page: z.number().int().positive().max(2147483647),
  pageSize: z.number().int().min(1).max(100),
})
export type InventoryCatalogueInput = z.infer<typeof querySchema>
type CatalogueTotals = {
  totalItems: number; totalValue: number; totalProfit: number; lowStockCount: number; outOfStockCount: number; stockVisible: boolean
}
type SummaryRow = SiteStockSummary & { id: string }
type QueryResult = CatalogueTotals & { rows: SummaryRow[] }

export async function readInventoryCataloguePage(
  ctx: OperatingAccessContext, input: InventoryCatalogueInput,
): Promise<CatalogueTotals & { items: ItemWithInventoryLevelsPayload[] }> {
  if (!siteShortagePolicyEnabled() || !hasRbacPermission(ctx.permissions, "inventory.items.read"))
    throw new ForbiddenError("Site shortage planning is unavailable.")
  const { q, stock, page, pageSize } = querySchema.parse(input)
  const scope = stockSiteAccess(ctx)
  // Hydrate only the current page in the same snapshot used for eligibility and counts.
  return db.$transaction(async tx => {
    const [result] = await tx.$queryRaw<QueryResult[]>`
      WITH searched AS (
        SELECT i.id, i."createdAt", i."sellingPrice", i."maxStockLevel"
        FROM items i LEFT JOIN brands b ON b.id = i."brandId" AND b."organizationId" = i."organizationId"
        LEFT JOIN categories c ON c.id = i."categoryId" AND c."organizationId" = i."organizationId"
        WHERE i."organizationId" = ${ctx.orgId} AND i."deletedAt" IS NULL AND i."isActive"
        ${q ? Prisma.sql`AND (strpos(lower(i."nameEn"), lower(${q}::text)) > 0 OR
          strpos(lower(i."nameFr"), lower(${q}::text)) > 0 OR strpos(lower(i.sku), lower(${q}::text)) > 0 OR
          strpos(lower(b."nameEn"), lower(${q}::text)) > 0 OR strpos(lower(c."titleEn"), lower(${q}::text)) > 0)` : Prisma.empty}
      ), sites AS (${shortageRowsSql(ctx.orgId, scope)}),
      counted AS (
        SELECT i.id, i."createdAt", i."sellingPrice", i."maxStockLevel",
          COUNT(s.id) AS sites, COUNT(*) FILTER (WHERE s.status = 'LOW') AS low,
          COUNT(*) FILTER (WHERE s.status = 'STOCKOUT') AS stockouts, COUNT(*) FILTER (WHERE s.status = 'NORMAL') AS normal,
          COALESCE(SUM(s."quantityOnHand"), 0) AS stock, COALESCE(SUM(s."quantityAvailable"), 0) AS available,
          COALESCE(SUM(s."quantityReserved"), 0) AS reserved, COALESCE(SUM(s."totalValue"), 0) AS "saleableValue",
          COALESCE(SUM(s."totalValue" + s."quarantinedValue"), 0) AS value
        FROM searched i LEFT JOIN sites s ON s."itemId" = i.id
        GROUP BY i.id, i."createdAt", i."sellingPrice", i."maxStockLevel"
      ), filtered AS (SELECT * FROM counted WHERE ${filters[stock]}),
      page AS (
        SELECT * FROM filtered ORDER BY "createdAt" DESC, id DESC OFFSET ${(page - 1) * pageSize} LIMIT ${pageSize}
      )
      SELECT COUNT(*)::int AS "totalItems", COALESCE(SUM(value), 0)::float8 AS "totalValue",
        COALESCE(SUM(ROUND(stock * "sellingPrice" - "saleableValue", 2)), 0)::float8 AS "totalProfit",
        (SELECT COALESCE(SUM(low), 0)::int FROM counted) AS "lowStockCount",
        (SELECT COALESCE(SUM(stockouts), 0)::int FROM counted) AS "outOfStockCount",
        EXISTS(SELECT 1 FROM (${shortageSitesSql(ctx.orgId, scope)}) visible) AS "stockVisible",
        (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id',id,'stock',stock,'available',available,'reserved',reserved,'value',value,'quarantinedValue',value-"saleableValue",
          'lowStockCount',low,'outOfStockCount',stockouts,'normalCount',normal,'siteCount',sites
        ) ORDER BY "createdAt" DESC, id DESC),'[]'::jsonb) FROM page) AS rows
      FROM filtered
    `
    const { rows, ...totals } = result
    const items = rows.length ? await listItemsWithInventoryLevels(ctx.orgId, {
      itemIds: rows.map(row => row.id), site: scope, sitePreviewLimit: 100,
    }, tx) : []
    const byId = new Map(items.map(item => [item.id, item]))
    return { ...totals, items: rows.map(({ id, ...siteStockSummary }) => ({ ...byId.get(id)!, siteStockSummary })) }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}
