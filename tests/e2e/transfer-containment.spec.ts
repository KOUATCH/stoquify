import { expect, test, type Browser, type Page } from "@playwright/test";
import { inventoryFixtureSession } from "./inventory-fixture-session";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import en from "../../messages/en.json";
import fr from "../../messages/fr.json";

type Actor = { email: string; password: string };
type Sample = { id: string; number: string; itemId: string; sku: string };
type Setup = {
  organizationId: string;
  source: string;
  destination: string;
  clerk: Actor;
  supervisor: Actor;
  sourceManager?: Actor;
  denied: Actor;
  native?: Sample & { expiryDate: string };
  nativeLot?: Sample & { expiryDate: string };
  destinationName?: string;
  transfers: Record<
    "plain" | "tracked" | "verified" | "ambiguous" | "completed",
    Sample
  >;
};
let fixture: Setup, db: PrismaClient, base: string;
const manifest = process.env.TRANSFER_BROWSER_MANIFEST;
test.skip(!manifest, "Requires the disposable transfer browser fixture");
test.beforeAll(async () => {
  expect(path.dirname(path.resolve(manifest!))).toBe(path.resolve(tmpdir()));
  expect(path.basename(manifest!)).toMatch(
    /^stoquify-transfer-[a-f0-9-]+\.json$/,
  );
  const app = new URL(process.env.TRANSFER_BROWSER_BASE!);
  expect(app.protocol).toBe("http:");
  expect(app.hostname).toBe("127.0.0.1");
  base = app.origin;
  const database = new URL(process.env.DATABASE_URL!);
  expect(database.hostname).toBe("127.0.0.1");
  const name = process.env.TRANSFER_BROWSER_DATABASE;
  expect(name).toMatch(/^stoquify_(?:pos_audit|transfer_test)_[a-z0-9_]+$/);
  expect(database.pathname).toBe("/" + name);
  db = new PrismaClient({ datasourceUrl: database.href });
  const [identity] = await db.$queryRaw<
    Array<{ name: string; port: number }>
  >`SELECT current_database() AS name, inet_server_port() AS port`;
  expect(identity).toEqual({ name, port: Number(database.port) });
  fixture = JSON.parse(await readFile(manifest!, "utf8"));
  const tenant = await db.organization.findUniqueOrThrow({
    where: { id: fixture.organizationId },
    select: { slug: true },
  });
  expect(tenant.slug).toMatch(/^purchase-financial-/);
});
test.afterAll(async () => {
  await db?.$disconnect();
});

function signedIn(browser: Browser, actor: Actor, mobile = false) {
  return inventoryFixtureSession(browser, base, fixture.organizationId, actor, mobile);
}
async function open(page: Page, row: Sample, locale: "en" | "fr" = "en") {
  await page.goto(`/${locale}/dashboard/inventory/transfers/${row.id}`, {
    waitUntil: "commit",
  });
  await expect(
    page.getByRole("heading", { name: row.number, exact: true }),
  ).toBeVisible({ timeout: 150_000 });
}
async function execute(page: Page, label: string, quantity?: string) {
  await page.getByRole("button", { name: label, exact: true }).click();
  const panel = page.getByRole("region", { name: label, exact: true });
  if (quantity) await panel.getByRole("spinbutton").fill(quantity);
  const check = panel.getByRole("checkbox");
  const confirm = panel.getByRole("button", { name: label, exact: true });
  if (quantity) {
    await check.focus();
    await check.press("Space");
    await expect(check).toBeChecked();
    await confirm.focus();
    await confirm.press("Enter");
  } else {
    if (await check.count()) await check.check();
    await confirm.click();
  }
  await expect(panel).toHaveCount(0, { timeout: 120_000 });
}
async function position(row: Sample) {
  const levels = await db.inventoryLevel.findMany({
    where: {
      itemId: row.itemId,
      locationId: { in: [fixture.source, fixture.destination] },
    },
  });
  const level = (id: string) => levels.find((l) => l.locationId === id);
  return {
    source: Number(level(fixture.source)?.quantityOnHand ?? 0),
    dest: Number(level(fixture.destination)?.quantityOnHand ?? 0),
    transit: Number(level(fixture.destination)?.quantityInTransit ?? 0),
    value: Number(level(fixture.destination)?.totalValue ?? 0),
    movements: await db.inventoryTransaction.count({
      where: {
        organizationId: fixture.organizationId,
        referenceType: "STOCK_TRANSFER",
        referenceId: row.id,
      },
    }),
  };
}

test("the signed-in dispatcher sees a tracked line blocked before posting", async ({
  browser,
}) => {
  const ctx = await signedIn(browser, fixture.clerk);
  try {
    const page = await ctx.newPage(),
      row = fixture.transfers.tracked;
    await open(page, row);
    await expect(
      page.getByRole("button", {
        name: en.inventoryTransferLifecycle.operation.DISPATCH,
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      page.getByText(/serial|custody|traceability/i).first(),
    ).toBeVisible();
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByRole("heading", { name: row.number })).toBeVisible();
    expect(await position(row)).toEqual({
      source: 2,
      dest: 0,
      transit: 0,
      value: 0,
      movements: 0,
    });
  } finally {
    await ctx.close();
  }
});

test("independent approval and two mobile receipts preserve two units and XAF 200", async ({
  browser,
}) => {
  const from = await signedIn(browser, fixture.clerk),
    to = await signedIn(browser, fixture.supervisor, true);
  try {
    const clerk = await from.newPage(),
      receiver = await to.newPage(),
      row = fixture.transfers.plain;
    await open(clerk, row);
    await execute(clerk, en.inventoryTransferLifecycle.operation.SUBMIT);
    await expect(
      clerk.getByRole("button", {
        name: en.inventoryTransferLifecycle.operation.APPROVE,
      }),
    ).toHaveCount(0);
    await open(receiver, row, "fr");
    await execute(receiver, fr.inventoryTransferLifecycle.operation.APPROVE);
    await clerk
      .getByRole("button", {
        name: en.inventoryTransferLifecycle.refresh,
        exact: true,
      })
      .click();
    await execute(clerk, en.inventoryTransferLifecycle.operation.DISPATCH);
    await receiver
      .getByRole("button", {
        name: fr.inventoryTransferLifecycle.refresh,
        exact: true,
      })
      .click();
    await execute(
      receiver,
      fr.inventoryTransferLifecycle.operation.RECEIVE,
      "1",
    );
    expect(await position(row)).toEqual({
      source: 0,
      dest: 1,
      transit: 1,
      value: 100,
      movements: 2,
    });
    await expect(receiver.locator('li[aria-current="step"]')).toContainText(
      fr.inventoryTransferLifecycle.status.PARTIALLY_RECEIVED,
    );
    await execute(
      receiver,
      fr.inventoryTransferLifecycle.operation.RECEIVE,
      "1",
    );
    expect(await position(row)).toEqual({
      source: 0,
      dest: 2,
      transit: 0,
      value: 200,
      movements: 3,
    });
    await expect(receiver.locator('li[aria-current="step"]')).toContainText(
      fr.inventoryTransferLifecycle.status.COMPLETED,
    );
    await expect(
      receiver.getByRole("button", {
        name: fr.inventoryTransferLifecycle.operation.RECEIVE,
      }),
    ).toHaveCount(0);
    expect(
      (await db.stockTransfer.findUniqueOrThrow({ where: { id: row.id } }))
        .status,
    ).toBe("COMPLETED");
  } finally {
    await Promise.all([from.close(), to.close()]);
  }
});

test("a role without inventory read cannot open transfer detail", async ({
  browser,
}) => {
  const ctx = await signedIn(browser, fixture.denied);
  try {
    const page = await ctx.newPage(),
      row = fixture.transfers.tracked;
    await page.goto("/en/dashboard/inventory/transfers/" + row.id, {
      waitUntil: "commit",
    });
    await expect(
      page
        .getByText(
          /not available for this role|access is unavailable|permission required/i,
        )
        .first(),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: row.number })).toHaveCount(
      0,
    );
  } finally {
    await ctx.close();
  }
});

for (const kind of ["verified", "ambiguous", "completed"] as const) {
  test(
    "supervised investigation of a " + kind + " legacy transfer",
    async ({ browser }) => {
      const from = await signedIn(browser, fixture.clerk),
        to = await signedIn(browser, fixture.supervisor, true);
      try {
        const row = fixture.transfers[kind],
          page = await from.newPage(),
          manager = await to.newPage();
        const before = await position(row);
        await open(page, row);
        const request = page.getByRole("region", {
          name: "Custody review",
          exact: true,
        });
        await request
          .locator("#transfer-custody-notes")
          .fill("Original delivery reviewed at the receiving desk.");
        await request
          .getByRole("button", { name: "Request custody review", exact: true })
          .click();
        const countEvents = (eventType: string) =>
          db.businessEvent.count({
            where: {
              organizationId: fixture.organizationId,
              sourceId: row.id,
              eventType,
              status: "APPLIED",
            },
          });
        await expect
          .poll(() => countEvents("stock.transfer.custody_review_requested"))
          .toBe(1);
        expect(await position(row)).toEqual(before);
        await open(manager, row, "fr");
        const review = manager.getByRole("region", {
          name: "Contrôle de traçabilité",
          exact: true,
        });
        await expect(review).toBeVisible();
        const complete = review.getByRole("button", {
          name: "Valider la réception vérifiée",
          exact: true,
        });
        if (kind === "verified") {
          await review
            .locator("#transfer-custody-notes")
            .fill("Identités et quantités vérifiées à la réception.");
          await review.locator("#transfer-custody-confirm").check();
          await complete.click();
          await expect
            .poll(() => countEvents("stock.transfer.custody_completed"))
            .toBe(1);
          expect(await position(row)).toEqual({
            source: 0,
            dest: 2,
            transit: 0,
            value: 200,
            movements: 2,
          });
          expect(
            await db.serialNumber.count({
              where: {
                organizationId: fixture.organizationId,
                itemId: row.itemId,
                locationId: fixture.destination,
              },
            }),
          ).toBe(2);
          await open(manager, row, "fr");
          await expect(complete).toHaveCount(0);
        } else {
          await expect(complete).toHaveCount(0);
          await review
            .locator("#transfer-custody-notes")
            .fill(
              "Conclusion indépendante : conserver les preuves et les soldes existants.",
            );
          await review.locator("#transfer-custody-confirm").check();
          await review
            .getByRole("button", {
              name: "Consigner la conclusion",
              exact: true,
            })
            .click();
          await expect
            .poll(() => countEvents("stock.transfer.custody_finding"))
            .toBe(1);
          await expect(
            review.getByText(/Conclusion indépendante/).first(),
          ).toBeVisible();
          await open(page, row);
          await expect(
            page.getByRole("button", {
              name: "Request custody review",
              exact: true,
            }),
          ).toHaveCount(0);
          expect(await position(row)).toEqual(before);
          expect(await countEvents("stock.transfer.custody_completed")).toBe(0);
        }
      } finally {
        await from.close();
        await to.close();
      }
    },
  );
}

test("the dispatcher can create a tracked draft without moving any stock", async ({
  browser,
}) => {
  const ctx = await signedIn(browser, fixture.clerk);
  try {
    const page = await ctx.newPage();
    const row = fixture.transfers.tracked;
    const notes = "Draft created at the warehouse " + randomUUID();
    const sites = await db.location.findMany({
      where: {
        organizationId: fixture.organizationId,
        id: { in: [fixture.source, fixture.destination] },
      },
      select: { id: true, name: true },
    });
    const siteName = (id: string) => sites.find((site) => site.id === id)!.name;
    const before = await position(row);
    await page.goto("/en/dashboard/inventory/transfers/create", {
      waitUntil: "commit",
    });
    const form = page.getByRole("region", {
      name: en.inventoryTransferCreate.title,
    });
    await form.locator("#transfer-source").click();
    await page
      .getByRole("option", { name: siteName(fixture.source), exact: true })
      .click();
    await form.locator("#transfer-destination").click();
    await page
      .getByRole("option", { name: siteName(fixture.destination), exact: true })
      .click();
    await form.locator("#transfer-search").fill(row.sku);
    await form.locator("#transfer-item").click();
    await page.getByRole("option").filter({ hasText: row.sku }).click();
    await form.locator("#transfer-quantity").fill("1");
    await form
      .getByRole("button", {
        name: en.inventoryTransferCreate.add,
        exact: true,
      })
      .click();
    await form.locator("#transfer-notes").fill(notes);
    await form
      .getByRole("button", {
        name: en.inventoryTransferCreate.create,
        exact: true,
      })
      .click();
    await expect
      .poll(() =>
        db.stockTransfer.count({
          where: { organizationId: fixture.organizationId, notes },
        }),
      )
      .toBe(1);
    const draft = await db.stockTransfer.findFirstOrThrow({
      where: { organizationId: fixture.organizationId, notes },
      include: { lines: true },
    });
    await expect(
      page.getByRole("heading", { name: draft.transferNumber, exact: true }),
    ).toBeVisible();
    expect(draft.status).toBe("DRAFT");
    expect(draft.lines).toHaveLength(1);
    expect(draft.lines[0].itemId).toBe(row.itemId);
    expect(await position({ ...row, id: draft.id })).toEqual({
      ...before,
      movements: 0,
    });
  } finally {
    await ctx.close();
  }
});

test("tracked custody keeps XAF 300 across two sites and transit", async ({
  browser,
}) => {
  test.skip(!fixture.native, "Requires the opt-in tracked-transfer fixture");
  const row = fixture.native!;
  const from = await signedIn(browser, fixture.clerk);
  const to = await signedIn(browser, fixture.supervisor, true);
  try {
    const clerk = await from.newPage();
    const receiver = await to.newPage();
    await open(clerk, row);
    const submit = en.inventoryTransferLifecycle.operation.SUBMIT;
    await clerk.getByRole("button", { name: submit, exact: true }).click();
    const panel = clerk.getByRole("region", { name: submit, exact: true });
    await panel.getByLabel("Lot number", { exact: true }).fill("native");
    await panel.getByLabel("Expiry date", { exact: true }).fill(row.expiryDate);
    const serialInput = panel.getByLabel("Serial numbers, one per line");
    await serialInput.fill("native-1\nunknown-serial");
    const save = panel.getByRole("button", { name: submit, exact: true });
    await save.click();
    await expect(panel.getByRole("alert")).toBeVisible();
    expect((await position(row)).source).toBe(3);
    await serialInput.fill("native-1\nnative-2");
    await save.click();
    await expect(panel).toHaveCount(0, { timeout: 120_000 });
    await open(receiver, row, "fr");
    const approve = fr.inventoryTransferLifecycle.operation.APPROVE;
    await receiver.getByRole("button", { name: approve, exact: true }).click();
    const approval = receiver.getByRole("region", {
      name: approve,
      exact: true,
    });
    await expect(approval.getByText(/native-1, native-2/)).toBeVisible();
    await approval
      .getByRole("button", { name: approve, exact: true })
      .press("Enter");
    await expect(approval).toHaveCount(0, { timeout: 120_000 });
    await clerk
      .getByRole("button", { name: en.inventoryTransferLifecycle.refresh })
      .click();
    await execute(clerk, en.inventoryTransferLifecycle.operation.DISPATCH);
    const ledger = clerk.getByRole("region", {
      name: en.inventoryTransferLifecycle.tracking.balances,
    });
    await expect(
      ledger.getByText(/In transit: 1 · 100(?:\.00)? XAF/),
    ).toHaveCount(2);
    const source = await db.inventoryLevel.findUniqueOrThrow({
      where: {
        itemId_locationId: { itemId: row.itemId, locationId: fixture.source },
      },
    });
    expect([Number(source.quantityOnHand), Number(source.totalValue)]).toEqual([
      1, 100,
    ]);
    await receiver
      .getByRole("button", { name: fr.inventoryTransferLifecycle.refresh })
      .click();
    const custody = receiver.getByRole("region", {
      name: fr.inventoryTransferLifecycle.tracking.balances,
    });
    for (const [index, serial] of ["native-1", "native-2"].entries()) {
      const receive = fr.inventoryTransferLifecycle.operation.RECEIVE;
      await receiver
        .getByRole("button", { name: receive, exact: true })
        .click();
      const receipt = receiver.getByRole("region", {
        name: receive,
        exact: true,
      });
      await receipt
        .getByRole("checkbox", { name: new RegExp(serial) })
        .press("Space");
      await receipt
        .getByRole("checkbox", { name: new RegExp(fixture.destinationName!) })
        .check();
      await receipt
        .getByRole("button", { name: receive, exact: true })
        .press("Enter");
      await expect(receipt).toHaveCount(0, { timeout: 120_000 });
      const n = index + 1;
      const current = await position(row);
      expect([
        current.source,
        current.dest,
        current.transit,
        current.value,
      ]).toEqual([1, n, 2 - n, n * 100]);
      await expect(
        custody.getByText(/En transit\s*:\s*1 · 100(?:\.00)? XAF/),
      ).toHaveCount(2 - n);
      await expect(
        custody.getByText(/Réceptionné\s*:\s*1 · 100(?:\.00)? XAF/),
      ).toHaveCount(n);
      const registry = await db.serialNumber.findMany({
        where: { itemId: row.itemId, organizationId: fixture.organizationId },
        orderBy: { serialNumber: "asc" },
        select: { locationId: true, status: true },
      });
      expect(registry.map((s) => [s.locationId, s.status])).toEqual([
        [fixture.destination, "AVAILABLE"],
        [
          n === 1 ? null : fixture.destination,
          n === 1 ? "IN_TRANSIT" : "AVAILABLE",
        ],
        [fixture.source, "AVAILABLE"],
      ]);
    }
    const scoped = await signedIn(browser, fixture.sourceManager!);
    try {
      const manager = await scoped.newPage();
      await open(manager, row);
      const overview = manager.getByRole("region", {
        name: en.inventoryTransferLifecycle.tracking.balances,
      });
      await expect(
        overview.getByText(/Current stock at Fixture location/),
      ).toBeVisible();
      await expect(
        overview.getByText(/Current stock at M01 receiving site/),
      ).toHaveCount(0);
      await expect(
        overview.getByText(/Received: 1 · 100(?:\.00)? XAF/),
      ).toHaveCount(2);
    } finally {
      await scoped.close();
    }
    const finalEvidence = await db.stockTransferAllocation.findMany({
      where: { organizationId: fixture.organizationId, transferId: row.id },
      select: {
        dispatchMovementId: true,
        receipts: { select: { movementId: true } },
      },
    });
    const outbound = finalEvidence[0].dispatchMovementId;
    expect(finalEvidence).toHaveLength(2);
    for (const identity of ["native-1", "native-2"]) {
      const card = custody
        .getByRole("listitem")
        .filter({ has: receiver.getByText(new RegExp("^" + identity + " ·")) })
        .first();
      await card
        .getByText(fr.inventoryTransferLifecycle.tracking.movements, {
          exact: true,
        })
        .click();
      await expect(card.getByText(outbound, { exact: false })).toBeVisible();
    }
    for (const allocation of finalEvidence) {
      expect(allocation.receipts).toHaveLength(1);
      await expect(
        custody.getByText(allocation.receipts[0].movementId, { exact: false }),
      ).toBeVisible();
    }
  } finally {
    await Promise.all([from.close(), to.close()]);
  }
});

test("tracked custody keeps the original lot value through two receipts", async ({
  browser,
}) => {
  test.skip(!fixture.nativeLot, "Requires the opt-in lot fixture");
  const row = fixture.nativeLot!;
  const source = await signedIn(browser, fixture.clerk);
  const destination = await signedIn(browser, fixture.supervisor, true);
  try {
    const clerk = await source.newPage();
    const receiver = await destination.newPage();
    await open(clerk, row);
    const { operation, refresh } = en.inventoryTransferLifecycle;
    await clerk
      .getByRole("button", { name: operation.SUBMIT, exact: true })
      .click();
    const form = clerk.getByRole("region", {
      name: operation.SUBMIT,
      exact: true,
    });
    await form.getByLabel("Lot number", { exact: true }).fill("nativeLot");
    await form.getByLabel("Expiry date", { exact: true }).fill(row.expiryDate);
    await form.getByLabel("Quantity from this lot").fill("3");
    await form
      .getByRole("button", { name: operation.SUBMIT, exact: true })
      .click();
    await expect(form).toHaveCount(0, { timeout: 120_000 });
    await open(receiver, row, "fr");
    await execute(receiver, fr.inventoryTransferLifecycle.operation.APPROVE);
    await clerk.getByRole("button", { name: refresh }).click();
    await execute(clerk, operation.DISPATCH);
    await receiver
      .getByRole("button", { name: fr.inventoryTransferLifecycle.refresh })
      .click();
    const label = fr.inventoryTransferLifecycle.operation.RECEIVE;
    const balances = receiver.getByRole("region", {
      name: fr.inventoryTransferLifecycle.tracking.balances,
    });
    await expect(
      balances.getByText(/En transit\s*:\s*3 · 299\.99 XAF/),
    ).toBeVisible();
    const organizationId = fixture.organizationId;
    const held = await position(row);
    const changed = await db.organization.updateMany({
      where: { id: organizationId, currency: "XAF" },
      data: { currency: "EUR" },
    });
    expect(changed.count).toBe(1);
    try {
      await receiver
        .getByRole("button", { name: fr.inventoryTransferLifecycle.refresh })
        .click();
      await expect(balances.getByText(/devise/i)).toBeVisible();
      await expect(
        receiver.getByRole("button", { name: label, exact: true }),
      ).toHaveCount(0);
      expect(await position(row)).toEqual(held);
    } finally {
      await db.organization.updateMany({
        where: { id: organizationId, currency: "EUR" },
        data: { currency: "XAF" },
      });
    }
    await receiver
      .getByRole("button", { name: fr.inventoryTransferLifecycle.refresh })
      .click();
    for (const [quantity, transit, value] of [
      [2, 1, 199.99],
      [1, 0, 299.99],
    ]) {
      await receiver.getByRole("button", { name: label, exact: true }).click();
      const receipt = receiver.getByRole("region", {
        name: label,
        exact: true,
      });
      const count = receipt.getByRole("spinbutton", { name: /nativeLot/ });
      await count.fill("4");
      await receipt.getByRole("checkbox").check();
      const save = receipt.getByRole("button", { name: label, exact: true });
      await expect(save).toBeDisabled();
      await count.fill(String(quantity));
      await save.press("Enter");
      await expect(receipt).toHaveCount(0, { timeout: 120_000 });
      const current = await position(row);
      expect([
        current.source,
        current.dest,
        current.transit,
        current.value,
      ]).toEqual([0, 3 - transit, transit, value]);
    }
    await expect(
      balances.getByText(/Réceptionné\s*:\s*3 · 299\.99 XAF/),
    ).toBeVisible();
    await balances
      .getByText(fr.inventoryTransferLifecycle.tracking.movements, {
        exact: true,
      })
      .click();
    await expect(
      balances.getByText(/Reçu\s*:\s*2 · 199\.99 XAF/),
    ).toBeVisible();
    await expect(
      balances.getByText(/Reçu\s*:\s*1 · 100\.00 XAF/),
    ).toBeVisible();
  } finally {
    await Promise.all([source.close(), destination.close()]);
  }
});
