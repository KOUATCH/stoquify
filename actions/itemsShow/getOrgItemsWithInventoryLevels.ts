"use server";
import { ItemWithInventoryLevelsPayload } from "@/types/itemTypes";
import { inventoryAction } from "@/lib/error-handling";
import type { ServerActionResult } from "@/lib/error-handling/types";
import { inventoryCatalogueAccess } from "@/services/item/inventory-catalogue-access";
import { listItemsWithInventoryLevels } from "@/services/item/item.service";
import { stockSiteAccess } from "@/services/inventory/site-shortage-scope";
import { readInventoryCataloguePage, type InventoryCatalogueInput } from "@/services/item/inventory-catalogue-page.service";

export const getOrgItemsWithInventoryLevels = inventoryAction(
  async (_orgId: string): Promise<ServerActionResult<ItemWithInventoryLevelsPayload[]>> => {
    const ctx = await inventoryCatalogueAccess("getOrgItemsWithInventoryLevels");
    return {
      success: true,
      data: await listItemsWithInventoryLevels(ctx.orgId, { site: stockSiteAccess(ctx) })
    };
  },
  {
    actionName: 'getOrgItemsWithInventoryLevels',
    component: 'InventoryManagement',
    businessContext: {
      domain: 'inventory',
      operation: 'read',
      resourceType: 'items_with_levels'
    }
  }
);

export const getInventoryCataloguePage = inventoryAction(
  async (input: InventoryCatalogueInput): Promise<ServerActionResult<Awaited<ReturnType<typeof readInventoryCataloguePage>>>> => {
    const ctx = await inventoryCatalogueAccess("getInventoryCataloguePage");
    return { success: true, data: await readInventoryCataloguePage(ctx, input) };
  },
  { actionName: "getInventoryCataloguePage", component: "InventoryManagement" },
);
