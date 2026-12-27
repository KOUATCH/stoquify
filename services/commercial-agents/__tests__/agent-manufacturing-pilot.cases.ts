import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { postJournalEntry } from "@/services/accounting/posting.service"
import { createManualJournalEntry } from "@/services/accounting/journals.service"
import { postOpeningStock } from "@/services/inventory/inventory-stock-event.service"
import { commercialDispatchSchema, commercialSettlementSchema } from "../commercial-agent.schemas"
import { dispatchAgentStock, reviewAgentSettlement, submitAgentSettlement } from "../commercial-agent.service"
import { postCommercialAgentSaleInTx } from "../commercial-agent-posting"
import { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } from "../commercial-agent-deposit"
import { calculateCommercialAgentCommission } from "../commercial-agent-commission"
import type { FinanceContext } from "./commercial-agent-finance.postgres.test"

type Clock = (date: string) => void

// Separate from the clean 100-unit example. One route, a midday top-up and one signed daily summary.
async function bakery(f: FinanceContext, clock: Clock) {
  const organizationId = f.orgId, agentId = f.agent.id, itemId = f.item.id, businessDate = "2025-03-31"
  const batchNumber = "OVEN-0331", expiryDate = "2025-04-03"
  const { custodyLocationId, quarantineLocationId } = await db.commercialAgent.findUniqueOrThrow({ where: { id: agentId } })
  await db.item.update({ where: { id: itemId }, data: { nameEn: "Bakery loaf", trackBatches: true, trackExpiry: true } })
  await postOpeningStock({ organizationId, itemId, locationId: f.source.id, quantity: 100, unitCost: 225,
    batchNumber, expiryDate: new Date(expiryDate), createdById: f.dispatcher.userId, referenceNumber: "OVEN-OPEN", occurredAt: new Date() })
  const issue = async (reference: string, quantity: string) => {
    const input = commercialDispatchSchema.parse({ agentId, businessDate, sourceLocationId: f.source.id, reference,
      acknowledgement: "SIGNED-" + reference, lines: [{ itemId, quantity, batchNumber, expiryDate }] })
    const original = await dispatchAgentStock(f.dispatcher, input)
    expect(await dispatchAgentStock(f.dispatcher, input)).toEqual(original)
    return (await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId, dispatchId: original.id } })).id
  }
  const first = await issue("MORNING", "60")
  clock("2025-03-31T12:00:00Z")
  const second = await issue("TOPUP", "40")
  clock("2025-03-31T17:30:00Z")
  const report = commercialSettlementSchema.parse({
    agentId, businessDate, posSessionId: f.session.id, reference: "ROUTE-31", cashReceiptReference: "DRAWER-31",
    declaredCash: "36500", countedCash: "20000", inspected: true, evidenceReference: "SIGNED-ROUTE-31",
    exceptionNote: "Three damaged loaves isolated. Second handover of 16500 pending verification.",
    lines: [
      { dispatchLineId: first, soldQuantity: "46", saleableQuantity: "12", damagedQuantity: "2", missingQuantity: "0", lineAmount: "23000" },
      { dispatchLineId: second, soldQuantity: "27", saleableQuantity: "12", damagedQuantity: "1", missingQuantity: "0", lineAmount: "13500" },
    ],
  })
  const { id: settlementId } = await submitAgentSettlement(f.cashier, report)
  expect(await submitAgentSettlement(f.cashier, report)).toEqual({ id: settlementId })
  await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED", note: "Count and shortage checked by supervisor" })
  const scope = { organizationId, settlementId }
  const sale = await db.$transaction(tx => postCommercialAgentSaleInTx(tx, { ...scope, actorId: f.salePoster.userId,
    taxAmount: "2500", taxEvidenceReference: "TAX-ROUTE-31", accounts: f.accounts }))
  expect([sale.grossAmount, sale.netAmount, sale.costAmount].map(v => v.toNumber())).toEqual([36500, 34000, 16425])
  const stock = async (locationId: string) => {
    const level = await db.inventoryLevel.findFirstOrThrow({ where: { itemId, locationId } })
    return [level.quantityOnHand, level.quantityAvailable, level.totalValue].map(v => v.toNumber())
  }
  expect(await stock(f.source.id)).toEqual([0, 0, 0])
  expect(await stock(custodyLocationId)).toEqual([0, 0, 0])
  expect(await stock(f.salesPoint.id)).toEqual([24, 24, 5400])
  expect(await stock(quarantineLocationId)).toEqual([3, 0, 675])
  const movements = await db.inventoryTransaction.findMany({ where: { organizationId, itemId } })
  expect(movements.every(m => m.batchNumber === batchNumber && m.expiryDate?.toISOString().slice(0, 10) === expiryDate)).toBe(true)
  const prepare = (amount: string, entryDate: string) => db.$transaction(tx => prepareCommercialAgentReceiptInTx(tx, {
    ...scope, actorId: f.receiptPreparer.userId, journalId: f.cashJournal.id, amount, entryDate, requestKey: randomUUID(),
  }))
  async function post(entryNumber: string) {
    const entry = await db.journalEntry.findFirstOrThrow({ where: { organizationId, entryNumber },
      include: { lines: { where: { accountId: f.accounts.depositClearingAccountId } } } })
    await postJournalEntry(organizationId, entry.id, f.receiptPoster.userId, { actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date() })
    return entry.lines[0].id
  }
  const verify = (evidenceJournalLineId: string) => db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, {
    ...scope, actorId: f.verifier.userId, evidenceJournalLineId, requestKey: "VERIFY-" + evidenceJournalLineId, reason: "Independent check against signed slip",
  }))
  const commission = (month: string) => calculateCommercialAgentCommission({
    organizationId, actorId: f.calculator.userId, agentId, month, ratePercent: "7.25",
  })
  return { prepare, post, verify, commission, movements, settlementId }
}

export function manufacturingPilotTests(prepare: () => Promise<FinanceContext>, clock: Clock) {
  const begin = async () => {
    clock("2025-03-31T08:00:00Z")
    const f = await prepare()
    const march = await db.accountingPeriod.findFirstOrThrow({ where: { organizationId: f.orgId } })
    await db.accountingPeriod.update({ where: { id: march.id }, data: { endDate: new Date("2025-03-31T23:59:59.999Z") } })
    const april = await db.accountingPeriod.create({ data: {
      organizationId: f.orgId, fiscalYearId: march.fiscalYearId, periodNumber: 2, name: "April handovers",
      startDate: new Date("2025-04-01"), endDate: new Date("2025-04-30T23:59:59.999Z"),
    } })
    return { f, march, april, ...await bakery(f, clock) }
  }

  it("manufacturing pilot reconciles two issues, a short handover and two collections across Douala midnight", async () => {
    const run = await begin()
    const organizationId = run.f.orgId
    const first = await run.prepare("20000", "2025-03-31")
    const firstCredit = await run.post(first.entryNumber)
    const initial = await run.verify(firstCredit)
    expect(await db.journalEntry.findUniqueOrThrow({ where: { id: initial.journalEntryId } })).toMatchObject({ periodId: run.march.id })
    await expect(run.prepare("16500.01", "2025-03-31")).rejects.toThrow(/outstanding/)
    clock("2025-03-31T23:30:00Z")
    const march = await run.commission("2025-03")
    expect(march).toMatchObject({ eligibleSettlementCount: 0, commissionAmount: "0.00" })
    const final = await run.prepare("16500", "2025-04-01")
    const credit = await run.post(final.entryNumber)
    const allocation = await run.verify(credit)
    expect(await run.verify(credit)).toMatchObject({ id: allocation.id, replayed: true })
    const entry = await db.journalEntry.findUniqueOrThrow({ where: { id: allocation.journalEntryId }, include: { sourceLinks: true } })
    expect(entry.entryDate).toEqual(new Date("2025-04-01"))
    expect(entry.periodId).toBe(run.april.id)
    expect(entry.sourceLinks[0].sourceDate).toEqual(entry.entryDate)
    expect(entry.postedAt).toEqual(new Date("2025-03-31T23:30:00Z"))
    clock("2025-04-30T23:30:00Z")
    const april = await run.commission("2025-04")
    expect(april).toMatchObject({ eligibleSettlementCount: 1, netSales: "34000.00", commissionAmount: "2465.00" })
    expect((await run.commission("2025-03")).id).toBe(march.id)
    const journals = await db.journalEntry.findMany({ where: { organizationId }, include: { lines: true } })
    expect(journals).toHaveLength(5)
    const totals = new Map<string, number>()
    for (const journal of journals) {
      expect(journal.status).toBe("POSTED")
      expect(journal.lines.reduce((sum, l) => sum + l.debit.minus(l.credit).toNumber(), 0)).toBe(0)
      for (const l of journal.lines) totals.set(l.accountId, (totals.get(l.accountId) ?? 0) + l.debit.minus(l.credit).toNumber())
    }
    const a = run.f.accounts
    expect([run.f.cashAccountId, a.agentReceivableAccountId, a.depositClearingAccountId, a.salesRevenueAccountId, a.outputTaxAccountId,
      a.costOfGoodsSoldAccountId, a.inventoryAssetAccountId].map(id => totals.get(id))).toEqual([36500, 0, 0, -34000, -2500, 16425, -16425])
    expect(await db.inventoryTransaction.count({ where: { organizationId } })).toBe(run.movements.length)
  })

  it("manufacturing pilot rejects tomorrow's receipt at a site west of UTC", async () => {
    const run = await begin()
    await db.organization.update({ where: { id: run.f.orgId }, data: { timezone: "America/New_York" } })
    clock("2025-04-01T01:00:00Z")
    await expect(run.prepare("20000", "2025-04-01")).rejects.toThrow(/receipt date/i)
  })

  it("manufacturing pilot rejects a receipt carrying an item on either leg before clearing or commission", async () => {
    const run = await begin()
    const f = run.f, locationId = f.salesPoint.id
    for (const leg of ["cash", "clearing"]) {
      const draft = await createManualJournalEntry(f.orgId, {
        journalId: f.cashJournal.id, entryDate: new Date("2025-03-31"), reference: "DRAWER-31",
        lines: [
          { accountId: f.cashAccountId, currency: "XAF", debit: "500", locationId, itemId: leg === "cash" ? f.item.id : null },
          { accountId: f.accounts.depositClearingAccountId, currency: "XAF", credit: "500", locationId, itemId: leg === "clearing" ? f.item.id : null },
        ],
      }, f.receiptPreparer.userId)
      const credit = await run.post(draft.entryNumber)
      await expect(run.verify(credit)).rejects.toThrow(/receipt|proof/i)
    }
    expect(await db.commercialAgentDepositAllocation.count({ where: { organizationId: f.orgId } })).toBe(0)
    expect(await db.journalEntry.count({ where: { organizationId: f.orgId, sourceType: "COMMERCIAL_AGENT_DEPOSIT" } })).toBe(0)
  })
}
