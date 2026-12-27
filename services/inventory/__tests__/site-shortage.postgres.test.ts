import { randomUUID } from "node:crypto";
import { db } from "@/prisma/db";
import { getItemOverview } from "@/services/item/item-overview.service";
import { readInventoryCataloguePage } from "@/services/item/inventory-catalogue-page.service";
import {
  getInventoryStats,
  listInventoryLevels,
} from "../inventory-read.service";
import { stockSiteAccess } from "../site-shortage-scope";
import { setSiteReorderPointInOrganization } from "../site-reorder-point.service";
import { shortageReader, siteShortageFixture } from "./site-shortage.fixture";

const suite =
  process.env.RUN_SITE_SHORTAGE_POSTGRES_TESTS === "1"
    ? describe
    : describe.skip;
const switchName = "SITE_SHORTAGE_POLICY_ENABLED";
const initialSwitch = process.env[switchName];
const catalogue = { q: "", page: 1, pageSize: 25, stock: "all" as const };
type Fixture = Awaited<ReturnType<typeof siteShortageFixture>>;
function change(f: Fixture, levelId = f.levels.b, actorId = f.managerId) {
  return {
    organizationId: f.organizationId,
    actorId,
    levelId,
    expectedRevision: 0,
    requestId: randomUUID(),
    mode: "OVERRIDE" as const,
    reorderPoint: "1",
  };
}

suite("site shortage decisions on isolated PostgreSQL", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL || "");
    const name = process.env.SITE_SHORTAGE_TEST_DATABASE;
    const port = Number(process.env.SITE_SHORTAGE_TEST_PORT);
    expect(process.env.NODE_ENV).toBe("test");
    expect(name).toMatch(
      /^stoquify_(?:transfer_test|inventory_test)_m03_[a-z0-9_]+$/,
    );
    expect([
      url.hostname,
      url.pathname,
      Number(url.port),
      url.searchParams.get("schema") ?? "public",
    ]).toEqual(["127.0.0.1", "/" + name, port, "public"]);
    const [identity] = await db.$queryRaw<
      { database: string; port: number; schema: string }[]
    >`SELECT current_database() AS database, inet_server_port() AS port, current_schema() AS schema`;
    expect(identity).toEqual({ database: name, port, schema: "public" });
    expect(jest.isMockFunction(db.$transaction)).toBe(false);
  });
  beforeEach(() => {
    process.env[switchName] = "true";
  });
  afterEach(() => {
    if (initialSwitch === undefined) delete process.env[switchName];
    else process.env[switchName] = initialSwitch;
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it("uses the same three authorized site positions for catalogue, detail, membership and KPI, then edits B only", async () => {
    const f = await siteShortageFixture();
    const admin = await shortageReader(f.organizationId, f.adminId),
      site = stockSiteAccess(admin);
    const inputs = { organizationId: f.organizationId, site };
    const expected = [
      {
        id: f.sites.a,
        shortage: { status: "NORMAL", threshold: 0, source: "SITE_OVERRIDE" },
        available: "2",
        reserved: "13",
      },
      {
        id: f.sites.b,
        shortage: { status: "LOW", threshold: 5, source: "SITE_OVERRIDE" },
        available: "2",
        reserved: "0",
      },
      {
        id: f.sites.c,
        shortage: { status: "STOCKOUT", threshold: 3, source: "ITEM_DEFAULT" },
        available: "0",
        reserved: "0",
      },
    ];
    const rows = await listInventoryLevels(inputs);
    const detail = await getItemOverview(admin, f.itemId);
    expect(detail?.stock.locations).toMatchObject(expected);
    expect(rows).toHaveLength(3);
    for (const e of expected)
      expect(rows.find((r) => r.locationId === e.id)?.shortage).toEqual(
        e.shortage,
      );
    const low = await listInventoryLevels({
      ...inputs,
      filters: { lowStock: true },
    });
    const out = await listInventoryLevels({
      ...inputs,
      filters: { outOfStock: true },
    });
    expect(low.map((x) => x.id)).toEqual([f.levels.b]);
    expect(out.map((x) => x.id)).toEqual([f.levels.c]);
    expect(await getInventoryStats(f.organizationId, site)).toMatchObject({
      lowStockItems: 1,
      outOfStockItems: 1,
    });
    const page = await readInventoryCataloguePage(admin, catalogue);
    expect(page).toMatchObject({
      totalItems: 1,
      stockVisible: true,
      lowStockCount: 1,
      outOfStockCount: 1,
    });
    expect(page.items[0].siteStockSummary).toMatchObject({
      stock: 17,
      available: 4,
      reserved: 13,
      siteCount: 3,
      normalCount: 1,
      lowStockCount: 1,
      outOfStockCount: 1,
    });
    for (const e of expected)
      expect(
        page.items[0].inventoryLevels.find((r) => r.locationId === e.id)
          ?.shortage,
      ).toEqual(e.shortage);
    await setSiteReorderPointInOrganization(change(f));
    expect(
      await listInventoryLevels({ ...inputs, filters: { lowStock: true } }),
    ).toHaveLength(0);
    expect(await getInventoryStats(f.organizationId, site)).toMatchObject({
      lowStockItems: 0,
      outOfStockItems: 1,
    });
    const after = await getItemOverview(admin, f.itemId);
    expect(after?.stock.locations).toMatchObject([
      expected[0],
      {
        ...expected[1],
        policyRevision: 1,
        shortage: { status: "NORMAL", threshold: 1, source: "SITE_OVERRIDE" },
      },
      expected[2],
    ]);
    expect(
      await readInventoryCataloguePage(admin, {
        ...catalogue,
        stock: "low-stock",
      }),
    ).toMatchObject({
      totalItems: 0,
      lowStockCount: 0,
      outOfStockCount: 1,
      items: [],
    });
    expect(
      await readInventoryCataloguePage(admin, {
        ...catalogue,
        stock: "out-of-stock",
      }),
    ).toMatchObject({ totalItems: 1, outOfStockCount: 1 });
  });

  it("preserves a legacy zero and positive threshold until an explicit decision; inherits current defaults and classifies equality at three decimals", async () => {
    const f = await siteShortageFixture();
    const admin = await shortageReader(f.organizationId, f.adminId),
      site = stockSiteAccess(admin);
    await db.inventoryLevel.update({
      where: { id: f.levels.a },
      data: { reorderPointMode: null },
    });
    await db.inventoryLevel.update({
      where: { id: f.levels.b },
      data: {
        reorderPointMode: null,
        reorderPoint: "2.125",
        quantityAvailable: "2.125",
        quantityOnHand: "2.125",
      },
    });
    const find = async (id: string) =>
      (
        await listInventoryLevels({ organizationId: f.organizationId, site })
      ).find((r) => r.id === id);
    expect((await find(f.levels.a))?.shortage).toEqual({
      source: "LEGACY_ZERO",
      status: "NORMAL",
      threshold: 0,
    });
    expect((await find(f.levels.b))?.shortage).toEqual({
      source: "LEGACY_SITE",
      status: "LOW",
      threshold: 2.125,
    });
    await db.inventoryLevel.update({
      where: { id: f.levels.b },
      data: { quantityAvailable: "2.126", quantityOnHand: "2.126" },
    });
    expect((await find(f.levels.b))?.shortage?.status).toBe("NORMAL");
    await setSiteReorderPointInOrganization({
      organizationId: f.organizationId,
      actorId: f.adminId,
      levelId: f.levels.a,
      expectedRevision: 0,
      requestId: randomUUID(),
      mode: "INHERIT",
    });
    expect((await find(f.levels.a))?.shortage).toEqual({
      source: "ITEM_DEFAULT",
      status: "LOW",
      threshold: 3,
    });
    await db.item.update({
      where: { id: f.itemId },
      data: { reorderLevel: 1 },
    });
    expect((await find(f.levels.a))?.shortage).toEqual({
      source: "ITEM_DEFAULT",
      status: "NORMAL",
      threshold: 1,
    });
    const later = await db.location.create({
      data: {
        organizationId: f.organizationId,
        name: "Later opening",
        code: randomUUID(),
        type: "STORE",
      },
    });
    const created = await db.inventoryLevel.create({
      data: {
        locationId: later.id,
        itemId: f.itemId,
        quantityAvailable: -0.001,
        quantityOnHand: -0.001,
      },
    });
    expect(created.reorderPointMode).toBe("INHERIT");
    expect((await find(created.id))?.shortage).toEqual({
      source: "ITEM_DEFAULT",
      status: "STOCKOUT",
      threshold: 1,
    });
    expect(
      await db.siteReorderPointChange.count({
        where: { organizationId: f.organizationId },
      }),
    ).toBe(1);
  });

  it("applies the same manager and tenant boundary to site lists, catalogue totals, detail and policy commands", async () => {
    const f = await siteShortageFixture(),
      foreign = await siteShortageFixture();
    const manager = await shortageReader(f.organizationId, f.managerId),
      site = stockSiteAccess(manager);
    expect(
      (
        await listInventoryLevels({ organizationId: f.organizationId, site })
      ).map((r) => r.id),
    ).toEqual([f.levels.b]);
    expect(
      await listInventoryLevels({
        organizationId: f.organizationId,
        site,
        filters: { locationId: f.sites.a },
      }),
    ).toEqual([]);
    expect(
      (await getItemOverview(manager, f.itemId))?.stock.locations.map(
        (l) => l.id,
      ),
    ).toEqual([f.sites.b]);
    expect(await getItemOverview(manager, foreign.itemId)).toBeNull();
    expect(await readInventoryCataloguePage(manager, catalogue)).toMatchObject({
      lowStockCount: 1,
      outOfStockCount: 0,
      totalValue: 200,
      items: [
        { id: f.itemId, siteStockSummary: { available: 2, siteCount: 1 } },
      ],
    });
    const hidden = { ...manager, permissions: ["inventory.items.read"] };
    expect((await getItemOverview(hidden, f.itemId))?.stock.state).toBe(
      "restricted",
    );
    expect(await readInventoryCataloguePage(hidden, catalogue)).toMatchObject({
      stockVisible: false,
      lowStockCount: 0,
      outOfStockCount: 0,
      totalValue: 0,
    });
    const denied = [
      change(f, f.levels.a),
      change(f, foreign.levels.b, f.adminId),
      change(f, f.levels.c, f.readerId),
      change(f, f.levels.b, foreign.adminId),
    ];
    for (const request of denied)
      await expect(
        setSiteReorderPointInOrganization(request),
      ).rejects.toThrow();
    expect(
      await db.siteReorderPointChange.count({
        where: { organizationId: f.organizationId },
      }),
    ).toBe(0);
    expect(
      await db.siteReorderPointChange.count({
        where: { organizationId: foreign.organizationId },
      }),
    ).toBe(0);
    await db.location.update({
      where: { id: f.sites.b },
      data: { managerId: null },
    });
    expect((await getItemOverview(manager, f.itemId))?.stock.locations).toEqual(
      [],
    );
    expect(await readInventoryCataloguePage(manager, catalogue)).toMatchObject({
      stockVisible: false,
      lowStockCount: 0,
      totalValue: 0,
    });
    await expect(
      setSiteReorderPointInOrganization(change(f)),
    ).rejects.toThrow();
  });

  it("returns a committed result on exact retry, rejects a stale or repurposed key, and retains immutable evidence across rollback", async () => {
    const f = await siteShortageFixture(),
      request = change(f);
    const original = await setSiteReorderPointInOrganization(request);
    expect(original).toMatchObject({
      levelId: f.levels.b,
      revision: 1,
      mode: "OVERRIDE",
      reorderPoint: "1.000",
      replayed: false,
    });
    await expect(
      setSiteReorderPointInOrganization({ ...request, reorderPoint: "4" }),
    ).rejects.toThrow();
    await expect(
      setSiteReorderPointInOrganization({
        ...request,
        requestId: randomUUID(),
        reorderPoint: "4",
      }),
    ).rejects.toThrow();
    await expect(
      setSiteReorderPointInOrganization({
        ...request,
        reorderPoint: "1.0011",
        expectedRevision: 1,
        requestId: randomUUID(),
      }),
    ).rejects.toThrow();
    await expect(
      setSiteReorderPointInOrganization({ ...request, actorId: f.adminId }),
    ).rejects.toThrow();
    const later = await setSiteReorderPointInOrganization({
      ...request,
      requestId: randomUUID(),
      expectedRevision: 1,
      reorderPoint: "0",
    });
    expect(later.revision).toBe(2);
    expect(await setSiteReorderPointInOrganization(request)).toEqual({
      ...original,
      replayed: true,
    });
    const history = await db.siteReorderPointChange.findMany({
      where: { organizationId: f.organizationId, levelId: f.levels.b },
      orderBy: { newRevision: "asc" },
    });
    expect(
      history.map((row) => [
        row.previousPoint.toFixed(3),
        row.newPoint.toFixed(3),
        row.previousRevision,
        row.newRevision,
        row.actorId,
      ]),
    ).toEqual([
      ["5.000", "1.000", 0, 1, f.managerId],
      ["1.000", "0.000", 1, 2, f.managerId],
    ]);
    await expect(
      db.siteReorderPointChange.delete({ where: { id: history[0].id } }),
    ).rejects.toThrow();
    await expect(
      db.siteReorderPointChange.update({
        where: { id: history[0].id },
        data: { newPoint: 8 },
      }),
    ).rejects.toThrow();
    process.env[switchName] = "false";
    await expect(
      setSiteReorderPointInOrganization({
        ...request,
        requestId: randomUUID(),
        expectedRevision: 2,
      }),
    ).rejects.toThrow();
    const level = await db.inventoryLevel.findUniqueOrThrow({
      where: { id: f.levels.b },
    });
    expect([
      level.reorderPoint.toFixed(3),
      level.reorderPointMode,
      level.reorderPointRevision,
      level.quantityAvailable.toFixed(3),
    ]).toEqual(["0.000", "OVERRIDE", 2, "2.000"]);
    expect(
      await db.siteReorderPointChange.count({ where: { levelId: f.levels.b } }),
    ).toBe(2);
    const admin = await shortageReader(f.organizationId, f.adminId);
    const detail = await getItemOverview(admin, f.itemId);
    expect(
      detail?.stock.locations.find((l) => l.id === f.sites.b)?.shortage,
    ).toBeUndefined();
    process.env[switchName] = "true";
    expect(
      (await getItemOverview(admin, f.itemId))?.stock.locations.find(
        (l) => l.id === f.sites.b,
      ),
    ).toMatchObject({
      policyRevision: 2,
      shortage: { status: "NORMAL", source: "SITE_OVERRIDE", threshold: 0 },
    });
  });

  it("serializes competing revisions and same-key concurrent retries, including after permission revocation", async () => {
    const f = await siteShortageFixture(),
      request = change(f);
    const first = await Promise.all([
      setSiteReorderPointInOrganization(request),
      setSiteReorderPointInOrganization(request),
    ]);
    expect(first.map((r) => r.replayed).sort()).toEqual([false, true]);
    const race = await Promise.allSettled(
      ["2.125", "2.126"].map((reorderPoint) =>
        setSiteReorderPointInOrganization({
          ...request,
          requestId: randomUUID(),
          expectedRevision: 1,
          reorderPoint,
        }),
      ),
    );
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(race.filter((r) => r.status === "rejected")).toHaveLength(1);
    const level = await db.inventoryLevel.findUniqueOrThrow({
      where: { id: f.levels.b },
    });
    expect(level.reorderPointRevision).toBe(2);
    expect(["2.125", "2.126"]).toContain(level.reorderPoint.toFixed(3));
    expect(
      await db.siteReorderPointChange.count({ where: { levelId: f.levels.b } }),
    ).toBe(2);
    const role = await db.role.findUniqueOrThrow({
      where: {
        organizationId_code: {
          organizationId: f.organizationId,
          code: "site_planner",
        },
      },
    });
    await db.role.update({
      where: { id: role.id },
      data: {
        permissions: role.permissions.filter(
          (p) => p !== "inventory.replenishment.manage",
        ),
      },
    });
    await expect(setSiteReorderPointInOrganization(request)).rejects.toThrow();
    await expect(
      setSiteReorderPointInOrganization({
        ...request,
        expectedRevision: 2,
        requestId: randomUUID(),
      }),
    ).rejects.toThrow();
    expect(
      await db.siteReorderPointChange.count({ where: { levelId: f.levels.b } }),
    ).toBe(2);
  });

  it("retains full-population site counts when the catalog page ends early, excluding missing, inactive and discontinued supply", async () => {
    const f = await siteShortageFixture(),
      admin = await shortageReader(f.organizationId, f.adminId);
    const id = async (name: string, more = {}) =>
      db.item.create({
        data: {
          organizationId: f.organizationId,
          sku: randomUUID(),
          slug: randomUUID(),
          nameEn: name,
          imageUrls: [],
          trackInventory: true,
          sellingPrice: 1,
          costPrice: 0,
          reorderLevel: 10,
          ...more,
        },
      });
    const second = await id("Another site item"),
      empty = await id("Item with no levels"),
      retired = await id("Retired", { isDiscontinued: true });
    const stock = async (itemId: string, locationId: string, qty: number) =>
      db.inventoryLevel.create({
        data: {
          itemId,
          locationId,
          quantityOnHand: qty,
          quantityAvailable: qty,
        },
      });
    await stock(second.id, f.sites.a, 1);
    const old = await stock(retired.id, f.sites.a, 0);
    const closed = await db.location.create({
      data: {
        organizationId: f.organizationId,
        code: randomUUID(),
        name: "Closed store",
        isActive: false,
        type: "STORE",
      },
    });
    const closedLevel = await stock(f.itemId, closed.id, 0);
    await expect(
      setSiteReorderPointInOrganization(change(f, old.id, f.adminId)),
    ).rejects.toThrow();
    await expect(
      setSiteReorderPointInOrganization(change(f, closedLevel.id, f.adminId)),
    ).rejects.toThrow();
    expect(
      await readInventoryCataloguePage(admin, {
        ...catalogue,
        q: empty.sku,
        stock: "out-of-stock",
      }),
    ).toMatchObject({ items: [], totalItems: 0, outOfStockCount: 0 });
    const one = await readInventoryCataloguePage(admin, {
      ...catalogue,
      stock: "low-stock",
      pageSize: 1,
    });
    const two = await readInventoryCataloguePage(admin, {
      ...catalogue,
      stock: "low-stock",
      pageSize: 1,
      page: 2,
    });
    for (const page of [one, two])
      expect(page).toMatchObject({
        totalItems: 2,
        lowStockCount: 2,
        outOfStockCount: 1,
      });
    expect([...one.items, ...two.items].map((x) => x.id).sort()).toEqual(
      [f.itemId, second.id].sort(),
    );
    expect(
      await getInventoryStats(f.organizationId, stockSiteAccess(admin)),
    ).toMatchObject({ lowStockItems: 2, outOfStockItems: 1 });
    expect(
      await readInventoryCataloguePage(admin, { ...catalogue, q: f.sku }),
    ).toMatchObject({ totalItems: 1, lowStockCount: 1, outOfStockCount: 1 });
  });
});
