import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { inventoryFixtureSession } from "./inventory-fixture-session";
import en from "../../messages/en.json";
import fr from "../../messages/fr.json";

type Actor = { email: string; password: string };
type Shipment = { transferId: string; allocationId: string; serial: string };
type Fixture = {
  organizationId: string;
  itemId: string;
  source: string;
  destination: string;
  periodId: string;
  missing: Shipment;
  found: Shipment;
  receiver: Actor;
  manager: Actor;
  finance: Actor;
  observer: Actor;
};
let fixture: Fixture, db: PrismaClient, base: string;
test.skip(
  process.env.RUN_TRANSFER_SHORTAGE_BROWSER !== "1",
  "Requires the disposable transfer shortage fixture",
);
test.beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!),
    name = process.env.TRANSFER_BROWSER_DATABASE;
  const manifest = path.resolve(process.env.TRANSFER_BROWSER_MANIFEST!);
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()));
  expect(path.basename(manifest)).toMatch(
    /^stoquify-transfer-[a-f0-9-]+\.json$/,
  );
  expect(url.hostname).toBe("127.0.0.1");
  expect(name).toMatch(/^stoquify_transfer_test_m02c_[a-f0-9]+$/);
  expect(url.pathname).toBe("/" + name);
  const app = new URL(process.env.TRANSFER_BROWSER_BASE!);
  expect(app.hostname).toBe("127.0.0.1");
  expect(app.protocol).toBe("http:");
  base = app.origin;
  db = new PrismaClient({ datasourceUrl: url.href });
  expect(
    await db.$queryRaw<
      Array<{ name: string; port: number }>
    >`SELECT current_database() AS name, inet_server_port() AS port`,
  ).toEqual([{ name, port: Number(url.port) }]);
  fixture = JSON.parse(await readFile(manifest, "utf8"));
  const tenant = await db.organization.findUniqueOrThrow({
    where: { id: fixture.organizationId },
    select: { slug: true },
  });
  expect(tenant.slug).toMatch(/^purchase-financial-/);
});
test.afterAll(async () => {
  await db?.$disconnect();
});

async function open(
  page: Page,
  shipment: Shipment,
  locale: "en" | "fr" = "en",
) {
  await page.goto(
    "/" + locale + "/dashboard/inventory/transfers/" + shipment.transferId,
    { waitUntil: "commit" },
  );
  await expect(
    page.getByRole("region", {
      name: (locale === "fr" ? fr : en).inventoryTransferLifecycle.tracking
        .balances,
    }),
  ).toBeVisible({ timeout: 180_000 });
}
async function decision(
  page: Page,
  operation: "REPORT" | "CONFIRM" | "DISMISS" | "WRITE_OFF",
  reason: string,
  locale: "en" | "fr" = "en",
  actor?: Actor,
) {
  const copy = (locale === "fr" ? fr : en).inventoryTransferLifecycle.shortage;
  const panel = page.getByRole("region", { name: copy.title });
  const label = copy.action[operation];
  await panel.getByRole("button", { name: label, exact: true }).click();
  const form = panel.getByRole("form", { name: label, exact: true });
  await form.getByLabel(copy.reason).fill(reason);
  const submit = form.getByRole("button", { name: label, exact: true });
  await submit.click();
  if (operation === "WRITE_OFF" && actor) {
    const verify = form.getByLabel(copy.password);
    await expect(
      verify.or(panel.getByText(copy.saved, { exact: true })).first(),
    ).toBeVisible();
    if (await verify.isVisible()) {
      await verify.fill(actor.password);
      await form
        .getByRole("button", { name: copy.verify, exact: true })
        .click();
      await expect(verify).toHaveCount(0);
      await submit.click();
    }
  }
  await expect(form).toHaveCount(0, { timeout: 120_000 });
  await expect(panel.getByText(copy.saved, { exact: true })).toBeVisible();
}
async function balances() {
  const levels = await db.inventoryLevel.findMany({
    where: {
      itemId: fixture.itemId,
      locationId: { in: [fixture.source, fixture.destination] },
    },
  });
  return levels
    .sort((a, b) => a.locationId.localeCompare(b.locationId))
    .map((l) => [
      l.locationId,
      l.quantityOnHand.toString(),
      l.totalValue.toString(),
    ]);
}

test("a receiving clerk reports a missing serial, an independent manager confirms and Finance posts the original value", async ({
  browser,
}) => {
  const ctx = await Promise.all(
    [fixture.receiver, fixture.manager, fixture.finance, fixture.observer].map(
      (actor, i) =>
        inventoryFixtureSession(
          browser,
          base,
          fixture.organizationId,
          actor,
          i === 1,
        ),
    ),
  );
  try {
    const [clerk, manager, finance, observer] = await Promise.all(
      ctx.map((c) => c.newPage()),
    );
    const sample = fixture.missing,
      copy = en.inventoryTransferLifecycle.shortage;
    const before = await balances();
    await open(clerk, sample);
    await decision(
      clerk,
      "REPORT",
      "Receiving count and second count both found only S1.",
    );
    const report = await db.stockTransferShortage.findFirstOrThrow({
      where: {
        organizationId: fixture.organizationId,
        allocationId: sample.allocationId,
      },
    });
    expect(report.status).toBe("REPORTED");
    expect(report.adjustmentId).toBeNull();
    await expect(
      clerk.getByRole("button", { name: copy.action.CONFIRM }),
    ).toHaveCount(0);
    await open(observer, sample);
    await expect(
      observer.getByText(copy.status.REPORTED, { exact: false }).first(),
    ).toBeVisible();
    await expect(
      observer.getByRole("button", { name: copy.action.WRITE_OFF }),
    ).toHaveCount(0);
    await open(manager, sample, "fr");
    await decision(
      manager,
      "CONFIRM",
      "Recomptage et bordereau vérifiés. Unité S2 introuvable.",
      "fr",
    );
    expect(await balances()).toEqual(before);
    await open(finance, sample);
    await decision(
      finance,
      "WRITE_OFF",
      "Approved confirmed loss against the original XAF carrying cost.",
      "en",
      fixture.finance,
    );
    const posted = await db.stockTransferShortage.findUniqueOrThrow({
      where: { id: report.id },
      include: { journalEntry: true, adjustment: true, events: true },
    });
    expect(posted.status).toBe("WRITTEN_OFF");
    expect(posted.postedValue?.toString()).toBe("100");
    expect(posted.periodId).toBe(fixture.periodId);
    expect(posted.journalEntry).toMatchObject({
      status: "POSTED",
      currency: "XAF",
      periodId: fixture.periodId,
    });
    expect(posted.adjustmentId).toBeTruthy();
    expect(new Set(posted.events.map((e) => e.actorId)).size).toBe(3);
    expect(await balances()).toEqual(before);
    const panel = finance.getByRole("region", { name: copy.title });
    await expect(
      panel.getByText(posted.journalEntryId!, { exact: false }),
    ).toBeVisible();
    for (const event of [
      "Reported by Shortage receiver Fixture",
      "Confirmed by location_manager Fixture",
      "Write-off posted by Shortage controller Fixture",
    ]) {
      await expect(panel.getByText(event, { exact: true })).toBeVisible();
    }
    await expect(finance.getByText(copy.closedWithLoss)).toBeVisible();
  } finally {
    await Promise.all(ctx.map((c) => c.close()));
  }
});

test("a reported unit found before write-off can be received normally", async ({
  browser,
}) => {
  const receiver = await inventoryFixtureSession(
    browser,
    base,
    fixture.organizationId,
    fixture.receiver,
  );
  const manager = await inventoryFixtureSession(
    browser,
    base,
    fixture.organizationId,
    fixture.manager,
    true,
  );
  try {
    const page = await receiver.newPage(),
      sample = fixture.found,
      copy = en.inventoryTransferLifecycle;
    await open(page, sample);
    await decision(
      page,
      "REPORT",
      "Unit missing from the first count. Checking the second pallet.",
    );
    await page
      .getByRole("button", { name: copy.operation.RECEIVE, exact: true })
      .click();
    const form = page.getByRole("region", {
      name: copy.operation.RECEIVE,
      exact: true,
    });
    await form
      .getByRole("checkbox", { name: new RegExp(sample.serial) })
      .check();
    await form.getByRole("checkbox", { name: /Receiving site/i }).check();
    await form
      .getByRole("button", { name: copy.operation.RECEIVE, exact: true })
      .click();
    await expect(form).toHaveCount(0, { timeout: 120_000 });
    const held = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: sample.allocationId },
      include: { serial: true },
    });
    expect(held.receivedQuantity.toString()).toBe("1");
    expect(held.disposedQuantity.toString()).toBe("0");
    expect(held.serial).toMatchObject({
      locationId: fixture.destination,
      status: "AVAILABLE",
    });
    const loss = await db.stockTransferShortage.findFirstOrThrow({
      where: { allocationId: sample.allocationId },
    });
    expect(loss.journalEntryId).toBeNull();
    const review = await manager.newPage();
    await open(review, sample, "fr");
    await expect(
      review.getByRole("button", {
        name: fr.inventoryTransferLifecycle.shortage.action.CONFIRM,
      }),
    ).toHaveCount(0);
    await decision(
      review,
      "DISMISS",
      "Le second colis est arrivé. S3 a été reçu.",
      "fr",
    );
    const closed = await db.stockTransferShortage.findUniqueOrThrow({
      where: { id: loss.id },
      include: { events: true },
    });
    expect(closed).toMatchObject({
      status: "DISMISSED",
      adjustmentId: null,
      journalEntryId: null,
    });
    expect(closed.events.map((e) => e.operation).sort()).toEqual([
      "DISMISS",
      "REPORT",
    ]);
  } finally {
    await Promise.all([receiver.close(), manager.close()]);
  }
});
