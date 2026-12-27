import "server-only"
import { Prisma } from "@prisma/client"
import type { StockSiteAccess } from "./site-shortage-scope"

export function shortageSitesSql(organizationId: string, access?: StockSiteAccess) {
  return Prisma.sql`
    SELECT id, name FROM locations
    WHERE "organizationId" = ${organizationId} AND "isActive" AND "deletedAt" IS NULL
      ${access && !access.visible ? Prisma.sql`AND FALSE` : Prisma.empty}
      ${access?.managerId ? Prisma.sql`AND "managerId" = ${access.managerId}` : Prisma.empty}
  `
}

/** Use the same tracked item/site population for the queue, catalogue and counts. */
export function shortageRowsSql(organizationId: string, access?: StockSiteAccess) {
  return Prisma.sql`
    SELECT v.id, v."itemId", v."locationId", v."quantityOnHand", v."quantityReserved", v."quantityAvailable",
           v."totalValue", COALESCE((to_jsonb(v)->>'quarantinedValue')::numeric, 0) AS "quarantinedValue",
           v."updatedAt", i."categoryId", i."brandId", i."nameEn", i."nameFr", i.sku,
           CASE WHEN v."quantityAvailable" <= 0 THEN 'STOCKOUT'
                WHEN v."quantityAvailable" <= CASE WHEN v."reorderPointMode" = 'INHERIT'
                     THEN i."reorderLevel" ELSE v."reorderPoint" END THEN 'LOW'
                ELSE 'NORMAL' END AS status
    FROM inventory_levels v
    JOIN items i ON i.id = v."itemId" AND i."organizationId" = ${organizationId}
    JOIN (${shortageSitesSql(organizationId, access)}) l ON l.id = v."locationId"
    WHERE i."deletedAt" IS NULL AND i."isActive" AND i."trackInventory" AND NOT i."isDiscontinued"
  `
}
