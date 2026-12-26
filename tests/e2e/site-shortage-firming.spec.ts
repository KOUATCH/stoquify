import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { inventoryFixtureSession } from "./inventory-fixture-session";
import en from "../../messages/en.json";

type Login = { email: string; password: string };
type Fixture = {
  organizationId: string;
  itemId: string;
  locationId: string;
  locationName: string;
  sourceId: string;
  supplierId: string;
  secondPlannerId: string;
  branchItemIds: string[];
  planner: Login;
  secondPlanner: Login;
  observer: Login;
};
type Decision = {
  id: string;
  requestId: string;
  kind: string;
  generation: number;
  previousDecisionId: string | null;
  purchaseOrderId: string | null;
  stockTransferId: string | null;
  documentNumber: string;
  quantity: string;
};
let f: Fixture, db: PrismaClient, base: string;
test.skip(
  process.env.RUN_SITE_SHORTAGE_FIRM_BROWSER !== "1",
  "Requires the isolated shortage firming application and PostgreSQL",
);
test.use({ actionTimeout: 120_000 });

test.beforeAll(async () => {
  const target = new URL(process.env.DATABASE_URL!),
    app = new URL(process.env.SITE_SHORTAGE_FIRM_BROWSER_BASE!);
  const name = process.env.SITE_SHORTAGE_FIRMING_TEST_DATABASE!;
  expect(name).toMatch(/^stoquify_shortage_firm_test_[a-f0-9]{8}$/);
  expect([
    process.env.NODE_ENV,
    target.hostname,
    target.port,
    target.pathname,
    target.searchParams.get("schema") || "public",
  ]).toEqual([
    "test",
    "127.0.0.1",
    process.env.SITE_SHORTAGE_FIRMING_TEST_PORT,
    "/" + name,
    "public",
  ]);
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"]);
  base = app.origin;
  db = new PrismaClient({ datasourceUrl: target.href });
  expect(
    await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`,
  ).toEqual([{ name, port: Number(target.port), schema: "public" }]);
  const supplied = process.env.SITE_SHORTAGE_FIRM_BROWSER_MANIFEST;
  const manifest = supplied
    ? path.resolve(supplied)
    : path.join(tmpdir(), "stoquify-shortage-firm-" + randomUUID() + ".json");
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()));
  expect(path.basename(manifest)).toMatch(
    /^stoquify-shortage-firm-[a-f0-9-]+\.json$/,
  );
  try {
    if (!supplied) {
      const setup = spawnSync(
        process.execPath,
        [
          "node_modules/jest/bin/jest.js",
          "--config",
          "jest.workflow-repairs-postgres.config.cjs",
          "--testMatch=**/*.postgres.test.ts",
          "--runInBand",
          "--runTestsByPath",
          "services/inventory/__tests__/site-shortage-firming-browser.postgres.test.ts",
        ],
        {
          env: {
            ...process.env,
            SITE_SHORTAGE_FIRM_BROWSER_MANIFEST: manifest,
          },
          stdio: "inherit",
          windowsHide: true,
        },
      );
      if (setup.error) throw setup.error;
      expect(setup.status).toBe(0);
    }
    f = JSON.parse(await readFile(manifest, "utf8"));
  } finally {
    if (!supplied) await rm(manifest, { force: true });
  }
  expect(
    (
      await db.organization.findUniqueOrThrow({
        where: { id: f.organizationId },
        select: { slug: true },
      })
    ).slug,
  ).toMatch(/^purchase-financial-/);
});
test.afterAll(async () => {
  await db?.$disconnect();
});

function decisions() {
  return db.$queryRaw<
    Decision[]
  >`SELECT id,"requestId",kind,generation,"previousDecisionId","purchaseOrderId","stockTransferId","documentNumber",quantity::text
    FROM site_shortage_decisions WHERE "organizationId"=${f.organizationId} AND "itemId"=${f.itemId} AND "locationId"=${f.locationId} ORDER BY generation`;
}
async function stockAndJournals() {
  const levels = await db.inventoryLevel.findMany({
    where: { itemId: f.itemId, locationId: { in: [f.locationId, f.sourceId] } },
    orderBy: { locationId: "asc" },
    select: { locationId: true, quantityOnHand: true, quantityAvailable: true, quantityInTransit: true, totalValue: true },
  });
  return { levels: levels.map(row => [row.locationId, row.quantityOnHand.toString(), row.quantityAvailable.toString(),
    row.quantityInTransit.toString(), row.totalValue.toString()]), journals: await db.journalEntry.count({ where: { organizationId: f.organizationId } }) };
}
async function projection(page: Page, fr = false) {
  const route =
    "/" + (fr ? "fr" : "en") + "/dashboard/inventory/items/" + f.itemId;
  expect((await page.goto(route, { waitUntil: "commit" }))?.status()).toBe(200);
  await page.waitForLoadState("load", { timeout: 420_000 });
  const site = page
    .getByRole("listitem")
    .filter({
      has: page.getByRole("heading", { name: f.locationName, exact: true }),
    })
    .first();
  const name = fr ? "Approvisionnement prévisionnel" : "Projected supply";
  const trigger = site.getByRole("button", { name, exact: true });
  await expect(trigger).toBeVisible();
  await expect(async () => {
    if ((await trigger.getAttribute("aria-expanded")) !== "true")
      await trigger.click({ timeout: 15_000 });
    await expect(trigger).toHaveAttribute("aria-expanded", "true", {
      timeout: 3_000,
    });
  }).toPass({ timeout: 90_000, intervals: [1_000, 2_000] });
  return site.getByRole("region", { name, exact: true });
}
async function options(page: Page, fr = false) {
  const site = await projection(page, fr);
  await site
    .getByRole("button", {
      name: fr
        ? "Vérifier le besoin de réapprovisionnement"
        : "Review replenishment need",
    })
    .click();
  const panel = site.getByRole("region", {
    name: fr ? "Brouillons de réapprovisionnement" : "Replenishment drafts",
  });
  await panel
    .getByRole("button", {
      name: fr ? "Vérifier les options de brouillon" : "Review draft options",
    })
    .click();
  return panel;
}
async function fill(
  page: Page,
  kind: "TRANSFER" | "PURCHASE_ORDER",
  fr = false,
) {
  const draftKind = page.getByRole("combobox", {
    name: fr ? "Type de brouillon" : "Draft type",
    exact: true,
  });
  await draftKind.selectOption(kind);
  await expect(draftKind).toHaveValue(kind);
  const date = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  if (kind === "TRANSFER")
    await page
      .getByLabel(fr ? "Site source" : "Source site", { exact: true })
      .selectOption(f.sourceId);
  else {
    await page
      .getByLabel(fr ? "Fournisseur" : "Supplier", { exact: true })
      .selectOption(f.supplierId);
    await page
      .getByLabel(fr ? "Prix unitaire (XAF)" : "Unit price (XAF)")
      .fill("100");
    await page.getByLabel(fr ? "Taxe (%)" : "Tax (%)").fill("0");
  }
  await page
    .getByLabel(fr ? "Quantité proposée" : "Proposed quantity")
    .fill("4");
  await page.getByLabel(fr ? "Date attendue" : "Expected date").fill(date);
}

test("recovers one draft after response loss and concurrent review, then reopens the cancelled shortage and creates a purchase draft", async ({
  browser,
}) => {
  const accounts = await Promise.all(
    [f.planner, f.secondPlanner, f.observer].map((actor, i) =>
      inventoryFixtureSession(browser, base, f.organizationId, actor, i === 1),
    ),
  );
  try {
    const [planner, rival, observer] = await Promise.all(
      accounts.map((ctx) => ctx.newPage()),
    );
    const initialStock = await stockAndJournals();
    expect(initialStock.levels).toHaveLength(2);
    const panel = await options(planner);
    await expect(panel.getByText("Create reviewed draft")).toBeVisible();
    const second = await options(rival, true);
    await fill(planner, "TRANSFER");
    await fill(rival, "PURCHASE_ORDER", true);
    let droppedKey = "";
    await planner.route("**/dashboard/inventory/items/**", async (route) => {
      const req = route.request(),
        body = req.postData() || "";
      if (
        droppedKey ||
        req.method() !== "POST" ||
        !req.headers()["next-action"] ||
        !body.includes('"kind":"TRANSFER"')
      )
        return route.continue();
      const response = await route.fetch({ timeout: 180_000 });
      const rows = await decisions();
      if (
        response.ok() &&
        rows.length === 1 &&
        body.includes(rows[0].requestId)
      ) {
        droppedKey = rows[0].requestId;
        return route.abort("failed");
      }
      return route.fulfill({ response });
    });
    await planner
      .getByRole("button", { name: "Create reviewed draft" })
      .click();
    await expect(panel.getByRole("alert")).toContainText(
      "Retry the original request",
    );
    expect(droppedKey).toBeTruthy();
    await rival.getByRole("button", { name: "Créer le brouillon" }).click();
    await expect(second.getByRole("alert")).toContainText("a changé");
    await planner.unroute("**/dashboard/inventory/items/**");
    const recovered = await options(planner);
    await recovered
      .getByRole("button", { name: "Retry original request" })
      .click();
    await expect(recovered.getByRole("status")).toContainText(
      "Draft confirmed",
    );
    const [original] = await decisions();
    expect(await decisions()).toHaveLength(1);
    expect(original).toMatchObject({
      kind: "TRANSFER",
      requestId: droppedKey,
      previousDecisionId: null,
    });
    expect(Number(original.quantity)).toBe(4);
    const transfer = await db.stockTransfer.findFirstOrThrow({
      where: {
        id: original.stockTransferId!,
        organizationId: f.organizationId,
      },
      include: { lines: true },
    });
    expect([
      transfer.status,
      transfer.fromLocationId,
      transfer.toLocationId,
    ]).toEqual(["DRAFT", f.sourceId, f.locationId]);
    expect(transfer.lines).toHaveLength(1);
    expect([
      transfer.lines[0].itemId,
      Number(transfer.lines[0].requestedQuantity),
      Number(transfer.lines[0].shippedQuantity),
    ]).toEqual([f.itemId, 4, 0]);
    await expect(
      recovered.getByRole("link", { name: original.documentNumber }),
    ).toHaveAttribute(
      "href",
      "/en/dashboard/inventory/transfers/" + transfer.id,
    );
    await recovered
      .getByRole("link", { name: original.documentNumber })
      .click();
    await planner.waitForURL(
      "**/dashboard/inventory/transfers/" + transfer.id,
      { timeout: 420_000 },
    );
    const cancel = en.inventoryTransferLifecycle.operation.CANCEL;
    await expect(
      planner.getByRole("button", { name: cancel, exact: true }),
    ).toBeVisible({ timeout: 420_000 });
    await planner.getByRole("button", { name: cancel, exact: true }).click();
    const cancellation = planner.getByRole("region", {
      name: cancel,
      exact: true,
    });
    await cancellation
      .getByLabel(en.inventoryTransferLifecycle.reason)
      .fill("Source shipment cancelled by planner");
    await cancellation
      .getByRole("button", { name: cancel, exact: true })
      .click();
    await expect
      .poll(() =>
        db.stockTransfer
          .findFirstOrThrow({
            where: { id: transfer.id, organizationId: f.organizationId },
          })
          .then((x) => x.status),
      )
      .toBe("CANCELLED");

    const later = await options(planner);
    await expect(later.getByRole("list")).toContainText("Cancelled");
    await second
      .getByRole("button", { name: "Vérifier les options de brouillon" })
      .click();
    await expect(second.getByRole("list")).toContainText("Annulé");
    await fill(rival, "PURCHASE_ORDER", true);
    await fill(planner, "PURCHASE_ORDER");
    // Revoke only this disposable user's role after the already-authenticated browser has loaded its form.
    await db.user.update({
      where: { id: f.secondPlannerId, organizationId: f.organizationId },
      data: { roles: { set: [] } },
    });
    await rival.getByRole("button", { name: "Créer le brouillon" }).click();
    await expect(second.getByRole("alert")).toContainText("accès");
    expect(await decisions()).toHaveLength(1);
    await planner
      .getByRole("button", { name: "Create reviewed draft" })
      .click();
    await expect(later.getByRole("status")).toContainText("Draft confirmed");
    const rows = await decisions();
    expect(rows).toHaveLength(2);
    const replacement = rows[1];
    expect(replacement).toMatchObject({
      kind: "PURCHASE_ORDER",
      previousDecisionId: original.id,
      generation: original.generation + 1,
      stockTransferId: null,
    });
    const po = await db.purchaseOrder.findFirstOrThrow({
      where: {
        id: replacement.purchaseOrderId!,
        organizationId: f.organizationId,
      },
      include: { lines: true },
    });
    expect([po.status, po.locationId, po.supplierId]).toEqual([
      "DRAFT",
      f.locationId,
      f.supplierId,
    ]);
    expect(po.lines).toHaveLength(1);
    expect([
      po.lines[0].itemId,
      Number(po.lines[0].orderedQuantity),
      Number(po.lines[0].unitCost),
      Number(po.lines[0].receivedQuantity),
    ]).toEqual([f.itemId, 4, 100, 0]);
    await expect(
      later.getByRole("link", { name: replacement.documentNumber }),
    ).toHaveAttribute("href", "/en/dashboard/purchase-orders/" + po.id);
    const readOnly = await projection(observer);
    await expect(
      readOnly.getByRole("button", { name: "Review replenishment need" }),
    ).toHaveCount(0);
    await expect(
      readOnly.getByText("Available now", { exact: true }),
    ).toBeVisible();
    expect(await stockAndJournals()).toEqual(initialStock);
    await later.getByRole("link", { name: replacement.documentNumber }).click();
    await planner.waitForURL("**/dashboard/purchase-orders/" + po.id, { timeout: 420_000 });
    await expect(planner.getByRole("heading", { name: po.orderNumber, exact: true }))
      .toBeVisible({ timeout: 420_000 });
  } catch (error) {
    for (const [index, account] of accounts.entries()) {
      const page = account.pages()[0];
      if (page && !page.isClosed())
        await test.info().attach("actor-" + index + "-page", {
          contentType: "text/plain",
          body: await page
            .locator("body")
            .ariaSnapshot({ timeout: 5000 })
            .catch(() => "Page unavailable"),
        });
    }
    throw error;
  } finally {
    await Promise.all(accounts.map((ctx) => ctx.close()));
  }
});

test("reviews a bounded branch and recovers one grouped purchase draft after a lost response", async ({ browser }) => {
  test.skip(process.env.RUN_BRANCH_REPLENISHMENT_GROUP_BROWSER !== "1" || !process.env.SITE_SHORTAGE_FIRM_BROWSER_MANIFEST,
    "Requires a private fixture supplied before starting the isolated pilot app.");
  expect(await db.$queryRaw`SELECT to_regclass('site_shortage_draft_requests') IS NOT NULL AS ready`).toEqual([{ ready: true }]);
  const planner = await db.user.findFirstOrThrow({
    where: { organizationId: f.organizationId, email: f.planner.email },
    select: { roles: { select: { id: true, permissions: true, organizationId: true } } },
  });
  const role = planner.roles.find(value => value.organizationId === f.organizationId);
  if (!role) throw new Error("Missing the synthetic planner role");
  await db.role.update({ where: { id: role.id }, data: { permissions: [...new Set([...role.permissions, "inventory.items.read", "purchases.suppliers.read"])] } });

  expect(f.branchItemIds, "Use a fresh shortage browser seed").toHaveLength(3);
  const priced = f.branchItemIds.slice(0, 2);
  const levels = await db.inventoryLevel.findMany({
    where: { locationId: f.locationId, itemId: { in: f.branchItemIds }, item: { organizationId: f.organizationId } },
    select: { itemId: true, quantityOnHand: true, quantityAvailable: true, totalValue: true, reorderPointMode: true },
  });
  expect(levels.map(row => row.itemId).sort()).toEqual([...priced].sort());
  for (const row of levels) {
    expect([String(row.quantityOnHand), String(row.quantityAvailable), String(row.totalValue), row.reorderPointMode])
      .toEqual(["3", "3", "300", "INHERIT"]);
  }
  const orderScope = { organizationId: f.organizationId, locationId: f.locationId, supplierId: f.supplierId,
    lines: { some: { itemId: { in: priced } } } };
  expect(await db.purchaseOrder.count({ where: orderScope })).toBe(0);

  const session = await inventoryFixtureSession(browser, base, f.organizationId, f.planner);
  try {
    const page = await session.newPage();
    const params = new URLSearchParams({ location: f.locationId });
    for (const id of f.branchItemIds) params.append("item", id);
    await page.goto(`/en/dashboard/inventory/replenishment?${params}`, { waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: "Plan replenishment" })).toBeVisible();
    await expect(page.getByRole("row", { name: /BRANCH-MISSING/ }).getByText("Missing site balance")).toBeVisible();
    await expect(page.getByRole("row", { name: /BRANCH-A/ }).getByText("Verified shortfall")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Review a grouped purchase" })).toBeVisible();

    const taxes = page.getByLabel(/Tax rate/);
    await expect(taxes).toHaveCount(2);
    await taxes.nth(0).fill("19.25");
    await taxes.nth(1).fill("19.25");
    await page.getByRole("button", { name: "Review purchase terms" }).click();
    expect(await db.purchaseOrder.count({ where: orderScope })).toBe(0);

    let dropped = false;
    await page.route(/\/dashboard\/inventory\/replenishment(?:\?|$)/, async route => {
      const request = route.request();
      if (dropped || request.method() !== "POST" || !request.headers()["next-action"]) return route.continue();
      const response = await route.fetch();
      dropped = response.ok();
      await route.abort("failed");
    });
    await page.getByRole("button", { name: "Create purchase draft" }).click();
    await expect(page.getByText(/draft outcome is uncertain/)).toBeVisible();
    expect(dropped).toBe(true);
    const drafts = await db.purchaseOrder.findMany({
      where: orderScope, select: { id: true, orderNumber: true, status: true, lines: { select: { itemId: true } } },
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].status).toBe("DRAFT");
    expect(drafts[0].lines.map(line => line.itemId).sort()).toEqual([...priced].sort());

    await page.reload({ waitUntil: "commit" });
    await page.getByRole("button", { name: "Retry original request" }).click();
    await expect(page.getByRole("link", { name: `Open purchase order ${drafts[0].orderNumber}` }))
      .toHaveAttribute("href", `/en/dashboard/purchase-orders/${drafts[0].id}`);
    expect(await db.purchaseOrder.count({ where: orderScope })).toBe(1);
  } finally { await session.close(); }
});
