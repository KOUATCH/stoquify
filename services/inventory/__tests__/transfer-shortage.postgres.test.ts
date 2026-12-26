import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/prisma/db";
import { transferInclude } from "../inventory-transfer.service";
import {
  recordTransferShortage,
  readTransferShortages,
} from "../transfer-shortage.service";
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service";
import {
  command,
  serialGroup,
  lot,
  expiry,
} from "./tracked-stock-transfer.fixture";
import {
  shortageWarehouse,
  transferShortageFixture,
} from "./transfer-shortage.fixture";

type Scope = Parameters<typeof recordTransferShortage>[1];
type Change = Parameters<typeof recordTransferShortage>[0];
type Target = { transferId: string; allocationId: string };
async function current(organizationId: string, transferId: string) {
  return db.stockTransfer.findFirstOrThrow({
    where: { organizationId, id: transferId },
    include: transferInclude,
  });
}
async function intent(
  ref: Target,
  scope: Scope,
  operation: Change["operation"],
  caseId?: string,
  quantity = "1",
): Promise<Change> {
  const { updatedAt } = await current(scope.organizationId, ref.transferId);
  return {
    organizationId: scope.organizationId,
    transferId: ref.transferId,
    allocationId: ref.allocationId,
    operation,
    ...(caseId ? { caseId } : {}),
    ...(operation === "REPORT" ? { quantity } : {}),
    expectedUpdatedAt: updatedAt.toISOString(),
    requestId: randomUUID(),
    reason: "Independent physical tally and signed delivery note: " + operation,
  };
}
async function confirm(
  ref: Target,
  f: { receiver: Scope; manager: Scope },
  qty = "1",
) {
  const report = await recordTransferShortage(
    await intent(ref, f.receiver, "REPORT", undefined, qty),
    f.receiver,
  );
  await recordTransferShortage(
    await intent(ref, f.manager, "CONFIRM", report.caseId),
    f.manager,
  );
  return report.caseId;
}
async function retainedClose(
  organizationId: string,
  periodId: string,
  actorId: string,
) {
  const run = await db.closeRun.create({
    data: {
      organizationId,
      periodId,
      status: "CERTIFIED",
      readinessScore: 100,
      completedAt: new Date(),
      runById: actorId,
    },
  });
  const content = JSON.stringify({
    fixture: "transfer-loss",
    organizationId,
    periodId,
    closeRunId: run.id,
  });
  const hash = "sha256:" + createHash("sha256").update(content).digest("hex");
  const exportRequestHash =
    "sha256:" +
    createHash("sha256")
      .update(
        JSON.stringify({
          organizationId,
          closeRunId: run.id,
          mode: "certified",
        }),
      )
      .digest("hex");
  const receipt = await db.closePackExport.create({
    data: {
      organizationId,
      periodId,
      closeRunId: run.id,
      isCertified: true,
      watermarkId: randomUUID(),
      fileType: "json",
      contentHash: hash,
      canonicalContent: content,
      canonicalContentSha256: hash,
      exportRequestHash,
      exportedById: actorId,
    },
  });
  return { run, receipt, content, hash };
}
const suite =
  process.env.RUN_TRANSFER_SHORTAGE_POSTGRES_TESTS === "1"
    ? describe
    : describe.skip;
suite("tracked transfer shortages on isolated PostgreSQL", () => {
  beforeAll(async () => {
    const expected = process.env.TRANSFER_CUSTODY_TEST_DATABASE,
      url = new URL(process.env.DATABASE_URL!);
    expect(process.env.NODE_ENV).toBe("test");
    expect(expected).toMatch(/^stoquify_transfer_test_m02c_[a-z0-9_]+$/);
    expect([
      url.hostname,
      url.pathname,
      url.port,
      url.searchParams.get("schema") ?? "public",
    ]).toEqual([
      "127.0.0.1",
      "/" + expected,
      process.env.TRANSFER_CUSTODY_TEST_PORT,
      "public",
    ]);
    const [target] = await db.$queryRaw<
      { db: string; port: number; schema: string }[]
    >`SELECT current_database() AS db,inet_server_port() AS port,current_schema() AS schema`;
    expect(target).toEqual({
      db: expected,
      port: Number(url.port),
      schema: "public",
    });
    expect(jest.isMockFunction(db.$transaction)).toBe(false);
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  jest.setTimeout(120000);
  it("settles only missing transit, journals its original value, preserves the certified export, and replays one decision", async () => {
    const f = await transferShortageFixture(),
      ref = f.missing;
    const snap = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: ref.allocationId },
    });
    expect([
      snap.dispatchedQuantity.toNumber(),
      snap.dispatchedValue.toFixed(2),
      snap.receivedQuantity.toNumber(),
    ]).toEqual([1, "100.00", 0]);
    const caseId = await confirm(ref, f);
    const prior = await db.inventoryLevel.findMany({
      where: { itemId: f.itemId },
      orderBy: { id: "asc" },
    });
    const close = await retainedClose(
      f.organizationId,
      f.periodId,
      f.managerId,
    );
    const post = await intent(ref, f.finance, "WRITE_OFF", caseId);
    const result = await recordTransferShortage(post, f.finance);
    expect(result).toMatchObject({
      caseId,
      status: "WRITTEN_OFF",
      replayed: false,
    });
    expect(await recordTransferShortage(post, f.finance)).toMatchObject({
      caseId,
      status: "WRITTEN_OFF",
      replayed: true,
    });
    await expect(
      recordTransferShortage(
        { ...post, reason: "Different approved evidence payload" },
        f.finance,
      ),
    ).rejects.toThrow();
    const saved = await db.stockTransferShortage.findUniqueOrThrow({
      where: { id: caseId },
      include: {
        events: true,
        adjustment: { include: { lines: true } },
        journalEntry: { include: { lines: { include: { account: true } } } },
        allocation: { include: { serial: true } },
      },
    });
    expect(saved.events.map((e) => e.operation).sort()).toEqual([
      "CONFIRM",
      "REPORT",
      "WRITE_OFF",
    ]);
    // Retained history must reject even a no-op UPDATE.
    await expect(
      db.$executeRaw`UPDATE stock_transfer_shortage_events SET reason = reason WHERE id = ${saved.events[0].id}`,
    ).rejects.toMatchObject({
      code: "P2010",
      meta: { code: "23514" },
    });
    expect(saved.events.map((e) => e.actorId).sort()).toEqual(
      [f.receiverId, f.managerId, f.financeId].sort(),
    );
    expect(saved.adjustment).toMatchObject({
      type: "WRITE_OFF",
      status: "COMPLETED",
      organizationId: f.organizationId,
    });
    expect(saved.periodId).toBe(f.periodId);
    const je = saved.journalEntry!;
    expect(je).toMatchObject({
      currency: "XAF",
      status: "POSTED",
      periodId: f.periodId,
      sourceType: "STOCK_ADJUSTMENT",
      sourceId: saved.adjustmentId,
    });
    expect(
      je.lines
        .map((l) => [
          l.account.mappingKey,
          l.debit.toFixed(2),
          l.credit.toFixed(2),
        ])
        .sort(),
    ).toEqual([
      ["INVENTORY", "0.00", "100.00"],
      ["INVENTORY_VARIANCE", "100.00", "0.00"],
    ]);
    expect(
      await db.ledgerPostingBatch.count({
        where: {
          organizationId: f.organizationId,
          sourceType: "STOCK_ADJUSTMENT",
          sourceId: saved.adjustmentId!,
        },
      }),
    ).toBe(1);
    expect(saved.postedValue?.toFixed(2)).toBe("100.00");
    const links = await db.accountingSourceLink.findMany({
      where: { organizationId: f.organizationId, journalEntryId: je.id },
      select: { sourceType: true, sourceId: true },
      orderBy: { sourceType: "asc" },
    });
    expect(links).toHaveLength(2);
    expect(links).toEqual(
      expect.arrayContaining([
        { sourceType: "STOCK_ADJUSTMENT", sourceId: saved.adjustmentId },
        { sourceType: "STOCK_TRANSFER", sourceId: ref.transferId },
      ]),
    );
    const approval = await db.ledgerAuditEvent.findFirstOrThrow({
      where: {
        organizationId: f.organizationId,
        resourceId: caseId,
        action: "TRANSFER_LOSS_APPROVED",
      },
    });
    expect(approval).toMatchObject({
      actorId: f.financeId,
      journalEntryId: je.id,
      metadata: {
        disposition: "JOURNAL_POSTED",
        sourcePeriodId: f.periodId,
        periodId: f.periodId,
        currency: "XAF",
        originalValue: "100.00",
      },
    });
    const retained = await db.businessEvent.findFirstOrThrow({
      where: {
        organizationId: f.organizationId,
        sourceId: caseId,
        eventType: "stock.transfer.shortage.written_off",
      },
    });
    expect(retained.payload).toMatchObject({
      allocationId: ref.allocationId,
      transferId: ref.transferId,
      serialId: snap.serialId,
      dispatchMovementId: snap.dispatchMovementId,
      missingQuantity: "1.000",
      carryingValue: "100.00",
      receivedQuantity: "0.000",
      disposedQuantity: "0.000",
      reportedById: f.receiverId,
      confirmedById: f.managerId,
      adjustmentId: saved.adjustmentId,
      journalEntryId: je.id,
      periodId: f.periodId,
    });
    expect(saved.allocation.serial).toMatchObject({
      status: "WRITTEN_OFF",
      locationId: null,
      inTransitTransferLineId: null,
    });
    expect([
      saved.allocation.receivedQuantity.toNumber(),
      saved.allocation.disposedQuantity.toNumber(),
      saved.allocation.disposedValue.toFixed(2),
    ]).toEqual([0, 1, "100.00"]);
    const transfer = await current(f.organizationId, ref.transferId);
    expect(transfer.status).toBe("COMPLETED");
    expect([
      transfer.lines[0].receivedQuantity?.toNumber(),
      transfer.lines[0].disposedQuantity.toNumber(),
    ]).toEqual([1, 1]);
    const after = await db.inventoryLevel.findMany({
      where: { itemId: f.itemId },
      orderBy: { id: "asc" },
    });
    expect(
      after.map((l) => [
        l.id,
        l.quantityOnHand.toString(),
        l.quantityAvailable.toString(),
        l.totalValue.toString(),
      ]),
    ).toEqual(
      prior.map((l) => [
        l.id,
        l.quantityOnHand.toString(),
        l.quantityAvailable.toString(),
        l.totalValue.toString(),
      ]),
    );
    expect(
      after
        .find((l) => l.locationId === f.destination)
        ?.quantityInTransit.toNumber(),
    ).toBe(1);
    const exportAfter = await db.closePackExport.findUniqueOrThrow({
      where: { id: close.receipt.id },
    });
    expect([exportAfter.contentHash, exportAfter.canonicalContent]).toEqual([
      close.hash,
      close.content,
    ]);
    expect(
      (await db.closeRun.findUniqueOrThrow({ where: { id: close.run.id } }))
        .status,
    ).toBe("BLOCKED");
    const invalidations = await db.businessEvent.findMany({
      where: {
        organizationId: f.organizationId,
        eventType: "close.certification.invalidated",
      },
    });
    const codes = invalidations
      .map((e) => e.payload as Prisma.JsonObject)
      .filter((e) => e.closeRunId === close.run.id)
      .map((e) => [e.sourceCode, e.sourceId]);
    expect(codes).toContainEqual([
      "INVENTORY_VALUATION_WRITE",
      saved.adjustmentId,
    ]);
    expect(codes).toContainEqual(["LEDGER_JOURNAL_POSTED", je.id]);
    const view = await readTransferShortages(
      { organizationId: f.organizationId, transferId: ref.transferId },
      f.receiver,
    );
    expect(view.cases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: caseId,
          status: "WRITTEN_OFF",
          value: "100.00",
        }),
      ]),
    );
  });
  it("permits ordinary receipt of a found serial, rejects a stale financial decision and retains the reviewed dismissal", async () => {
    const f = await transferShortageFixture(),
      ref = f.found;
    const caseId = await confirm(ref, f);
    const post = await intent(ref, f.finance, "WRITE_OFF", caseId);
    const transfer = await current(f.organizationId, ref.transferId);
    await transitionStockTransfer(
      command(transfer, "RECEIVE", f.receiverId, serialGroup(ref.serial)),
    );
    await expect(recordTransferShortage(post, f.finance)).rejects.toThrow();
    await expect(
      recordTransferShortage(
        await intent(ref, f.finance, "WRITE_OFF", caseId),
        f.finance,
      ),
    ).rejects.toThrow();
    const dismissed = await recordTransferShortage(
      await intent(ref, f.manager, "DISMISS", caseId),
      f.manager,
    );
    expect(dismissed.status).toBe("DISMISSED");
    expect(
      await db.stockTransferShortage.findUniqueOrThrow({
        where: { id: caseId },
      }),
    ).toMatchObject({
      adjustmentId: null,
      journalEntryId: null,
      status: "DISMISSED",
    });
    const a = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: ref.allocationId },
      include: { serial: true },
    });
    expect([
      a.receivedQuantity.toNumber(),
      a.disposedQuantity.toNumber(),
    ]).toEqual([1, 0]);
    expect(a.serial).toMatchObject({
      locationId: f.destination,
      status: "AVAILABLE",
    });
  });

  it("denies a stale finance session, an unmapped loss and a closed current period with all draft writes rolled back, then posts only in the new open period", async () => {
    const f = await transferShortageFixture(),
      ref = f.missing,
      caseId = await confirm(ref, f);
    const request = await intent(ref, f.finance, "WRITE_OFF", caseId);
    const unchanged = async () => {
      expect(
        await db.stockAdjustment.count({
          where: { organizationId: f.organizationId, type: "WRITE_OFF" },
        }),
      ).toBe(0);
      expect(
        await db.journalEntry.count({
          where: {
            organizationId: f.organizationId,
            sourceType: "STOCK_ADJUSTMENT",
          },
        }),
      ).toBe(0);
      expect(
        await db.stockTransferShortageEvent.count({
          where: { caseId, operation: "WRITE_OFF" },
        }),
      ).toBe(0);
      expect(
        (
          await db.stockTransferAllocation.findUniqueOrThrow({
            where: { id: ref.allocationId },
          })
        ).disposedQuantity.toNumber(),
      ).toBe(0);
    };
    await db.session.update({
      where: { id: f.finance.sessionId },
      data: { assuranceVerifiedAt: new Date(Date.now() - 600000) },
    });
    await expect(recordTransferShortage(request, f.finance)).rejects.toThrow();
    await unchanged();
    await db.session.update({
      where: { id: f.finance.sessionId },
      data: { assuranceVerifiedAt: new Date() },
    });
    await db.chartOfAccount.update({
      where: { id: f.varianceAccountId },
      data: { isActive: false },
    });
    await expect(recordTransferShortage(request, f.finance)).rejects.toThrow();
    await unchanged();
    await db.chartOfAccount.update({
      where: { id: f.varianceAccountId },
      data: { isActive: true },
    });
    await db.chartOfAccount.update({
      where: { id: f.varianceAccountId },
      data: { currency: "USD" },
    });
    await expect(recordTransferShortage(request, f.finance)).rejects.toThrow();
    await unchanged();
    await db.chartOfAccount.update({
      where: { id: f.varianceAccountId },
      data: { currency: "XAF" },
    });
    const old = await db.accountingPeriod.findUniqueOrThrow({
      where: { id: f.periodId },
    });
    const tomorrow = new Date();
    tomorrow.setUTCHours(24, 0, 0, 0);
    const yearEnd = new Date(
      Date.UTC(tomorrow.getUTCFullYear(), 11, 31, 23, 59, 59, 999),
    );
    const separation = new Date(tomorrow.getTime() - 1);
    await db.accountingPeriod.update({
      where: { id: f.periodId },
      data: { endDate: separation },
    });
    const closeTimestamp = new Date();
    // This fixture represents a period already sealed by the close workflow.
    await db.$transaction(async (tx) => {
      const receipt = await tx.periodControlEvent.create({
        data: {
          organizationId: f.organizationId,
          periodId: old.id,
          version: old.controlVersion + 1,
          operation: "CLOSE",
          fromStatus: "OPEN",
          toStatus: "CLOSED",
          actorId: f.managerId,
          reason: "Isolated retained close for a later transfer settlement",
          idempotencyKey: randomUUID(),
          sourceRevision: "0",
          approval: { fixture: "transfer-loss" },
          createdAt: closeTimestamp,
        },
      });
      await tx.accountingPeriod.update({
        where: { id: old.id },
        data: {
          status: "CLOSED",
          closedAt: closeTimestamp,
          lockedAt: closeTimestamp,
          closedById: f.managerId,
          controlVersion: receipt.version,
          lastControlEventId: receipt.id,
        },
      });
    });
    await expect(recordTransferShortage(request, f.finance)).rejects.toThrow();
    await unchanged();
    const fy =
      tomorrow.getUTCFullYear() === old.startDate.getUTCFullYear()
        ? { id: old.fiscalYearId }
        : await db.fiscalYear.create({
            data: {
              organizationId: f.organizationId,
              name: "Following year",
              startDate: tomorrow,
              endDate: yearEnd,
            },
          });
    const next = await db.accountingPeriod.create({
      data: {
        organizationId: f.organizationId,
        fiscalYearId: fy.id,
        periodNumber: 2,
        name: "Following test period",
        startDate: tomorrow,
        endDate: yearEnd,
        status: "OPEN",
      },
    });
    const prior = await retainedClose(
        f.organizationId,
        f.periodId,
        f.managerId,
      ),
      nowClose = await retainedClose(f.organizationId, next.id, f.managerId);
    const now = new Date(tomorrow.getTime() + 1000);
    await db.session.update({
      where: { id: f.finance.sessionId },
      data: {
        expiresAt: new Date(now.getTime() + 3600000),
        assuranceVerifiedAt: now,
      },
    });
    jest.useFakeTimers({
      now,
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    try {
      await recordTransferShortage(request, f.finance);
    } finally {
      jest.useRealTimers();
    }
    const outcome = await db.stockTransferShortage.findUniqueOrThrow({
      where: { id: caseId },
      include: { journalEntry: true },
    });
    expect(outcome.periodId).toBe(next.id);
    expect(outcome.journalEntry?.periodId).toBe(next.id);
    const approval = await db.ledgerAuditEvent.findFirstOrThrow({
      where: {
        organizationId: f.organizationId,
        resourceId: caseId,
        action: "TRANSFER_LOSS_APPROVED",
      },
    });
    expect(approval.metadata).toMatchObject({
      periodId: next.id,
      sourcePeriodId: f.periodId,
    });
    for (const closed of [prior, nowClose]) {
      expect(
        (await db.closeRun.findUniqueOrThrow({ where: { id: closed.run.id } }))
          .status,
      ).toBe("BLOCKED");
      expect(
        (
          await db.closePackExport.findUniqueOrThrow({
            where: { id: closed.receipt.id },
          })
        ).contentHash,
      ).toBe(closed.hash);
    }
    expect(
      (
        await db.accountingPeriod.findUniqueOrThrow({
          where: { id: f.periodId },
        })
      ).status,
    ).toBe("CLOSED");
  });
  it("blocks actor overlap, foreign tenants, unmatched evidence, revoked access and changed replays before adjusting anything", async () => {
    const f = await transferShortageFixture(),
      other = await transferShortageFixture(),
      ref = f.missing;
    const report = await intent(ref, f.receiver, "REPORT");
    await expect(recordTransferShortage(report, f.denied)).rejects.toThrow();
    await expect(
      recordTransferShortage(report, other.receiver),
    ).rejects.toThrow();
    await expect(
      recordTransferShortage(
        { ...report, allocationId: other.missing.allocationId },
        f.receiver,
      ),
    ).rejects.toThrow();
    const first = await recordTransferShortage(report, f.receiver);
    expect(await recordTransferShortage(report, f.receiver)).toMatchObject({
      caseId: first.caseId,
      replayed: true,
    });
    await expect(
      recordTransferShortage({ ...report, quantity: "2" }, f.receiver),
    ).rejects.toThrow();
    // Give the reporter the manager and finance grants as well; separation still applies.
    await db.role.create({
      data: {
        organizationId: f.organizationId,
        code: "ALL-LOSS-CONTROLS",
        nameEn: "Overlapping test approver",
        permissions: ["inventory.transfer.approve", "accounting.journal.post"],
        users: { connect: { id: f.receiverId } },
      },
    });
    await expect(
      recordTransferShortage(
        await intent(ref, f.receiver, "CONFIRM", first.caseId),
        f.receiver,
      ),
    ).rejects.toThrow();
    const approve = await intent(ref, f.manager, "CONFIRM", first.caseId);
    await recordTransferShortage(approve, f.manager);
    expect(await recordTransferShortage(approve, f.manager)).toMatchObject({
      replayed: true,
    });
    await expect(
      recordTransferShortage(
        await intent(ref, f.receiver, "WRITE_OFF", first.caseId),
        f.receiver,
      ),
    ).rejects.toThrow();
    await db.role.create({
      data: {
        organizationId: f.organizationId,
        code: "MANAGER-FINANCE",
        nameEn: "Dual role",
        permissions: ["accounting.journal.post"],
        users: { connect: { id: f.managerId } },
      },
    });
    await expect(
      recordTransferShortage(
        await intent(ref, f.manager, "WRITE_OFF", first.caseId),
        f.manager,
      ),
    ).rejects.toThrow();
    const view = await readTransferShortages(
      { organizationId: f.organizationId, transferId: ref.transferId },
      f.denied,
    );
    expect(view.canReport).toBe(false);
    expect(
      view.cases.find((c) => c.id === first.caseId)?.allowedOperations,
    ).toEqual([]);
    // Reassignment revokes a location manager's previously valid command, even an exact replay.
    await db.location.update({
      where: { id: f.destination },
      data: { managerId: null },
    });
    await expect(recordTransferShortage(approve, f.manager)).rejects.toThrow();
    expect(
      await db.stockAdjustment.count({
        where: { organizationId: f.organizationId, type: "WRITE_OFF" },
      }),
    ).toBe(0);
    expect(
      await db.stockTransferShortageEvent.count({
        where: { caseId: first.caseId },
      }),
    ).toBe(2);
  });
  it("allocates a shared lot's original value across an ordinary receipt, a loss and the final rounding remainder", async () => {
    const f = await shortageWarehouse("lot"),
      group = (count: number) => [
        { quantity: count, batchNumber: lot, expiryDate: expiry },
      ];
    const shipped = await f.ship(group(3));
    const allocation = await db.stockTransferAllocation.findFirstOrThrow({
      where: { transferId: shipped.id, organizationId: f.organizationId },
    });
    const ref = { transferId: shipped.id, allocationId: allocation.id };
    const caseId = await confirm(ref, f);
    await transitionStockTransfer(
      command(
        await current(f.organizationId, shipped.id),
        "RECEIVE",
        f.receiverId,
        group(1),
      ),
    );
    const partial = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: allocation.id },
    });
    expect([
      partial.dispatchedValue.toFixed(2),
      partial.receivedValue.toFixed(2),
    ]).toEqual(["299.99", "100.00"]);
    await expect(
      recordTransferShortage(
        await intent(ref, f.finance, "WRITE_OFF", caseId),
        f.finance,
      ),
    ).rejects.toThrow();
    await recordTransferShortage(
      await intent(ref, f.manager, "CONFIRM", caseId),
      f.manager,
    );
    const history = await readTransferShortages(
      { organizationId: f.organizationId, transferId: shipped.id },
      f.manager,
    );
    const confirmations = history.cases
      .find((c) => c.id === caseId)!
      .events.filter((e) => e.operation === "CONFIRM");
    expect(
      confirmations.map((e) => [e.reviewedQuantity, e.carryingValue]).sort(),
    ).toEqual([
      ["1.000", "100.00"],
      ["1.000", "99.99"],
    ]);
    await recordTransferShortage(
      await intent(ref, f.finance, "WRITE_OFF", caseId),
      f.finance,
    );
    const after = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: allocation.id },
    });
    expect([
      after.disposedValue.toFixed(2),
      after.disposedQuantity.toString(),
      after.dispatchedValue
        .minus(after.receivedValue)
        .minus(after.disposedValue)
        .toFixed(2),
    ]).toEqual(["99.99", "1", "100.00"]);
    const transfer = await current(f.organizationId, shipped.id);
    await transitionStockTransfer(
      command(transfer, "RECEIVE", f.receiverId, group(1)),
    );
    const settled = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: allocation.id },
      include: { receipts: { orderBy: { createdAt: "asc" } } },
    });
    expect(settled.receipts.map((r) => r.value.toFixed(2))).toEqual([
      "100.00",
      "100.00",
    ]);
    expect([
      settled.receivedQuantity.toNumber(),
      settled.receivedValue.toFixed(2),
      settled.disposedQuantity.toNumber(),
      settled.disposedValue.toFixed(2),
    ]).toEqual([2, "200.00", 1, "99.99"]);
    expect((await current(f.organizationId, shipped.id)).status).toBe(
      "COMPLETED",
    );
    const dest = await db.inventoryLevel.findUniqueOrThrow({
      where: {
        itemId_locationId: { itemId: f.itemId, locationId: f.destination },
      },
    });
    expect([
      dest.quantityInTransit.toNumber(),
      dest.quantityOnHand.toNumber(),
      dest.totalValue.toFixed(2),
    ]).toEqual([0, 2, "200.00"]);
  });

  it("settles a zero-carrying-value loss without a fictitious journal or batch and still invalidates close evidence", async () => {
    const f = await shortageWarehouse("zero");
    const shipped = await f.ship(serialGroup("S1"));
    const a = await db.stockTransferAllocation.findFirstOrThrow({
      where: { transferId: shipped.id },
    });
    expect(a.dispatchedValue.toFixed(2)).toBe("0.00");
    const ref = { transferId: shipped.id, allocationId: a.id },
      caseId = await confirm(ref, f);
    const close = await retainedClose(
      f.organizationId,
      f.periodId,
      f.managerId,
    );
    await recordTransferShortage(
      await intent(ref, f.finance, "WRITE_OFF", caseId),
      f.finance,
    );
    const saved = await db.stockTransferShortage.findUniqueOrThrow({
      where: { id: caseId },
      include: { adjustment: true, allocation: { include: { serial: true } } },
    });
    expect(saved.status).toBe("WRITTEN_OFF");
    expect(saved.postedValue?.toFixed(2)).toBe("0.00");
    const approval = await db.ledgerAuditEvent.findFirstOrThrow({
      where: {
        organizationId: f.organizationId,
        resourceId: caseId,
        action: "TRANSFER_LOSS_APPROVED",
      },
    });
    expect(approval).toMatchObject({
      actorId: f.financeId,
      journalEntryId: null,
      postingBatchId: null,
      metadata: {
        disposition: "ZERO_CARRYING_VALUE",
        sourcePeriodId: f.periodId,
        periodId: f.periodId,
        originalValue: "0.00",
      },
    });
    expect(saved.journalEntryId).toBeNull();
    expect(saved.periodId).toBe(f.periodId);
    expect(saved.adjustment).toMatchObject({
      status: "COMPLETED",
      type: "WRITE_OFF",
      ledgerPostingBatchId: null,
    });
    expect(saved.allocation.serial).toMatchObject({
      status: "WRITTEN_OFF",
      locationId: null,
    });
    expect(
      await db.ledgerPostingBatch.count({
        where: {
          organizationId: f.organizationId,
          sourceType: "STOCK_ADJUSTMENT",
          sourceId: saved.adjustmentId!,
        },
      }),
    ).toBe(0);
    expect(
      await db.journalEntry.count({
        where: {
          organizationId: f.organizationId,
          sourceType: "STOCK_ADJUSTMENT",
          sourceId: saved.adjustmentId!,
        },
      }),
    ).toBe(0);
    const ev = await db.businessEvent.findMany({
      where: {
        organizationId: f.organizationId,
        eventType: "close.certification.invalidated",
      },
    });
    expect(
      ev
        .map((e) => e.payload as Prisma.JsonObject)
        .filter((p) => p.closeRunId === close.run.id)
        .map((p) => p.sourceCode),
    ).toEqual(["INVENTORY_VALUATION_WRITE"]);
    expect(
      (
        await db.closePackExport.findUniqueOrThrow({
          where: { id: close.receipt.id },
        })
      ).contentHash,
    ).toBe(close.hash);
  });
  it("allows one settlement when ordinary receipt competes against a finance write-off on the same serial", async () => {
    const f = await transferShortageFixture(),
      ref = f.found;
    const caseId = await confirm(ref, f);
    const transfer = await current(f.organizationId, ref.transferId);
    const writeOff = await intent(ref, f.finance, "WRITE_OFF", caseId);
    const receive = command(
      transfer,
      "RECEIVE",
      f.receiverId,
      serialGroup(ref.serial),
    );
    const results = await Promise.allSettled([
      recordTransferShortage(writeOff, f.finance),
      transitionStockTransfer(receive),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const a = await db.stockTransferAllocation.findUniqueOrThrow({
      where: { id: ref.allocationId },
      include: { serial: true, receipts: true },
    });
    expect(a.receivedQuantity.plus(a.disposedQuantity).toString()).toBe("1");
    expect(a.receivedValue.plus(a.disposedValue).toFixed(2)).toBe("100.00");
    expect(a.serial?.inTransitTransferLineId).toBeNull();
    const off = a.disposedQuantity.eq(1);
    expect(a.serial?.status).toBe(off ? "WRITTEN_OFF" : "AVAILABLE");
    expect(a.serial?.locationId).toBe(off ? null : f.destination);
    expect(a.receipts).toHaveLength(off ? 0 : 1);
    const s = await db.stockTransferShortage.findUniqueOrThrow({
      where: { id: caseId },
    });
    expect(s.status).toBe(off ? "WRITTEN_OFF" : "CONFIRMED");
    expect(
      await db.journalEntry.count({
        where: {
          organizationId: f.organizationId,
          sourceType: "STOCK_ADJUSTMENT",
        },
      }),
    ).toBe(off ? 1 : 0);
    expect(
      await db.stockAdjustment.count({
        where: { organizationId: f.organizationId, type: "WRITE_OFF" },
      }),
    ).toBe(off ? 1 : 0);
  });
});
