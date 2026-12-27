import { db } from "@/prisma/db"
import { createManualJournalEntry } from "@/services/accounting/journals.service"
import { postJournalEntry, reverseJournalEntry } from "@/services/accounting/posting.service"
import { reverseStockAdjustment } from "@/services/inventory/inventory-adjustment-reversal.service"
import { dispatchAgentStock, reviewAgentSettlement, submitAgentSettlement } from "../commercial-agent.service"
import { listAgentShortages, requestAgentShortage, reviewAgentShortage } from "../commercial-agent-shortage"
import { findMissingRepaymentReceipts } from "../commercial-agent-shortage-finance"
import { agentTestActor } from "./commercial-agent-actor.fixture"
import { createController, decideReversal, proposeReversal, queue, reversalGrants } from "./agent-reversal.cases"
import type { ChangeDeps } from "./commercial-agent-operations.postgres.test"

// Registered only by the guarded local PostgreSQL suite. Use genuine native
// journal drafts, posting and reversal commands for repayment evidence.
export function chargeTests({ fixture, setupDisposal, dispatchInput, returnOnlyInput, stock }: ChangeDeps) {
  it("charges acknowledged lost stock once at cost, then verifies partial and final receipts without new sales or duplicate journals", async () => {
    const f = await fixture()
    const organizationId = f.orgId
    const scope = { organizationId }
    const { id: dispatchId } = await dispatchAgentStock(f.dispatcher, dispatchInput(f, "3"))
    const line = await db.commercialAgentDispatchLine.findFirstOrThrow({ where: { ...scope, dispatchId } })
    const handover = returnOnlyInput(f, line.id, "DAILY-LOSS", "0")
    handover.lines[0].missingQuantity = "3"
    handover.exceptionNote = "Missing sealed package at handover"
    const { id: settlementId } = await submitAgentSettlement(f.cashier, handover)
    await reviewAgentSettlement(f.reviewer, { settlementId, decision: "APPROVED", note: "Recorded variance" })

    await setupDisposal(f)
    const permission = "commercial-agents.finance.reconcile"
    const grants = ["AGENT_TRANSACTIONS_RECONCILE", "inventory.transfer.approve", "accounting.journal.post", permission]
    await db.role.update({ where: { organizationId_code: { organizationId, code: "CASHIER" } },
      data: { permissions: { push: "accounting.journal.read" } } })
    await db.role.update({ where: { organizationId_code: { organizationId, code: "REVIEWER" } },
      data: { permissions: { push: permission } } })
    await db.session.update({ where: { id: f.reviewer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    await db.organizationAccountingSettings.create({ data: { ...scope, accountingEnabled: true, setupStatus: "READY",
      baseCurrency: "XAF", roundingScale: 2, roundingMode: "HALF_UP" } })
    const account = (code: string, mappingKey: string) => db.chartOfAccount.create({ data: {
      ...scope, code, nameEn: mappingKey, type: "ASSET", normalBalance: "DEBIT", currency: "XAF", mappingKey,
    } })
    const ar = await account("411", "ACCOUNTS_RECEIVABLE")
    const bank = await account("521", "BANK")
    const bankJournal = await db.journal.create({ data: { ...scope, code: "BANK", nameEn: "Proof bank", type: "BANK", isDefault: true } })
    const preparer = await agentTestActor(organizationId, "repayment-preparer")
    const poster = await agentTestActor(organizationId, "repayment-poster")
    const read = async () => {
      const page = await listAgentShortages({ ...scope, userId: f.reviewer.userId, siteIds: null, review: true,
        readSettlements: true, readAllSettlements: true }, grants, { page: 0, scope: "ALL" })
      return page.rows.find(row => row.id === settlementId)!
    }
    const approve = (shortageId: string) => reviewAgentShortage(f.reviewer, {
      shortageId, decision: "APPROVED", reason: "Verified counterparty and amount", evidenceReference: "CHECKED-22",
    })
    const chargeInput = { settlementId, operation: "CHARGE", dispatchLineId: line.id, reference: "CHARGE-03",
      reason: "Accepted responsibility for the loss", evidenceReference: "SIGNED-LOSS-03",
      receivableAccountId: ar.id, quantity: "3", amount: "60", acknowledged: true, version: (await read()).version }
    await expect(requestAgentShortage(f.cashier, { ...chargeInput, acknowledged: false })).rejects.toThrow()
    const mismatch = await requestAgentShortage(f.cashier, { ...chargeInput, amount: "61", reference: "WRONG-COST" })
    await expect(approve(mismatch.id)).rejects.toThrow(/carrying value/)
    await reviewAgentShortage(f.reviewer, { shortageId: mismatch.id, decision: "REJECTED",
      reason: "Disagreement with signed amount", evidenceReference: "REJECTED-COST" })
    const { id: chargeId } = await requestAgentShortage(f.cashier, { ...chargeInput, version: (await read()).version })
    await db.chartOfAccount.update({ where: { id: ar.id }, data: { isActive: false } })
    await expect(approve(chargeId)).rejects.toThrow()
    expect(await stock(f, f.agent.custodyLocationId)).toMatchObject({ onHand: 3, available: 0, value: "60.00" })
    expect(await db.stockAdjustment.count({ where: scope })).toBe(0)
    await db.chartOfAccount.update({ where: { id: ar.id }, data: { isActive: true } })
    const [first, second] = await Promise.all([approve(chargeId), approve(chargeId)])
    expect(first).toEqual(second)
    expect(await stock(f, f.agent.custodyLocationId)).toMatchObject({ onHand: 0, available: 0, value: "0.00" })
    const charge = await db.commercialAgentShortage.findUniqueOrThrow({ where: { id: chargeId } })
    const journal = await db.journalEntry.findUniqueOrThrow({ where: { id: charge.journalEntryId! },
      include: { lines: { include: { account: true } } } })
    expect(journal).toMatchObject({ status: "POSTED", sourceType: "STOCK_ADJUSTMENT", sourceId: charge.adjustmentId })
    expect(Object.fromEntries(journal.lines.map(l => [l.account.mappingKey, [l.debit.toNumber(), l.credit.toNumber()]])))
      .toEqual({ ACCOUNTS_RECEIVABLE: [60, 0], INVENTORY: [0, 60] })
    expect(await db.stockAdjustment.count({ where: scope })).toBe(1)
    await expect(reverseStockAdjustment({ organizationId, originalAdjustmentId: charge.adjustmentId!,
      requestedById: f.cashier.userId, approvedById: f.reviewer.userId, reason: "Attempt standalone charge reversal",
      effectiveAt: new Date(), idempotencyKey: "reverse-charge-" + charge.id })).rejects.toThrow(/commercial agent decision/)

    const postReceipt = async (amount: string, reference = charge.reference, locationId?: string) => {
      const draft = await createManualJournalEntry(organizationId, {
        journalId: bankJournal.id, entryDate: new Date(f.businessDate), reference,
        lines: [{ accountId: bank.id, debit: amount, currency: "XAF", locationId },
          { accountId: ar.id, credit: amount, currency: "XAF", locationId }],
      }, preparer.userId)
      const entry = await postJournalEntry(organizationId, draft.id, poster.userId, {
        actorPermissions: ["accounting.journal.post"], lastAuthAt: new Date(),
      })
      if (!entry) throw new Error("Missing bank receipt")
      return db.journalEntryLine.findFirstOrThrow({ where: { ...scope, journalEntryId: entry.id, accountId: ar.id } })
    }
    const request = async (reference: string, receiptLineId: string, amount: string) =>
      requestAgentShortage(f.cashier, { operation: "REPAY", chargeId, settlementId, receiptLineId, amount, reference,
        version: (await read()).version, evidenceReference: "BANK-0123", reason: "Verified bank transfer advice" })
    const balance = async () => Number((await read()).decisions.find(row => row.id === chargeId)!.outstanding)
    const candidates = () => db.$transaction(tx => findMissingRepaymentReceipts(tx, { ...scope, chargeId }))
    // Wrong reference or sales point must not appear in the payment selector.
    await postReceipt("20", "UNRELATED")
    await postReceipt("20", charge.reference, f.source.id)
    expect(await candidates()).toHaveLength(0)
    const part = await postReceipt("20")
    expect(await candidates()).toMatchObject([{ id: part.id, amount: "20.00" }])
    const repayment = await request("REPAY-1", part.id, "20")
    await db.role.update({ where: { organizationId_code: { organizationId, code: "REPAYMENT-PREPARER" } },
      data: { permissions: ["COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_RECONCILE", permission] } })
    await db.session.update({ where: { id: preparer.sessionId }, data: { assuranceVerifiedAt: new Date() } })
    await expect(reviewAgentShortage(preparer, { shortageId: repayment.id, decision: "APPROVED",
      reason: "Attempted to verify my own receipt", evidenceReference: "SELF-VERIFICATION" })).rejects.toThrow(/receipt preparer/)
    expect(await balance()).toBe(60)
    await approve(repayment.id)
    await approve(repayment.id)
    expect(await balance()).toBe(40)
    expect(await candidates()).toHaveLength(0)
    await expect(request("DOUBLE-USE", part.id, "20")).rejects.toThrow()
    await expect(reverseJournalEntry(organizationId, part.journalEntryId, f.reviewer.userId, "Attempt independent reversal", new Date(), {
      actorPermissions: ["accounting.journal.reverse"], lastAuthAt: new Date(),
    })).rejects.toThrow(/shortage repayment/)
    const final = await postReceipt("40", charge.reference, f.salesPoint.id)
    await expect(request("OVERPAY", final.id, "41")).rejects.toThrow()
    const last = await request("REPAY-2", final.id, "40")
    await approve(last.id)
    expect(await balance()).toBe(0)
    expect(await db.journalEntry.count({ where: scope })).toBe(5)
    expect(await db.commercialAgentSalePosting.count({ where: scope })).toBe(0)
    expect(await db.commercialAgentDepositAllocation.count({ where: scope })).toBe(0)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)

    const controller = await createController(organizationId)
    expect((await queue(controller, undefined, ["AGENT_TRANSACTIONS_RECONCILE"])).rows).toHaveLength(0)
    await expect(proposeReversal(f.reviewer, chargeId, "UNDO-DEBT")).rejects.toThrow(/repayment/i)
    const undoFinal = await proposeReversal(f.reviewer, last.id, "UNDO-FINAL")
    await db.role.update({ where: { organizationId_code: { organizationId, code: "REPAYMENT-PREPARER" } },
      data: { permissions: reversalGrants } })
    await expect(decideReversal(preparer, undoFinal.id)).rejects.toThrow()
    expect(await balance()).toBe(0)
    const [a, b] = await Promise.all([decideReversal(controller, undoFinal.id), decideReversal(controller, undoFinal.id)])
    expect(a).toEqual(b)
    expect(await balance()).toBe(40)
    expect(await candidates()).toHaveLength(0)
    await expect(request("REUSED-CREDIT", final.id, "40")).rejects.toThrow()
    await expect(proposeReversal(f.reviewer, chargeId, "UNDO-DEBT")).rejects.toThrow(/repayment/i)
    const replacement = await postReceipt("40")
    const applied = await request("REPAID-AGAIN", replacement.id, "40")
    await approve(applied.id)
    expect(await balance()).toBe(0)
    for (const row of [applied, repayment]) {
      const undo = await proposeReversal(f.reviewer, row.id, "UNDO-" + row.id)
      await decideReversal(controller, undo.id)
    }
    expect(await balance()).toBe(60)
    const undoDebt = await proposeReversal(f.reviewer, chargeId, "UNDO-DEBT")
    await expect(request("DURING-REVERSAL", part.id, "20")).rejects.toThrow()
    await decideReversal(controller, undoDebt.id)
    const reopened = await read()
    expect(reopened.openLines).toMatchObject([{ remaining: "3" }])
    expect(reopened.decisions.find(d => d.id === chargeId)).toMatchObject({ reversalReference: "UNDO-DEBT", outstanding: null })
    expect(reopened.allowed).not.toContain("REPAY")
    expect(await candidates()).toHaveLength(0)
    expect(await stock(f, f.agent.custodyLocationId)).toMatchObject({ onHand: 3, available: 0, value: "60.00" })
    for (const originalId of [part.journalEntryId, final.journalEntryId, replacement.journalEntryId, journal.id]) {
      const rows = await db.journalEntry.findMany({ where: { ...scope, OR: [{ id: originalId }, { reversalOfEntryId: originalId }] },
        include: { lines: true } })
      expect(rows).toHaveLength(2)
      expect(rows.every(e => e.status === "POSTED")).toBe(true)
      const net = new Map<string, number>()
      for (const l of rows.flatMap(e => e.lines)) net.set(l.accountId, (net.get(l.accountId) ?? 0) + l.debit.minus(l.credit).toNumber())
      expect([...net.values()]).toEqual([0, 0])
    }
    expect(await db.commercialAgentReversal.count({ where: { ...scope, status: "APPROVED", stockEventId: null } })).toBe(3)
    expect(await db.commercialAgentSalePosting.count({ where: scope })).toBe(0)
    expect(await db.commercialAgentDepositAllocation.count({ where: scope })).toBe(0)
    expect(await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } })).toBe(1)

    // Reopened custody can be adjudicated again, with an independent correction of that write-off.
    const loss = await requestAgentShortage(f.cashier, { settlementId, dispatchLineId: line.id, operation: "WRITE_OFF",
      version: reopened.version, quantity: "3", reference: "REVISED-LOSS", reason: "Company accepts the loss", evidenceReference: "REVISED-03" })
    await approve(loss.id)
    expect((await read()).openLines).toHaveLength(0)
    await decideReversal(controller, (await proposeReversal(f.reviewer, loss.id, "UNDO-LOSS")).id)
    expect((await read()).openLines).toMatchObject([{ remaining: "3" }])
    expect(await stock(f, f.agent.custodyLocationId)).toEqual({ onHand: 3, available: 0, value: "60.00" })
  }, 120000)
}
