import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/prisma/db";
import { hashPassword } from "@/lib/password";
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service";
import {
  confirmPurchaseReceiving,
  previewPurchaseReceiving,
} from "@/services/purchase-order/purchase-receiving-workbench.service";
import { approvedOrder, fixture } from "./purchase-commercial-basis.fixture";
import { createStockTransfer } from "../inventory-transfer.service";
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service";

// Opt-in setup for the authenticated browser spec. Every write belongs to a new synthetic tenant.
const setup = process.env.RUN_TRANSFER_BROWSER_FIXTURE === "1" ? it : it.skip;
setup(
  "prepares a fresh transfer containment browser tenant on the selected disposable database",
  async () => {
    const target = new URL(process.env.DATABASE_URL!);
    const expectedDatabase = process.env.TRANSFER_BROWSER_DATABASE;
    const manifest = process.env.TRANSFER_BROWSER_MANIFEST!;
    expect(target.hostname).toBe("127.0.0.1");
    expect(expectedDatabase).toMatch(
      /^stoquify_(?:pos_audit|transfer_test)_[a-z0-9_]+$/,
    );
    expect(target.pathname).toBe("/" + expectedDatabase);
    expect(path.dirname(path.resolve(manifest))).toBe(path.resolve(tmpdir()));
    expect(path.basename(manifest)).toMatch(
      /^stoquify-transfer-[a-f0-9-]+\.json$/,
    );
    const [identity] = await db.$queryRaw<
      Array<{ name: string; port: number }>
    >`SELECT current_database() AS name, inet_server_port() AS port`;
    expect(identity).toEqual({
      name: expectedDatabase,
      port: Number(target.port),
    });
    const f = await fixture();
    const { organizationId } = f;
    const common = [
      "dashboard.read",
      "locations.read",
      "TRANSFERS_READ",
      "inventory.levels.read",
      "inventory.stock.transfer",
    ];
    async function login(
      actorId: string,
      permissions: string[],
      code: string = randomUUID(),
    ) {
      const role = await db.role.create({
        data: {
          organizationId,
          code,
          nameEn: "Transfer fixture",
          permissions,
        },
      });
      const password = randomUUID() + "aA9!";
      const hash = await hashPassword(password);
      const { email } = await db.user.update({
        where: { id: actorId },
        data: { roles: { connect: { id: role.id } }, password: hash },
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
      return { email, password };
    }
    const clerk = await login(f.buyer.actorId, common);
    const supervisor = await login(f.reviewer.actorId, [
      ...common,
      "inventory.transfer.approve",
    ]);
    const deniedUser = await db.user.create({
      data: {
        organizationId,
        email: randomUUID() + "@example.invalid",
        firstName: "Denied",
        lastName: "Fixture",
        emailVerified: true,
        isVerified: true,
        mfaBackupCodes: [],
      },
    });
    const denied = await login(deniedUser.id, ["dashboard.read"]);
    const siteB = await db.location.create({
      data: {
        organizationId,
        code: randomUUID(),
        name: "M01 receiving site",
        type: "STORE",
      },
    });
    let sourceManager;
    if (process.env.RUN_TRANSFER_TRACKING_BROWSER === "1") {
      const viewer = await db.user.create({
        data: {
          organizationId,
          email: randomUUID() + "@example.invalid",
          firstName: "Source manager",
          lastName: "Fixture",
          emailVerified: true,
          isVerified: true,
          mfaBackupCodes: [],
        },
      });
      sourceManager = await login(viewer.id, common, "location_manager");
      await db.location.update({
        where: { id: f.locationId },
        data: { managerId: viewer.id },
      });
    }
    const expiry = new Date(Date.now() + 90 * 86400000)
      .toISOString()
      .slice(0, 10);
    async function transfer(
      kind:
        | "nativeLot"
        | "native"
        | "plain"
        | "tracked"
        | "verified"
        | "ambiguous"
        | "completed",
    ) {
      const tracked = kind !== "plain";
      const item = await db.item.create({
        data: {
          organizationId,
          sku: "M01-" + kind,
          slug: randomUUID(),
          nameEn: "M01 " + kind,
          imageUrls: [],
          trackInventory: true,
          trackSerialNumbers: tracked && kind !== "nativeLot",
          trackBatches: tracked,
          trackExpiry: tracked,
          sellingPrice: 150,
          costPrice: 100,
        },
      });
      const serials = (kind === "native" ? ["1", "2", "3"] : ["1", "2"]).map(
        (suffix) => kind + "-" + suffix,
      );
      async function receiveStock(quantity: number, discount: number) {
        const order = await approvedOrder(
          { ...f, itemId: item.id },
          discount,
          0,
        );
        const draft = {
          kind: "receive" as const,
          orderId: order.id,
          locationId: f.locationId,
          supplierDeliveryReference: randomUUID(),
          inspectionOutcome: "PASSED" as const,
          items: [
            {
              lineId: order.lines[0].id,
              receivedQuantity: quantity,
              ...(tracked
                ? {
                    ...(kind !== "nativeLot" ? { serialNumbers: serials } : {}),
                    batchNumber: kind,
                    expiryDate: expiry,
                  }
                : {}),
            },
          ],
        };
        const preview = await previewPurchaseReceiving(draft, f.reviewer);
        await confirmPurchaseReceiving(
          {
            draft,
            expectedRevision: preview.revision,
            idempotencyKey: randomUUID(),
          },
          f.reviewer,
        );
      }
      await receiveStock(serials.length, 0);
      if (kind === "nativeLot") await receiveStock(1, 0.1);
      const created = await createStockTransfer({
        organizationId,
        createdById: f.buyer.actorId,
        fromLocationId: f.locationId,
        toLocationId: siteB.id,
        lines: [
          { itemId: item.id, requestedQuantity: kind === "nativeLot" ? 3 : 2 },
        ],
      });
      let row = created.transfer;
      if (kind !== "plain" && kind !== "native" && kind !== "nativeLot") {
        for (const operation of ["SUBMIT", "APPROVE"] as const) {
          const actorId =
            operation === "SUBMIT" ? f.buyer.actorId : f.reviewer.actorId;
          row = (
            await transitionStockTransfer({
              operation,
              actorId,
              organizationId,
              transferId: row.id,
              requestId: randomUUID(),
              expectedUpdatedAt: row.updatedAt.toISOString(),
            })
          ).transfer;
        }
      }
      // Insert pre-containment records as they could exist on upgrade. Only the verified example
      // has original dispatch-identifying movement evidence. Never repair missing evidence in place.
      if (kind === "verified" || kind === "ambiguous" || kind === "completed") {
        await db.$transaction(async (tx) => {
          const at = new Date();
          const requestId = randomUUID();
          const payload = {
            organizationId,
            transferId: row.id,
            operation: "DISPATCH",
            actorId: f.buyer.actorId,
            locationId: f.locationId,
            expectedUpdatedAt: row.updatedAt.toISOString(),
            requestId,
            lines: [],
          };
          const { event } = await recordBusinessEventInTx(tx, {
            organizationId,
            actorId: f.buyer.actorId,
            locationId: f.locationId,
            eventType: "stock.transfer.dispatched",
            eventSource: "INTERNAL",
            sourceType: "STOCK_TRANSFER",
            sourceId: row.id,
            occurredAt: at,
            payload,
            documentHash: hashBusinessPayload(payload),
            idempotencyKey: `stock-transfer:${row.id}:command:${requestId}`,
          });
          const completed = kind === "completed";
          await tx.stockTransferLine.update({
            where: { id: row.lines[0].id },
            data: {
              shippedQuantity: 2,
              receivedQuantity: completed ? 2 : 0,
              unitCost: 100,
            },
          });
          await tx.stockTransfer.update({
            where: { id: row.id },
            data: {
              status: completed ? "COMPLETED" : "IN_TRANSIT",
              actualDate: completed ? at : null,
            },
          });
          await tx.inventoryLevel.update({
            where: {
              itemId_locationId: { itemId: item.id, locationId: f.locationId },
            },
            data: { quantityOnHand: 0, quantityAvailable: 0, totalValue: 0 },
          });
          await tx.inventoryLevel.create({
            data: {
              itemId: item.id,
              locationId: siteB.id,
              quantityInTransit: completed ? 0 : 2,
              quantityOnHand: completed ? 2 : 0,
              quantityAvailable: completed ? 2 : 0,
              totalValue: completed ? 200 : 0,
              averageCost: completed ? 100 : 0,
            },
          });
          const reference = {
            organizationId,
            itemId: item.id,
            createdById: f.buyer.actorId,
            unitCost: 100,
            totalCost: 200,
            referenceType: "STOCK_TRANSFER" as const,
            referenceId: row.id,
            referenceNumber: row.transferNumber,
            effectiveAt: at,
            recordedAt: at,
            timeProvenance: "EXPLICIT_SOURCE_TIME" as const,
          };
          await tx.inventoryTransaction.create({
            data: {
              ...reference,
              type: "TRANSFER_OUT",
              locationId: f.locationId,
              quantity: -2,
              balanceAfter: 0,
              notes: `Transfer dispatch line:${row.lines[0].id} event:${event.id}`,
              ...(kind === "verified"
                ? {
                    serialNumbers: serials,
                    batchNumber: kind,
                    expiryDate: new Date(expiry + "T00:00:00Z"),
                  }
                : {}),
            },
          });
          if (completed)
            await tx.inventoryTransaction.create({
              data: {
                ...reference,
                type: "TRANSFER_IN",
                locationId: siteB.id,
                quantity: 2,
                balanceAfter: 2,
              },
            });
          await markBusinessEventAppliedInTx(tx, organizationId, event.id);
        });
      }
      return {
        id: row.id,
        number: row.transferNumber,
        itemId: item.id,
        sku: item.sku,
        expiryDate: expiry,
      };
    }
    const transfers = {
      plain: await transfer("plain"),
      tracked: await transfer("tracked"),
      verified: await transfer("verified"),
      ambiguous: await transfer("ambiguous"),
      completed: await transfer("completed"),
    };
    await writeFile(
      manifest,
      JSON.stringify({
        organizationId,
        source: f.locationId,
        destination: siteB.id,
        clerk,
        supervisor,
        denied,
        sourceManager,
        transfers,
        destinationName: siteB.name,
        ...(process.env.RUN_TRANSFER_TRACKING_BROWSER === "1"
          ? {
              native: await transfer("native"),
              nativeLot: await transfer("nativeLot"),
            }
          : {}),
      }),
      { flag: "wx", mode: 0o600 },
    );
  },
  180000,
);
afterAll(async () => {
  await db.$disconnect();
});
