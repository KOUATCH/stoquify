import { randomUUID } from "node:crypto";
import { db } from "@/prisma/db";
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service";
import {
  command,
  expiry,
  lot,
  serialGroup,
  warehouse,
} from "./tracked-stock-transfer.fixture";

export async function shortageWarehouse(
  mode: "serial" | "lot" | "zero" = "serial",
) {
  const w = await warehouse(
    mode === "lot" ? "lot" : "serial",
    mode === "zero" ? 1000 : 0,
  );
  const { organizationId } = w;
  const variance = await db.chartOfAccount.create({
    data: {
      organizationId,
      code: "VAR-TEST",
      mappingKey: "INVENTORY_VARIANCE",
      nameEn: "Inventory variance expense",
      type: "EXPENSE",
      normalBalance: "DEBIT",
      currency: "XAF",
    },
  });
  const rule = await db.postingRule.create({
    data: {
      organizationId,
      code: "TEST-TRANSFER-DECREASE",
      nameEn: "Approved transfer loss",
      sourceType: "STOCK_ADJUSTMENT",
      postingPurpose: "INVENTORY_ADJUSTMENT",
      priority: 10,
      lines: {
        create: [
          {
            organizationId,
            lineNumber: 1,
            side: "DEBIT",
            mappingKey: "INVENTORY_VARIANCE",
            amountSource: "SOURCE_AMOUNT",
            condition: { adjustmentDirection: "DECREASE" },
          },
          {
            organizationId,
            lineNumber: 2,
            side: "CREDIT",
            mappingKey: "INVENTORY",
            amountSource: "SOURCE_AMOUNT",
            condition: { adjustmentDirection: "DECREASE" },
          },
        ],
      },
    },
  });
  async function actor(code: string, permissions: string[]) {
    const role = await db.role.create({
      data: { organizationId, code, nameEn: code, permissions },
    });
    const user = await db.user.create({
      data: {
        organizationId,
        email: randomUUID() + "@example.invalid",
        firstName: code,
        lastName: "Fixture",
        isActive: true,
        isVerified: true,
        emailVerified: true,
        mfaBackupCodes: [],
        roles: { connect: { id: role.id } },
      },
    });
    const session = await db.session.create({
      data: {
        userId: user.id,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
        assuranceOrganizationId: organizationId,
        assuranceVerifiedAt: new Date(),
        assuranceMethod: "password",
        assuranceLevel: 1,
      },
    });
    return {
      organizationId,
      actorId: user.id,
      sessionId: session.id,
      sessionToken: session.token,
      lastAuthAt: session.assuranceVerifiedAt!,
    };
  }
  const read = [
    "dashboard.read",
    "locations.read",
    "TRANSFERS_READ",
    "inventory.levels.read",
  ];
  const receiver = await actor("Shortage receiver", [
    ...read,
    "inventory.stock.transfer",
  ]);
  const manager = await actor("location_manager", [
    ...read,
    "inventory.stock.transfer",
    "inventory.transfer.approve",
  ]);
  const finance = await actor("Shortage controller", [
    ...read,
    "accounting.journal.post",
  ]);
  const denied = await actor("Shortage observer", read);
  await db.location.update({
    where: { id: w.to },
    data: { managerId: manager.actorId },
  });
  const period = await db.accountingPeriod.findFirstOrThrow({
    where: { organizationId, status: "OPEN" },
  });
  const common = {
    ...w,
    source: w.locationId,
    destination: w.to,
    receiver,
    manager,
    finance,
    denied,
    receiverId: receiver.actorId,
    managerId: manager.actorId,
    financeId: finance.actorId,
    deniedId: denied.actorId,
    periodId: period.id,
    varianceAccountId: variance.id,
    ruleId: rule.id,
  };
  const ship = async (groups: Parameters<typeof w.approved>[0]) => {
    const approved = await w.approved(groups);
    return (
      await transitionStockTransfer(
        command(approved, "DISPATCH", w.buyer.actorId),
      )
    ).transfer;
  };
  return { ...common, ship };
}

export async function transferShortageFixture() {
  const f = await shortageWarehouse();
  const shipment = await f.ship(serialGroup("S1", "S2"));
  await transitionStockTransfer(
    command(shipment, "RECEIVE", f.receiverId, serialGroup("S1")),
  );
  const alternative = await f.ship(serialGroup("S3"));
  async function ids(transferId: string, serial: string) {
    const allocation = await db.stockTransferAllocation.findFirstOrThrow({
      where: {
        transferId,
        organizationId: f.organizationId,
        serial: { serialNumber: serial },
      },
      select: { id: true, transferLineId: true },
    });
    return {
      transferId,
      allocationId: allocation.id,
      lineId: allocation.transferLineId,
      serial,
      batchNumber: lot,
      expiryDate: expiry,
    };
  }
  return {
    ...f,
    missing: await ids(shipment.id, "S2"),
    found: await ids(alternative.id, "S3"),
  };
}
