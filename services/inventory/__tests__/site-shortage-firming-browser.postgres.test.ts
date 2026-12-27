import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { db } from "@/prisma/db";
import { hashPassword } from "@/lib/password";
import { siteShortageFirmingFixture } from "./site-shortage-firming.fixture";
import { postOpeningStock } from "../inventory-stock-event.service";

// Keep the server-only stock posting inside the target-checked seed process.
async function branchItems(f: Awaited<ReturnType<typeof siteShortageFirmingFixture>>) {
  const { organizationId, locationId, supplierId } = f;
  return db.$transaction(async tx => {
    const unit = await tx.unit.findFirst({ where: { organizationId, symbol: "ea" } }) ??
      await tx.unit.create({ data: { organizationId, symbol: "ea", nameEn: "Each" } });
    const ids: string[] = [];
    for (const prefix of ["BRANCH-A", "BRANCH-B", "BRANCH-MISSING"]) {
      const sku = prefix + "-" + randomUUID();
      const item = await tx.item.create({ data: {
        organizationId, sku, slug: sku, nameEn: prefix, trackInventory: true, reorderLevel: 8,
        unitId: unit.id, imageUrls: [], sellingPrice: 125, costPrice: 100,
      } });
      ids.push(item.id);
      if (prefix === "BRANCH-MISSING") continue;
      const opening = await postOpeningStock({
        organizationId, locationId, itemId: item.id, createdById: f.planner.actorId, quantity: 3, unitCost: 100,
      }, tx);
      expect(opening.movementTransactionIds).toHaveLength(1);
      expect(opening.totalCost.toFixed(2)).toBe("300.00");
      await tx.itemSupplier.create({ data: {
        itemId: item.id, supplierId, isPreferred: true, leadTimeDays: 1, minOrderQuantity: 1,
        unitCost: 100, lastPurchaseDate: new Date(),
      } });
    }
    return ids;
  }, { timeout: 30000 });
}

const seed = process.env.RUN_SITE_SHORTAGE_FIRM_BROWSER === "1" ? it : it.skip;
seed(
  "seeds shortage planners and a stock reader in an isolated database",
  async () => {
    const url = new URL(process.env.DATABASE_URL!),
      name = process.env.SITE_SHORTAGE_FIRMING_TEST_DATABASE!;
    expect(name).toMatch(/^stoquify_shortage_firm_test_[a-f0-9]{8}$/);
    expect([
      process.env.NODE_ENV,
      url.hostname,
      url.pathname,
      url.port,
      url.searchParams.get("schema") || "public",
    ]).toEqual([
      "test",
      "127.0.0.1",
      "/" + name,
      process.env.SITE_SHORTAGE_FIRMING_TEST_PORT,
      "public",
    ]);
    expect(
      await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`,
    ).toEqual([{ name, port: Number(url.port), schema: "public" }]);
    const manifest = path.resolve(
      process.env.SITE_SHORTAGE_FIRM_BROWSER_MANIFEST!,
    );
    expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()));
    expect(path.basename(manifest)).toMatch(
      /^stoquify-shortage-firm-[a-f0-9-]+\.json$/,
    );
    const f = await siteShortageFirmingFixture();
    async function login(id: string) {
      const password = randomUUID() + "aA9!";
      const hash = await hashPassword(password);
      const user = await db.user.update({
        where: { id, organizationId: f.organizationId },
        data: { password: hash },
        select: { email: true },
      });
      await db.account.create({
        data: {
          userId: id,
          accountId: id,
          providerId: "credential",
          password: hash,
        },
      });
      return { email: user.email, password };
    }
    const site = await db.location.findFirstOrThrow({
      where: { id: f.locationId, organizationId: f.organizationId },
      select: { name: true },
    });
    await writeFile(
      manifest,
      JSON.stringify({
        organizationId: f.organizationId,
        itemId: f.itemId,
        locationId: f.locationId,
        locationName: site.name,
        sourceId: f.alternateId,
        supplierId: f.supplierId,
        secondPlannerId: f.secondPlanner.actorId,
        branchItemIds: await branchItems(f),
        planner: await login(f.planner.actorId),
        secondPlanner: await login(f.secondPlanner.actorId),
        observer: await login(f.stockOnly.actorId),
      }),
      { flag: "wx", mode: 0o600 },
    );
  },
  180_000,
);
afterAll(async () => {
  await db.$disconnect();
});
