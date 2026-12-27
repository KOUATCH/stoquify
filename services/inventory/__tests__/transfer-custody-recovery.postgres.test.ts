import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { recordBusinessEventInTx, markBusinessEventAppliedInTx } from "@/services/events/business-event.service"
import { approvedOrder, fixture } from "./purchase-commercial-basis.fixture"
import { assertTransferCustodyPostgresFixture } from "./transfer-custody-postgres.fixture"
import {
  confirmPurchaseReceiving,
  previewPurchaseReceiving,
} from "@/services/purchase-order/purchase-receiving-workbench.service"
import { readTransferCustody, listTransferCustody, recordTransferCustody } from "../transfer-custody.service"

jest.setTimeout(120000)
const suite = process.env.RUN_TRANSFER_CUSTODY_POSTGRES_TESTS === "1" ? describe : describe.skip
suite("independent legacy transfer custody on real PostgreSQL", () => {
  beforeAll(assertTransferCustodyPostgresFixture)

  async function historical(
    kind: "partial" | "ambiguous" | "completed" | "contradiction" | "downgraded" | "batch" | "expiry",
  ) {
    const f = await fixture()
    const { organizationId, itemId } = f
    const grants = await db.role.create({
      data: {
        organizationId,
        code: "CUSTODY_REVIEW_FIXTURE",
        nameEn: "Inventory reviewer",
        permissions: ["inventory.levels.read", "inventory.stock.transfer", "inventory.transfer.approve"],
      },
    })
    for (const id of [f.buyer.actorId, f.reviewer.actorId])
      await db.user.update({
        where: { id },
        data: { roles: { connect: { id: grants.id } } },
      })
    const serialControlled = kind !== "batch" && kind !== "expiry"
    const physicalBatch = kind !== "expiry",
      physicalExpiry = kind !== "batch"
    await db.item.update({
      where: { id: itemId },
      data: {
        trackSerialNumbers: serialControlled,
        trackBatches: physicalBatch,
        trackExpiry: physicalExpiry,
      },
    })
    const dest = await db.location.create({
      data: {
        organizationId,
        name: "Receiving site",
        code: randomUUID(),
        type: "STORE",
        managerId: f.reviewer.actorId,
      },
    })
    const order = await approvedOrder(f),
      serials = [randomUUID(), randomUUID()],
      lot = "TEST-LOT"
    const expiry = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10)
    const draft = {
      kind: "receive" as const,
      orderId: order.id,
      locationId: f.locationId,
      supplierDeliveryReference: randomUUID(),
      inspectionOutcome: "PASSED" as const,
      items: [
        {
          lineId: order.lines[0].id,
          receivedQuantity: 2,
          ...(serialControlled ? { serialNumbers: serials } : {}),
          ...(physicalBatch ? { batchNumber: lot } : {}),
          ...(physicalExpiry ? { expiryDate: expiry } : {}),
        },
      ],
    }
    const receipt = await previewPurchaseReceiving(draft, f.reviewer)
    await confirmPurchaseReceiving(
      {
        draft,
        expectedRevision: receipt.revision,
        idempotencyKey: randomUUID(),
      },
      f.reviewer,
    )
    const {
      id: transferId,
      lines: [line],
    } = await db.stockTransfer.create({
      data: {
        organizationId,
        fromLocationId: f.locationId,
        toLocationId: dest.id,
        createdById: f.buyer.actorId,
        approvedById: f.reviewer.actorId,
        approvedAt: new Date(),
        transferNumber: randomUUID(),
        status:
          kind === "partial"
            ? "PARTIALLY_RECEIVED"
            : (["ambiguous", "downgraded", "batch", "expiry"] as string[]).includes(kind)
              ? "IN_TRANSIT"
              : "COMPLETED",
        lines: {
          create: {
            itemId,
            requestedQuantity: 2,
            shippedQuantity: 2,
            receivedQuantity:
              kind === "partial"
                ? 1
                : (["ambiguous", "downgraded", "batch", "expiry"] as string[]).includes(kind)
                  ? 0
                  : 2,
            unitCost: 100,
          },
        },
      },
      include: { lines: true },
    })
    const confirmed =
      kind === "partial" ? 1 : (["ambiguous", "downgraded", "batch", "expiry"] as string[]).includes(kind) ? 0 : 2
    await db.$transaction(async (tx) => {
      await tx.inventoryLevel.update({
        where: { itemId_locationId: { itemId, locationId: f.locationId } },
        data: { quantityOnHand: 0, quantityAvailable: 0, totalValue: 0 },
      })
      await tx.inventoryLevel.create({
        data: {
          itemId,
          locationId: dest.id,
          quantityInTransit: 2 - confirmed,
          quantityOnHand: confirmed,
          quantityAvailable: confirmed,
          totalValue: confirmed * 100,
          averageCost: 100,
        },
      })
      for (const operation of confirmed ? ["DISPATCH", "RECEIVE"] : ["DISPATCH"]) {
        const sending = operation === "DISPATCH",
          locationId = sending ? f.locationId : dest.id,
          requestId = randomUUID(),
          now = new Date()
        const actorId = sending ? f.buyer.actorId : f.reviewer.actorId
        const payload = {
          operation,
          organizationId,
          transferId,
          actorId,
          locationId,
          requestId,
          lines: sending ? [] : [{ lineId: line.id, quantity: confirmed }],
        }
        const { event } = await recordBusinessEventInTx(tx, {
          organizationId,
          sourceId: transferId,
          sourceType: "STOCK_TRANSFER",
          actorId,
          locationId,
          payload,
          eventType: sending ? "stock.transfer.dispatched" : "stock.transfer.received",
          eventSource: "INTERNAL",
          idempotencyKey: `stock-transfer:${transferId}:command:${requestId}`,
          occurredAt: now,
        })
        await tx.inventoryTransaction.create({
          data: {
            organizationId,
            itemId,
            locationId,
            type: sending ? "TRANSFER_OUT" : "TRANSFER_IN",
            quantity: sending ? -2 : confirmed,
            totalCost: sending ? 200 : confirmed * 100,
            unitCost: 100,
            balanceAfter: sending ? 0 : confirmed,
            effectiveAt: now,
            recordedAt: now,
            timeProvenance: "EXPLICIT_SOURCE_TIME",
            createdById: actorId,
            referenceType: "STOCK_TRANSFER",
            referenceId: transferId,
            notes: `Transfer ${operation.toLowerCase()} line:${line.id} event:${event.id}`,
            ...(kind === "partial" || kind === "contradiction"
              ? {
                  serialNumbers: sending ? serials : serials.slice(0, confirmed),
                  batchNumber: lot,
                  expiryDate: new Date(expiry + "T00:00:00Z"),
                }
              : ["downgraded", "batch", "expiry"].includes(kind)
                ? {
                    ...(physicalBatch ? { batchNumber: lot } : {}),
                    ...(physicalExpiry ? { expiryDate: new Date(expiry + "T00:00:00Z") } : {}),
                  }
                : {}),
          },
        })
        await markBusinessEventAppliedInTx(tx, organizationId, event.id)
      }
      if (kind === "partial")
        await tx.serialNumber.updateMany({
          where: { organizationId, serialNumber: serials[0] },
          data: { locationId: dest.id },
        })
    })
    if (kind === "downgraded")
      await db.item.update({
        where: { id: itemId },
        data: {
          trackSerialNumbers: false,
          trackBatches: false,
          trackExpiry: false,
        },
      })
    return {
      ...f,
      dest,
      serials,
      transferId,
      ref: { organizationId, transferId },
    }
  }

  it("completes exactly the remaining verified identity and carrying value after independent review", async () => {
    const f = await historical("partial"),
      before = (await readTransferCustody(f.ref, f.buyer))!
    expect(before.verifiable).toBe(true)
    const request = {
      ...f.ref,
      requestId: randomUUID(),
      expectedRevision: before.revision,
      notes: "Original dispatch and existing receipt checked.",
    }
    const submitted = await recordTransferCustody("request", request, f.buyer)
    expect(submitted.canComplete).toBe(false)
    const view = (await readTransferCustody(f.ref, f.reviewer))!
    expect(view.canComplete).toBe(true)
    expect(view.lines[0]).toMatchObject({
      outstanding: "1",
      serialNumbers: [f.serials[1]],
    })
    const cmd = {
      ...f.ref,
      requestId: randomUUID(),
      expectedRevision: view.revision,
      notes: "Outstanding unit inspected at destination.",
      locationId: f.dest.id,
    }
    await expect(recordTransferCustody("complete", cmd, f.buyer)).rejects.toThrow()
    await expect(recordTransferCustody("complete", { ...cmd, locationId: f.locationId }, f.reviewer)).rejects.toThrow()
    const destinationLevel = {
      itemId_locationId: { itemId: f.itemId, locationId: f.dest.id },
    }
    await db.inventoryLevel.update({
      where: destinationLevel,
      data: { quantityInTransit: 0, quantityReserved: 2, quantityAvailable: 0 },
    })
    await expect(recordTransferCustody("complete", cmd, f.reviewer)).rejects.toThrow()
    expect(
      await db.businessEvent.count({
        where: {
          sourceId: f.transferId,
          eventType: "stock.transfer.custody_completed",
        },
      }),
    ).toBe(0)
    expect(
      await db.inventoryTransaction.count({
        where: { referenceId: f.transferId, type: "TRANSFER_IN" },
      }),
    ).toBe(1)
    expect(
      await db.serialNumber.count({
        where: { itemId: f.itemId, locationId: f.locationId },
      }),
    ).toBe(1)
    await db.inventoryLevel.update({
      where: destinationLevel,
      data: { quantityInTransit: 1 },
    })
    await expect(recordTransferCustody("complete", cmd, f.reviewer)).resolves.toMatchObject({ state: "RESOLVED" })
    await expect(recordTransferCustody("complete", cmd, f.reviewer)).resolves.toMatchObject({ state: "RESOLVED" })
    const stock = await db.inventoryLevel.findUniqueOrThrow({
      where: destinationLevel,
    })
    expect(stock.quantityAvailable.toString()).toBe("0")
    expect([stock.quantityOnHand.toString(), stock.quantityInTransit.toString(), stock.totalValue.toString()]).toEqual([
      "2",
      "0",
      "200",
    ])
    expect(
      await db.serialNumber.count({
        where: {
          organizationId: f.organizationId,
          locationId: f.dest.id,
          serialNumber: { in: f.serials },
        },
      }),
    ).toBe(2)
    const incoming = await db.inventoryTransaction.findMany({
      where: { referenceId: f.transferId, type: "TRANSFER_IN" },
    })
    expect(incoming).toHaveLength(2)
    expect(incoming.map((m) => m.serialNumbers[0]).sort()).toEqual([...f.serials].sort())
    // A later unexplained registry change reopens the investigation without undoing the proven receipt.
    await db.serialNumber.updateMany({
      where: { organizationId: f.organizationId, serialNumber: f.serials[1] },
      data: { locationId: f.locationId },
    })
    await expect(readTransferCustody(f.ref, f.reviewer)).resolves.toMatchObject({
      state: "NEEDS_REVIEW", canRequest: true, canComplete: false,
    })
    expect((await listTransferCustody({ organizationId: f.organizationId }, f.reviewer)).rows).toHaveLength(1)
    expect(await db.inventoryTransaction.count({ where: { referenceId: f.transferId, type: "TRANSFER_IN" } })).toBe(2)
  })

  it("holds conflicting dispatch values and excludes a legacy transfer linked to another tenant's item", async () => {
    const f = await historical("batch")
    const out = await db.inventoryTransaction.findFirstOrThrow({
      where: { referenceId: f.transferId, type: "TRANSFER_OUT" },
    })
    await db.inventoryTransaction.update({
      where: { id: out.id },
      data: { totalCost: 2000 },
    })
    await expect(readTransferCustody(f.ref, f.buyer)).resolves.toMatchObject({
      verifiable: false,
      canComplete: false,
    })
    await db.inventoryTransaction.update({
      where: { id: out.id },
      data: { totalCost: 200 },
    })
    const foreign = await fixture()
    await db.stockTransferLine.updateMany({
      where: { transferId: f.transferId },
      data: { itemId: foreign.itemId },
    })
    await expect(readTransferCustody(f.ref, f.reviewer)).rejects.toThrow()
    expect((await listTransferCustody({ organizationId: f.organizationId }, f.reviewer)).rows).toHaveLength(0)
  })

  it("holds a batch when two incoming movements claim the same receipt event and line", async () => {
    const f = await historical("batch")
    const transfer = await db.stockTransfer.findUniqueOrThrow({
      where: { id: f.transferId },
      include: { lines: true },
    })
    const line = transfer.lines[0]
    const now = new Date(),
      requestId = randomUUID()
    await db.$transaction(async (tx) => {
      const { event } = await recordBusinessEventInTx(tx, {
        organizationId: f.organizationId,
        sourceId: transfer.id,
        sourceType: "STOCK_TRANSFER",
        eventSource: "INTERNAL",
        eventType: "stock.transfer.received",
        actorId: f.reviewer.actorId,
        locationId: f.dest.id,
        idempotencyKey: `stock-transfer:${transfer.id}:command:${requestId}`,
        occurredAt: now,
        payload: {
          organizationId: f.organizationId,
          transferId: transfer.id,
          operation: "RECEIVE",
          locationId: f.dest.id,
          actorId: f.reviewer.actorId,
          requestId,
          lines: [{ lineId: line.id, quantity: 0.5 }],
        },
      })
      for (const balanceAfter of [0.5, 1]) {
        await tx.inventoryTransaction.create({
          data: {
            organizationId: f.organizationId,
            itemId: f.itemId,
            locationId: f.dest.id,
            createdById: f.reviewer.actorId,
            type: "TRANSFER_IN",
            quantity: 0.5,
            unitCost: 100,
            totalCost: 50,
            balanceAfter,
            batchNumber: "TEST-LOT",
            referenceType: "STOCK_TRANSFER",
            referenceId: transfer.id,
            notes: `Transfer receive line:${line.id} event:${event.id}`,
            effectiveAt: now,
            recordedAt: now,
            timeProvenance: "EXPLICIT_SOURCE_TIME",
          },
        })
      }
      await tx.stockTransferLine.update({
        where: { id: line.id },
        data: { receivedQuantity: 1 },
      })
      await tx.stockTransfer.update({
        where: { id: transfer.id },
        data: { status: "PARTIALLY_RECEIVED" },
      })
      await tx.inventoryLevel.update({
        where: {
          itemId_locationId: { itemId: f.itemId, locationId: f.dest.id },
        },
        data: {
          quantityInTransit: 1,
          quantityOnHand: 1,
          quantityAvailable: 1,
          totalValue: 100,
        },
      })
      await markBusinessEventAppliedInTx(tx, f.organizationId, event.id)
    })
    await expect(readTransferCustody(f.ref, f.reviewer)).resolves.toMatchObject({
      verifiable: false,
      canComplete: false,
    })
  })

  it.each(["batch", "expiry"] as const)(
    "completes a corroborated %s-only shipment with its original identity and value",
    async (kind) => {
      const f = await historical(kind),
        before = (await readTransferCustody(f.ref, f.buyer))!
      expect(before.verifiable).toBe(true)
      await recordTransferCustody(
        "request",
        {
          ...f.ref,
          requestId: randomUUID(),
          expectedRevision: before.revision,
          notes: "Legacy lot dispatch checked.",
        },
        f.buyer,
      )
      const supervisor = (await readTransferCustody(f.ref, f.reviewer))!
      await recordTransferCustody(
        "complete",
        {
          ...f.ref,
          locationId: f.dest.id,
          requestId: randomUUID(),
          expectedRevision: supervisor.revision,
          notes: "Physical units confirmed.",
        },
        f.reviewer,
      )
      const [out, arrival] = await Promise.all(
        ["TRANSFER_OUT", "TRANSFER_IN"].map((type) =>
          db.inventoryTransaction.findFirstOrThrow({
            where: {
              referenceId: f.transferId,
              type: type as "TRANSFER_OUT" | "TRANSFER_IN",
            },
          }),
        ),
      )
      expect([
        arrival.batchNumber,
        arrival.expiryDate,
        arrival.serialNumbers,
        arrival.quantity.toString(),
        arrival.totalCost.toString(),
      ]).toEqual([out.batchNumber, out.expiryDate, [], "2", "200"])
    },
  )

  it.each(["ambiguous", "completed", "contradiction", "downgraded"] as const)(
    "retains the %s case and independent findings with no inventory effects",
    async (kind) => {
      const f = await historical(kind)
      const before = (await readTransferCustody(f.ref, f.buyer))!
      expect(before).toMatchObject({ verifiable: false, canRequest: true })
      const snapshot = async () => ({
        transfer: await db.stockTransfer.findUnique({
          where: { id: f.transferId },
          select: { status: true },
        }),
        rows: await db.inventoryTransaction.count({
          where: { referenceId: f.transferId },
        }),
        levels: await db.inventoryLevel.findMany({
          where: { itemId: f.itemId },
          orderBy: { id: "asc" },
          select: {
            quantityOnHand: true,
            quantityInTransit: true,
            totalValue: true,
          },
        }),
      })
      const initial = await snapshot()
      const request = {
        ...f.ref,
        requestId: randomUUID(),
        expectedRevision: before.revision,
        notes: "Pending original custody evidence.",
      }
      await recordTransferCustody("request", request, f.buyer)
      const reviewer = (await readTransferCustody(f.ref, f.reviewer))!
      expect(reviewer).toMatchObject({
        canRecordFinding: true,
        canComplete: false,
      })
      const finding = {
        ...f.ref,
        requestId: randomUUID(),
        expectedRevision: reviewer.revision,
        notes: "Shipping archive checked. Escalate missing evidence.",
        locationId: f.dest.id,
      }
      await expect(recordTransferCustody("complete", finding, f.reviewer)).rejects.toThrow()
      await expect(recordTransferCustody("finding", finding, f.buyer)).rejects.toThrow()
      const caseFile = await recordTransferCustody("finding", finding, f.reviewer)
      expect(caseFile).toMatchObject({
        state: "REQUESTED",
        finding: finding.notes,
      })
      expect(
        (await listTransferCustody({ organizationId: f.organizationId }, f.reviewer)).rows.filter(
          (t) => t.transferId === f.transferId,
        ),
      ).toHaveLength(1)
      expect(await snapshot()).toEqual(initial)
    },
  )
})
