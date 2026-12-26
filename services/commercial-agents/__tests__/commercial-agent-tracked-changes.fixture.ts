import { db } from "@/prisma/db"
import { commercialDispatchSchema, commercialSettlementSchema } from "../commercial-agent.schemas"
import { dispatchAgentStock, registerAgentRecall, reviewAgentSettlement, submitAgentSettlement } from "../commercial-agent.service"
import type { ChangeDeps, Fixture } from "./commercial-agent-operations.postgres.test"

// Registered inside the disposable-target suite. Keep its database guard and real transaction timers.
export function trackedChangeTests(deps: ChangeDeps) {
  const { fixture, seedLots, dispatchInput, returnOnlyInput, stock, changes, propose, decide, setupDisposal } = deps

  async function issue(f: Fixture, batchNumber: string, quantity: string, reference: string, expiryDate?: string, serials?: string[]) {
    const dispatch = await dispatchAgentStock(f.dispatcher, commercialDispatchSchema.parse({
      ...dispatchInput(f, quantity, reference),
      lines: (serials ?? [undefined]).map(serialNumber => ({ itemId: f.item.id, batchNumber, expiryDate, serialNumber, quantity })),
    }))
    return db.commercialAgentDispatchLine.findMany({
      where: { organizationId: f.orgId, dispatchId: dispatch.id }, orderBy: { serialNumber: "asc" },
    })
  }

  async function quarantine(f: Fixture, held: { id: string; damaged?: string; quality?: string; expired?: string }[]) {
    const intake = returnOnlyInput(f, held[0].id, "INTAKE-" + held[0].id, "0")
    const saved = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      ...intake, evidenceReference: "INSPECTION-1", exceptionNote: "Separate and hold all inspected returns.",
      lines: held.map(({ id, damaged, quality, expired }) => ({
        ...intake.lines[0], dispatchLineId: id, damagedQuantity: damaged ?? "0", qualityQuantity: quality, expiredQuantity: expired,
      })),
    }))
    await reviewAgentSettlement(f.reviewer, { settlementId: saved.id, decision: "APPROVED", note: "Counts checked against inspection." })
    return saved.id
  }

  it("releases only the inspected serial and disposes of its recalled sibling against the original lot", async () => {
    const f = await fixture()
    const lot = { batchNumber: "LOT-Q", expiryDate: `${new Date().getUTCFullYear() + 1}-10-15` }
    const serials = ["UNIT-01", "UNIT-02"]
    await seedLots(f, [{ ...lot, quantity: 2, serialNumbers: serials }])
    const [first, second] = await issue(f, lot.batchNumber, "1", "SERIAL-ISSUE", lot.expiryDate, serials)
    const id = await quarantine(f, [{ id: first.id, quality: "1" }, { id: second.id, damaged: "1" }])
    const release = await propose(f, id, first.id, "RELEASE", "QUALITY", "1")
    await decide(f, release.id)
    const registry = () => db.serialNumber.findMany({ where: { organizationId: f.orgId }, orderBy: { serialNumber: "asc" } })
    expect(await registry()).toMatchObject([
      { serialNumber: "UNIT-01", status: "AVAILABLE", locationId: f.salesPoint.id },
      { serialNumber: "UNIT-02", status: "DAMAGED", locationId: f.agent.quarantineLocationId },
    ])
    const pending = await propose(f, id, second.id, "RELEASE", "DAMAGED", "1")
    await registerAgentRecall(f.reviewer, { dispatchLineId: second.id, reason: "Lot safety investigation", reference: "RCL-12" })
    await expect(decide(f, pending.id)).rejects.toThrow(/recall/i)
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    await decide(f, pending.id, "REJECTED")
    await expect(propose(f, id, second.id, "RELEASE", "DAMAGED", "1")).rejects.toThrow(/recall/i)
    await setupDisposal(f)
    const disposal = await propose(f, id, second.id, "DISPOSE", "DAMAGED", "1")
    await decide(f, disposal.id)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 1, available: 1, value: "20.00" })
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await registry()).toMatchObject([
      { serialNumber: "UNIT-01", status: "AVAILABLE", locationId: f.salesPoint.id },
      { serialNumber: "UNIT-02", status: "WRITTEN_OFF", locationId: null },
    ])
    const identity = { batchNumber: lot.batchNumber, expiryDate: new Date(lot.expiryDate) }
    expect(await db.inventoryTransaction.findMany({ where: { organizationId: f.orgId, locationId: f.salesPoint.id } }))
      .toMatchObject([{ ...identity, serialNumbers: ["UNIT-01"], type: "TRANSFER_IN", referenceId: release.id }])
    const removed = await db.inventoryTransaction.findMany({ where: { organizationId: f.orgId, type: "ADJUSTMENT_OUT" } })
    expect(removed).toMatchObject([{ ...identity, serialNumbers: ["UNIT-02"], referenceType: "STOCK_ADJUSTMENT" }])
    expect(removed[0].quantity.toString()).toBe("-1")
    expect(removed[0].totalCost.toFixed(2)).toBe("20.00")
    const record = await db.commercialAgentChange.findUniqueOrThrow({ where: { id: disposal.id } })
    expect(removed[0].referenceId).toBe(record.adjustmentId)
    expect(record.journalEntryId).toBeTruthy()
    expect((await changes(f, id)).holds).toEqual([])
  })

  it("preserves all cents on partial releases from two issues sharing one quarantine receipt", async () => {
    const f = await fixture()
    await seedLots(f, [{ batchNumber: "COMMON", quantity: 3 }])
    await db.inventoryLevel.update({ where: { itemId_locationId: { itemId: f.item.id, locationId: f.source.id } }, data: { totalValue: "60.01" } })
    await db.inventoryTransaction.updateMany({ where: { organizationId: f.orgId, type: "INITIAL_STOCK" }, data: { totalCost: "60.01" } })
    const [a] = await issue(f, "COMMON", "1", "AM-01")
    const [b] = await issue(f, "COMMON", "2", "PM-01")
    const id = await quarantine(f, [{ id: a.id, damaged: "1" }, { id: b.id, damaged: "2" }])
    const locationId = f.agent.quarantineLocationId
    const receipts = await db.inventoryTransaction.findMany({ where: { organizationId: f.orgId, locationId, referenceId: id } })
    expect(receipts).toHaveLength(1)
    expect(receipts[0].totalCost.toFixed(2)).toBe("60.01")
    for (const [line, qty] of [[b, "0.5"], [a, "1"], [b, "1.5"]] as const) {
      const request = await propose(f, id, line.id, "RELEASE", "DAMAGED", qty)
      await decide(f, request.id)
      expect(await db.commercialAgentChange.findUnique({ where: { id: request.id } }))
        .toMatchObject({ sourceTransactionId: receipts[0].id, dispatchLineId: line.id, status: "APPROVED" })
    }
    expect(await stock(f, locationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 3, available: 3, value: "60.01" })
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
  })

  it("retains a lot in quarantine across unit, product and tracking changes until its original identity is restored", async () => {
    const f = await fixture()
    const unit = await db.unit.create({ data: { organizationId: f.orgId, nameEn: "Carton", symbol: "ctn", baseUnit: "pc", conversionRate: 12 } })
    const where = { id: f.item.id }
    await db.item.update({ where, data: { unitId: unit.id } })
    await seedLots(f, [{ batchNumber: "CARTONS", quantity: 1 }])
    const [line] = await issue(f, "CARTONS", "1", "CARTON-1")
    const id = await quarantine(f, [{ id: line.id, damaged: "1" }])
    const pending = await propose(f, id, line.id, "RELEASE", "DAMAGED", "1")
    await db.unit.update({ where: { id: unit.id }, data: { conversionRate: 24 } })
    await expect(decide(f, pending.id)).rejects.toThrow(/stock unit/i)
    await db.unit.update({ where: { id: unit.id }, data: { conversionRate: 12 } })
    await db.item.update({ where, data: { isActive: false } })
    await expect(decide(f, pending.id)).rejects.toThrow(/tracking policy/i)
    await db.item.update({ where, data: { isActive: true, trackExpiry: true } })
    await expect(decide(f, pending.id)).rejects.toThrow(/tracking policy/i)
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    expect(await stock(f, f.salesPoint.id)).toBeNull()
    await db.item.update({ where, data: { trackExpiry: false } })
    const pool = { itemId_locationId: { itemId: f.item.id, locationId: f.agent.quarantineLocationId } }
    await db.inventoryLevel.update({ where: pool, data: { totalValue: "20.01" } })
    await expect(decide(f, pending.id)).rejects.toThrow(/quarantine evidence/i)
    await db.inventoryLevel.update({ where: pool, data: { totalValue: "20.00" } })
    await decide(f, pending.id)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 1, available: 1, value: "20.00" })
  })

  it("checks expiry in the organization timezone at release and prevents an expired return from being restocked", async () => {
    jest.useFakeTimers({
      now: new Date("2026-06-02T07:00:00Z"),
      doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate",
        "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    })
    try {
      const f = await fixture()
      await db.organization.update({ where: { id: f.orgId }, data: { timezone: "Pacific/Kiritimati" } })
      const expiry = "2026-06-03"
      await seedLots(f, [{ batchNumber: "SHORT", expiryDate: expiry, quantity: 2, serialNumbers: ["A", "B"] }])
      const [a, b] = await issue(f, "SHORT", "1", "SHORT-1", expiry, ["A", "B"])
      const id = await quarantine(f, [{ id: a.id, damaged: "1" }])
      const pending = await propose(f, id, a.id, "RELEASE", "DAMAGED", "1")
      // UTC is still June 3. The organization has crossed midnight on June 4.
      jest.setSystemTime(new Date("2026-06-03T11:00:00Z"))
      await expect(decide(f, pending.id)).rejects.toThrow(/expir/i)
      await decide(f, pending.id, "REJECTED")
      await expect(propose(f, id, a.id, "RELEASE", "DAMAGED", "1")).rejects.toThrow(/expir/i)
      const expired = await quarantine({ ...f, businessDate: "2026-06-04" }, [{ id: b.id, expired: "1" }])
      await expect(propose(f, expired, b.id, "RELEASE", "EXPIRED", "1")).rejects.toThrow(/expir/i)
      expect(await stock(f, f.salesPoint.id)).toBeNull()
      expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 2, available: 0, value: "40.00" })
      await setupDisposal(f)
      const disposal = await propose(f, expired, b.id, "DISPOSE", "EXPIRED", "1")
      await decide(f, disposal.id)
      expect(await stock(f, f.salesPoint.id)).toBeNull()
      expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
      expect(await db.serialNumber.findMany({ where: { organizationId: f.orgId }, orderBy: { serialNumber: "asc" } }))
        .toMatchObject([{ serialNumber: "A", status: "DAMAGED" }, { serialNumber: "B", status: "WRITTEN_OFF" }])
    } finally {
      jest.useRealTimers()
    }
  })
}
