import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { inventoryFixtureSession } from "./inventory-fixture-session";

type Login = { email: string; password: string };
type Fixture = {
  organizationId: string;
  itemId: string;
  locationId: string;
  locationName: string;
  purchaseNumber: string;
  orderId: string;
  planner: Login;
  stockOnly: Login;
  siteReader: Login;
};
test.skip(
  process.env.RUN_SITE_SUPPLY_BROWSER !== "1",
  "Requires an isolated site supply database and application.",
);
let fixture: Fixture, base: string, db: PrismaClient;

test.beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!);
  const name = process.env.TRANSFER_CUSTODY_TEST_DATABASE;
  expect(process.env.NODE_ENV).toBe("test");
  expect(name).toMatch(/^stoquify_transfer_test_(m02c|m04a)_[a-f0-9]+$/);
  expect(url.hostname).toBe("127.0.0.1");
  expect(url.pathname).toBe("/" + name);
  expect(url.port).toBe(process.env.TRANSFER_CUSTODY_TEST_PORT);
  const app = new URL(process.env.SITE_SUPPLY_BROWSER_BASE!);
  expect(app.hostname).toBe("127.0.0.1");
  expect(app.protocol).toBe("http:");
  base = app.origin;
  db = new PrismaClient({ datasourceUrl: url.href });
  expect(
    await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`,
  ).toEqual([{ name, port: Number(url.port), schema: "public" }]);
  const manifest = path.join(
    tmpdir(),
    "stoquify-site-supply-" + randomUUID() + ".json",
  );
  try {
    const result = spawnSync(
      process.execPath,
      [
        "node_modules/jest/bin/jest.js",
        "--config",
        "jest.workflow-repairs-postgres.config.cjs",
        "--testMatch=**/*.postgres.test.ts",
        "--runInBand",
        "--runTestsByPath",
        "services/inventory/__tests__/site-supply-browser.postgres.test.ts",
      ],
      {
        env: { ...process.env, SITE_SUPPLY_BROWSER_MANIFEST: manifest },
        windowsHide: true,
        stdio: "inherit",
      },
    );
    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    fixture = JSON.parse(await readFile(manifest, "utf8"));
  } finally {
    await rm(manifest, { force: true });
  }
});
test.afterAll(async () => {
  await db?.$disconnect();
});

async function show(page: Page, locationName: string, fr = false) {
  await page.goto(
    "/" + (fr ? "fr" : "en") + "/dashboard/inventory/items/" + fixture.itemId,
    { waitUntil: "commit" },
  );
  const site = page
    .getByRole("listitem")
    .filter({
      has: page.getByRole("heading", { name: locationName, exact: true }),
    })
    .first();
  const label = fr ? "Approvisionnement prévisionnel" : "Projected supply";
  await site.getByRole("button", { name: label }).click();
  return site.getByRole("region", { name: label });
}

test("projected supply reconciles the mixed delivery and restricts purchase documents to the planner's scope", async ({
  browser,
}) => {
  const accounts = await Promise.all(
    [fixture.planner, fixture.stockOnly, fixture.siteReader].map((who, i) =>
      inventoryFixtureSession(
        browser,
        base,
        fixture.organizationId,
        who,
        i === 2,
      ),
    ),
  );
  try {
    const [planner, stock, other] = await Promise.all(
      accounts.map((a) => a.newPage()),
    );
    const data = await show(planner, fixture.locationName);
    for (const [label, value] of [
      ["Available now", "2"],
      ["Expected from purchase orders", "4"],
      ["Accepted on receipts", "2"],
      ["Held for inspection", "3"],
      ["Rejected", "1"],
      ["Projected available", "6"],
    ]) {
      const term = data.getByRole("term").filter({ hasText: new RegExp("^" + label + "$") });
      await expect(term.locator("+ dd")).toHaveText(value);
    }
    await data.getByRole("button", { name: "Review replenishment need" }).click();
    const review = data.getByRole("region", { name: "Review replenishment need" });
    await expect(review.getByText("Projected supply is below the reorder threshold.")).toBeVisible();
    for (const [label, value] of [
      ["Projected available at review", "6"],
      ["Reorder threshold", "10"],
      ["Quantity below threshold", "4"],
      ["Configured order quantity", "12"],
    ]) {
      await expect(review.getByText(label, { exact: true }).locator("+ dd")).toHaveText(value);
    }
    const order = data
      .getByRole("link", { name: fixture.purchaseNumber, exact: true })
      .first();
    await expect(order).toHaveAttribute(
      "href",
      new RegExp("/dashboard/purchase-orders/" + fixture.orderId + "$"),
    );
    await data.getByRole("button", { name: "Refresh" }).click();
    await expect(
      data.getByText("Projected available", { exact: true }),
    ).toBeVisible();
    const line = await db.purchaseOrderLine.findFirstOrThrow({
      where: { purchaseOrderId: fixture.orderId, itemId: fixture.itemId },
    });
    expect([
      line.orderedQuantity.toString(),
      line.receivedQuantity.toString(),
    ]).toEqual(["10", "2"]);
    const limited = await show(stock, fixture.locationName);
    await expect(limited.getByRole("button", { name: "Review replenishment need" })).toHaveCount(0);
    await expect(
      limited.getByText(
        "Purchase supply and the full projection require purchasing access.",
      ),
    ).toBeVisible();
    await expect(
      limited.getByRole("link", { name: fixture.purchaseNumber }),
    ).toHaveCount(0);
    const alternate = await show(other, "Alternate receiving site", true);
    await expect(alternate.getByRole("button", { name: "Vérifier le besoin de réapprovisionnement" })).toHaveCount(0);
    await expect(
      alternate.getByText("Disponible prévisionnel", { exact: true }),
    ).toBeVisible();
    await expect(
      alternate
        .getByRole("term")
        .filter({ hasText: /^Disponible actuellement$/ })
        .locator("+ dd"),
    ).toHaveText("Indisponible");
    await expect(
      other.getByRole("heading", { name: fixture.locationName, exact: true }),
    ).toHaveCount(0);
    await expect(
      alternate.getByRole("link", { name: fixture.purchaseNumber }),
    ).toHaveCount(0);
  } finally {
    await Promise.all(accounts.map((a) => a.close()));
  }
});
