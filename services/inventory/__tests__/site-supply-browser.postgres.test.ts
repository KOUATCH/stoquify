import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { db } from "@/prisma/db";
import { hashPassword } from "@/lib/password";
import { assertTransferCustodyPostgresFixture } from "./transfer-custody-postgres.fixture";
import { siteProjectedSupplyFixture } from "./site-projected-supply.fixture";

const seed = process.env.RUN_SITE_SUPPLY_BROWSER === "1" ? it : it.skip;
seed(
  "seeds an isolated mixed delivery and three site projection readers",
  async () => {
    const manifest = path.resolve(process.env.SITE_SUPPLY_BROWSER_MANIFEST!);
    expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()));
    expect(path.basename(manifest)).toMatch(
      /^stoquify-site-supply-[a-f0-9-]+\.json$/,
    );
    expect(process.env.TRANSFER_CUSTODY_TEST_DATABASE).toMatch(
      /^stoquify_transfer_test_(m02c|m04a)_[a-f0-9]+$/,
    );
    await assertTransferCustodyPostgresFixture();
    const f = await siteProjectedSupplyFixture();
    await db.role.update({
      where: { organizationId_code: { organizationId: f.organizationId, code: "administrator" } },
      data: { permissions: { push: ["inventory.replenishment.manage"] } },
    });
    await db.item.update({
      where: { id: f.itemId, organizationId: f.organizationId },
      data: { reorderLevel: 10, reorderQuantity: 12 },
    });
    async function login(actorId: string) {
      const password = randomUUID() + "aA9!";
      const hash = await hashPassword(password);
      const user = await db.user.update({
        where: { id: actorId, organizationId: f.organizationId },
        data: { password: hash },
        select: { email: true },
      });
      await db.account.create({
        data: {
          userId: actorId,
          accountId: actorId,
          providerId: "credential",
          password: hash,
        },
      });
      return { email: user.email, password };
    }
    const location = await db.location.findFirstOrThrow({
      where: { id: f.locationId, organizationId: f.organizationId },
      select: { name: true },
    });
    await writeFile(
      manifest,
      JSON.stringify({
        organizationId: f.organizationId,
        itemId: f.itemId,
        locationId: f.locationId,
        locationName: location.name,
        orderId: f.order.id,
        purchaseNumber: f.order.orderNumber,
        planner: await login(f.planner.actorId),
        stockOnly: await login(f.stockOnly.actorId),
        siteReader: await login(f.siteReader.actorId),
      }),
      { flag: "wx", mode: 0o600 },
    );
  },
  180_000,
);
afterAll(async () => {
  await db.$disconnect();
});
