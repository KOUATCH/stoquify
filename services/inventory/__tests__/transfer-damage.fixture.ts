import { db } from "@/prisma/db"
import { serialGroup, lot, expiry } from "./tracked-stock-transfer.fixture"
import { shortageWarehouse } from "./transfer-shortage.fixture"

/** Three native dispatched units at XAF 100 each. Only call after the runner checks its isolated database. */
export async function transferDamageFixture() {
  const f = await shortageWarehouse()
  const transfer = await f.ship(serialGroup("S1", "S2", "S3"))
  const allocations = await db.stockTransferAllocation.findMany({
    where: { organizationId: f.organizationId, transferId: transfer.id },
    select: { id: true, transferLineId: true, serial: { select: { serialNumber: true } } },
  })
  function unit(serial: string) {
    const allocation = allocations.find(row => row.serial?.serialNumber === serial)
    if (!allocation) throw new Error("Dispatched fixture serial missing: " + serial)
    return { transferId: transfer.id, allocationId: allocation.id, lineId: allocation.transferLineId, serial, batchNumber: lot, expiryDate: expiry }
  }
  return { ...f, transfer, sound: unit("S1"), releasable: unit("S2"), discardable: unit("S3") }
}

/** Three units in one allocation, for split disposition and residual cost rounding. */
export async function transferDamageLotFixture() {
  const f = await shortageWarehouse("lot")
  const transfer = await f.ship([{ quantity: 3, batchNumber: lot, expiryDate: expiry }])
  const allocation = await db.stockTransferAllocation.findFirstOrThrow({
    where: { organizationId: f.organizationId, transferId: transfer.id }, select: { id: true, transferLineId: true },
  })
  return { ...f, transfer, transferId: transfer.id, allocationId: allocation.id, lineId: allocation.transferLineId, lot, expiry }
}
