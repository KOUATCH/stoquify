import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { postPOSStockIssue } from "../inventory-stock-event.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { transferInclude } from "../inventory-transfer.service"
import { readTransferDamage, recordTransferDamage } from "../transfer-damage.service"
import { recordTransferShortage } from "../transfer-shortage.service"
import { transferDamageFixture, transferDamageLotFixture } from "./transfer-damage.fixture"
import { shortageWarehouse } from "./transfer-shortage.fixture"
import { command, serialGroup } from "./tracked-stock-transfer.fixture"

type Actor = Parameters<typeof recordTransferDamage>[1]
type DamageCommand = Parameters<typeof recordTransferDamage>[0]
type Target = { transferId: string; allocationId: string }
type SiteFixture = Pick<Awaited<ReturnType<typeof shortageWarehouse>>, "organizationId" | "itemId" | "source" | "destination">
const current = (organizationId: string, id: string) => db.stockTransfer.findFirstOrThrow({ where: { organizationId, id }, include: transferInclude })
async function intent(ref: Target, actor: Actor, operation: DamageCommand["operation"], caseId?: string, quantity = "1") {
  const t = await current(actor.organizationId, ref.transferId)
  return { organizationId: actor.organizationId, transferId: t.id, allocationId: ref.allocationId,
    expectedUpdatedAt: t.updatedAt.toISOString(), requestId: randomUUID(), reason: "Receiving inspector documented carton damage. " + operation,
    operation, ...(operation === "INTAKE" ? { quantity } : { caseId }) } as DamageCommand
}
async function level(f: SiteFixture, locationId: string) {
  const row = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: f.itemId, locationId } } })
  return { onHand: row.quantityOnHand.toNumber(), available: row.quantityAvailable.toNumber(), onHandValue: row.totalValue.toFixed(2),
    transit: row.quantityInTransit.toNumber(), quarantine: row.quantityQuarantined.toNumber(), quarantineValue: row.quarantinedValue.toFixed(2) }
}
const journals = (organizationId: string) => db.journalEntry.count({ where: { organizationId } })
const suite = process.env.RUN_TRANSFER_DAMAGE_POSTGRES === "1" ? describe : describe.skip
suite("tracked transfer damage on isolated PostgreSQL", () => {
  beforeAll(async () => {
    const target = process.env.TRANSFER_DAMAGE_TEST_DATABASE, url = new URL(process.env.DATABASE_URL!)
    expect(process.env.NODE_ENV).toBe("test")
    expect(target).toMatch(/^stoquify_transfer_damage_test_[a-f0-9]{8}$/)
    expect([url.hostname, url.port, url.pathname, url.searchParams.get("schema") ?? "public"]).toEqual([
      "127.0.0.1", process.env.TRANSFER_DAMAGE_TEST_PORT, "/" + target, "public",
    ])
    expect(await db.$queryRaw`SELECT current_database() AS database, inet_server_port() AS port, current_schema() AS schema`).toEqual([
      { database: target, port: Number(url.port), schema: "public" },
    ])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
    expect(process.env.TRACKED_TRANSFER_DAMAGE_ENABLED).toBe("true")
  })
  afterAll(() => db.$disconnect())
  jest.setTimeout(120_000)

  it("conserves three units/XAF 300 across ordinary receipt, restricted damage, release and independent finance disposal", async () => {
    const f = await transferDamageFixture()
    const priorJournals = await journals(f.organizationId)
    await transitionStockTransfer(command(f.transfer, "RECEIVE", f.receiverId, serialGroup(f.sound.serial)))
    const first = await intent(f.releasable, f.receiver, "INTAKE"), intake = await recordTransferDamage(first, f.receiver)
    expect(intake).toMatchObject({ status: "QUARANTINED", replayed: false })
    expect(await recordTransferDamage(first, f.receiver)).toEqual({ ...intake, replayed: true })
    const step = await db.stockTransferDamageEvent.findFirstOrThrow({ where: { caseId: intake.caseId, operation: "INTAKE" } })
    const event = await db.businessEvent.findFirstOrThrow({ where: { organizationId: f.organizationId, sourceId: intake.caseId, idempotencyKey: "transfer-damage:" + step.id } })
    const observed = await readTransferDamage({ organizationId: f.organizationId, transferId: f.transfer.id }, f.manager)
    expect(step.transferUpdatedAt.toISOString()).toBe(intake.updatedAt)
    expect(step.occurredAt.toISOString()).toBe(event.occurredAt.toISOString())
    expect(observed.cases.find(c => c.id === intake.caseId)?.events[0].occurredAt).toBe(event.occurredAt.toISOString())
    await expect(recordTransferDamage({ ...first, reason: "Changed counted evidence" }, f.receiver)).rejects.toThrow()
    const second = await recordTransferDamage(await intent(f.discardable, f.receiver, "INTAKE"), f.receiver)
    expect((await current(f.organizationId, f.transfer.id)).status).toBe("COMPLETED")
    expect(await level(f, f.source)).toMatchObject({ onHand: 0, onHandValue: "0.00" })
    expect(await level(f, f.destination)).toEqual({ onHand: 1, available: 1, onHandValue: "100.00", transit: 0, quarantine: 2, quarantineValue: "200.00" })
    expect((await f.registry()).map(s => s.slice(0, 3))).toEqual([["S1", "AVAILABLE", f.destination], ["S2", "DAMAGED", f.destination], ["S3", "DAMAGED", f.destination]])
    const oldReceipt = command(await current(f.organizationId, f.transfer.id), "RECEIVE", f.receiverId, serialGroup(f.releasable.serial))
    await expect(transitionStockTransfer(oldReceipt)).rejects.toThrow()
    await db.location.update({ where: { id: f.destination }, data: { allowNegativeStock: true } })
    const saleId = randomUUID()
    await expect(postPOSStockIssue({ organizationId: f.organizationId, saleId, orderNumber: saleId, locationId: f.destination,
      actorId: f.buyer.actorId, lines: [{ itemId: f.itemId, quantity: 2, unitCost: 100 }] })).rejects.toThrow()
    expect(await db.inventoryTransaction.count({ where: { organizationId: f.organizationId, referenceId: saleId } })).toBe(0)
    expect(await journals(f.organizationId)).toBe(priorJournals)
    await expect(recordTransferDamage(await intent(f.releasable, f.receiver, "RELEASE", intake.caseId), f.receiver)).rejects.toThrow()
    const release = await intent(f.releasable, f.manager, "RELEASE", intake.caseId)
    await recordTransferDamage(release, f.manager)
    await expect(recordTransferDamage(release, f.manager)).resolves.toMatchObject({ status: "RELEASED", replayed: true })
    expect(await level(f, f.destination)).toMatchObject({ onHand: 2, available: 2, onHandValue: "200.00", quarantine: 1, quarantineValue: "100.00" })
    expect(await journals(f.organizationId)).toBe(priorJournals)
    await recordTransferDamage(await intent(f.discardable, f.manager, "REQUEST_DISCARD", second.caseId), f.manager)
    const writeOff = await intent(f.discardable, f.finance, "WRITE_OFF", second.caseId)
    const posted = await recordTransferDamage(writeOff, f.finance)
    await expect(recordTransferDamage(writeOff, f.finance)).resolves.toEqual({ ...posted, replayed: true })
    expect(await level(f, f.destination)).toMatchObject({ onHand: 2, available: 2, onHandValue: "200.00", quarantine: 0, quarantineValue: "0.00" })
    expect(await journals(f.organizationId)).toBe(priorJournals + 1)
    expect((await f.registry()).map(s => s.slice(0, 2))).toEqual([["S1", "AVAILABLE"], ["S2", "AVAILABLE"], ["S3", "WRITTEN_OFF"]])
    const row = await db.stockTransferDamage.findUniqueOrThrow({ where: { id: second.caseId } })
    expect(row).toMatchObject({ organizationId: f.organizationId, destinationLocationId: f.destination, status: "WRITTEN_OFF",
      reportedById: f.receiverId, reviewedById: f.managerId, periodId: f.periodId })
    expect(row.carryingValue.toFixed(2)).toBe("100.00")
    const journal = await db.journalEntry.findFirstOrThrow({ where: { id: row.journalEntryId!, organizationId: f.organizationId }, include: { lines: { include: { account: true } } } })
    expect(journal).toMatchObject({ status: "POSTED", periodId: f.periodId, currency: "XAF", sourceId: row.adjustmentId })
    expect(journal.lines.map(l => [l.account.mappingKey, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([
      ["INVENTORY", "0.00", "100.00"], ["INVENTORY_VARIANCE", "100.00", "0.00"],
    ])
    const events = await db.stockTransferDamageEvent.findMany({ where: { organizationId: f.organizationId, caseId: row.id }, orderBy: { occurredAt: "asc" } })
    expect(events.map(e => [e.operation,e.actorId])).toEqual([["INTAKE", f.receiverId],["REQUEST_DISCARD", f.managerId],["WRITE_OFF",f.financeId]])
    await expect(db.$executeRaw`UPDATE stock_transfer_damage_events SET reason=reason WHERE id=${events[0].id}`).rejects.toMatchObject({ code: "P2010", meta: { code: "23514" } })
  })

  it("keeps partial lots separate and preserves original rounding through release and disposal while intake is paused", async () => {
    const f = await transferDamageLotFixture()
    const group = (quantity: number) => [{ quantity, batchNumber: f.lot, expiryDate: f.expiry }]
    await transitionStockTransfer(command(f.transfer, "RECEIVE", f.receiverId, group(1)))
    const r1 = await intent(f, f.receiver, "INTAKE"), first = await recordTransferDamage(r1, f.receiver)
    const r2 = await intent(f, f.receiver, "INTAKE"), second = await recordTransferDamage(r2, f.receiver)
    const rows = await db.stockTransferDamage.findMany({ where: { organizationId:f.organizationId, allocationId:f.allocationId } })
    expect(rows.find(c => c.id === first.caseId)?.carryingValue.toFixed(2)).toBe("99.99")
    expect(rows.find(c => c.id === second.caseId)?.carryingValue.toFixed(2)).toBe("100.00")
    expect(await level(f, f.destination)).toMatchObject({ onHand:1, onHandValue:"100.00", quarantine:2, quarantineValue:"199.99", transit:0 })
    const beforePolicyChange = await level(f, f.destination)
    await db.item.update({ where: { id: f.itemId }, data: { trackSerialNumbers: true } })
    await expect(recordTransferDamage(await intent(f, f.manager, "RELEASE", second.caseId), f.manager)).rejects.toThrow()
    expect(await level(f, f.destination)).toEqual(beforePolicyChange)
    expect(await db.stockTransferDamage.findUniqueOrThrow({ where: { id: second.caseId } })).toMatchObject({
      status: "QUARANTINED", releaseMovementId: null,
    })
    await db.item.update({ where: { id: f.itemId }, data: { trackSerialNumbers: false } })
    const prior = process.env.TRACKED_TRANSFER_DAMAGE_ENABLED
    try {
      process.env.TRACKED_TRANSFER_DAMAGE_ENABLED = "false"
      await expect(recordTransferDamage(r1, f.receiver)).resolves.toMatchObject({ caseId:first.caseId, replayed:true })
      await expect(recordTransferDamage(await intent(f, f.receiver, "INTAKE"), f.receiver)).rejects.toThrow()
      await recordTransferDamage(await intent(f, f.manager, "RELEASE", second.caseId), f.manager)
      await recordTransferDamage(await intent(f, f.manager, "REQUEST_DISCARD", first.caseId), f.manager)
      await recordTransferDamage(await intent(f, f.finance, "WRITE_OFF", first.caseId), f.finance)
    } finally { process.env.TRACKED_TRANSFER_DAMAGE_ENABLED = prior }
    const alloc = await db.stockTransferAllocation.findUniqueOrThrow({ where: { id:f.allocationId } })
    expect([alloc.dispatchedQuantity.toNumber(), alloc.dispatchedValue.toFixed(2), alloc.receivedQuantity.toNumber(), alloc.receivedValue.toFixed(2)])
      .toEqual([3,"299.99",3,"299.99"])
    const written = await db.stockTransferDamage.findUniqueOrThrow({ where:{id:first.caseId} })
    const released = await db.stockTransferDamage.findUniqueOrThrow({ where:{id:second.caseId} })
    expect(released).toMatchObject({ status:"RELEASED", adjustmentId:null, journalEntryId:null })
    expect(released.releaseMovementId).toEqual(expect.any(String))
    const movement = await db.inventoryTransaction.findFirstOrThrow({ where:{ id:released.releaseMovementId!, organizationId:f.organizationId } })
    expect(movement).toMatchObject({ type:"TRANSFER_IN", locationId:f.destination, itemId:f.itemId, batchNumber:f.lot })
    expect(written).toMatchObject({ status:"WRITTEN_OFF", periodId:f.periodId })
    expect(written.carryingValue.toFixed(2)).toBe("99.99")
    expect(await level(f, f.destination)).toMatchObject({ onHand:2, available:2, onHandValue:"200.00", quarantine:0, quarantineValue:"0.00" })
    const history = await readTransferDamage({organizationId:f.organizationId,transferId:f.transfer.id}, f.manager)
    expect(history.cases.map(c => c.id).sort()).toEqual([first.caseId,second.caseId].sort())
  })

  it("denies cross-tenant, expired session, revoked authority, actor overlap, stale and mismatched decisions before any finance write", async () => {
    const f = await transferDamageFixture(), ref = f.releasable
    const input = await intent(ref, f.receiver, "INTAKE"), before = await level(f,f.destination)
    await expect(recordTransferDamage(input, { ...f.receiver, organizationId:randomUUID() })).rejects.toThrow()
    await expect(recordTransferDamage(await intent(ref, f.denied, "INTAKE"), f.denied)).rejects.toThrow()
    const paused = process.env.TRACKED_TRANSFER_DAMAGE_ENABLED
    try {
      process.env.TRACKED_TRANSFER_DAMAGE_ENABLED = "false"
      await expect(recordTransferDamage(input, f.receiver)).rejects.toThrow()
    } finally { process.env.TRACKED_TRANSFER_DAMAGE_ENABLED = paused }
    expect(await level(f,f.destination)).toEqual(before)
    const report = await recordTransferDamage(input, f.receiver)
    await expect(recordTransferDamage({ ...input, requestId:randomUUID() }, f.receiver)).rejects.toThrow()
    await expect(recordTransferDamage(await intent(ref, f.finance, "WRITE_OFF", report.caseId), f.finance)).rejects.toThrow()
    await expect(recordTransferDamage(await intent(f.discardable, f.manager, "REQUEST_DISCARD", report.caseId), f.manager)).rejects.toThrow()
    const reviewRole = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code:"location_manager" } })
    await db.user.update({ where:{id:f.receiverId},data:{roles:{connect:{id:reviewRole.id}}} })
    await db.location.update({where:{id:f.destination},data:{managerId:f.receiverId}})
    await expect(recordTransferDamage(await intent(ref,f.receiver,"REQUEST_DISCARD",report.caseId),f.receiver)).rejects.toThrow()
    await db.location.update({where:{id:f.destination},data:{managerId:f.managerId}})
    await recordTransferDamage(await intent(ref,f.manager,"REQUEST_DISCARD",report.caseId),f.manager)
    const original = await db.session.findUniqueOrThrow({ where:{id:f.finance.sessionId} })
    await db.session.update({ where:{id:original.id}, data:{expiresAt:new Date(Date.now()-60_000)} })
    const post = await intent(ref,f.finance,"WRITE_OFF",report.caseId)
    await expect(recordTransferDamage(post,f.finance)).rejects.toThrow()
    await db.session.update({ where:{id:original.id}, data:{expiresAt:original.expiresAt} })
    const financeRole = await db.role.findFirstOrThrow({where:{organizationId:f.organizationId,code:"Shortage controller"}})
    await db.user.update({where:{id:f.managerId},data:{roles:{connect:{id:financeRole.id}}}})
    await expect(recordTransferDamage(await intent(ref,f.manager,"WRITE_OFF",report.caseId),f.manager)).rejects.toThrow()
    await db.role.update({where:{id:financeRole.id},data:{permissions:{set:["inventory.levels.read"]}}})
    await expect(recordTransferDamage(post,f.finance)).rejects.toThrow()
    expect(await db.stockTransferDamage.findUnique({where:{id:report.caseId}})).toMatchObject({status:"DISCARD_REQUESTED",journalEntryId:null,adjustmentId:null})
    expect(await level(f,f.destination)).toMatchObject({quarantine:1,available:0})
  })

  it("commits only one physical outcome when a receipt competes with damage or a retained shortage disposal", async () => {
    const f = await transferDamageFixture(), ref = f.releasable
    const native = await current(f.organizationId,f.transfer.id), intake = await intent(ref,f.receiver,"INTAKE")
    const raced = await Promise.allSettled([transitionStockTransfer(command(native,"RECEIVE",f.receiverId,serialGroup(ref.serial))),recordTransferDamage(intake,f.receiver)])
    expect(raced.filter(r => r.status === "fulfilled")).toHaveLength(1)
    const first = await db.stockTransferAllocation.findUniqueOrThrow({where:{id:ref.allocationId},include:{serial:true}})
    expect(first.receivedQuantity.toNumber()).toBe(1)
    expect(["AVAILABLE","DAMAGED"]).toContain(first.serial?.status)
    const ref2 = f.discardable
    async function shortage(operation: "REPORT"|"CONFIRM"|"WRITE_OFF", actor: Actor, caseId?: string) {
      const t = await current(f.organizationId,f.transfer.id)
      return { organizationId:f.organizationId,transferId:t.id,allocationId:ref2.allocationId,operation,
        ...(operation === "REPORT" ? {quantity:"1"} : {caseId}),expectedUpdatedAt:t.updatedAt.toISOString(),requestId:randomUUID(),reason:"Documented missing serial before damage verification" }
    }
    const reported = await recordTransferShortage(await shortage("REPORT",f.receiver),f.receiver)
    await recordTransferShortage(await shortage("CONFIRM",f.manager,reported.caseId),f.manager)
    const writeOff = await shortage("WRITE_OFF",f.finance,reported.caseId), found = await intent(ref2,f.receiver,"INTAKE")
    const outcomes = await Promise.allSettled([recordTransferDamage(found,f.receiver),recordTransferShortage(writeOff,f.finance)])
    expect(outcomes.filter(r => r.status === "fulfilled")).toHaveLength(1)
    const second = await db.stockTransferAllocation.findUniqueOrThrow({where:{id:ref2.allocationId},include:{serial:true}})
    expect(second.receivedQuantity.plus(second.disposedQuantity).toNumber()).toBe(1)
    expect(second.receivedValue.plus(second.disposedValue).toFixed(2)).toBe("100.00")
    if (second.serial?.status === "DAMAGED") {
      expect(await db.stockTransferDamage.count({where:{organizationId:f.organizationId,allocationId:second.id,status:"QUARANTINED"}})).toBe(1)
      expect(await db.stockTransferShortage.findUnique({where:{id:reported.caseId}})).toMatchObject({journalEntryId:null})
      await expect(recordTransferShortage(await shortage("WRITE_OFF",f.finance,reported.caseId),f.finance)).rejects.toThrow()
    } else {
      expect(second.serial?.status).toBe("WRITTEN_OFF")
      expect(await db.stockTransferDamage.count({where:{organizationId:f.organizationId,allocationId:second.id}})).toBe(0)
    }
  })

  it("preserves a held unit and refuses further intake after its original dispatch has a reversing movement", async () => {
    const f = await transferDamageFixture()
    const held = await recordTransferDamage(await intent(f.releasable, f.receiver, "INTAKE"), f.receiver)
    const shipments = await db.stockTransferAllocation.findMany({
      where: { organizationId: f.organizationId, transferId: f.transfer.id, id: { in: [f.releasable.allocationId, f.discardable.allocationId] } },
      include: { dispatchMovement: true },
    })
    // Retain both halves of a historical correction. Clients holding the original dispatch cannot consume it again.
    for (const original of new Map(shipments.map(a => [a.dispatchMovementId, a.dispatchMovement])).values()) {
      const now = new Date()
      await db.inventoryTransaction.create({ data: {
        organizationId: original.organizationId, itemId: original.itemId, locationId: original.locationId,
        createdById: f.managerId, type: "TRANSFER_IN", quantity: original.quantity.neg(), unitCost: original.unitCost,
        totalCost: original.totalCost.neg(), balanceAfter: original.balanceAfter.minus(original.quantity),
        referenceType: original.referenceType, referenceId: original.referenceId, referenceNumber: original.referenceNumber,
        serialNumbers: original.serialNumbers, batchNumber: original.batchNumber, expiryDate: original.expiryDate,
        reversalOfTransactionId: original.id, effectiveAt: now, recordedAt: now, timeProvenance: "EXPLICIT_SOURCE_TIME",
      } })
    }
    const before = await level(f, f.destination)
    await expect(recordTransferDamage(await intent(f.discardable, f.receiver, "INTAKE"), f.receiver)).rejects.toThrow(/reversed/i)
    await expect(recordTransferDamage(await intent(f.releasable, f.manager, "RELEASE", held.caseId), f.manager)).rejects.toThrow(/reversed/i)
    expect(await level(f, f.destination)).toEqual(before)
    expect(await db.stockTransferDamage.count({ where: { organizationId: f.organizationId, status: "QUARANTINED" } })).toBe(1)
    expect(await db.stockTransferDamageEvent.count({ where: { organizationId: f.organizationId } })).toBe(1)
  })

  it("receives an expired item only into quarantine, prevents its release, and preserves the explicit inspection evidence", async () => {
    const f = await shortageWarehouse()
    const day = 86_400_000, arrived = new Date(Date.now()+2*day)
    const supply = {batchNumber:"Expiry in transit",expiryDate:new Date(Date.now()+day).toISOString().slice(0,10),serialNumbers:["EXP-1"]}
    await f.purchase(1,0,supply)
    const t = await f.ship([{...supply,quantity:1}])
    const allocation = await db.stockTransferAllocation.findFirstOrThrow({where:{organizationId:f.organizationId,transferId:t.id}})
    const ref = {transferId:t.id,allocationId:allocation.id}
    await db.session.updateMany({where:{id:{in:[f.receiver.sessionId,f.manager.sessionId]}},data:{expiresAt:new Date(arrived.getTime()+day)}})
    jest.useFakeTimers({ now:arrived, doNotFake:["hrtime","nextTick","performance","queueMicrotask","setImmediate","clearImmediate","setInterval","clearInterval","setTimeout","clearTimeout"] })
    try {
      await expect(transitionStockTransfer(command(t,"RECEIVE",f.receiverId,[{...supply,quantity:1}]))).rejects.toThrow(/expired/i)
      const intake = await recordTransferDamage(await intent(ref,f.receiver,"INTAKE"),f.receiver)
      await expect(recordTransferDamage(await intent(ref,f.manager,"RELEASE",intake.caseId),f.manager)).rejects.toThrow(/expir/i)
      expect(await db.stockTransferDamage.findUnique({where:{id:intake.caseId}})).toMatchObject({status:"QUARANTINED",releaseMovementId:null})
      expect(await level(f,f.destination)).toMatchObject({quarantine:1,onHand:0,available:0})
      await recordTransferDamage(await intent(ref,f.manager,"REQUEST_DISCARD",intake.caseId),f.manager)
    } finally {jest.useRealTimers()}
  })

  it("keeps custody and valuation intact when Finance attempts to post into a closed period", async () => {
    const f = await transferDamageFixture()
    const report = await recordTransferDamage(await intent(f.discardable, f.receiver, "INTAKE"), f.receiver)
    await recordTransferDamage(await intent(f.discardable, f.manager, "REQUEST_DISCARD", report.caseId), f.manager)
    const request = await intent(f.discardable, f.finance, "WRITE_OFF", report.caseId)
    const before = await level(f, f.destination)
    const journalCount = await journals(f.organizationId)
    const adjustmentCount = await db.stockAdjustment.count({ where: { organizationId: f.organizationId } })
    await db.$transaction(async tx => {
      const period = await tx.accountingPeriod.findUniqueOrThrow({ where: { id: f.periodId } })
      const now = new Date()
      const evidence = await tx.periodControlEvent.create({ data: {
        organizationId: f.organizationId, periodId: period.id, version: period.controlVersion + 1,
        operation: "CLOSE", fromStatus: "OPEN", toStatus: "CLOSED", actorId: f.managerId,
        reason: "Fixture period closed before Finance approved the damage loss",
        idempotencyKey: randomUUID(), sourceRevision: "0", approval: { fixture: "transfer-damage" }, createdAt: now,
      } })
      await tx.accountingPeriod.update({ where: { id: period.id }, data: {
        status: "CLOSED", closedAt: now, lockedAt: now, closedById: f.managerId,
        controlVersion: evidence.version, lastControlEventId: evidence.id,
      } })
    })
    await expect(recordTransferDamage(request, f.finance)).rejects.toThrow()
    expect(await journals(f.organizationId)).toBe(journalCount)
    expect(await db.stockAdjustment.count({ where: { organizationId: f.organizationId } })).toBe(adjustmentCount)
    expect(await level(f, f.destination)).toEqual(before)
    expect(await db.stockTransferDamage.findUniqueOrThrow({ where: { id: report.caseId } })).toMatchObject({
      status: "DISCARD_REQUESTED", journalEntryId: null, adjustmentId: null, periodId: null,
    })
    expect(await db.stockTransferDamageEvent.count({ where: { caseId: report.caseId } })).toBe(2)
  })

  it("retains zero-value finance approval without a journal or batch and rolls back a nonzero loss with missing mapping", async () => {
    const f = await shortageWarehouse("zero"), shipped = await f.ship(serialGroup("S1"))
    const allocation = await db.stockTransferAllocation.findFirstOrThrow({where:{organizationId:f.organizationId,transferId:shipped.id}})
    const ref = {transferId:shipped.id,allocationId:allocation.id}, before = await journals(f.organizationId)
    const held = await recordTransferDamage(await intent(ref,f.receiver,"INTAKE"),f.receiver)
    await recordTransferDamage(await intent(ref,f.manager,"REQUEST_DISCARD",held.caseId),f.manager)
    await recordTransferDamage(await intent(ref,f.finance,"WRITE_OFF",held.caseId),f.finance)
    const zero = await db.stockTransferDamage.findUniqueOrThrow({where:{id:held.caseId}})
    expect(zero).toMatchObject({status:"WRITTEN_OFF",journalEntryId:null,periodId:f.periodId,adjustmentId:expect.any(String)})
    expect(zero.carryingValue.toFixed(2)).toBe("0.00")
    expect(await journals(f.organizationId)).toBe(before)
    expect(await db.ledgerPostingBatch.count({where:{organizationId:f.organizationId,sourceId:zero.adjustmentId!}})).toBe(0)
    const p = await transferDamageFixture(), damaged = await recordTransferDamage(await intent(p.releasable,p.receiver,"INTAKE"),p.receiver)
    await recordTransferDamage(await intent(p.releasable,p.manager,"REQUEST_DISCARD",damaged.caseId),p.manager)
    await db.postingRule.update({where:{id:p.ruleId},data:{isActive:false}})
    const post = await intent(p.releasable,p.finance,"WRITE_OFF",damaged.caseId), heldLevel = await level(p,p.destination)
    await expect(recordTransferDamage(post,p.finance)).rejects.toThrow()
    expect(await db.stockTransferDamage.findUnique({where:{id:damaged.caseId}})).toMatchObject({status:"DISCARD_REQUESTED",adjustmentId:null,journalEntryId:null})
    expect(await level(p,p.destination)).toEqual(heldLevel)
    await db.postingRule.update({where:{id:p.ruleId},data:{isActive:true}})
    await expect(recordTransferDamage(post,p.finance)).resolves.toMatchObject({status:"WRITTEN_OFF",replayed:false})
  })
})
