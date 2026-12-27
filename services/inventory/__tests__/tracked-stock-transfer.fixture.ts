import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import {
  confirmPurchaseReceiving,
  previewPurchaseReceiving,
} from "@/services/purchase-order/purchase-receiving-workbench.service"
import type { TransferCommand } from "@/types/transferLifecycle"
import { createStockTransfer } from "../inventory-transfer.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { approvedOrder, fixture } from "./purchase-commercial-basis.fixture"

const serials = ["S1", "S2", "S3"]
export const lot = "Warehouse lot A"
export const expiry = new Date(Date.now() + 180 * 86400000)
  .toISOString()
  .slice(0, 10)
export type Transfer = Awaited<
  ReturnType<typeof createStockTransfer>
>["transfer"]
type IdentityGroup = {
  quantity: number
  serialNumbers?: string[]
  batchNumber?: string
  expiryDate?: string
}

export function command(
  t: Transfer,
  operation: TransferCommand["operation"],
  actorId: string,
  allocations?: IdentityGroup[],
) {
  return {
    operation,
    actorId,
    organizationId: t.organizationId,
    transferId: t.id,
    requestId: randomUUID(),
    expectedUpdatedAt: t.updatedAt.toISOString(),
    ...(operation === "DISPATCH" ? { locationId: t.fromLocationId } : {}),
    ...(operation === "RECEIVE" ? { locationId: t.toLocationId } : {}),
    ...(allocations
      ? {
          lines: [
            {
              lineId: t.lines[0].id,
              quantity: allocations.reduce((n, a) => n + a.quantity, 0),
              allocations,
            },
          ],
        }
      : {}),
  }
}

export function serialGroup(...values: string[]): IdentityGroup[] {
  return [
    {
      quantity: values.length,
      serialNumbers: values,
      batchNumber: lot,
      expiryDate: expiry,
    },
  ]
}

export async function warehouse(mode: "serial" | "lot" = "serial", openingSerialDiscount = 0) {
  const f = await fixture()
  const { organizationId, itemId, buyer, reviewer } = f
  await db.role.updateMany({
    where: { organizationId },
    data: {
      permissions: {
        push: [
          "inventory.stock.transfer",
          "inventory.levels.read",
          "inventory.transfer.approve",
        ],
      },
    },
  })
  const to = await db.location.create({
    data: {
      organizationId,
      name: "Receiving site",
      code: randomUUID(),
      type: "STORE",
    },
  })
  await db.item.update({
    where: { id: itemId },
    data: {
      trackSerialNumbers: mode === "serial",
      trackBatches: true,
      trackExpiry: true,
    },
  })
  async function purchase(
    quantity: number,
    discount: number,
    identities: {
      batchNumber: string
      expiryDate: string
      serialNumbers?: string[]
    } = {
      batchNumber: lot,
      expiryDate: expiry,
      ...(mode === "serial" ? { serialNumbers: serials } : {}),
    },
  ) {
    const po = await approvedOrder(f, discount, 0)
    const draft = {
      kind: "receive" as const,
      orderId: po.id,
      locationId: f.locationId,
      inspectionOutcome: "PASSED" as const,
      items: [
        {
          lineId: po.lines[0].id,
          receivedQuantity: quantity,
          ...identities,
        },
      ],
    }
    const preview = await previewPurchaseReceiving(draft, reviewer)
    await confirmPurchaseReceiving(
      {
        draft,
        expectedRevision: preview.revision,
        idempotencyKey: randomUUID(),
      },
      reviewer,
    )
  }
  if (mode === "serial") await purchase(3, openingSerialDiscount)
  else {
    // At the source, two cost XAF 100, one costs 99.99 after its PO discount.
    await purchase(2, 0)
    await purchase(1, 0.1)
  }
  const draft = async (quantity: number) =>
    (
      await createStockTransfer({
        organizationId,
        createdById: buyer.actorId,
        fromLocationId: f.locationId,
        toLocationId: to.id,
        lines: [{ itemId, requestedQuantity: quantity }],
      })
    ).transfer
  const approved = async (allocations: IdentityGroup[]) => {
    const t = await draft(allocations.reduce((n, a) => n + a.quantity, 0))
    const submitted = (
      await transitionStockTransfer(
        command(t, "SUBMIT", buyer.actorId, allocations),
      )
    ).transfer
    return (
      await transitionStockTransfer(
        command(submitted, "APPROVE", reviewer.actorId),
      )
    ).transfer
  }
  const position = async (t: Transfer) => {
    const levels = await db.inventoryLevel.findMany({
      where: { itemId, locationId: { in: [f.locationId, to.id] } },
    })
    const a = levels.find((l) => l.locationId === f.locationId),
      b = levels.find((l) => l.locationId === to.id)
    const allocations = await db.stockTransferAllocation.findMany({
      where: { organizationId, transferId: t.id },
      include: { receipts: true, dispatchMovement: true },
    })
    let transitQuantity = new Prisma.Decimal(0),
      transitValue = new Prisma.Decimal(0)
    for (const allocation of allocations) {
      expect(allocation.currency).toBe("XAF")
      expect(allocation.transferLineId).toBe(t.lines[0].id)
      expect(allocation.dispatchMovement).toMatchObject({
        referenceId: t.id,
        locationId: f.locationId,
        type: "TRANSFER_OUT",
      })
      expect(allocation.receivedQuantity.toString()).toBe(
        allocation.receipts
          .reduce((n, r) => n.plus(r.quantity), new Prisma.Decimal(0))
          .toString(),
      )
      expect(allocation.receivedValue.toString()).toBe(
        allocation.receipts
          .reduce((n, r) => n.plus(r.value), new Prisma.Decimal(0))
          .toString(),
      )
      transitQuantity = transitQuantity
        .plus(allocation.dispatchedQuantity)
        .minus(allocation.receivedQuantity)
      transitValue = transitValue
        .plus(allocation.dispatchedValue)
        .minus(allocation.receivedValue)
    }
    expect(b?.quantityInTransit.toNumber() ?? 0).toBe(
      transitQuantity.toNumber(),
    )
    return {
      source: [
        a?.quantityOnHand.toNumber() ?? 0,
        a?.totalValue.toNumber() ?? 0,
      ],
      transit: [transitQuantity.toNumber(), transitValue.toNumber()],
      destination: [
        b?.quantityOnHand.toNumber() ?? 0,
        b?.totalValue.toNumber() ?? 0,
      ],
    }
  }
  const registry = async () =>
    (
      await db.serialNumber.findMany({
        where: { organizationId, itemId },
        orderBy: { serialNumber: "asc" },
      })
    ).map((s) => [
      s.serialNumber,
      s.status,
      s.locationId,
      s.inTransitTransferLineId,
    ])
  return { ...f, to: to.id, draft, approved, position, registry, purchase }
}
