import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { postJournalEntry } from "@/services/accounting/posting.service"
import { postOpeningStock } from "@/services/inventory/inventory-stock-event.service"
import { commercialDispatchSchema, commercialSettlementSchema } from "../commercial-agent.schemas"
import { dispatchAgentStock, reviewAgentSettlement, submitAgentSettlement } from "../commercial-agent.service"
import { postCommercialAgentSaleInTx } from "../commercial-agent-posting"
import { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } from "../commercial-agent-deposit"
import { calculateCommercialAgentCommission } from "../commercial-agent-commission"
import { readAgentControl, requestAgentControl, reviewAgentControl } from "../commercial-agent-control"
import { agentTestActor } from "./commercial-agent-actor.fixture"
import type { FinanceContext } from "./commercial-agent-finance.postgres.test"

async function payCommission(f: FinanceContext, statementId: string) {
  const organizationId = f.orgId
  const [maker, checker, expenseAccountId, payableAccountId] = await Promise.all([
    agentTestActor(organizationId, "proposer"), agentTestActor(organizationId, "controller"),
    f.account("632", "Agent commissions", "EXPENSE"), f.account("467", "Commissions payable", "LIABILITY"),
  ])
  const permissions = ["commercial-agents.finance.read", "commercial-agents.finance.commission", "accounting.journal.post"]
  await db.role.updateMany({ where: { organizationId, code: { in: ["PROPOSER", "CONTROLLER"] } }, data: { permissions } })
  await db.session.updateMany({ where: { id: { in: [maker.sessionId, checker.sessionId] } }, data: { assuranceVerifiedAt: new Date() } })
  const read = () => readAgentControl(maker, { statementId })
  const request = async (reference: string) => ({
    statementId, reference, version: (await read()).version, reason: "Reviewed March collections", evidenceReference: "PROOF-" + reference,
  })
  const approve = (controlId: string, actor = checker) => reviewAgentControl(actor, {
    controlId, decision: "APPROVED", reason: "Independently verified the supporting records", evidenceReference: "CHECK-" + controlId,
  })
  const pay = async (reference: string, amount: string) => requestAgentControl(maker, {
    ...await request(reference), operation: "PAY", amount, cashAccountId: f.cashAccountId, paymentReference: "VOUCHER-" + reference,
  })

  await expect(pay("EARLY", "3500")).rejects.toMatchObject({ code: "CONFLICT" })
  const accrual = await requestAgentControl(maker, {
    ...await request("ACCRUE-MARCH"), operation: "ACCRUE", expenseAccountId, payableAccountId,
  })
  await approve(accrual.id)
  expect((await read()).statement).toMatchObject({ accrued: true, stale: false, outstanding: "3500.00", paid: "0.00" })
  await expect(pay("EXCESS", "3500.01")).rejects.toThrow(/exceeds/i)
  const payment = await pay("MARCH", "3500")
  await expect(approve(payment.id, maker)).rejects.toMatchObject({ code: "FORBIDDEN" })
  await approve(payment.id)
  await approve(payment.id)
  expect((await read()).statement).toMatchObject({
    accrued: true, stale: false, paid: "3500.00", outstanding: "0.00", payments: [{ id: payment.id, label: "VOUCHER-MARCH", amount: "3500.00" }],
  })
  return { expenseAccountId, payableAccountId, accrual, payment }
}

// Registered under the guarded disposable PostgreSQL suite. Only the sales point records sales.
export function dispatchToPaymentTests(prepare: () => Promise<FinanceContext>, clock: (date: string) => void) {
  it("traces a manufacturing batch through sales-point inspection, verified collection and monthly commission payment", async () => {
    clock("2025-03-12T08:00:00Z")
    const f = await prepare()
    const organizationId = f.orgId, agentId = f.agent.id, itemId = f.item.id
    const { custodyLocationId, quarantineLocationId } = await db.commercialAgent.findUniqueOrThrow({ where: { id: agentId } })
    const businessDate = "2025-03-12", batchNumber = "BAKE-0312", expiryDate = "2025-03-19"
    const stock = async (locationId: string) => {
      const level = await db.inventoryLevel.findFirstOrThrow({ where: { locationId, itemId } })
      return [level.quantityOnHand.toNumber(), level.quantityAvailable.toNumber(), level.totalValue.toNumber()]
    }
    await db.item.update({ where: { id: itemId }, data: { trackBatches: true, trackExpiry: true } })
    const openingSource = {
      organizationId, itemId, locationId: f.source.id, quantity: 100, unitCost: 20, createdById: f.dispatcher.userId,
      batchNumber, expiryDate: new Date(expiryDate), referenceNumber: "OPEN-0312", occurredAt: new Date(),
    }
    const opening = await postOpeningStock(openingSource)
    expect(opening.totalCost.toNumber()).toBe(2000)
    await expect(postOpeningStock(openingSource)).resolves.toMatchObject({ replayed: true, eventId: opening.eventId })
    await expect(postOpeningStock({ ...openingSource, batchNumber: "WRONG-LOT" })).rejects.toThrow(/idempotency key/i)
    await expect(postOpeningStock({ ...openingSource, idempotencyKey: "SECOND-OPENING" })).rejects.toThrow(/original idempotency key/i)
    expect(await stock(f.source.id)).toEqual([100, 100, 2000])

    clock("2025-03-12T09:00:00Z")
    const issue = commercialDispatchSchema.parse({
      agentId, sourceLocationId: f.source.id, businessDate, reference: "DISPATCH-01", acknowledgement: "SIGNED-1",
      lines: [{ itemId, quantity: "100", batchNumber, expiryDate }],
    })
    const dispatch = await dispatchAgentStock(f.dispatcher, issue)
    expect(await dispatchAgentStock(f.dispatcher, issue)).toEqual(dispatch)
    expect(await stock(f.source.id)).toEqual([0, 0, 0])
    expect(await stock(custodyLocationId)).toEqual([100, 0, 2000])
    const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { organizationId, dispatchId: dispatch.id } })
    expect(line).toMatchObject({ itemId, batchNumber, expiryDate: new Date(expiryDate) })

    clock("2025-03-12T16:00:00Z")
    const report = commercialSettlementSchema.parse({
      agentId, posSessionId: f.session.id, businessDate, reference: "DAILY-01", cashReceiptReference: "HANDOVER-01",
      declaredCash: "37500", countedCash: "37500", inspected: true, exceptionNote: "Three damaged packs", evidenceReference: "QA-0312",
      lines: [{ dispatchLineId: line.id, soldQuantity: "75", saleableQuantity: "22", damagedQuantity: "3", missingQuantity: "0", lineAmount: "37500" }],
    })
    const { id: settlementId } = await submitAgentSettlement(f.cashier, report)
    expect(await submitAgentSettlement(f.cashier, report)).toEqual({ id: settlementId })
    const scope = { organizationId, settlementId }
    const postSale = () => db.$transaction(tx => postCommercialAgentSaleInTx(tx, {
      ...scope, actorId: f.salePoster.userId, taxAmount: "2500", taxEvidenceReference: "TAX-0312", accounts: f.accounts,
    }))
    await expect(postSale()).rejects.toThrow(/approve/i)
    expect(await db.journalEntry.count({ where: { organizationId } })).toBe(0)
    expect(await stock(custodyLocationId)).toEqual([100, 0, 2000])
    const approve = () => reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED", note: "Checked returns and handover" })
    await approve()
    await approve()
    const issued = await db.commercialAgentDispatch.findUniqueOrThrow({ where: { id: dispatch.id } })
    const settled = await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: settlementId } })
    expect(settled).toMatchObject({ submittedById: f.cashier.userId, reviewedById: f.reviewer.userId, status: "APPROVED", returnsInspected: true })
    const events = await db.businessEvent.findMany({ where: { organizationId, eventType: { startsWith: "stock." } },
      select: { id: true, eventType: true, sourceId: true, status: true } })
    expect(events).toHaveLength(3)
    expect(events).toEqual(expect.arrayContaining([
      { id: opening.eventId, sourceId: itemId + ":" + f.source.id, eventType: "stock.opening_balance.posted", status: "APPLIED" },
      { id: issued.stockEventId, sourceId: dispatch.id, eventType: "stock.commercial_agent.dispatch", status: "APPLIED" },
      { id: settled.stockEventId, sourceId: settlementId, eventType: "stock.commercial_agent.settlement", status: "APPLIED" },
    ]))
    const movements = () => db.inventoryTransaction.findMany({ where: { organizationId }, orderBy: { id: "asc" } })
    const physical = await movements()
    for (const row of physical) expect(row).toMatchObject({ itemId, batchNumber, expiryDate: new Date(expiryDate) })
    const trail = physical.map(row => [row.type, row.referenceId, row.locationId, row.quantity.toNumber(), row.totalCost.toNumber()])
    expect(trail).toHaveLength(8)
    expect(trail).toEqual(expect.arrayContaining([
      ["INITIAL_STOCK", expect.any(String), f.source.id, 100, 2000],
      ["TRANSFER_OUT", dispatch.id, f.source.id, -100, 2000], ["TRANSFER_IN", dispatch.id, custodyLocationId, 100, 2000],
      ["SALE", settlementId, custodyLocationId, -75, 1500],
      ["TRANSFER_OUT", settlementId, custodyLocationId, -22, 440], ["TRANSFER_IN", settlementId, f.salesPoint.id, 22, 440],
      ["TRANSFER_OUT", settlementId, custodyLocationId, -3, 60], ["TRANSFER_IN", settlementId, quarantineLocationId, 3, 60],
    ]))
    expect(await stock(custodyLocationId)).toEqual([0, 0, 0])
    expect(await stock(f.salesPoint.id)).toEqual([22, 22, 440])
    expect(await stock(quarantineLocationId)).toEqual([3, 0, 60])

    const sale = await postSale()
    expect((await postSale()).id).toBe(sale.id)
    expect([sale.grossAmount, sale.taxAmount, sale.netAmount, sale.costAmount].map(x => x.toNumber())).toEqual([37500, 2500, 35000, 1500])
    const draft = await db.$transaction(tx => prepareCommercialAgentReceiptInTx(tx, {
      ...scope, actorId: f.receiptPreparer.userId, journalId: f.cashJournal.id, amount: "37500", requestKey: randomUUID(), entryDate: businessDate,
    }))
    const receipt = await db.journalEntry.findFirstOrThrow({ where: { organizationId, entryNumber: draft.entryNumber },
      include: { lines: { where: { accountId: f.accounts.depositClearingAccountId } } } })
    expect(receipt).toMatchObject({ status: "DRAFT", reference: "HANDOVER-01", lines: [{ locationId: f.salesPoint.id }] })
    const evidenceJournalLineId = receipt.lines[0].id
    const verify = (actorId = f.verifier.userId) => db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, {
      ...scope, actorId, evidenceJournalLineId, requestKey: "MATCH-0312", reason: "Verified independently",
    }))
    await expect(verify()).rejects.toThrow(/posted native/i)
    await postJournalEntry(organizationId, receipt.id, f.receiptPoster.userId, {
      actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date(),
    })
    await expect(verify(f.receiptPoster.userId)).rejects.toThrow(/independent/i)
    const allocation = await verify()
    expect(await verify()).toMatchObject({ id: allocation.id, replayed: true })

    clock("2025-04-07T11:00:00Z")
    const statement = await calculateCommercialAgentCommission({
      organizationId, actorId: f.calculator.userId, agentId, month: "2025-03", ratePercent: "10",
    })
    expect(statement).toMatchObject({ eligibleSettlementCount: 1, netSales: "35000.00", commissionAmount: "3500.00" })
    const retained = await db.commercialAgentCommissionStatement.findUniqueOrThrow({ where: { id: statement.id } })
    expect(retained.sourceEvidence).toMatchObject({ lines: [{
      settlementId, salePostingId: sale.id, journalEntryId: sale.journalEntryId,
      allocations: [{ id: allocation.id, evidenceJournalLineId, journalEntryId: allocation.journalEntryId }],
    }] })
    const { expenseAccountId, payableAccountId, accrual, payment } = await payCommission(f, statement.id)

    // Only these five postings belong to the cycle. The initial inventory requires its own ledger review.
    const a = f.accounts
    const expected = new Map([
      [settlementId, { [a.agentReceivableAccountId]: 37500, [a.salesRevenueAccountId]: -35000, [a.outputTaxAccountId]: -2500,
        [a.costOfGoodsSoldAccountId]: 1500, [a.inventoryAssetAccountId]: -1500 }],
      [receipt.id, { [f.cashAccountId]: 37500, [a.depositClearingAccountId]: -37500 }],
      [allocation.id, { [a.depositClearingAccountId]: 37500, [a.agentReceivableAccountId]: -37500 }],
      [accrual.id + ":ACCRUAL", { [expenseAccountId]: 3500, [payableAccountId]: -3500 }],
      [payment.id + ":PAYMENT", { [payableAccountId]: 3500, [f.cashAccountId]: -3500 }],
    ])
    const entries = await db.journalEntry.findMany({ where: { organizationId }, include: { lines: true, postingBatch: true, sourceLinks: true } })
    expect(entries.map(e => e.sourceId).sort()).toEqual([...expected.keys()].sort())
    expect(entries.find(e => e.id === sale.journalEntryId)?.postingBatch?.metadata).toMatchObject({
      stockEventId: settled.stockEventId, inventorySaleMovementIds: physical.filter(m => m.type === "SALE").map(m => m.id),
    })
    for (const entry of entries) {
      const source = { organizationId, sourceType: entry.sourceType, sourceId: entry.sourceId }
      expect(entry).toMatchObject({ currency: "XAF", status: "POSTED", postingBatch: { ...source, status: "POSTED" } })
      expect(entry.sourceLinks).toContainEqual(expect.objectContaining({ ...source, postingBatchId: entry.postingBatchId }))
      const amounts = entry.lines.map(l => [l.accountId, l.debit.minus(l.credit).toNumber()] as const)
      expect(amounts).toHaveLength(Object.keys(expected.get(entry.sourceId!)!).length)
      expect(Object.fromEntries(amounts)).toEqual(expected.get(entry.sourceId!))
      expect(amounts.reduce((sum, [, value]) => sum + value, 0)).toBe(0)
    }
    expect(await db.ledgerPostingBatch.findMany({ where: { organizationId, status: { not: "POSTED" } } })).toMatchObject([
      { id: opening.postingBatchId, sourceType: "OPENING_BALANCE", status: "FAILED", metadata: { blockerCode: "OPENING_STOCK_LEDGER_REVIEW" } },
    ])
    expect(await movements()).toEqual(physical)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)
  })
}
