/** @jest-environment node */
import { randomUUID } from "node:crypto"
import type { ChartAccountType } from "@prisma/client"

jest.unmock("@/prisma/db")
jest.unmock("@/lib/inventory/update-inventory-levels")

import { db } from "@/prisma/db"
import { reverseStockAdjustment } from "@/services/inventory/inventory-adjustment-reversal.service"
import { agentTestActor } from "./commercial-agent-actor.fixture"
import {
  approveAgentCarryover,
  createAgent,
  dispatchAgentStock,
  organizationBusinessDate,
  registerAgentRecall,
  resolveAgentException,
  reviewAgentSettlement,
  saveAgentAssignment,
  setAgentActivity,
  submitAgentSettlement,
} from "../commercial-agent.service"
import { commercialDispatchSchema, commercialSettlementSchema } from "../commercial-agent.schemas"
import { postCommercialAgentSaleInTx } from "../commercial-agent-posting"
import { readCommercialAgentTraceOptions } from "../commercial-agent-trace"
import { listAgentExceptions, openAgentCase, reviewAgentCase } from "../commercial-agent-exceptions"
import { readAgentRegister } from "../commercial-agent-register"
import { readAgentHistory } from "../commercial-agent-history"
import { listAgentChanges, requestAgentChange, reviewAgentChange } from "../commercial-agent-changes"
import type { AgentCondition } from "../commercial-agent-changes.contracts"
import { trackedChangeTests } from "./commercial-agent-tracked-changes.fixture"
import { setupDisposal } from "./commercial-agent-disposal.fixture"
import { shortageTraceTests } from "./agent-shortage-trace.cases"
import { requestAgentReversal, reviewAgentReversal } from "../commercial-agent-reversal"
import { createController, decideReversal, proposeReversal, queue, reversalDecision, reversalGrants, reversalRequest } from "./agent-reversal.cases"
import { chargeTests } from "./agent-charge.cases"
import { listAgentShortages, requestAgentShortage, reviewAgentShortage } from "../commercial-agent-shortage"

const suite = process.env.RUN_COMMERCIAL_AGENT_POSTGRES === "1" ? describe : describe.skip

function assertDisposableTarget() {
  const url = new URL(process.env.DATABASE_URL ?? "")
  const name = process.env.COMMERCIAL_AGENT_TEST_DATABASE ?? ""
  if (process.env.NODE_ENV !== "test" || !["postgres:", "postgresql:"].includes(url.protocol)
    || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || !/^stoquify_commercial_agent_test_[a-f0-9]{8,}$/.test(name)
    || url.pathname !== `/${name}` || url.searchParams.get("schema") !== "public") {
    throw new Error("Commercial Agent PostgreSQL tests require an explicit disposable local database")
  }
}

async function fixture() {
  const suffix = randomUUID()
  const org = await db.organization.create({ data: {
    name: "Synthetic commercial agent operations", slug: `commercial-agent-${suffix}`, currency: "XAF", timezone: "UTC",
  } })
  const actor = (role: string) => agentTestActor(org.id, role)
  const [dispatcher, cashier, reviewer, source, salesPoint, item] = await Promise.all([
    actor("dispatcher"), actor("cashier"), actor("reviewer"),
    db.location.create({ data: { organizationId: org.id, name: "Production warehouse", code: "MFG", type: "MANUFACTURING" } }),
    db.location.create({ data: { organizationId: org.id, name: "Sales point", code: "POS", type: "STORE" } }),
    db.item.create({ data: {
      organizationId: org.id, nameEn: "Finished product", sku: "FG-01", slug: "finished-product", imageUrls: [],
      trackInventory: true, sellingPrice: 500, costPrice: 20,
    } }),
  ])
  const year = new Date().getUTCFullYear()
  const fiscalYear = await db.fiscalYear.create({ data: {
    organizationId: org.id, name: `Synthetic FY ${year}`, startDate: new Date(Date.UTC(year, 0, 1)),
    endDate: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
  } })
  await db.accountingPeriod.create({ data: {
    organizationId: org.id, fiscalYearId: fiscalYear.id, periodNumber: 1, name: "Open test period",
    startDate: fiscalYear.startDate, endDate: fiscalYear.endDate,
  } })
  await db.inventoryLevel.create({ data: {
    itemId: item.id, locationId: source.id, quantityOnHand: 120, quantityAvailable: 120, averageCost: 20, totalValue: 2400,
  } })
  const terminal = await db.pOSStation.create({ data: {
    organizationId: org.id, locationId: salesPoint.id, terminalNumber: "TERMINAL-1", name: "Main till",
  } })
  const session = await db.pOSSession.create({ data: {
    organizationId: org.id, locationId: salesPoint.id, terminalId: terminal.id, userId: cashier.userId,
    sessionNumber: "SHIFT-1", status: "ACTIVE", openingBalance: 100, expectedBalance: 100,
  } })
  await db.pOSStation.update({ where: { id: terminal.id }, data: { currentSessionId: session.id } })
  const drawer = await db.cashDrawer.create({ data: {
    terminalId: terminal.id, locationId: salesPoint.id, name: "Main drawer", drawerNumber: "DRAWER-1",
    currentBalance: 100, expectedBalance: 100, isOpen: true,
  } })
  await db.cashDrawerTransaction.create({ data: {
    cashDrawerId: drawer.id, sessionId: session.id, userId: cashier.userId, type: "OPENING_BALANCE",
    amount: 100, balanceBefore: 0, balanceAfter: 100,
  } })
  const created = await createAgent(dispatcher, { code: "AGENT-01", name: "Sales agent" })
  const agent = await db.commercialAgent.findUniqueOrThrow({ where: { id: created.id } })
  return { orgId: org.id, dispatcher, cashier, reviewer, source, salesPoint, item, session, drawer, agent,
    businessDate: organizationBusinessDate(org.timezone) }
}

export type Fixture = Awaited<ReturnType<typeof fixture>>

function dispatchInput(f: Fixture, quantity = "100", reference = "DISPATCH-01") {
  return commercialDispatchSchema.parse({
    agentId: f.agent.id, sourceLocationId: f.source.id, businessDate: f.businessDate, reference, acknowledgement: "SIGNED-" + reference,
    lines: [{ itemId: f.item.id, quantity }],
  })
}

async function dispatchLine(f: Fixture, quantity = "100") {
  const dispatch = await dispatchAgentStock(f.dispatcher, dispatchInput(f, quantity))
  return db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: dispatch.id, organizationId: f.orgId } })
}

function returnOnlyInput(f: Fixture, lineId: string, reference: string, saleableQuantity: string) {
  return commercialSettlementSchema.parse({
    agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference,
    declaredCash: "0", countedCash: "0", inspected: true,
    lines: [{ dispatchLineId: lineId, soldQuantity: "0", saleableQuantity, damagedQuantity: "0", missingQuantity: "0", lineAmount: "0" }],
  })
}

async function stock(f: Fixture, locationId: string) {
  const row = await db.inventoryLevel.findUnique({ where: { itemId_locationId: { itemId: f.item.id, locationId } } })
  return row && { onHand: row.quantityOnHand.toNumber(), available: row.quantityAvailable.toNumber(), value: row.totalValue.toFixed(2) }
}

const stockMovements = (orgId: string) => db.inventoryTransaction.count({ where: { organizationId: orgId } })

const dateAfter = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)

// Create an exact opening balance with matching native movement and serial evidence.
async function seedLots(f: Fixture, lots: Array<{ batchNumber?: string; expiryDate?: string; quantity: number; serialNumbers?: string[] }>) {
  const scope = { itemId: f.item.id, locationId: f.source.id }
  const quantity = lots.reduce((sum, lot) => sum + lot.quantity, 0)
  await db.item.update({ where: { id: f.item.id }, data: {
    trackBatches: lots.some(lot => lot.batchNumber), trackExpiry: lots.some(lot => lot.expiryDate),
    trackSerialNumbers: lots.some(lot => lot.serialNumbers?.length),
  } })
  await db.inventoryLevel.update({ where: { itemId_locationId: scope }, data: {
    quantityOnHand: quantity, quantityAvailable: quantity, totalValue: quantity * 20,
  } })
  let balanceAfter = 0
  for (const lot of lots) {
    const identity = { ...scope, organizationId: f.orgId, batchNumber: lot.batchNumber ?? null, expiryDate: lot.expiryDate ? new Date(lot.expiryDate) : null }
    const recordedAt = new Date(Date.now() - 60_000)
    balanceAfter += lot.quantity
    await db.inventoryTransaction.create({ data: {
      ...identity, type: "INITIAL_STOCK", quantity: lot.quantity, unitCost: 20, totalCost: lot.quantity * 20, balanceAfter,
      serialNumbers: lot.serialNumbers ?? [], effectiveAt: recordedAt, recordedAt, timeProvenance: "EXPLICIT_SOURCE_TIME",
    } })
    if (lot.serialNumbers?.length) await db.serialNumber.createMany({ data: lot.serialNumbers.map(serialNumber => ({ ...identity, serialNumber })) })
  }
}

function changeAccess(f: Fixture) {
  return { organizationId: f.orgId, userId: f.reviewer.userId, siteIds: null, review: true, readAllSettlements: true, readSettlements: true }
}

async function changes(f: Fixture, settlementId: string) {
  const list = await listAgentChanges(changeAccess(f), ["inventory.transfer.approve", "AGENT_TRANSACTIONS_RECONCILE"], { page: 0 })
  return list.rows.find(row => row.id === settlementId)!
}

async function propose(f: Fixture, settlementId: string, dispatchLineId: string, operation: "RELEASE" | "DISPOSE",
  condition: AgentCondition, quantity: string) {
  const row = await changes(f, settlementId)
  return requestAgentChange(f.cashier, { settlementId, dispatchLineId, operation, condition, quantity, version: row.version,
    reference: randomUUID(), reason: "Documented physical inspection", evidenceReference: "QA-101" })
}

const decisionFor = (changeId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") =>
  ({ changeId, decision, reason: "Independently verified", evidenceReference: "QA-SIGN-102" })
async function decide(f: Fixture, id: string, decision: "APPROVED" | "REJECTED" = "APPROVED") {
  await db.session.update({ where: { id: f.reviewer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
  return reviewAgentChange(f.reviewer, decisionFor(id, decision))
}

const changeDeps = { fixture, seedLots, dispatchInput, returnOnlyInput, stock, changes, propose, decide, setupDisposal }
export type ChangeDeps = typeof changeDeps

suite("Commercial Agent operations on isolated PostgreSQL", () => {
  jest.setTimeout(45000)
  beforeAll(assertDisposableTarget)
  afterAll(async () => { await db.$disconnect() })
  trackedChangeTests(changeDeps)
  shortageTraceTests(changeDeps)
  chargeTests(changeDeps)

  it("keeps shortages open across investigation, dispute and rejection, then settles recovered stock exactly once", async () => {
    const f = await fixture()
    const line = await dispatchLine(f, "5")
    const handover = returnOnlyInput(f, line.id, "LOST", "0")
    handover.lines[0].missingQuantity = "3"
    handover.exceptionNote = "Three items outstanding"
    const { id: settlementId } = await submitAgentSettlement(f.cashier, handover)
    await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED", note: "Counted two still out" })
    const access = { userId: f.reviewer.userId, organizationId: f.orgId, siteIds: null, readSettlements: true, readAllSettlements: true, review: true }
    const read = async () => (await listAgentShortages(access, ["AGENT_TRANSACTIONS_RECONCILE"], { page: 0 })).rows[0]
    const missing = async () => (await listAgentExceptions(access, { category: "MISSING", page: 0 })).rows
    await expect(reviewAgentCase(f.reviewer, { category: "MISSING", settlementId, reason: "Cannot close manually", evidenceReference: "NOTE" })).rejects.toThrow(/missing stock/i)
    expect(await missing()).toMatchObject([{ canResolve: false, lines: [{ quantity: "3" }] }])
    expect((await listAgentShortages({ ...access, siteIds: [f.salesPoint.id] }, [], { page: 0 })).count).toBe(0)
    expect((await listAgentShortages({ ...access, organizationId: "other" }, [], { page: 0 })).count).toBe(0)
    const request = async (operation: string, reference: string) => ({
      settlementId, operation, reference, version: (await read()).version, reason: "Checked the handover with the agent", evidenceReference: "ACK-17",
    })
    const decide = (shortageId: string, decision = "APPROVED") => reviewAgentShortage(f.reviewer, {
      shortageId, decision, reason: "Independent supervisor inspection", evidenceReference: "PROOF-7",
    })
    const dispute = await request("DISPUTE", "DISPUTED")
    const claim = await requestAgentShortage(f.cashier, dispute)
    await expect(decide(claim.id)).rejects.toThrow(/identity/i)
    await db.session.update({ where: { id: f.reviewer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    await decide(claim.id)
    expect(await read()).toMatchObject({ disputed: true, allowed: ["RESUME"] })
    const disputed = await request("WRITE_OFF", "LOSS")
    await expect(requestAgentShortage(f.cashier, { ...disputed, dispatchLineId: line.id, quantity: "1" })).rejects.toThrow()
    const resume = await requestAgentShortage(f.cashier, await request("RESUME", "AGREED"))
    await decide(resume.id)
    await expect(requestAgentShortage(f.cashier, { ...disputed, dispatchLineId: line.id, quantity: "1" })).rejects.toThrow()
    const recovery = { ...await request("RECOVER", "FOUND"), quantity: "2", inspected: true, dispatchLineId: line.id, posSessionId: f.session.id }
    const modules = ["commercial_agents", "inventory", "pos", "accounting"]
    await db.organization.update({ where: { id: f.orgId }, data: { requestedModules: modules } })
    await expect(requestAgentShortage(f.cashier, recovery)).rejects.toThrow(/authority/i)
    await db.organization.update({ where: { id: f.orgId }, data: { requestedModules: [...modules, "sales"] } })
    await expect(requestAgentShortage(f.cashier, { ...recovery, posSessionId: "wrong" })).rejects.toThrow()
    await expect(requestAgentShortage(f.cashier, { ...recovery, inspected: false })).rejects.toThrow()
    const [first, repeat] = await Promise.all([requestAgentShortage(f.cashier, recovery), requestAgentShortage(f.cashier, recovery)])
    expect(first).toEqual(repeat)
    await expect(requestAgentShortage(f.cashier, { ...recovery, quantity: "1" })).rejects.toThrow()
    await expect(requestAgentShortage(f.cashier, { ...recovery, reference: "OTHER" })).rejects.toThrow()
    const [a, b] = await Promise.all([decide(first.id), decide(first.id)])
    expect(a).toEqual(b)
    await expect(decide(first.id, "REJECTED")).rejects.toThrow()
    await expect(db.commercialAgentShortage.update({ where: { id: first.id }, data: { quantity: "3" } })).rejects.toThrow()
    expect(await missing()).toMatchObject([{ lines: [{ quantity: "1" }] }])
    expect(await stock(f, f.salesPoint.id)).toMatchObject({ onHand: 2, available: 2 })
    expect(await stock(f, f.agent.custodyLocationId)).toMatchObject({ onHand: 3, available: 0 })
    const rejected = await requestAgentShortage(f.cashier, { ...recovery, quantity: "1", reference: "FALSE", version: (await read()).version })
    await decide(rejected.id, "REJECTED")
    expect((await read()).openLines).toMatchObject([{ remaining: "1" }])
    const last = await requestAgentShortage(f.cashier, { ...recovery, operation: "HOLD", quantity: "1", reference: "UNSAFE", version: (await read()).version })
    await decide(last.id)
    expect(await read()).toBeUndefined()
    expect(await missing()).toHaveLength(0)
    expect(await stock(f, f.agent.quarantineLocationId)).toMatchObject({ onHand: 1, available: 0 })
    expect(await readAgentRegister(access, f.businessDate, f.businessDate)).toMatchObject([{
      lines: [{ issued: "5", missing: "3", fromMissing: "3", restocked: "2", quality: "1", closing: "2" }],
    }])
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: line.id } })).remainingQuantity.toNumber()).toBe(2)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
  })

  async function heldGoods(f: Fixture) {
    const line = await dispatchLine(f, "3")
    const intake = returnOnlyInput(f, line.id, "HOLD", "0")
    intake.lines[0].damagedQuantity = "3"
    intake.exceptionNote = "Package damaged. Isolate."
    const { id } = await submitAgentSettlement(f.cashier, intake)
    await reviewAgentSettlement(f.reviewer, { settlementId: id, decision: "APPROVED", note: "Verified at intake" })
    return { id, line }
  }

  it("serializes competing changes, denies stale authority and clears only the processed quarantine quantity", async () => {
    const f = await fixture()
    const { id, line } = await heldGoods(f)
    const before = await changes(f, id)
    const input = { settlementId: id, dispatchLineId: line.id, operation: "RELEASE", condition: "DAMAGED",
      quantity: "2", reference: "MOVE-01", reason: "QA passed retest", evidenceReference: "FORM-1", version: before.version }
    await expect(requestAgentChange(f.cashier, { ...input, quantity: "4" })).rejects.toThrow(/exceeds/)
    await expect(requestAgentChange(f.cashier, { ...input, actorId: f.reviewer.userId })).rejects.toThrow()
    await expect(requestAgentChange((await fixture()).cashier, input)).rejects.toThrow()
    const results = await Promise.allSettled([requestAgentChange(f.cashier, input), requestAgentChange(f.cashier, { ...input, reference: "MOVE-02" })])
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1)
    const c = (await changes(f, id)).changes[0]
    expect((await requestAgentChange(f.cashier, { ...input, reference: c.reference })).id).toBe(c.id)
    await expect(requestAgentChange(f.cashier, { ...input, quantity: "1", reference: c.reference })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(reviewAgentChange(f.reviewer, decisionFor(c.id))).rejects.toThrow(/identity/)
    await db.role.update({ where: { organizationId_code: { organizationId: f.orgId, code: "CASHIER" } },
      data: { permissions: { push: "AGENT_TRANSACTIONS_RECONCILE" } } })
    await expect(reviewAgentChange(f.cashier, decisionFor(c.id))).rejects.toThrow(/different person/)
    const role = { organizationId_code: { organizationId: f.orgId, code: "REVIEWER" } }
    await db.role.update({ where: role, data: { permissions: ["COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_RECONCILE"] } })
    await expect(decide(f, c.id)).rejects.toThrow(/authority/)
    expect(await stock(f, f.agent.quarantineLocationId)).toMatchObject({ onHand: 3, available: 0 })
    await db.role.update({ where: role, data: { permissions: { push: "inventory.transfer.approve" } } })
    const approve = () => reviewAgentChange(f.reviewer, decisionFor(c.id))
    const [a, b] = await Promise.all([approve(), approve()])
    expect(a).toEqual(b)
    await expect(reviewAgentChange(f.reviewer, decisionFor(c.id, "REJECTED"))).rejects.toThrow()
    await expect(requestAgentChange(f.cashier, { ...input, reference: "STALE", quantity: "1" })).rejects.toThrow(/changed/)
    const queue = () => listAgentExceptions(changeAccess(f), { page: 0, category: "QUARANTINE" })
    expect((await queue()).rows).toMatchObject([{ lines: [{ quantity: "1" }] }])
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 2, available: 2, value: "40.00" })
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    await decide(f, (await propose(f, id, line.id, "RELEASE", "DAMAGED", "1")).id)
    expect((await queue()).count).toBe(0)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
    await expect(db.commercialAgentChange.update({ where: { id: c.id }, data: { quantity: "1" } })).rejects.toThrow()
  })

  it("rolls back failed disposal then commits one balanced loss, one movement and one retained decision", async () => {
    const f = await fixture()
    const { id, line } = await heldGoods(f)
    const change = await propose(f, id, line.id, "DISPOSE", "DAMAGED", "3")
    const where = { organizationId: f.orgId }
    await expect(decide(f, change.id)).rejects.toThrow(/authority/)
    await setupDisposal(f)
    await db.postingRule.updateMany({ where, data: { isActive: false } })
    const before = await stockMovements(f.orgId)
    await expect(decide(f, change.id)).rejects.toThrow()
    expect(await stockMovements(f.orgId)).toBe(before)
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 3, available: 0, value: "60.00" })
    expect(await db.stockAdjustment.count({ where })).toBe(0)
    expect(await db.journalEntry.count({ where })).toBe(0)
    expect((await changes(f, id)).changes[0].status).toBe("PENDING")
    await db.postingRule.updateMany({ where, data: { isActive: true } })
    const decisions = await Promise.all([decide(f, change.id), decide(f, change.id)])
    expect(decisions[0]).toEqual(decisions[1])
    const retained = await db.commercialAgentChange.findUniqueOrThrow({ where: { id: change.id } })
    expect(await stockMovements(f.orgId)).toBe(before + 1)
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    const adjustment = await db.stockAdjustment.findFirstOrThrow({ where })
    expect(adjustment).toMatchObject({ id: retained.adjustmentId, type: "WRITE_OFF", postedBusinessEventId: retained.stockEventId })
    await expect(reverseStockAdjustment({ organizationId: f.orgId, originalAdjustmentId: adjustment.id,
      requestedById: f.cashier.userId, approvedById: f.reviewer.userId, reason: "Attempt standalone disposal reversal",
      effectiveAt: new Date(), idempotencyKey: "reverse-disposal-" + adjustment.id })).rejects.toThrow(/commercial agent decision/)
    expect(adjustment.ledgerPostingBatchId).toBeTruthy()
    expect(await db.businessEvent.findUnique({ where: { id: retained.stockEventId! } })).toMatchObject({ postingBatchId: adjustment.ledgerPostingBatchId })
    expect(await db.journalEntry.findMany({ where })).toMatchObject([{ id: retained.journalEntryId, status: "POSTED", sourceId: adjustment.id }])
    const entries = await db.journalEntryLine.findMany({ where: { ...where, journalEntryId: retained.journalEntryId! }, include: { account: true } })
    expect(Object.fromEntries(entries.map(e => [e.account.mappingKey, [e.debit.toNumber(), e.credit.toNumber()]])))
      .toEqual({ INVENTORY_VARIANCE: [60, 0], INVENTORY: [0, 60] })
    expect(await db.commercialAgentSalePosting.count({ where })).toBe(0)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
  })

  it("reverses disposal only once with fresh independent authority, retained history and atomic stock and ledger proof", async () => {
    const f = await fixture()
    const where = { organizationId: f.orgId }
    const { id, line } = await heldGoods(f)
    await setupDisposal(f)
    const controller = await createController(f.orgId)
    const original = await propose(f, id, line.id, "DISPOSE", "DAMAGED", "2")
    await decide(f, original.id)
    const originalRecord = await db.commercialAgentChange.findUniqueOrThrow({ where: original })
    const before = await stockMovements(f.orgId)
    const request = await reversalRequest(f.cashier, original.id, "CORRECT-DISPOSAL")
    expect((await queue(controller, "", reversalGrants, [f.salesPoint.id])).count).toBe(0)
    await expect(requestAgentReversal((await fixture()).cashier, request)).rejects.toThrow()
    await expect(requestAgentReversal(f.cashier, { ...request, quantity: "1" })).rejects.toThrow()
    await expect(requestAgentReversal(f.cashier, { ...request, confirmed: false })).rejects.toThrow()
    const [first, second] = await Promise.all([requestAgentReversal(f.cashier, request), requestAgentReversal(f.cashier, request)])
    expect(first).toEqual(second)
    await expect(requestAgentReversal(f.cashier, { ...request, reason: "Different physical count" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(propose(f, id, line.id, "RELEASE", "DAMAGED", "1")).rejects.toThrow()
    await expect(reviewAgentReversal(controller, reversalDecision(first.id))).rejects.toThrow(/identity/)
    await db.role.update({ where: { organizationId_code: { ...where, code: "REVIEWER" } }, data: { permissions: reversalGrants } })
    await expect(decideReversal(f.reviewer, first.id)).rejects.toThrow(/independent/i)
    await decideReversal(controller, first.id, "REJECTED")
    expect(await stockMovements(f.orgId)).toBe(before)
    await expect(requestAgentReversal(f.cashier, { ...request, reference: "STALE-REQUEST" })).rejects.toThrow(/changed/)
    const pending = await proposeReversal(f.reviewer, original.id, "UNDONE-DISPOSAL")
    await expect(decideReversal(f.reviewer, pending.id)).rejects.toThrow(/independent/i)
    const role = { organizationId_code: { ...where, code: "CONTROLLER" } }
    await db.role.update({ where: role, data: { permissions: reversalGrants.filter(p => p !== "accounting.journal.reverse") } })
    await expect(decideReversal(controller, pending.id)).rejects.toThrow(/authority/)
    await db.role.update({ where: role, data: { permissions: reversalGrants } })
    await db.journal.updateMany({ where: { ...where, type: "ADJUSTMENT" }, data: { isActive: false } })
    await expect(decideReversal(controller, pending.id)).rejects.toThrow(/journal/i)
    expect(await stockMovements(f.orgId)).toBe(before)
    expect(await db.journalEntry.count({ where })).toBe(1)
    expect(await db.businessEvent.count({ where: { ...where, sourceId: pending.id } })).toBe(0)
    expect((await changes(f, id)).holds[0].remaining).toBe("1")
    await db.journal.updateMany({ where: { ...where, type: "ADJUSTMENT" }, data: { isActive: true } })
    const approve = () => reviewAgentReversal(controller, reversalDecision(pending.id))
    expect(await Promise.all([approve(), approve()])).toEqual([pending, pending])
    await expect(decideReversal(controller, pending.id, "REJECTED")).rejects.toThrow()
    const reversal = await db.commercialAgentReversal.findUniqueOrThrow({ where: pending })
    const journal = await db.journalEntry.findUniqueOrThrow({ where: { id: reversal.journalEntryId! }, include: { lines: { include: { account: true } } } })
    expect(journal).toMatchObject({ status: "POSTED", reversalOfEntryId: originalRecord.journalEntryId, postedById: controller.userId })
    expect(Object.fromEntries(journal.lines.map(l => [l.account.mappingKey, [l.debit.toNumber(), l.credit.toNumber()]])))
      .toEqual({ INVENTORY_VARIANCE: [0, 40], INVENTORY: [40, 0] })
    expect(await db.businessEvent.findUnique({ where: { id: reversal.stockEventId! } })).toMatchObject({ postingBatchId: journal.postingBatchId })
    expect(await db.ledgerAuditEvent.count({ where: { ...where, resourceId: pending.id, action: "AGENT_REVERSAL_APPROVED" } })).toBe(1)
    expect(await db.commercialAgentChange.findUniqueOrThrow({ where: original })).toEqual(originalRecord)
    expect(await stockMovements(f.orgId)).toBe(before + 1)
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 3, available: 0, value: "60.00" })
    expect((await listAgentExceptions(changeAccess(f), { page: 0, category: "QUARANTINE" })).rows).toMatchObject([{ lines: [{ quantity: "3" }] }])
    expect((await queue(controller, "UNDONE-DISPOSAL")).rows).toMatchObject([{ blocked: "REVERSED", history: [{ status: "APPROVED" }, { status: "REJECTED" }] }])
    await expect(proposeReversal(f.cashier, original.id, "UNDO-TWICE")).rejects.toThrow()
    await expect(db.commercialAgentReversal.update({ where: pending, data: { reason: "Overwrite retained request" } })).rejects.toThrow()
    await expect(db.commercialAgentReversal.delete({ where: pending })).rejects.toThrow()
    await decide(f, (await propose(f, id, line.id, "RELEASE", "DAMAGED", "3")).id)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 3, available: 3, value: "60.00" })
  }, 120000)

  it("rechecks open periods and preserves the pending request when a close intervenes", async () => {
    const f = await fixture()
    const { id, line } = await heldGoods(f)
    const released = await propose(f, id, line.id, "RELEASE", "DAMAGED", "1")
    await decide(f, released.id)
    const controller = await createController(f.orgId)
    const undoRelease = await proposeReversal(f.reviewer, released.id, "CLOSE-RELEASE")
    const where = { organizationId: f.orgId }
    const before = await stockMovements(f.orgId)
    await db.$transaction(async tx => {
      const period = await tx.accountingPeriod.findFirstOrThrow({ where })
      const receipt = await tx.periodControlEvent.create({ data: {
        ...where, periodId: period.id, version: period.controlVersion + 1, operation: "CLOSE",
        fromStatus: "OPEN", toStatus: "CLOSED", actorId: f.reviewer.userId, reason: "Synthetic close during quarantine review",
        idempotencyKey: "quarantine-close", sourceRevision: "0", approval: { syntheticFixture: true },
      } })
      await tx.accountingPeriod.update({ where: { id: period.id }, data: {
        status: "CLOSED", controlVersion: receipt.version, lastControlEventId: receipt.id,
        closedAt: receipt.createdAt, lockedAt: receipt.createdAt, closedById: receipt.actorId,
      } })
    })
    await expect(decideReversal(controller, undoRelease.id)).rejects.toThrow(/period|locked/i)
    expect((await db.commercialAgentReversal.findUniqueOrThrow({ where: undoRelease })).status).toBe("PENDING")
    await decideReversal(controller, undoRelease.id, "REJECTED")
    const claim = await propose(f, id, line.id, "RELEASE", "DAMAGED", "2")
    await expect(decide(f, claim.id)).rejects.toThrow(/period|locked/i)
    expect(await stockMovements(f.orgId)).toBe(before)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 1, available: 1, value: "20.00" })
    const snapshot = await changes(f, id)
    expect(snapshot.changes).toMatchObject([{ status: "PENDING" }, { status: "APPROVED" }])
    await decide(f, claim.id, "REJECTED")
    const current = await changes(f, id)
    await expect(requestAgentChange(f.cashier, { settlementId: id, dispatchLineId: line.id, operation: "CORRECT",
      version: current.version, reference: "CLOSED-01", lineAmount: "0", declaredCash: "1", reason: "Recounted declaration",
      evidenceReference: "AUDIT-9" })).rejects.toThrow(/period|locked/i)
    expect((await changes(f, id)).changes).toHaveLength(2)
  })

  it("retains a zero carrying value disposal without generating a fictitious loss journal", async () => {
    const f = await fixture()
    await db.inventoryLevel.update({ where: { itemId_locationId: { itemId: f.item.id, locationId: f.source.id } },
      data: { totalValue: 0, averageCost: 0 } })
    const { id, line } = await heldGoods(f)
    await setupDisposal(f)
    const proposal = await propose(f, id, line.id, "DISPOSE", "DAMAGED", "3")
    await decide(f, proposal.id)
    const record = await db.commercialAgentChange.findUniqueOrThrow({ where: { id: proposal.id } })
    expect(record.carryingValue?.toNumber()).toBe(0)
    expect(record.adjustmentId).toBeTruthy()
    expect(record.journalEntryId).toBeNull()
    expect(await stock(f, f.agent.quarantineLocationId)).toMatchObject({ onHand: 0, value: "0.00" })
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
    const controller = await createController(f.orgId)
    await decideReversal(controller, (await proposeReversal(f.reviewer, record.id, "UNDO-ZERO")).id)
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 3, available: 0, value: "0.00" })
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
  })

  it("blocks an existing warehouse slip or outbound movement without issuing the goods again", async () => {
    const f = await fixture()
    await db.stockTransfer.create({ data: { organizationId: f.orgId, transferNumber: "wh_01",
      fromLocationId: f.source.id, toLocationId: f.salesPoint.id, createdById: f.dispatcher.userId } })
    const now = new Date()
    await db.inventoryTransaction.create({ data: { organizationId: f.orgId, locationId: f.source.id, itemId: f.item.id,
      type: "TRANSFER_OUT", quantity: -1, unitCost: 20, totalCost: -20, balanceAfter: 100,
      effectiveAt: now, recordedAt: now, timeProvenance: "EXPLICIT_SOURCE_TIME", referenceNumber: " wh-02 " } })
    for (const slip of ["WH_01", "WH-02"]) {
      await expect(dispatchAgentStock(f.dispatcher, dispatchInput(f, "1", slip))).rejects.toMatchObject({ code: "CONFLICT" })
    }
    expect(await db.commercialAgentDispatch.count({ where: { organizationId: f.orgId } })).toBe(0)
    expect(await stockMovements(f.orgId)).toBe(1)
  })

  it("preserves assignment history and restricts dispatch, sales point and reassignment", async () => {
    const f = await fixture()
    const organizationId = f.orgId
    const remote = await db.location.create({ data: { organizationId, name: "Other sales point", code: "REMOTE", type: "STORE" } })
    await db.pOSStation.create({ data: { organizationId, locationId: remote.id, terminalNumber: "REMOTE-1", name: "Other till" } })
    const assignment = { agentId: f.agent.id, previousAssignmentId: null, sourceLocationId: f.source.id,
      locationId: remote.id, supervisorId: f.reviewer.userId, contact: "Dispatch desk" }
    await expect(saveAgentAssignment(f.dispatcher, { ...assignment, supervisorId: f.cashier.userId })).rejects.toThrow()
    const original = await saveAgentAssignment(f.dispatcher, assignment)
    expect(await saveAgentAssignment(f.dispatcher, assignment)).toEqual(original)
    await expect(dispatchAgentStock(f.dispatcher, { ...dispatchInput(f), sourceLocationId: f.salesPoint.id })).rejects.toMatchObject({ code: "FORBIDDEN" })
    const line = await dispatchLine(f, "2")
    const intake = returnOnlyInput(f, line.id, "RECEIVE", "2")
    await expect(submitAgentSettlement(f.cashier, intake)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const changed = { ...assignment, previousAssignmentId: original.id, locationId: f.salesPoint.id }
    await db.role.update({ where: { organizationId_code: { organizationId, code: "DISPATCHER" } }, data: { code: "LOCATION_MANAGER" } })
    await db.location.updateMany({ where: { organizationId, id: { in: [f.source.id, f.salesPoint.id] } }, data: { managerId: f.dispatcher.userId } })
    const retryCreation = () => createAgent(f.dispatcher, { code: f.agent.code, name: f.agent.name })
    await expect(retryCreation()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(saveAgentAssignment(f.dispatcher, changed)).rejects.toMatchObject({ code: "FORBIDDEN" })
    const second = await saveAgentAssignment(f.reviewer, changed)
    await expect(retryCreation()).resolves.toEqual({ id: f.agent.id })
    await expect(saveAgentAssignment(f.reviewer, { ...assignment, previousAssignmentId: original.id })).rejects.toMatchObject({ code: "CONFLICT" })
    const submitted = await submitAgentSettlement(f.cashier, intake)
    await expect(saveAgentAssignment(f.reviewer, { ...assignment, previousAssignmentId: second.id })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await db.commercialAgentAssignment.count({ where: { organizationId } })).toBe(2)
    await reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "APPROVED" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 2, available: 2, value: "40.00" })
  })

  it("requires custody and sales sites for settlements, incident counts, reviews and replays", async () => {
    const f = await fixture()
    const line = await dispatchLine(f, "2")
    const intake = commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "SITE-1", inspected: true,
      declaredCash: "500", countedCash: "400", cashReceiptReference: "SITE-RCPT", exceptionNote: "Short at handover.",
      lines: [{ dispatchLineId: line.id, soldQuantity: "1", saleableQuantity: "1", damagedQuantity: "0", missingQuantity: "0", lineAmount: "500" }],
    })
    const { id: settlementId } = await submitAgentSettlement(f.cashier, intake)
    const incident = { agentId: f.agent.id, posSessionId: f.session.id, dispatchId: line.dispatchId,
      category: "DUPLICATE" as const, reference: "SITE-CHECK", businessDate: f.businessDate,
      description: "Check dispatch references", evidenceReference: "CHECK-1" }
    const { id: caseId } = await openAgentCase(f.cashier, incident)
    const approve = { settlementId, decision: "APPROVED" as const, note: "Confirm shortage separately." }
    const review = { caseId, reason: "Verified dispatch.", evidenceReference: "CHECK-2" }
    const point = { ...changeAccess(f), siteIds: [f.salesPoint.id] }
    const both = { ...point, siteIds: [f.salesPoint.id, f.source.id] }
    const manager = (locationId: string, managerId: string | null) =>
      db.location.update({ where: { id: locationId }, data: { managerId } })
    await db.role.update({ where: { organizationId_code: { organizationId: f.orgId, code: "REVIEWER" } }, data: { code: "BRANCH_MANAGER" } })
    await manager(f.salesPoint.id, f.reviewer.userId)
    expect((await readAgentHistory(point)).settlements).toHaveLength(0)
    expect((await listAgentExceptions(point, { page: 0 })).count).toBe(0)
    await expect(reviewAgentSettlement(f.reviewer, approve)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(reviewAgentCase(f.reviewer, review)).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await stockMovements(f.orgId)).toBe(2)
    await manager(f.source.id, f.reviewer.userId)
    await reviewAgentSettlement(f.reviewer, approve)
    expect((await readAgentHistory(point, { page: 0 })).totals).toEqual([])
    expect((await readAgentHistory(both, { page: 0 })).totals).toMatchObject([{ salesTotal: "500" }])
    expect((await listAgentExceptions(point, { page: 0 })).count).toBe(0)
    expect((await listAgentExceptions(both, { page: 0 })).count).toBe(3)
    expect(await readAgentRegister(both, f.businessDate, f.businessDate)).toMatchObject([{ unresolved: 3 }])
    await reviewAgentCase(f.reviewer, review)
    expect(await readAgentRegister(both, f.businessDate, f.businessDate)).toMatchObject([{ unresolved: 2 }])
    await manager(f.source.id, null)
    await expect(reviewAgentSettlement(f.reviewer, approve)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(resolveAgentException(f.reviewer, { settlementId, reason: "Review shortage" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.role.update({ where: { organizationId_code: { organizationId: f.orgId, code: "CASHIER" } }, data: { code: "LOCATION_MANAGER" } })
    await manager(f.salesPoint.id, f.cashier.userId)
    await expect(submitAgentSettlement(f.cashier, intake)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(openAgentCase(f.cashier, incident)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await manager(f.source.id, f.cashier.userId)
    await expect(submitAgentSettlement(f.cashier, intake)).resolves.toEqual({ id: settlementId })
  })

  it("holds an ambiguous batch for independent review and resolves a cash shortage without changing stock or cash", async () => {
    const f = await fixture()
    const line = await dispatchLine(f, "2")
    const incident = { agentId: f.agent.id, posSessionId: f.session.id, dispatchId: line.dispatchId,
      category: "UNKNOWN_BATCH" as const, reference: "AMB-1", businessDate: f.businessDate, itemId: f.item.id,
      quantity: "1", description: "Unreadable label on a return", evidenceReference: "PAPER-1" }
    const access = { organizationId: f.orgId, userId: f.reviewer.userId, siteIds: null, review: true, readAllSettlements: true, readSettlements: true }
    const reported = await openAgentCase(f.cashier, incident)
    expect(await openAgentCase(f.cashier, incident)).toEqual(reported)
    await expect(openAgentCase(f.cashier, { ...incident, quantity: "2" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    const topUp = dispatchInput(f, "3", "AFTER-INSPECTION")
    expect(await dispatchAgentStock(f.dispatcher, dispatchInput(f, "2"))).toEqual({ id: line.dispatchId })
    await expect(dispatchAgentStock(f.dispatcher, topUp)).rejects.toThrow(/incident/i)
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 2, available: 0, value: "40.00" })
    expect(await stock(f, f.source.id)).toEqual({ onHand: 118, available: 118, value: "2360.00" })
    expect(await stockMovements(f.orgId)).toBe(2)
    const other = await createAgent(f.dispatcher, { code: "AGENT-02", name: "Other agent" })
    await dispatchAgentStock(f.dispatcher, { ...dispatchInput(f, "1", "UNRELATED"), agentId: other.id })
    expect((await listAgentExceptions(access, { page: 0, category: "UNKNOWN_BATCH" })).rows)
      .toMatchObject([{ caseId: reported.id, evidenceReference: "PAPER-1", canResolve: true }])
    expect((await listAgentExceptions({ ...access, siteIds: [f.source.id] }, { page: 0, category: "UNKNOWN_BATCH" })).count).toBe(0)
    const summary = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "DECLARE", inspected: true,
      declaredCash: "450", countedCash: "400", cashReceiptReference: "RCPT-1", exceptionNote: "Short at handover.",
      lines: [{ dispatchLineId: line.id, soldQuantity: "1", saleableQuantity: "1", damagedQuantity: "0", missingQuantity: "0", lineAmount: "500" }],
    }))
    const approval = { settlementId: summary.id, decision: "APPROVED" as const, note: "Review shortage separately." }
    await expect(reviewAgentSettlement(f.reviewer, approval)).rejects.toMatchObject({ code: "CONFLICT" })
    const resolution = { caseId: reported.id, reason: "Confirmed item at intake.", evidenceReference: "LAB-01" }
    await expect(reviewAgentCase(f.cashier, resolution)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await reviewAgentCase(f.reviewer, resolution)
    expect(await stockMovements(f.orgId)).toBe(4)
    await reviewAgentSettlement(f.reviewer, approval)
    const movements = await stockMovements(f.orgId)
    const filter = { page: 0, category: "CASH_SHORT" as const, businessDate: f.businessDate }
    const register = async () => (await readAgentRegister(access, f.businessDate, f.businessDate)).find(row => row.agentId === f.agent.id)
    expect(await register()).toMatchObject({ unresolved: 2 })
    expect((await listAgentExceptions(access, filter)).rows).toMatchObject([{ settlementId: summary.id, amount: "100.00" }])
    const receipt = { settlementId: summary.id, category: filter.category, reason: "Recorded discrepancy.", evidenceReference: "PROOF-01" }
    await expect(reviewAgentCase(f.reviewer, { ...receipt, category: "CASH_OVER" })).rejects.toMatchObject({ code: "CONFLICT" })
    const decision = await reviewAgentCase(f.reviewer, receipt)
    expect(await reviewAgentCase(f.reviewer, receipt)).toEqual(decision)
    expect((await listAgentExceptions(access, filter)).count).toBe(0)
    expect((await listAgentExceptions(access, { ...filter, status: "RESOLVED" })).rows)
      .toMatchObject([{ resolution: { reviewer: f.reviewer.userId, evidenceReference: receipt.evidenceReference } }])
    expect((await listAgentExceptions(access, { page: 0, category: "CASH_SPLIT" })).count).toBe(1)
    expect(await register()).toMatchObject({ unresolved: 1 })
    expect(await stockMovements(f.orgId)).toBe(movements)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
    const resumed = await dispatchAgentStock(f.dispatcher, topUp)
    expect(await dispatchAgentStock(f.dispatcher, topUp)).toEqual(resumed)
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 3, available: 0, value: "60.00" })
    const trace = await db.inventoryTransaction.findMany({
      where: { organizationId: f.orgId, itemId: f.item.id, referenceId: resumed.id }, orderBy: { quantity: "asc" },
    })
    expect(trace.map(row => [row.locationId, row.quantity.toNumber()])).toEqual([[f.source.id, -3], [f.agent.custodyLocationId, 3]])
  })

  it("blocks a recalled batch after submission and allows only a corrected quality hold", async () => {
    const f = await fixture()
    const batchNumber = "RECALL-01"
    await seedLots(f, [{ batchNumber, quantity: 3 }])
    const request = commercialDispatchSchema.parse({ ...dispatchInput(f), lines: [{ itemId: f.item.id, quantity: "1", batchNumber }] })
    const dispatch = await dispatchAgentStock(f.dispatcher, request)
    const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: dispatch.id } })
    const intake = returnOnlyInput(f, line.id, "ARRIVAL", "1")
    const submitted = await submitAgentSettlement(f.cashier, intake)
    const recall = { dispatchLineId: line.id, reason: "Do not release this batch.", reference: "QA-01" }
    const retained = await registerAgentRecall(f.reviewer, recall)
    expect(await registerAgentRecall(f.reviewer, recall)).toEqual(retained)
    expect(await readCommercialAgentTraceOptions(db, {
      organizationId: f.orgId, locationId: f.source.id, itemId: f.item.id, currentBusinessDate: f.businessDate,
    })).toEqual([])
    await expect(dispatchAgentStock(f.dispatcher, { ...request, reference: "REPEAT" })).rejects.toThrow(/recall/i)
    await expect(reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "APPROVED" })).rejects.toThrow(/recall/i)
    await reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "REJECTED", note: "Hold recalled goods." })
    await expect(submitAgentSettlement(f.cashier, { ...intake, reference: "BAD", replacesId: submitted.id })).rejects.toThrow(/recall/i)
    const held = await submitAgentSettlement(f.cashier, {
      ...intake, reference: "HOLD", replacesId: submitted.id, exceptionNote: "Recalled batch", evidenceReference: recall.reference,
      lines: [{ ...intake.lines[0], saleableQuantity: "0", qualityQuantity: "1" }],
    })
    await reviewAgentSettlement(f.reviewer, { settlementId: held.id, decision: "APPROVED", note: "Quality review pending." })
    expect(await stock(f, f.salesPoint.id)).toBeNull()
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
  })

  it("rechecks live sessions, grants and managed sites inside stock commands including retries", async () => {
    const f = await fixture()
    const request = dispatchInput(f, "1")
    const actor = f.dispatcher
    const key = { organizationId_code: { organizationId: f.orgId, code: "DISPATCHER" } }
    const dispatch = () => dispatchAgentStock(actor, request)
    await expect(dispatchAgentStock({ ...actor, sessionToken: f.cashier.sessionToken }, request)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.organization.update({ where: { id: f.orgId }, data: { requestedModules: ["inventory", "pos"] } })
    await expect(dispatch()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.organization.update({ where: { id: f.orgId }, data: { requestedModules: ["commercial_agents", "inventory", "pos"] } })
    await db.role.update({ where: key, data: { permissions: ["COMMERCIAL_AGENTS_READ"] } })
    await expect(dispatch()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.role.update({ where: key, data: {
      code: "BRANCH_MANAGER", permissions: ["COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_CREATE"],
    } })
    await db.location.update({ where: { id: f.salesPoint.id }, data: { managerId: actor.userId } })
    await expect(dispatch()).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await stockMovements(f.orgId)).toBe(0)
    await db.location.update({ where: { id: f.source.id }, data: { managerId: actor.userId } })
    const confirmed = await dispatch()
    expect(await dispatch()).toEqual(confirmed)
    await db.location.update({ where: { id: f.source.id }, data: { managerId: null } })
    await expect(dispatch()).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.location.update({ where: { id: f.source.id }, data: { managerId: actor.userId } })
    await db.session.delete({ where: { id: actor.sessionId } })
    await expect(dispatchAgentStock(actor, dispatchInput(f, "1", "REVOKED"))).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await stockMovements(f.orgId)).toBe(2)
    expect(await db.commercialAgentDispatch.count({ where: { organizationId: f.orgId } })).toBe(1)
  })

  it("conserves carrying value, requires independent approval, and keeps cash evidence separate", async () => {
    const f = await fixture()
    const line = await dispatchLine(f)
    expect(await stock(f, f.source.id)).toEqual({ onHand: 20, available: 20, value: "400.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 100, available: 0, value: "2000.00" })
    const movementCount = await stockMovements(f.orgId)
    expect(movementCount).toBe(2)

    const input = commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "SETTLEMENT-01",
      cashReceiptReference: "RECEIPT-01", declaredCash: "37000", countedCash: "36500", inspected: true,
      exceptionNote: "Two damaged, one expired, two missing and two cash differences of 500.",
      lines: [{ dispatchLineId: line.id, soldQuantity: "75", saleableQuantity: "20", damagedQuantity: "2", expiredQuantity: "1", missingQuantity: "2", lineAmount: "37500" }],
    })
    const { id } = await submitAgentSettlement(f.cashier, input)
    expect(await submitAgentSettlement(f.cashier, input)).toEqual({ id })
    await expect(submitAgentSettlement(f.cashier, { ...input, countedCash: "36499" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(submitAgentSettlement(f.cashier, { ...input, reference: "REPEAT-RECEIPT" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(submitAgentSettlement(f.cashier, returnOnlyInput(f, line.id, "OVERLAP", "1"))).rejects.toMatchObject({ code: "CONFLICT" })
    const approval = { settlementId: id, decision: "APPROVED" as const, note: "Approved stock disposition and retained exceptions." }
    await db.role.update({ where: { organizationId_code: { organizationId: f.orgId, code: "CASHIER" } },
      data: { permissions: { push: "AGENT_TRANSACTIONS_RECONCILE" } } })
    await expect(reviewAgentSettlement(f.cashier, approval)).rejects.toThrow(/another authorized/i)
    const resolution = { settlementId: id, reason: "Investigation recorded under incident Q-01. Goods remain on hold." }
    await expect(resolveAgentException(f.reviewer, resolution)).rejects.toThrow()
    expect(await stockMovements(f.orgId)).toBe(movementCount)
    expect(await stock(f, f.salesPoint.id)).toBeNull()
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 100, available: 0, value: "2000.00" })
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: line.id } })).remainingQuantity.toNumber()).toBe(100)

    expect(await reviewAgentSettlement(f.reviewer, approval)).toEqual({ id })
    expect(await reviewAgentSettlement(f.reviewer, approval)).toEqual({ id })
    const retained = await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id }, include: { lines: true } })
    expect({
      status: retained.status, reviewer: retained.reviewedById,
      sold: retained.lines[0].soldQuantity.toNumber(), missing: retained.lines[0].missingQuantity.toNumber(),
      sales: retained.salesTotal.toFixed(2), declared: retained.declaredCash.toFixed(2), counted: retained.countedCash.toFixed(2),
    }).toEqual({ status: "APPROVED", reviewer: f.reviewer.userId, sold: 75, missing: 2, sales: "37500.00", declared: "37000.00", counted: "36500.00" })
    expect(retained.salesTotal.minus(retained.declaredCash).toNumber()).toBe(500)
    expect(retained.declaredCash.minus(retained.countedCash).toNumber()).toBe(500)
    expect(retained.lines[0].expiredQuantity.toNumber()).toBe(1)
    expect(retained.returnsInspected).toBe(true)
    expect(retained.lines[0].damagedQuantity.minus(retained.lines[0].expiredQuantity).toNumber()).toBe(2)
    await expect(resolveAgentException(f.cashier, resolution)).rejects.toThrow()
    await resolveAgentException(f.reviewer, resolution)
    await resolveAgentException(f.reviewer, resolution)
    expect(await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id } })).toMatchObject({
      resolvedById: f.reviewer.userId, resolutionNote: resolution.reason, resolvedAt: expect.any(Date),
    })
    await expect(resolveAgentException(f.reviewer, { ...resolution, reason: "Changed evidence." })).rejects.toThrow()
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: line.id } })).remainingQuantity.toNumber()).toBe(0)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 20, available: 20, value: "400.00" })
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 3, available: 0, value: "60.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 2, available: 0, value: "40.00" })
    expect(await stockMovements(f.orgId)).toBe(movementCount + 5)
    expect(await db.businessEvent.findUniqueOrThrow({ where: { id: retained.stockEventId! } })).toMatchObject({
      sourceId: id, eventType: "stock.commercial_agent.settlement", status: "APPLIED",
    })
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
    expect((await db.cashDrawer.findUniqueOrThrow({ where: { id: f.drawer.id } })).currentBalance.toFixed(2)).toBe("100.00")
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId } })).toBe(0)
  })

  it("reserves held goods through inspection, never releases a physical cancellation and accepts one inspected correction", async () => {
    const f = await fixture()
    const line = await dispatchLine(f, "2")
    const hold = returnOnlyInput(f, line.id, "HOLD-01", "0")
    hold.inspected = undefined
    hold.lines[0].awaitingQuantity = "2"
    hold.exceptionNote = "Awaiting quality inspection."
    await expect(submitAgentSettlement(f.cashier, hold)).rejects.toThrow(/inspection/i)
    hold.evidenceReference = "INSPECT-01"
    const pending = await submitAgentSettlement(f.cashier, hold)
    const access = { organizationId: f.orgId, userId: f.reviewer.userId, siteIds: null, review: true, readAllSettlements: true, readSettlements: true }
    expect((await listAgentExceptions(access, { page: 0, category: "UNRETURNED" })).count).toBe(0)
    expect((await listAgentExceptions(access, { page: 0, category: "AWAITING_INSPECTION" })).rows)
      .toMatchObject([{ settlementId: pending.id, canResolve: false }])
    const decision = { settlementId: pending.id, note: "Await inspection evidence." }
    await expect(reviewAgentSettlement(f.reviewer, { ...decision, decision: "APPROVED" })).rejects.toThrow(/inspection/i)
    await expect(reviewAgentSettlement(f.reviewer, { ...decision, decision: "REJECTED", cancel: true })).rejects.toThrow(/cancellation/i)
    await reviewAgentSettlement(f.reviewer, { ...decision, decision: "REJECTED" })
    expect(await stock(f, f.salesPoint.id)).toBeNull()
    const inspected = await submitAgentSettlement(f.cashier, { ...hold, inspected: true, reference: "INSPECTED", replacesId: pending.id,
      lines: [{ ...hold.lines[0], awaitingQuantity: "0", saleableQuantity: "1", qualityQuantity: "1" }] })
    await reviewAgentSettlement(f.reviewer, { settlementId: inspected.id, note: "Quality slip Q-01.", decision: "APPROVED" })
    expect(await readAgentRegister(access, f.businessDate, f.businessDate)).toMatchObject([{ unresolved: 2 }])
    expect((await listAgentExceptions(access, { page: 0, category: "AWAITING_INSPECTION" })).count).toBe(0)
    expect(await stock(f, f.agent.quarantineLocationId)).toMatchObject({ onHand: 1, available: 0 })
    expect(await stock(f, f.salesPoint.id)).toMatchObject({ onHand: 1, available: 1 })
    expect(await stock(f, f.agent.custodyLocationId)).toMatchObject({ onHand: 0, available: 0 })
  })

  it("locks out a competing cashier, then cancels a submission with no handover before any stock effect", async () => {
    const f = await fixture()
    const line = await dispatchLine(f, "2")
    const other = await agentTestActor(f.orgId, "second_cashier")
    await db.role.update({ where: { organizationId_code: { organizationId: f.orgId, code: "SECOND_CASHIER" } },
      data: { permissions: ["COMMERCIAL_AGENTS_READ", "AGENT_SETTLEMENTS_CREATE", "pos.use"] } })
    const station = await db.pOSStation.create({ data: { organizationId: f.orgId, locationId: f.salesPoint.id, terminalNumber: "SECOND", name: "Second till" } })
    const session = await db.pOSSession.create({ data: {
      organizationId: f.orgId, userId: other.userId, terminalId: station.id, locationId: f.salesPoint.id, sessionNumber: "S-2",
      status: "ACTIVE", openingBalance: 0, expectedBalance: 0,
    } })
    await db.pOSStation.update({ where: { id: station.id }, data: { currentSessionId: session.id } })
    const request = returnOnlyInput(f, line.id, "ONE", "0")
    request.lines[0].missingQuantity = "2"
    request.exceptionNote = "Count discrepancy"
    const outcomes = await Promise.allSettled([
      submitAgentSettlement(f.cashier, request), submitAgentSettlement(other, { ...request, posSessionId: session.id, reference: "TWO" }),
    ])
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.find(o => o.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } })
    const submitted = await db.commercialAgentSettlement.findFirstOrThrow({ where: { organizationId: f.orgId } })
    await reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "REJECTED", note: "Count verified before handover.", cancel: true })
    expect(await stockMovements(f.orgId)).toBe(2)
    await submitAgentSettlement(other, returnOnlyInput({ ...f, session }, line.id, "NOW-COUNTED", "2"))
  })

  it("rolls back insufficient stock and serializes duplicate dispatch and settlement requests", async () => {
    const f = await fixture()
    await expect(dispatchAgentStock(f.dispatcher, dispatchInput(f, "121"))).rejects.toThrow(/insufficient stock/i)
    expect(await db.commercialAgentDispatch.count({ where: { organizationId: f.orgId } })).toBe(0)
    expect(await stockMovements(f.orgId)).toBe(0)
    expect(await stock(f, f.source.id)).toEqual({ onHand: 120, available: 120, value: "2400.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toBeNull()

    const input = dispatchInput(f)
    const [dispatch, replay] = await Promise.all([
      dispatchAgentStock(f.dispatcher, input), dispatchAgentStock(f.dispatcher, input),
    ])
    expect(replay).toEqual(dispatch)
    await expect(dispatchAgentStock(f.dispatcher, dispatchInput(f, "99"))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    expect(await db.commercialAgentDispatch.count({ where: { organizationId: f.orgId } })).toBe(1)
    expect(await stockMovements(f.orgId)).toBe(2)
    const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: dispatch.id } })

    const settlement = returnOnlyInput(f, line.id, "SETTLEMENT-01", "20")
    const [first, duplicate] = await Promise.all([
      submitAgentSettlement(f.cashier, settlement), submitAgentSettlement(f.cashier, settlement),
    ])
    expect(duplicate).toEqual(first)
    expect(await db.commercialAgentSettlement.count({ where: { organizationId: f.orgId } })).toBe(1)
    const approval = { settlementId: first.id, decision: "APPROVED" as const }
    expect(await Promise.all([reviewAgentSettlement(f.reviewer, approval), reviewAgentSettlement(f.reviewer, approval)])).toEqual([first, first])
    expect(await stockMovements(f.orgId)).toBe(4)
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: line.id } })).remainingQuantity.toNumber()).toBe(80)

    const later = await submitAgentSettlement(f.cashier, returnOnlyInput(f, line.id, "SETTLEMENT-02", "80"))
    await reviewAgentSettlement(f.reviewer, { settlementId: later.id, decision: "APPROVED" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 100, available: 100, value: "2000.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stockMovements(f.orgId)).toBe(6)
  })

  it("retains the original evidence while allowing correction after a rejection", async () => {
    const f = await fixture()
    const line = await dispatchLine(f)
    const input = commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "SLIP-01",
      cashReceiptReference: "HANDOVER-01", declaredCash: "500", countedCash: "500", inspected: true,
      lines: [{ dispatchLineId: line.id, soldQuantity: "1", saleableQuantity: "1", damagedQuantity: "0", missingQuantity: "0", lineAmount: "500" }],
    })
    const original = await submitAgentSettlement(f.cashier, input)
    await reviewAgentSettlement(f.reviewer, { settlementId: original.id, decision: "REJECTED", note: "Recheck return inspection." })
    const access = { organizationId: f.orgId, userId: f.reviewer.userId, review: true, siteIds: null, readAllSettlements: true, readSettlements: true }
    expect(await readAgentRegister(access, f.businessDate, f.businessDate)).toMatchObject([
      { corrections: 1, status: "PENDING", lines: [{ pending: "2", received: "1", unreported: "98" }] },
    ])
    expect((await readAgentHistory(access)).dispatches[0].lines[0].availableQuantity).toBe("98")
    await expect(submitAgentSettlement(f.cashier, returnOnlyInput(f, line.id, "DUPLICATE", "100"))).rejects.toThrow()
    await expect(submitAgentSettlement(f.cashier, { ...input, reference: "CHANGED-CASH", countedCash: "499" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(submitAgentSettlement(f.cashier, { ...input, reference: "LOST-RETURN", lines: [{ ...input.lines[0], saleableQuantity: "0" }] })).rejects.toThrow()
    for (const extra of [{ soldQuantity: "2", lineAmount: "1000" }, { missingQuantity: "1" }]) {
      await expect(submitAgentSettlement(f.cashier, { ...input, reference: "OVER-RESERVED", exceptionNote: "Extra unit",
        lines: [{ ...input.lines[0], ...extra }] })).rejects.toThrow(/quantity reserved/i)
    }
    expect((await readAgentHistory(access)).dispatches[0].lines[0].availableQuantity).toBe("98")
    const correctionInput = { ...input, reference: "SLIP-01-CORRECTION", evidenceReference: "REINSPECTED-01" }
    const correction = await submitAgentSettlement(f.cashier, correctionInput)
    expect(await submitAgentSettlement(f.cashier, correctionInput)).toEqual(correction)
    expect(await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: correction.id } })).toMatchObject({ replacesId: original.id })
    await reviewAgentSettlement(f.reviewer, { settlementId: correction.id, decision: "APPROVED" })
    await expect(submitAgentSettlement(f.cashier, { ...input, reference: "DUPLICATE-PROOF" })).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({
      status: "REJECTED", cashReceiptReference: "HANDOVER-01", reviewNote: "Recheck return inspection.",
    })
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: line.id } })).remainingQuantity.toNumber()).toBe(98)
    expect((await stock(f, f.salesPoint.id))?.available).toBe(1)
  })

  it("redacts a multi-warehouse predecessor when a corrected slip uses only the local dispatch", async () => {
    const f = await fixture()
    const first = await dispatchLine(f, "4")
    const restock = await submitAgentSettlement(f.cashier, returnOnlyInput(f, first.id, "RESTOCK", "2"))
    await reviewAgentSettlement(f.reviewer, { settlementId: restock.id, decision: "APPROVED" })
    const dispatch = await dispatchAgentStock(f.dispatcher, {
      ...dispatchInput(f, "2", "LOCAL-ISSUE"), sourceLocationId: f.salesPoint.id,
    })
    const second = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId: f.orgId, dispatchId: dispatch.id } })
    const original = commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "MULTI-PRIVATE",
      cashReceiptReference: "HANDOVER", declaredCash: "1000", countedCash: "1000", inspected: true,
      exceptionNote: "One local unit initially unaccounted for.",
      lines: [first, second].map(line => ({ dispatchLineId: line.id, soldQuantity: "1", saleableQuantity: "0",
        damagedQuantity: "0", missingQuantity: line.id === second.id ? "1" : "0", lineAmount: "500" })),
    })
    const rejected = await submitAgentSettlement(f.cashier, original)
    await reviewAgentSettlement(f.reviewer, { settlementId: rejected.id, decision: "REJECTED", note: "Both sold from store." })
    await expect(submitAgentSettlement(f.cashier, { ...original, reference: "REALLOCATED", replacesId: rejected.id,
      lines: [{ ...original.lines[0], soldQuantity: "2", lineAmount: "1000" }] })).rejects.toThrow(/quantity reserved/i)
    const corrected = await submitAgentSettlement(f.cashier, { ...original, reference: "LOCAL-ONLY", replacesId: rejected.id,
      lines: [{ ...original.lines[1], soldQuantity: "2", missingQuantity: "0", lineAmount: "1000" }] })
    await reviewAgentSettlement(f.reviewer, { settlementId: corrected.id, decision: "APPROVED", note: "Both sales verified against the local issue." })
    const local = { ...changeAccess(f), siteIds: [f.salesPoint.id] }
    const both = { ...local, siteIds: [f.source.id, f.salesPoint.id] }
    const query = { page: 0, search: "LOCAL-ONLY", locationId: f.salesPoint.id, status: "APPROVED" as const }
    const page = await readAgentHistory(local, query)
    expect(page.settlements).toMatchObject([{ id: corrected.id }])
    expect(page.settlements[0].replacesReference).toBeUndefined()
    expect((await readAgentHistory(both, query)).settlements).toMatchObject([{ replacesReference: original.reference }])
    expect((await readAgentHistory(changeAccess(f), query)).settlements).toMatchObject([{ replacesReference: original.reference }])
    const changes = await listAgentChanges(local, ["AGENT_TRANSACTIONS_RECONCILE"], { page: 0, search: "LOCAL-ONLY" })
    expect(changes.rows[0].replacesReference).toBeUndefined()
  })

  it("keeps the original carton rate and both issue prices when the catalog changes between top-ups", async () => {
    const f = await fixture()
    const unit = await db.unit.create({ data: { organizationId: f.orgId, nameEn: "Carton", symbol: "ctn", baseUnit: "pc", conversionRate: 12 } })
    await db.item.update({ where: { id: f.item.id }, data: { unitId: unit.id } })
    await expect(dispatchAgentStock(f.dispatcher, { ...dispatchInput(f), acknowledgement: undefined })).rejects.toThrow(/signed/i)
    const first = await dispatchLine(f, "60")
    await db.item.update({ where: { id: f.item.id }, data: { sellingPrice: 550 } })
    const topUp = await dispatchAgentStock(f.dispatcher, dispatchInput(f, "40", "TOP-UP"))
    const second = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: topUp.id } })
    expect([first.unitPrice.toNumber(), second.unitPrice.toNumber(), first.conversionRate?.toNumber()]).toEqual([500, 550, 12])
    const { id } = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "TWO-PRICES",
      declaredCash: "38250", countedCash: "38250", cashReceiptReference: "RECEIPT-2", inspected: true,
      lines: [
        { dispatchLineId: first.id, soldQuantity: "60", saleableQuantity: "0", damagedQuantity: "0", missingQuantity: "0", lineAmount: "30000" },
        { dispatchLineId: second.id, soldQuantity: "15", saleableQuantity: "25", damagedQuantity: "0", missingQuantity: "0", lineAmount: "8250" },
      ],
    }))
    await db.unit.update({ where: { id: unit.id }, data: { conversionRate: 24 } })
    const decision = { settlementId: id, decision: "APPROVED" as const }
    await expect(reviewAgentSettlement(f.reviewer, decision)).rejects.toThrow(/unit changed/i)
    expect(await stock(f, f.salesPoint.id)).toBeNull()
    await db.unit.update({ where: { id: unit.id }, data: { conversionRate: 12 } })
    await reviewAgentSettlement(f.reviewer, decision)
    expect((await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id } })).referenceTotal.toNumber()).toBe(38250)
  })

  it("reconciles one day's product and receipt totals against the opening issue and a top-up", async () => {
    const f = await fixture()
    const first = await dispatchLine(f, "60")
    const topUp = await dispatchAgentStock(f.dispatcher, dispatchInput(f, "40", "TOP-UP"))
    const second = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: topUp.id } })
    const input = commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "DAILY",
      cashReceiptReference: "DAILY-RECEIPT", declaredCash: "37500", countedCash: "37500", inspected: true,
      lines: [
        { dispatchLineId: first.id, soldQuantity: "60", saleableQuantity: "0", damagedQuantity: "0", missingQuantity: "0", lineAmount: "30000" },
        { dispatchLineId: second.id, soldQuantity: "15", saleableQuantity: "25", damagedQuantity: "0", missingQuantity: "0", lineAmount: "7500" },
      ],
    })
    const { id } = await submitAgentSettlement(f.cashier, input)
    await expect(submitAgentSettlement(f.cashier, returnOnlyInput(f, second.id, "EXCESS", "1"))).rejects.toMatchObject({ code: "CONFLICT" })
    await reviewAgentSettlement(f.reviewer, { settlementId: id, decision: "APPROVED" })
    const daily = await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id } })
    expect([daily.referenceTotal, daily.salesTotal, daily.countedCash].map(amount => amount.toNumber())).toEqual([37500, 37500, 37500])
    expect(daily.exceptionNote).toBeNull()
    expect(await db.commercialAgentDispatchLine.count({ where: { organizationId: f.orgId, remainingQuantity: { gt: 0 } } })).toBe(0)
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 25, available: 25, value: "500.00" })
    const sold = await db.inventoryTransaction.aggregate({
      where: { organizationId: f.orgId, referenceId: id, type: "SALE" }, _sum: { quantity: true, totalCost: true },
    })
    expect(sold._sum.quantity?.toNumber()).toBe(-75)
    expect(sold._sum.totalCost?.toNumber()).toBe(1500)
  })

  it("carries only independently approved, unreserved stock to the next day without another movement", async () => {
    const f = await fixture()
    const yesterday = { ...f, businessDate: dateAfter(f.businessDate, -1) }
    const line = await dispatchLine(yesterday)
    const access = { organizationId: f.orgId, userId: f.reviewer.userId, review: true, siteIds: null }
    const register = (date: string) => readAgentRegister(access, date, f.businessDate)
    expect(await register(f.businessDate)).toMatchObject([{ status: "OVERDUE", lines: [{ opening: "100", issued: "0", closing: "100" }] }])
    const intake = returnOnlyInput(yesterday, line.id, "PARTIAL", "80")
    const submitted = await submitAgentSettlement(f.cashier, intake)
    expect(await register(yesterday.businessDate)).toMatchObject([{ status: "PENDING", lines: [{ issued: "100", pending: "80", closing: "100" }] }])
    const request = { agentId: f.agent.id, businessDate: yesterday.businessDate, reason: "Overnight custody confirmed on route sheet 1.",
      lines: [{ dispatchLineId: line.id, quantity: "20" }] }
    await expect(approveAgentCarryover(f.reviewer, request)).rejects.toThrow()
    await reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "APPROVED" })
    await expect(approveAgentCarryover(f.cashier, request)).rejects.toThrow()
    await expect(approveAgentCarryover(f.dispatcher, request)).rejects.toThrow()
    await expect(approveAgentCarryover(f.reviewer, { ...request, lines: [{ dispatchLineId: line.id, quantity: "19" }] })).rejects.toThrow()
    const before = await stockMovements(f.orgId)
    const [carry, replay] = await Promise.all([approveAgentCarryover(f.reviewer, request), approveAgentCarryover(f.reviewer, request)])
    expect(replay).toEqual(carry)
    expect(await register(f.businessDate)).toMatchObject([{ status: "OPEN", lines: [{ opening: "20", closing: "20" }] }])
    const retained = await db.commercialAgentCarryover.findMany({ where: { organizationId: f.orgId }, include: { lines: true } })
    expect(retained).toMatchObject([{ agentId: f.agent.id, businessDate: new Date(yesterday.businessDate),
      approvedById: f.reviewer.userId, reason: request.reason, lines: [{ dispatchLineId: line.id }] }])
    expect(retained[0].lines[0].quantity.toNumber()).toBe(20)
    await expect(approveAgentCarryover(f.reviewer, { ...request, reason: "Retroactive change." })).rejects.toThrow()
    expect(await submitAgentSettlement(f.cashier, intake)).toEqual(submitted)
    await expect(dispatchAgentStock(f.dispatcher, dispatchInput(yesterday, "1", "LATE"))).rejects.toThrow()
    await expect(submitAgentSettlement(f.cashier, returnOnlyInput(yesterday, line.id, "LATE", "1"))).rejects.toThrow()
    expect(await stockMovements(f.orgId)).toBe(before)
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 20, available: 0, value: "400.00" })
    const next = await submitAgentSettlement(f.cashier, returnOnlyInput(f, line.id, "NEXT-DAY", "20"))
    await reviewAgentSettlement(f.reviewer, { settlementId: next.id, decision: "APPROVED" })
    expect(await register(yesterday.businessDate)).toMatchObject([{ status: "CARRIED", lines: [{ issued: "100", restocked: "80", closing: "20" }] }])
    expect(await register(f.businessDate)).toMatchObject([{ status: "ACCOUNTED", lines: [{ opening: "20", restocked: "20", closing: "0" }] }])
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 100, available: 100, value: "2000.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })
  })

  it("keeps site quantities while restricting mixed-site carryover details and replay after settlement", async () => {
    const f = await fixture()
    const yesterday = { ...f, businessDate: dateAfter(f.businessDate, -1) }
    const first = await dispatchLine(yesterday, "5")
    const intake = await submitAgentSettlement(f.cashier, returnOnlyInput(yesterday, first.id, "PARTIAL", "3"))
    await reviewAgentSettlement(f.reviewer, { settlementId: intake.id, decision: "APPROVED" })
    const dispatch = await dispatchAgentStock(f.dispatcher, {
      ...dispatchInput(yesterday, "2", "FROM-STORE"), sourceLocationId: f.salesPoint.id,
    })
    const second = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId: f.orgId, dispatchId: dispatch.id } })
    const request = { agentId: f.agent.id, businessDate: yesterday.businessDate, reason: "Confidential two-site approval.",
      lines: [first, second].map(line => ({ dispatchLineId: line.id, quantity: "2" })) }
    const carried = await approveAgentCarryover(f.reviewer, request)
    const local = { ...changeAccess(f), siteIds: [f.source.id] }
    const both = { ...local, siteIds: [f.source.id, f.salesPoint.id] }
    const register = (access: typeof local) => readAgentRegister(access, yesterday.businessDate, f.businessDate)
    const partial = await register(local)
    expect(partial).toMatchObject([{ status: "CARRIED", lines: [{ dispatchLineId: first.id, closing: "2" }] }])
    expect(partial[0].carryover).toBeUndefined()
    expect(await register(both)).toMatchObject([{ carryover: { reason: request.reason, approvedById: f.reviewer.userId } }])
    expect(await readAgentRegister(local, f.businessDate, f.businessDate)).toMatchObject([{ lines: [{ opening: "2", authorized: "2" }] }])
    for (const line of [first, second]) {
      const returned = await submitAgentSettlement(f.cashier, returnOnlyInput(f, line.id, "BACK-" + line.id.toUpperCase(), "2"))
      await reviewAgentSettlement(f.reviewer, { settlementId: returned.id, decision: "APPROVED" })
    }
    await db.role.update({ where: { organizationId_code: { organizationId: f.orgId, code: "REVIEWER" } }, data: { code: "BRANCH_MANAGER" } })
    await db.location.update({ where: { id: f.source.id }, data: { managerId: f.reviewer.userId } })
    await expect(approveAgentCarryover(f.reviewer, request)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.location.update({ where: { id: f.salesPoint.id }, data: { managerId: f.reviewer.userId } })
    await expect(approveAgentCarryover(f.reviewer, request)).resolves.toEqual(carried)
    await saveAgentAssignment(f.dispatcher, { agentId: f.agent.id, previousAssignmentId: null, sourceLocationId: f.source.id,
      locationId: f.salesPoint.id, supervisorId: f.reviewer.userId })
    expect((await register(local))[0].supervisor).toBeUndefined()
    expect((await register(both))[0].supervisor).toBeTruthy()
  })

  it("prevents tenant and shift substitution and permits returns from suspended agents without issuing more", async () => {
    const f = await fixture()
    const other = await fixture()
    await expect(dispatchAgentStock(other.dispatcher, dispatchInput(f))).rejects.toThrow()
    await expect(dispatchAgentStock(f.dispatcher, { ...dispatchInput(f), sourceLocationId: other.source.id })).rejects.toThrow()
    const line = await dispatchLine(f)
    const intake = returnOnlyInput(f, line.id, "RETURN", "100")
    await expect(submitAgentSettlement(f.reviewer, intake)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(submitAgentSettlement(other.cashier, { ...intake, agentId: other.agent.id, posSessionId: other.session.id })).rejects.toThrow()
    await db.pOSSession.update({ where: { id: f.session.id }, data: { status: "CLOSED" } })
    await expect(submitAgentSettlement(f.cashier, intake)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await db.commercialAgentSettlement.count({ where: { organizationId: f.orgId } })).toBe(0)
    await db.pOSSession.update({ where: { id: f.session.id }, data: { status: "ACTIVE" } })
    const suspend = { agentId: f.agent.id, isActive: false, reason: "Route suspended until account review.", previousActivityId: null }
    await expect(setAgentActivity(other.reviewer, suspend)).rejects.toThrow()
    await setAgentActivity(f.reviewer, suspend)
    await expect(setAgentActivity(f.reviewer, { ...suspend, isActive: true, reason: "Stale request." })).rejects.toThrow()
    await expect(dispatchAgentStock(f.dispatcher, dispatchInput(f, "1", "AFTER-SUSPENSION"))).rejects.toThrow()
    const { id } = await submitAgentSettlement(f.cashier, intake)
    const review = { settlementId: id, decision: "APPROVED" as const }
    await expect(reviewAgentSettlement(other.reviewer, review)).rejects.toThrow()
    await reviewAgentSettlement(f.reviewer, review)
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 100, available: 100, value: "2000.00" })
    expect(await stockMovements(other.orgId)).toBe(0)
  })

  it.each(["serial", "batch", "expiry"])("tracks %s alone through dispatch, inspection, return and reissue", async mode => {
    const f = await fixture()
    const serialNumber = mode === "serial" ? "SERIAL-ONLY" : undefined
    const batchNumber = mode === "batch" ? "BATCH-ONLY" : undefined
    const expiryDate = mode === "expiry" ? dateAfter(f.businessDate, 7) : undefined
    const serialNumbers = serialNumber ? [serialNumber] : []
    await seedLots(f, [{ batchNumber, expiryDate, serialNumbers, quantity: 1 }])
    const options = (locationId: string) => readCommercialAgentTraceOptions(db, {
      organizationId: f.orgId, itemId: f.item.id, locationId, currentBusinessDate: f.businessDate,
    })
    const choice = { serialNumber: serialNumber ?? null, batchNumber: batchNumber ?? null, expiryDate: expiryDate ?? null, quantity: "1" }
    expect(await options(f.source.id)).toEqual([choice])
    await expect(dispatchAgentStock(f.dispatcher, dispatchInput(f, "1"))).rejects.toThrow()
    const request = commercialDispatchSchema.parse({ ...dispatchInput(f), lines: [
      { itemId: f.item.id, quantity: "1", batchNumber, expiryDate, serialNumber },
    ] })
    const dispatch = await dispatchAgentStock(f.dispatcher, request)
    const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: dispatch.id } })
    expect(line).toMatchObject({ batchNumber: batchNumber ?? null, expiryDate: expiryDate ? new Date(expiryDate) : null, serialNumber: serialNumber ?? null })
    expect(await options(f.source.id)).toEqual([])
    expect(await options(f.agent.custodyLocationId)).toEqual([])
    const intake = returnOnlyInput(f, line.id, "INSPECTED", "1")
    await expect(submitAgentSettlement(f.cashier, { ...intake, inspected: undefined })).rejects.toThrow(/inspect/i)
    const { id } = await submitAgentSettlement(f.cashier, intake)
    expect(await options(f.salesPoint.id)).toEqual([])
    await reviewAgentSettlement(f.reviewer, { settlementId: id, decision: "APPROVED" })
    expect(await options(f.salesPoint.id)).toEqual([choice])
    const movements = await db.inventoryTransaction.findMany({
      where: { organizationId: f.orgId, referenceId: { in: [dispatch.id, id] } },
      select: { serialNumbers: true, batchNumber: true, expiryDate: true },
    })
    expect(movements).toHaveLength(4)
    for (const movement of movements) {
      expect(movement).toEqual({ serialNumbers, batchNumber: batchNumber ?? null, expiryDate: expiryDate ? new Date(expiryDate) : null })
    }
    await dispatchAgentStock(f.dispatcher, { ...request, sourceLocationId: f.salesPoint.id, reference: "REISSUE" })
    expect(await stock(f, f.salesPoint.id)).toEqual({ onHand: 0, available: 0, value: "0.00" })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
  })

  it("keeps daily totals and historical slips outside the first page while filtering by cashier and site", async () => {
    const f = await fixture()
    f.businessDate = dateAfter(f.businessDate, -20)
    const access = { organizationId: f.orgId, userId: f.reviewer.userId, review: true, readAllSettlements: true, readSettlements: true, siteIds: null }
    const line = await dispatchLine(f, "41")
    for (let i = 0; i < 41; i++) {
      const sale = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
        agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "ARCHIVE-" + i,
        cashReceiptReference: "RECEIPT-" + i, declaredCash: "500", countedCash: "500",
        lines: [{ dispatchLineId: line.id, soldQuantity: "1", saleableQuantity: "0", damagedQuantity: "0", missingQuantity: "0", lineAmount: "500" }],
      }))
      await reviewAgentSettlement(f.reviewer, { settlementId: sale.id, decision: "APPROVED" })
    }
    await expect(db.commercialAgentDispatch.update({ where: { id: line.dispatchId }, data: { reference: "OVERWRITTEN" } })).rejects.toThrow()
    const queue = await readAgentHistory(access)
    expect(queue.dispatches).toHaveLength(0)
    expect(queue.settlements).toHaveLength(40)
    const filters = { page: 0, businessDate: f.businessDate, search: "fg-01", agentId: f.agent.id }
    const first = await readAgentHistory(access, filters)
    expect(first.dispatches).toHaveLength(1)
    expect(first.hasMore).toBe(true)
    expect(first.totals).toMatchObject([{ currency: "XAF", count: 41, salesTotal: "20500", countedCash: "20500" }])
    const last = await readAgentHistory(access, { ...filters, page: 1 })
    expect(last.hasMore).toBe(false)
    expect(last.settlements).toHaveLength(1)
    expect(last.totals).toEqual(first.totals)
    expect(new Set([...first.settlements, ...last.settlements].map(row => row.id)).size).toBe(41)
    expect((await readAgentHistory(access, { ...filters, locationId: f.source.id })).totals).toEqual([])
    expect((await readAgentHistory({ ...access, readAllSettlements: false, review: false }, filters)).settlements).toEqual([])
    expect((await readAgentHistory({ ...access, readSettlements: false }, filters)).totals).toEqual([])
    expect((await readAgentHistory(access, { page: 0, search: "RECEIPT-40" })).settlements).toHaveLength(1)
  }, 90000)

  it("requires native lot evidence and reconciles both lot costs to a single downstream sale", async () => {
    const f = await fixture()
    const a = { batchNumber: "LOT-A", expiryDate: dateAfter(f.businessDate, 2) }
    const b = { batchNumber: "LOT-B", expiryDate: dateAfter(f.businessDate, 3) }
    const old = { batchNumber: "OLD", expiryDate: dateAfter(f.businessDate, -1) }
    await seedLots(f, [{ ...a, quantity: 3 }, { ...b, quantity: 2 }, { ...old, quantity: 1 }])
    const options = () => readCommercialAgentTraceOptions(db, {
      organizationId: f.orgId, itemId: f.item.id, locationId: f.source.id, currentBusinessDate: f.businessDate,
    })
    expect(await options()).toMatchObject([{ ...a, quantity: "3" }, { ...b, quantity: "2" }])
    const request = commercialDispatchSchema.parse({ ...dispatchInput(f), lines: [
      { itemId: f.item.id, quantity: "3", ...a }, { itemId: f.item.id, quantity: "2", ...b },
    ] })
    await expect(dispatchAgentStock(f.dispatcher, dispatchInput(f, "1"))).rejects.toThrow()
    for (const selection of [{ ...a, quantity: "4" }, { ...a, expiryDate: b.expiryDate, quantity: "1" }, { ...old, quantity: "1" }]) {
      await expect(dispatchAgentStock(f.dispatcher, { ...request, lines: [{ itemId: f.item.id, ...selection }] })).rejects.toThrow()
    }
    expect(await stockMovements(f.orgId)).toBe(3)
    expect(await db.commercialAgentDispatch.count({ where: { organizationId: f.orgId } })).toBe(0)
    const dispatch = await dispatchAgentStock(f.dispatcher, request)
    expect(await dispatchAgentStock(f.dispatcher, { ...request, lines: [...request.lines].reverse() })).toEqual(dispatch)
    expect(await options()).toEqual([])
    const lines = await db.commercialAgentDispatchLine.findMany({ where: { dispatchId: dispatch.id }, orderBy: { batchNumber: "asc" } })
    expect(lines.map(line => [line.batchNumber, line.expiryDate])).toEqual([[a.batchNumber, new Date(a.expiryDate)], [b.batchNumber, new Date(b.expiryDate)]])
    const { id } = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "BOTH-LOTS",
      cashReceiptReference: "RECEIPT-LOTS", declaredCash: "2000", countedCash: "2000", inspected: true,
      lines: [
        { dispatchLineId: lines[0].id, soldQuantity: "3", saleableQuantity: "0", damagedQuantity: "0", missingQuantity: "0", lineAmount: "1500" },
        { dispatchLineId: lines[1].id, soldQuantity: "1", saleableQuantity: "1", damagedQuantity: "0", missingQuantity: "0", lineAmount: "500" },
      ],
    }))
    await reviewAgentSettlement(f.reviewer, { settlementId: id, decision: "APPROVED" })
    const sales = await db.inventoryTransaction.findMany({ where: { organizationId: f.orgId, referenceId: id, type: "SALE" }, orderBy: { batchNumber: "asc" } })
    expect(sales.map(row => [row.batchNumber, row.expiryDate, row.quantity.toNumber(), row.totalCost.toNumber()])).toEqual([
      [a.batchNumber, new Date(a.expiryDate), -3, 60], [b.batchNumber, new Date(b.expiryDate), -1, 20],
    ])
    expect(await db.inventoryTransaction.findFirstOrThrow({ where: { referenceId: id, type: "TRANSFER_IN", locationId: f.salesPoint.id } }))
      .toMatchObject({ batchNumber: b.batchNumber, expiryDate: new Date(b.expiryDate) })
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 0, available: 0, value: "0.00" })

    const organizationId = f.orgId
    expect(await db.journalEntry.count({ where: { organizationId } })).toBe(0)
    const poster = await db.user.create({ data: { organizationId, email: `poster-${randomUUID()}@commercial-agent.invalid`, mfaBackupCodes: [] } })
    await db.organizationAccountingSettings.create({ data: {
      organizationId, accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2, roundingMode: "HALF_UP",
    } })
    await db.journal.create({ data: { organizationId, code: "SALES", nameEn: "Sales", type: "SALES", isDefault: true } })
    const account = async (code: string, nameEn: string, type: ChartAccountType) => (
      await db.chartOfAccount.create({ data: {
        organizationId, code, nameEn, type, normalBalance: ["ASSET", "EXPENSE"].includes(type) ? "DEBIT" : "CREDIT", currency: "XAF",
      } })
    ).id
    const accounts = {
      agentReceivableAccountId: await account("411", "Commercial agent receivable", "ASSET"),
      depositClearingAccountId: await account("471", "Deposit clearing", "LIABILITY"),
      salesRevenueAccountId: await account("701", "Net sales", "REVENUE"),
      costOfGoodsSoldAccountId: await account("603", "Cost of goods sold", "EXPENSE"),
      inventoryAssetAccountId: await account("311", "Inventory", "ASSET"),
    }
    const beforePosting = await stockMovements(organizationId)
    const post = () => db.$transaction(tx => postCommercialAgentSaleInTx(tx, {
      organizationId, settlementId: id, actorId: poster.id, taxAmount: "0", taxEvidenceReference: "REVIEWED-LOTS", accounts,
    }))
    const posted = await post()
    expect((await post()).id).toBe(posted.id)
    expect([posted.grossAmount.toNumber(), posted.costAmount.toNumber()]).toEqual([2000, 80])
    expect(await db.journalEntry.count({ where: { organizationId, status: "POSTED" } })).toBe(1)
    expect(await stockMovements(organizationId)).toBe(beforePosting)
  })

  it("binds serials to their lot and records each final disposition exactly once", async () => {
    const f = await fixture()
    const lot = { batchNumber: "SERIES-A", expiryDate: dateAfter(f.businessDate, 30) }
    const serialNumbers = ["S1", "S2", "S3", "S4"]
    await seedLots(f, [{ ...lot, quantity: serialNumbers.length, serialNumbers }])
    const request = commercialDispatchSchema.parse({ ...dispatchInput(f),
      lines: serialNumbers.map(serialNumber => ({ itemId: f.item.id, ...lot, serialNumber, quantity: "1" })),
    })
    const [first] = request.lines
    for (const lines of [[first, first], [{ ...first, batchNumber: "WRONG" }], [{ ...first, quantity: "0.5" }], [{ ...first, serialNumber: "UNKNOWN" }]]) {
      await expect(dispatchAgentStock(f.dispatcher, { ...request, lines })).rejects.toThrow()
    }
    const dispatch = await dispatchAgentStock(f.dispatcher, request)
    await expect(dispatchAgentStock(f.dispatcher, { ...request, reference: "AGAIN", lines: [first] })).rejects.toThrow()
    const lines = await db.commercialAgentDispatchLine.findMany({ where: { dispatchId: dispatch.id }, orderBy: { serialNumber: "asc" } })
    expect(lines.map(line => line.serialNumber)).toEqual(serialNumbers)
    const registry = async () => (await db.serialNumber.findMany({ where: { organizationId: f.orgId }, orderBy: { serialNumber: "asc" } }))
      .map(s => [s.serialNumber, s.status, s.locationId])
    const inCustody = serialNumbers.map(sn => [sn, "RESERVED", f.agent.custodyLocationId])
    expect(await registry()).toEqual(inCustody)
    await expect(submitAgentSettlement(f.cashier, returnOnlyInput(f, lines[0].id, "FRACTION", "0.5"))).rejects.toThrow()
    const { id } = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      agentId: f.agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "SERIAL-DAY",
      cashReceiptReference: "RECEIPT-SERIAL", declaredCash: "500", countedCash: "500", inspected: true, exceptionNote: "S3 damaged, S4 unlocated.",
      lines: lines.map(({ id: dispatchLineId, serialNumber }) => ({
        dispatchLineId, soldQuantity: serialNumber === "S1" ? "1" : "0", saleableQuantity: serialNumber === "S2" ? "1" : "0",
        damagedQuantity: serialNumber === "S3" ? "1" : "0", missingQuantity: serialNumber === "S4" ? "1" : "0",
        lineAmount: serialNumber === "S1" ? "500" : "0",
      })),
    }))
    expect(await registry()).toEqual(inCustody)
    const approval = { settlementId: id, decision: "APPROVED" as const, note: "Confirmed damaged and missing serials." }
    await reviewAgentSettlement(f.reviewer, approval)
    await reviewAgentSettlement(f.reviewer, approval)
    expect(await registry()).toEqual([
      ["S1", "SOLD", null], ["S2", "AVAILABLE", f.salesPoint.id], ["S3", "DAMAGED", f.agent.quarantineLocationId],
      ["S4", "RESERVED", f.agent.custodyLocationId],
    ])
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    const sold = await db.inventoryTransaction.findMany({ where: { organizationId: f.orgId, referenceId: id, type: "SALE" } })
    expect(sold).toMatchObject([{ serialNumbers: ["S1"], batchNumber: lot.batchNumber, expiryDate: new Date(lot.expiryDate) }])
  })

  it("serializes competing agents for the last serial and keeps a missing-only report in valued custody", async () => {
    const f = await fixture()
    const lot = { batchNumber: "LAST", expiryDate: dateAfter(f.businessDate, 10) }
    await seedLots(f, [{ ...lot, quantity: 1, serialNumbers: ["LAST-1"] }])
    const another = await createAgent(f.dispatcher, { code: "AGENT-02", name: "Second agent" })
    const claim = (agentId: string, reference: string) => dispatchAgentStock(f.dispatcher, commercialDispatchSchema.parse({
      ...dispatchInput(f), agentId, reference, lines: [{ itemId: f.item.id, ...lot, serialNumber: "LAST-1", quantity: "1" }],
    }))
    const results = await Promise.allSettled([claim(f.agent.id, "FIRST"), claim(another.id, "SECOND")])
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    const retained = await db.commercialAgentDispatch.findMany({ where: { organizationId: f.orgId }, include: { agent: true, lines: true } })
    expect(retained).toHaveLength(1)
    const { agent, lines } = retained[0]
    expect(await stockMovements(f.orgId)).toBe(3)
    const { id } = await submitAgentSettlement(f.cashier, commercialSettlementSchema.parse({
      agentId: agent.id, posSessionId: f.session.id, businessDate: f.businessDate, reference: "MISSING",
      declaredCash: "0", countedCash: "0", exceptionNote: "Serial missing from route.",
      lines: [{ dispatchLineId: lines[0].id, soldQuantity: "0", saleableQuantity: "0", damagedQuantity: "0", missingQuantity: "1", lineAmount: "0" }],
    }))
    await reviewAgentSettlement(f.reviewer, { settlementId: id, decision: "APPROVED", note: "Under investigation." })
    expect(await stockMovements(f.orgId)).toBe(3)
    expect(await stock(f, agent.custodyLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
    expect(await db.serialNumber.findFirstOrThrow({ where: { organizationId: f.orgId } })).toMatchObject({
      status: "RESERVED", locationId: agent.custodyLocationId, serialNumber: "LAST-1",
    })
    expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: lines[0].id } })).remainingQuantity.toNumber()).toBe(0)
  })

  it("preserves a timely discounted sale when a rejected mixed lot is inspected after expiry", async () => {
    const f = await fixture()
    const lot = { batchNumber: "MIXED", expiryDate: dateAfter(f.businessDate, 1) }
    await seedLots(f, [{ ...lot, quantity: 10 }])
    const issue = await dispatchAgentStock(f.dispatcher, commercialDispatchSchema.parse({ ...dispatchInput(f),
      lines: [{ itemId: f.item.id, ...lot, quantity: "10" }],
    }))
    const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: issue.id } })
    const sale = commercialSettlementSchema.parse({
      ...returnOnlyInput(f, line.id, "MIXED-01", "2"),
      countedCash: "3950", declaredCash: "3950", cashReceiptReference: "CASH-MIXED",
      exceptionNote: "Discount of 50 approved on the signed route slip.",
      lines: [{ dispatchLineId: line.id, soldQuantity: "8", lineAmount: "3950", saleableQuantity: "2", damagedQuantity: "0", missingQuantity: "0" }],
    })
    const previous = await submitAgentSettlement(f.cashier, sale)
    jest.useFakeTimers({ now: new Date(dateAfter(f.businessDate, 2)),
      doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] })
    try {
      await reviewAgentSettlement(f.reviewer, { settlementId: previous.id, decision: "REJECTED", note: "Reclassify expired returns" })
      const corrected = { ...sale, replacesId: previous.id, reference: "MIXED-02",
        lines: [{ ...sale.lines[0], saleableQuantity: "0", expiredQuantity: "2" }] }
      await expect(submitAgentSettlement(f.cashier, { ...corrected, lines: [{ ...corrected.lines[0], lineAmount: "4000" }] }))
        .rejects.toThrow(/expired/i)
      // The database clock is independent of Jest's clock. Date the new record
      // at the simulated review time without mutating any retained evidence.
      const reviewClock = db.$extends({ query: { commercialAgentSettlement: {
        create({ args, query }) {
          args.data.createdAt = new Date()
          return query(args)
        },
      } } }) as unknown as typeof db
      const second = await submitAgentSettlement(f.cashier, corrected, reviewClock)
      await reviewAgentSettlement(f.reviewer, { settlementId: second.id, decision: "REJECTED", note: "Attach the inspection evidence" })
      const final = { ...corrected, reference: "MIXED-03", replacesId: second.id, evidenceReference: "QA-SIGNED-03" }
      await expect(submitAgentSettlement(f.cashier, { ...final, lines: [{ ...final.lines[0], lineAmount: "4000" }] }, reviewClock))
        .rejects.toThrow(/expired/i)
      const updated = await submitAgentSettlement(f.cashier, final, reviewClock)
      await reviewAgentSettlement(f.reviewer, { settlementId: updated.id, decision: "APPROVED", note: "Two expired, sale confirmed" })
      const record = await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: updated.id } })
      expect(record.salesTotal.toFixed(2)).toBe("3950.00")
      expect(record.replacesId).toBe(second.id)
      expect(await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ replacesId: previous.id })
      expect(await stock(f, f.salesPoint.id)).toBeNull()
      expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 2, available: 0, value: "40.00" })
      expect(await stock(f, f.agent.custodyLocationId)).toMatchObject({ onHand: 0, available: 0 })
    } finally { jest.useRealTimers() }
  })

  it("rechecks expiry at approval and quarantines expired returns without restoring saleable stock", async () => {
    // Move the business clock only. Keep the Prisma connection and transaction timers real.
    jest.useFakeTimers({ now: new Date("2026-06-02T10:00:00Z"),
      doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    })
    try {
      const f = await fixture()
      const lot = { batchNumber: "SHORT", expiryDate: "2026-06-03" }
      await seedLots(f, [{ ...lot, quantity: 1, serialNumbers: ["SHORT-1"] }])
      const dispatch = await dispatchAgentStock(f.dispatcher, commercialDispatchSchema.parse({ ...dispatchInput(f),
        lines: [{ itemId: f.item.id, ...lot, serialNumber: "SHORT-1", quantity: "1" }],
      }))
      const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { dispatchId: dispatch.id } })
      const intake = returnOnlyInput(f, line.id, "FRESH", "1")
      const submitted = await submitAgentSettlement(f.cashier, intake)
      const before = await stockMovements(f.orgId)
      jest.setSystemTime(new Date("2026-06-04T10:00:00Z"))
      await expect(reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "APPROVED" })).rejects.toThrow()
      expect((await db.commercialAgentDispatchLine.findUniqueOrThrow({ where: { id: line.id } })).remainingQuantity.toNumber()).toBe(1)
      expect(await stockMovements(f.orgId)).toBe(before)
      await reviewAgentSettlement(f.reviewer, { settlementId: submitted.id, decision: "REJECTED", note: "Expired before approval." })
      const later = { ...intake, replacesId: submitted.id, businessDate: "2026-06-04", reference: "AFTER-EXPIRY" }
      await expect(submitAgentSettlement(f.cashier, later)).rejects.toThrow()
      await expect(submitAgentSettlement(f.cashier, { ...later, declaredCash: "500", countedCash: "500", cashReceiptReference: "LATE",
        lines: [{ ...intake.lines[0], soldQuantity: "1", saleableQuantity: "0", lineAmount: "500" }],
      })).rejects.toThrow()
      const hold = await submitAgentSettlement(f.cashier, { ...later, exceptionNote: "Expired in custody.",
        lines: [{ ...intake.lines[0], saleableQuantity: "0", expiredQuantity: "1" }],
      })
      await reviewAgentSettlement(f.reviewer, { settlementId: hold.id, decision: "APPROVED", note: "Moved to quarantine." })
      expect(await stock(f, f.salesPoint.id)).toBeNull()
      expect(await stock(f, f.agent.quarantineLocationId)).toEqual({ onHand: 1, available: 0, value: "20.00" })
      expect(await db.serialNumber.findFirstOrThrow({ where: { organizationId: f.orgId } })).toMatchObject({
        status: "EXPIRED", locationId: f.agent.quarantineLocationId, serialNumber: "SHORT-1",
      })
    } finally {
      jest.useRealTimers()
    }
  })
})
