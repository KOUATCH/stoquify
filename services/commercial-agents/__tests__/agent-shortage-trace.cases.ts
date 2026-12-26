import { listAgentExceptions } from "../commercial-agent-exceptions"
import { readAgentRegister } from "../commercial-agent-register"
import { readAgentHistory } from "../commercial-agent-history"
import { db } from "@/prisma/db"
import { commercialDispatchSchema, commercialSettlementSchema } from "../commercial-agent.schemas"
import { dispatchAgentStock, registerAgentRecall, reviewAgentSettlement, submitAgentSettlement } from "../commercial-agent.service"
import { requestAgentShortage, reviewAgentShortage } from "../commercial-agent-shortage"
import { listAgentShortages } from "../commercial-agent-shortage-read"
import { createController, decideReversal, proposeReversal } from "./agent-reversal.cases"
import type { ChangeDeps, Fixture } from "./commercial-agent-operations.postgres.test"

// Registered by the guarded PostgreSQL suite, using a new tenant and real agent sessions for each test.
export function shortageTraceTests(deps: ChangeDeps) {
  const { fixture, seedLots, dispatchInput, returnOnlyInput, stock, setupDisposal } = deps
  const lot = { batchNumber: "TRACE-7", expiryDate: `${new Date().getUTCFullYear() + 1}-11-15` }

  async function issue(f: Fixture, quantity: string, reference: string, serials?: string[]) {
    const shipment = await dispatchAgentStock(f.dispatcher, commercialDispatchSchema.parse({
      ...dispatchInput(f, quantity, reference),
      lines: (serials ?? [undefined]).map(serialNumber => ({ ...lot, itemId: f.item.id, quantity, serialNumber })),
    }))
    return db.commercialAgentDispatchLine.findMany({
      where: { organizationId: f.orgId, dispatchId: shipment.id }, orderBy: { serialNumber: "asc" },
    })
  }

  async function missing(f: Fixture, lines: { id: string; count: string }[]) {
    const intake = returnOnlyInput(f, lines[0].id, "SHORT-" + lines[0].id, "0")
    const saved = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      ...intake, evidenceReference: "MISSING-TRACKED-1", exceptionNote: "The issued units could not be located.",
      lines: lines.map(({ id, count }) => ({ ...intake.lines[0], dispatchLineId: id, missingQuantity: count })),
    }))
    await reviewAgentSettlement(f.reviewer, { settlementId: saved.id, decision: "APPROVED", note: "Checked dispatch evidence and signed summary" })
    const access = { organizationId: f.orgId, userId: f.reviewer.userId, siteIds: null, review: true, readAllSettlements: true, readSettlements: true }
    const read = async () => {
      const page = await listAgentShortages(access, ["AGENT_TRANSACTIONS_RECONCILE", "inventory.transfer.approve"], { page: 0, scope: "ALL" })
      return page.rows.find(row => row.id === saved.id)!
    }
    const request = async (operation: "RECOVER" | "HOLD" | "WRITE_OFF", dispatchLineId: string, reference: string, quantity = "1") => {
      const row = await read()
      return requestAgentShortage(f.cashier, {
        settlementId: saved.id, version: row.version, reference, operation, quantity, dispatchLineId,
        reason: "Verified the missing items against the signed report", evidenceReference: "FORM-" + reference,
        ...(operation === "WRITE_OFF" ? {} : { posSessionId: f.session.id, inspected: true }),
      })
    }
    const decide = async (shortageId: string, decision = "APPROVED") => {
      await db.session.update({ where: { id: f.reviewer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
      return reviewAgentShortage(f.reviewer, { shortageId, decision, reason: "Independent recount and evidence reviewed",
        evidenceReference: "CHECK-" + shortageId })
    }
    return { read, request, decide }
  }

  it("keeps serials unavailable until recovery, quarantines recalled returns and writes off only the lost serial", async () => {
    const f = await fixture()
    const serials = ["TRACE-A", "TRACE-B", "TRACE-C"]
    await seedLots(f, [{ ...lot, quantity: 3, serialNumbers: serials }])
    const [a, b, c] = await issue(f, "1", "ISSUE-SERIALS", serials)
    const { read, request, decide } = await missing(f, [a, b, c].map(line => ({ id: line.id, count: "1" })))
    const scope = { organizationId: f.orgId }
    const registry = () => db.serialNumber.findMany({ where: scope, orderBy: { serialNumber: "asc" } })
    expect((await registry()).map(s => s.status)).toEqual(["RESERVED", "RESERVED", "RESERVED"])
    await decide((await request("RECOVER", a.id, "FOUND-A")).id)
    await expect(request("WRITE_OFF", a.id, "CANNOT-LOSE-A")).rejects.toThrow()
    const pending = await request("RECOVER", b.id, "FOUND-B")
    await registerAgentRecall(f.reviewer, { dispatchLineId: b.id, reason: "Check stability of this lot", reference: "RCL-11" })
    await expect(decide(pending.id)).rejects.toThrow()
    await decide(pending.id, "REJECTED")
    await decide((await request("HOLD", b.id, "HOLD-B")).id)
    await setupDisposal(f)
    const loss = await request("WRITE_OFF", c.id, "LOST-C")
    await decide(loss.id)
    await decide(loss.id)
    expect(await registry()).toMatchObject([
      { serialNumber: "TRACE-A", status: "AVAILABLE", locationId: f.salesPoint.id },
      { serialNumber: "TRACE-B", status: "DAMAGED", locationId: f.agent.quarantineLocationId },
      { serialNumber: "TRACE-C", status: "WRITTEN_OFF", locationId: null },
    ])
    expect((await read()).openLines).toHaveLength(0)
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 1, available: 1, value: "20.00" })
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    const moves = await db.inventoryTransaction.findMany({ where: { ...scope, type: "ADJUSTMENT_OUT" } })
    const retained = await db.commercialAgentShortage.findUniqueOrThrow({ where: { id: loss.id } })
    expect(moves).toMatchObject([{ batchNumber: lot.batchNumber, expiryDate: new Date(lot.expiryDate),
      serialNumbers: ["TRACE-C"], locationId: f.agent.custodyLocationId, referenceId: retained.adjustmentId, referenceType: "STOCK_ADJUSTMENT" }])
    expect(moves[0].totalCost.toFixed(2)).toBe("20.00")
    expect(retained.journalEntryId).toBeTruthy()
    expect(await db.inventoryTransaction.count({ where: { ...scope, type: "SALE" } })).toBe(0)
  })

  it("retains pending custody when the registry or dispatch evidence changes", async () => {
    const f = await fixture()
    await seedLots(f, [{ ...lot, quantity: 1, serialNumbers: ["UNIT-M"] }])
    const [line] = await issue(f, "1", "ISSUE-M", ["UNIT-M"])
    const { request, decide } = await missing(f, [{ id: line.id, count: "1" }])
    const pending = await request("RECOVER", line.id, "FOUND-M")
    const organizationId = f.orgId
    const unit = { organizationId, serialNumber: "UNIT-M" }
    await db.serialNumber.updateMany({ where: unit, data: { batchNumber: "OTHER-BATCH" } })
    await expect(decide(pending.id)).rejects.toThrow()
    await db.serialNumber.updateMany({ where: unit, data: { batchNumber: lot.batchNumber } })
    const movement = { organizationId, referenceId: line.dispatchId, locationId: f.agent.custodyLocationId }
    await db.inventoryTransaction.updateMany({ where: movement, data: { totalCost: "19.99" } })
    await expect(decide(pending.id)).rejects.toThrow(/custody evidence/i)
    expect(await db.commercialAgentShortage.findUnique({ where: { id: pending.id } })).toMatchObject({
      status: "PENDING", supplementaryId: null, stockEventId: null,
    })
    expect(await stock(f, f.salesPoint.id)).toBeNull()
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    await db.inventoryTransaction.updateMany({ where: movement, data: { totalCost: "20.00" } })
    await decide(pending.id)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 1, available: 1, value: "20.00" })
  })

  it("requires reversal of a serial's release before undoing its hold and reopening the original shortage", async () => {
    const f = await fixture()
    const controller = await createController(f.orgId)
    const serialNumber = "HOLD-UNIT"
    await seedLots(f, [{ ...lot, quantity: 1, serialNumbers: [serialNumber] }])
    const [line] = await issue(f, "1", "HOLD-STOCK", [serialNumber])
    const { read, request, decide } = await missing(f, [{ id: line.id, count: "1" }])
    const hold = await request("HOLD", line.id, "HELD-UNIT")
    await decide(hold.id)
    const receipt = await db.commercialAgentShortage.findUniqueOrThrow({ where: { id: hold.id } })
    const release = await deps.propose(f, receipt.supplementaryId!, line.id, "RELEASE", "QUALITY", "1")
    await deps.decide(f, release.id)
    await expect(proposeReversal(f.reviewer, hold.id, "BLOCK-HOLD")).rejects.toThrow()
    const undoRelease = await proposeReversal(f.reviewer, release.id, "UNDO-RELEASE")
    await decideReversal(controller, undoRelease.id)
    const unit = () => db.serialNumber.findFirstOrThrow({ where: { organizationId: f.orgId, serialNumber } })
    const identity = { batchNumber: lot.batchNumber, expiryDate: new Date(lot.expiryDate) }
    expect(await unit()).toMatchObject({ ...identity, status: "DAMAGED", locationId: f.agent.quarantineLocationId })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    const undoHold = await proposeReversal(f.reviewer, hold.id, "UNDO-HOLD")
    await expect(deps.propose(f, receipt.supplementaryId!, line.id, "DISPOSE", "QUALITY", "1")).rejects.toThrow()
    await decideReversal(controller, undoHold.id)
    await expect(deps.propose(f, receipt.supplementaryId!, line.id, "RELEASE", "QUALITY", "1")).rejects.toThrow()
    const access = { organizationId: f.orgId, userId: controller.userId, siteIds: null, review: true, readSettlements: true, readAllSettlements: true }
    expect((await listAgentExceptions(access, { page: 0, category: "QUARANTINE" })).count).toBe(0)
    expect((await listAgentExceptions(access, { page: 0, category: "MISSING" })).count).toBe(1)
    expect(await readAgentRegister(access, f.businessDate, f.businessDate)).toMatchObject([{
      lines: [{ fromMissing: "0", closing: "0", missing: "1", quality: "0", restocked: "0" }],
    }])
    const original = (await readAgentHistory(access)).settlements.find(s => s.id === receipt.supplementaryId)
    expect(original).toMatchObject({ status: "APPROVED", reversalReference: "UNDO-HOLD" })
    expect(await unit()).toMatchObject({ ...identity, status: "RESERVED", locationId: f.agent.custodyLocationId })
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    expect((await read()).openLines).toMatchObject([{ dispatchLineId: line.id, remaining: "1" }])
    const movements = await db.inventoryTransaction.findMany({ where: { organizationId: f.orgId, referenceId: undoHold.id },
      include: { reversalOfTransaction: true } })
    expect(movements).toHaveLength(2)
    for (const movement of movements) {
      expect(movement).toMatchObject({ ...identity, serialNumbers: [serialNumber],
        reversalOfTransaction: { ...identity, serialNumbers: [serialNumber], referenceId: receipt.supplementaryId, locationId: movement.locationId } })
      expect(movement.quantity.plus(movement.reversalOfTransaction!.quantity).eq(0)).toBe(true)
      expect(movement.totalCost.eq(movement.reversalOfTransaction!.totalCost)).toBe(true)
    }
    await decide((await request("RECOVER", line.id, "FOUND-HELD-UNIT")).id)
    expect(await unit()).toMatchObject({ ...identity, status: "AVAILABLE", locationId: f.salesPoint.id })
    expect((await read()).openLines).toHaveLength(0)
  })

  it("reverses a batch recovery exactly and refuses a later reversal after the stock was consumed and replenished", async () => {
    const f = await fixture()
    const controller = await createController(f.orgId)
    await seedLots(f, [{ ...lot, quantity: 2 }])
    const [line] = await issue(f, "2", "RECOVERY-STOCK")
    const { request, decide, read } = await missing(f, [{ id: line.id, count: "2" }])
    const first = await request("RECOVER", line.id, "RESTOCK-ONCE", "0.5")
    await decide(first.id)
    const undo = await proposeReversal(f.reviewer, first.id, "UNDO-RESTOCK")
    await decideReversal(controller, undo.id)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 2, available: 0, value: "40.00" })
    expect((await read()).openLines).toMatchObject([{ dispatchLineId: line.id, remaining: "2" }])
    const second = await request("RECOVER", line.id, "RESTOCK-ALL", "2")
    await decide(second.id)
    const pending = await proposeReversal(f.reviewer, second.id, "BLOCK-RESTOCK")
    // Retain a subsequent sale and receipt of the same lot. The aggregate
    // balance is unchanged, but the units originally returned have left.
    const now = new Date()
    const identity = { organizationId: f.orgId, itemId: f.item.id, locationId: f.salesPoint.id, unitCost: 20, totalCost: 40,
      batchNumber: lot.batchNumber, expiryDate: new Date(lot.expiryDate), serialNumbers: [],
      effectiveAt: now, recordedAt: now, timeProvenance: "EXPLICIT_SOURCE_TIME" as const }
    await db.inventoryTransaction.createMany({ data: [
      { ...identity, type: "SALE", quantity: -2, balanceAfter: 0 },
      { ...identity, type: "TRANSFER_IN", quantity: 2, balanceAfter: 2 },
    ] })
    await expect(decideReversal(controller, pending.id)).rejects.toThrow(/moved/i)
    expect(await db.commercialAgentReversal.findUniqueOrThrow({ where: { id: pending.id } }))
      .toMatchObject({ status: "PENDING", stockEventId: null })
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.orgId, referenceId: pending.id } })).toBe(0)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 2, available: 2, value: "40.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
  })

  it("splits a lot without consuming another outstanding dispatch or losing the final cent", async () => {
    const f = await fixture()
    await seedLots(f, [{ ...lot, quantity: 3 }])
    await db.inventoryLevel.update({ where: { itemId_locationId: { itemId: f.item.id, locationId: f.source.id } }, data: { totalValue: "60.01" } })
    await db.inventoryTransaction.updateMany({ where: { organizationId: f.orgId, type: "INITIAL_STOCK" }, data: { totalCost: "60.01" } })
    const [a] = await issue(f, "2", "ISSUE-AM")
    const [b] = await issue(f, "1", "ISSUE-PM")
    const { read, request, decide } = await missing(f, [{ id: a.id, count: "2" }])
    await setupDisposal(f)
    await decide((await request("RECOVER", a.id, "PARTIAL", "0.5")).id)
    expect((await read()).openLines).toMatchObject([{ dispatchLineId: a.id, remaining: "1.5" }])
    await expect(request("WRITE_OFF", a.id, "EXTRA", "2")).rejects.toThrow()
    await decide((await request("WRITE_OFF", a.id, "FINAL", "1.5")).id)
    const remaining = await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: b.id } })
    expect(remaining.remainingQuantity.toString()).toBe("1")
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 0.5, available: 0.5, value: "10.00" })
    const adjustment = await db.inventoryTransaction.findFirstOrThrow({ where: { organizationId: f.orgId, type: "ADJUSTMENT_OUT" } })
    expect(adjustment.totalCost.toFixed(2)).toBe("30.01")
  })
}
