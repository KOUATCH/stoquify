import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { reverseJournalEntry } from "@/services/accounting/posting.service"
import { reviewAgentSettlement } from "../commercial-agent.service"
import { calculateCommercialAgentCommission } from "../commercial-agent-commission"
import { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } from "../commercial-agent-deposit"
import { postCommercialAgentSaleInTx } from "../commercial-agent-posting"
import { readAgentControl, requestAgentControl, reviewAgentControl } from "../commercial-agent-control"
import type { ControlRequest, ControlReview, ControlTarget } from "../commercial-agent-control.contracts"
import { agentTestActor } from "./commercial-agent-actor.fixture"
import type { FinanceControlDeps } from "./commercial-agent-finance.postgres.test"

type Operation<T> = T extends ControlRequest
  ? Omit<T, "settlementId" | "statementId" | "reference" | "reason" | "evidenceReference" | "version">
  : never

// Assert against posted ledger lines, independently of the corrections read model.
async function balances(organizationId: string, accounts: Record<string, string>) {
  const lines = await db.journalEntryLine.groupBy({
    by: ["accountId"], where: { organizationId, journalEntry: { organizationId, status: "POSTED" } },
    _sum: { debit: true, credit: true },
  })
  const sums = new Map(lines.map(l => [l.accountId, l._sum.debit!.minus(l._sum.credit!).toNumber()]))
  return Object.fromEntries(Object.entries(accounts).map(([key, id]) => [key, sums.get(id) ?? 0]))
}

async function journals(organizationId: string, controlId: string) {
  const entries = await db.journalEntry.findMany({
    where: { organizationId, sourceType: "COMMERCIAL_AGENT_CONTROL", sourceId: { startsWith: controlId + ":" } },
    include: { lines: true, postingBatch: true, sourceLinks: true },
  })
  for (const entry of entries) {
    expect(entry).toMatchObject({ currency: "XAF", status: "POSTED", postingBatch: {
      id: entry.postingBatchId, organizationId, sourceType: entry.sourceType, sourceId: entry.sourceId, status: "POSTED",
    } })
    expect(entry.sourceLinks).toEqual(expect.arrayContaining([expect.objectContaining({
      organizationId, sourceType: entry.sourceType, sourceId: entry.sourceId, postingBatchId: entry.postingBatchId,
    })]))
    expect(entry.lines.length).toBeGreaterThanOrEqual(2)
    let net = new Prisma.Decimal(0)
    for (const line of entry.lines) {
      expect(line.organizationId).toBe(organizationId)
      expect(line.baseDebit?.eq(line.debit) && line.baseCredit?.eq(line.credit)).toBe(true)
      net = net.plus(line.debit).minus(line.credit)
    }
    expect(net.toFixed(2)).toBe("0.00")
  }
  return entries
}

// Registered under the disposable PostgreSQL guard in commercial-agent-finance.postgres.test.ts.
export function financeControlTests({ fixture, fixtureClock, postNativeCash }: FinanceControlDeps) {
  async function scenario() {
    fixtureClock("2025-03-12T11:00:00Z")
    const f = await fixture()
    const organizationId = f.orgId
    const saleTarget = { settlementId: f.settlement.id }
    await reviewAgentSettlement(f.reviewer, { ...saleTarget, decision: "APPROVED" })
    const sale = await db.$transaction(tx => postCommercialAgentSaleInTx(tx, { organizationId, ...saleTarget,
      actorId: f.salePoster.userId, taxAmount: "2500", taxEvidenceReference: "ORIGINAL-TAX", accounts: f.accounts }))
    const permissions = ["commercial-agents.finance.read", "commercial-agents.finance.post", "commercial-agents.finance.reconcile",
      "commercial-agents.finance.commission", "accounting.journal.post", "accounting.journal.reverse"]
    const [maker, checker] = await Promise.all([agentTestActor(organizationId, "proposer"), agentTestActor(organizationId, "controller")])
    await db.role.updateMany({ where: { organizationId, code: { in: ["PROPOSER", "CONTROLLER"] } }, data: { permissions } })
    const refresh = () => db.session.updateMany({ where: { id: { in: [maker.sessionId, checker.sessionId] } },
      data: { assuranceVerifiedAt: new Date() } })
    await refresh()
    const account = async (code: string, nameEn: string, type: "LIABILITY" | "EXPENSE") => (await db.chartOfAccount.create({
      data: { organizationId, code, nameEn, currency: "XAF", type, normalBalance: type === "LIABILITY" ? "CREDIT" : "DEBIT", allowManualPost: true },
    })).id
    const expenseAccountId = await account("632", "Agent commissions", "EXPENSE")
    const payableAccountId = await account("467", "Commissions payable", "LIABILITY")
    const accrual = { operation: "ACCRUE" as const, expenseAccountId, payableAccountId }
    const ledger = () => balances(organizationId, {
      receivable: f.accounts.agentReceivableAccountId, clearing: f.accounts.depositClearingAccountId,
      revenue: f.accounts.salesRevenueAccountId, tax: f.accounts.outputTaxAccountId, inventory: f.accounts.inventoryAssetAccountId,
      cost: f.accounts.costOfGoodsSoldAccountId, cash: f.cashAccountId, expense: expenseAccountId, payable: payableAccountId,
    })
    const physical = async () => ({
      movements: await db.inventoryTransaction.findMany({ where: { organizationId }, orderBy: { id: "asc" },
        select: { id: true, itemId: true, locationId: true, quantity: true, totalCost: true, batchNumber: true, serialNumbers: true } }),
      available: (await db.inventoryLevel.findFirstOrThrow({ where: { locationId: f.salesPoint.id } })).quantityAvailable.toNumber(),
      drawer: await db.cashDrawerTransaction.count({ where: { sessionId: f.session.id } }),
      retained: await db.commercialAgentSettlement.findUniqueOrThrow({ where: { id: f.settlement.id },
        select: { status: true, stockEventId: true, countedCash: true, salesTotal: true, payloadHash: true } }),
    })
    const original = await physical()
    expect(original).toMatchObject({ available: 25, drawer: 1, retained: { status: "APPROVED", stockEventId: expect.any(String) } })
    const read = (target: ControlTarget) => readAgentControl(maker, target)
    const build = async (target: ControlTarget, reference: string, fields: Operation<ControlRequest>): Promise<ControlRequest> => ({
      ...target, version: (await read(target)).version, reference, reason: "Reviewed against source records", evidenceReference: "PROOF-" + reference,
      ...fields,
    })
    const request = async (target: ControlTarget, reference: string, fields: Operation<ControlRequest>) =>
      requestAgentControl(maker, await build(target, reference, fields))
    const review = (controlId: string, decision: ControlReview["decision"] = "APPROVED", actor = checker) =>
      reviewAgentControl(actor, { controlId, decision, reason: "Independently compared to the retained evidence", evidenceReference: "CHECK-" + controlId })
    const apply = async (target: ControlTarget, reference: string, fields: Operation<ControlRequest>) => {
      const { id } = await request(target, reference, fields)
      await review(id)
      return id
    }
    const verify = (lineId: string, requestKey: string) => db.$transaction(tx => reconcileCommercialAgentDepositInTx(tx, {
      organizationId, ...saleTarget, actorId: f.verifier.userId, evidenceJournalLineId: lineId, requestKey, reason: "Verified payment in full",
    }))
    const calculate = (month: string) => calculateCommercialAgentCommission({
      organizationId, actorId: f.calculator.userId, agentId: f.agent.id, month, ratePercent: "10",
    })
    const earned = async () => {
      const receipt = await postNativeCash(f, "37500", "2025-03-12")
      const allocation = await verify(receipt.lineId, "ORIGINAL-DEP")
      fixtureClock("2025-04-07T11:00:00Z")
      await refresh()
      const statement = await calculate("2025-03")
      expect(statement).toMatchObject({ netSales: "35000.00", commissionAmount: "3500.00" })
      return { receipt, allocation, statementTarget: { statementId: statement.id } }
    }
    return { f, organizationId, sale, saleTarget, maker, checker, permissions, refresh, physical, original, ledger, build, read,
      request, review, apply, accrual, verify, calculate, earned }
  }

  it("corrects and reverses a posted sale exactly once, retaining the original sale and physical cost", async () => {
    const s = await scenario()
    const { organizationId, saleTarget, maker, checker, sale } = s
    const proposal = await s.build(saleTarget, "CORRECT-01", { operation: "CORRECT_SALE", gross: "36000", tax: "2000",
      outputTaxAccountId: s.f.accounts.outputTaxAccountId, taxEvidenceReference: "NEW-TAX-01" })
    await expect(requestAgentControl({ ...maker, orgId: "other" }, proposal)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(requestAgentControl({ ...maker, sessionToken: "revoked" }, proposal)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.session.update({ where: { id: maker.sessionId }, data: { assuranceVerifiedAt: new Date(Date.now() - 301000) } })
    await expect(requestAgentControl(maker, proposal)).rejects.toThrow(/identity/i)
    await s.refresh()
    const [one, two] = await Promise.all([requestAgentControl(maker, proposal), requestAgentControl(maker, proposal)])
    expect(two.id).toBe(one.id)
    await expect(requestAgentControl(maker, { ...proposal, reason: "Changed evidence" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(s.review(one.id, "APPROVED", maker)).rejects.toMatchObject({ code: "FORBIDDEN" })
    await db.session.update({ where: { id: checker.sessionId }, data: { assuranceVerifiedAt: null } })
    await expect(s.review(one.id)).rejects.toThrow(/identity/i)
    await s.refresh()
    const where = { organizationId_code: { organizationId, code: "CONTROLLER" } }
    await db.role.update({ where, data: { permissions: s.permissions.filter(p => p !== "accounting.journal.reverse") } })
    await expect(s.review(one.id)).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await journals(organizationId, one.id)).toHaveLength(0)
    await db.role.update({ where, data: { permissions: s.permissions } })
    const [approved, replay] = await Promise.all([s.review(one.id), s.review(one.id)])
    expect(approved.id).toBe(replay.id)
    await expect(s.review(one.id, "REJECTED")).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" })
    await expect(requestAgentControl(maker, { ...proposal, reference: "STALE-02" })).rejects.toMatchObject({ code: "CONFLICT" })
    const corrections = await journals(organizationId, one.id)
    expect(corrections).toHaveLength(2)
    expect(corrections.map(j => j.reversalOfEntryId)).toContain(sale.journalEntryId)
    expect(await s.ledger()).toMatchObject({ receivable: 36000, revenue: -34000, tax: -2000, cost: 1500, inventory: -1500 })
    expect((await s.read(saleTarget)).sale).toMatchObject({ gross: "36000.00", originalGross: "37500.00", tax: "2000.00" })
    await expect(db.commercialAgentFinanceControl.update({ where: { id: one.id }, data: { reason: "Rewrite original reason" } })).rejects.toThrow()
    const reversal = await s.apply(saleTarget, "CANCEL-01", { operation: "REVERSE_SALE" })
    expect((await journals(organizationId, reversal)).map(j => j.reversalOfEntryId))
      .toContain(corrections.find(j => !j.reversalOfEntryId)!.id)
    expect(await s.ledger()).toMatchObject({ receivable: 0, revenue: 0, tax: 0, cost: 1500, inventory: -1500 })
    const cancelled = await s.read(saleTarget)
    expect(cancelled.sale).toMatchObject({ gross: "0.00", tax: "0.00" })
    expect(cancelled.allowed).not.toContain("REVERSE_SALE")
    const retained = await db.commercialAgentSalePosting.findUniqueOrThrow({ where: { id: sale.id } })
    expect(retained.grossAmount.toNumber()).toBe(37500)
    expect(retained.payloadHash).toBe(sale.payloadHash)
    expect(await s.physical()).toEqual(s.original)
  })

  it("uses the corrected sale for receipt limits, verification and fully collected commission without changing the handover", async () => {
    const s = await scenario()
    const { f, organizationId, saleTarget } = s
    await s.apply(saleTarget, "CORRECT-PRICE", { operation: "CORRECT_SALE", gross: "36000", tax: "2000",
      outputTaxAccountId: f.accounts.outputTaxAccountId, taxEvidenceReference: "AMENDED-TAX" })
    await expect(db.$transaction(tx => prepareCommercialAgentReceiptInTx(tx, {
      organizationId, ...saleTarget, journalId: f.cashJournal.id, actorId: f.receiptPreparer.userId, amount: "36000.01",
      entryDate: "2025-03-12", requestKey: randomUUID(),
    }))).rejects.toThrow(/outstanding/i)
    const receipt = await postNativeCash(f, "36000", "2025-03-12")
    await s.verify(receipt.lineId, "REVISED-01")
    expect(await s.ledger()).toMatchObject({ cash: 36000, receivable: 0, revenue: -34000, tax: -2000, cost: 1500, inventory: -1500 })
    expect((await s.read(saleTarget)).sale).toMatchObject({ gross: "36000.00", verified: "36000.00" })
    await expect(s.request(saleTarget, "CANCEL-COLLECTED", { operation: "REVERSE_SALE" })).rejects.toThrow()
    fixtureClock("2025-04-07T11:00:00Z")
    expect(await s.calculate("2025-03")).toMatchObject({
      eligibleSettlementCount: 1, netSales: "34000.00", commissionAmount: "3400.00",
    })
    expect(await s.physical()).toEqual(s.original)
  })

  it("keeps a denied posting pending outside the open fiscal year and retains its independent rejection", async () => {
    const s = await scenario()
    const { id } = await s.request(s.saleTarget, "CANCEL-CLOSED", { operation: "REVERSE_SALE" })
    const before = await s.ledger()
    fixtureClock("2026-01-10T11:00:00Z")
    await s.refresh()
    await expect(s.review(id)).rejects.toThrow(/period/i)
    expect(await journals(s.organizationId, id)).toHaveLength(0)
    expect(await s.ledger()).toEqual(before)
    expect((await s.read(s.saleTarget)).history).toMatchObject([{ id, status: "PENDING" }])
    await s.review(id, "REJECTED")
    expect((await s.read(s.saleTarget)).history).toMatchObject([{ id, status: "REJECTED", reviewEvidence: "CHECK-" + id }])
    expect(await s.physical()).toEqual(s.original)
  })

  it("reverses the allocation and native receipt together and re-earns only after revising the previous month", async () => {
    const s = await scenario()
    const { organizationId, saleTarget } = s
    const { receipt, allocation, statementTarget } = await s.earned()
    const initial = await s.ledger()
    await expect(db.commercialAgentSalePosting.update({ where: { id: s.sale.id }, data: { taxEvidenceReference: "REWRITTEN" } })).rejects.toThrow(/immutable/)
    await expect(db.commercialAgentDepositAllocation.update({ where: { id: allocation.id }, data: { reason: "REWRITTEN" } })).rejects.toThrow(/immutable/)
    await expect(db.commercialAgentCommissionStatement.delete({ where: { id: statementTarget.statementId } })).rejects.toThrow(/immutable/)
    expect(initial).toMatchObject({ cash: 37500, clearing: 0, receivable: 0 })
    const undo = { operation: "REVERSE_DEPOSIT" as const, allocationId: allocation.id }
    const { id: deposit } = await s.request(saleTarget, "UNDO-RECEIPT", undo)
    // The cash account is used only on the receipt leg. A denied second leg must not retain the first.
    await db.chartOfAccount.update({ where: { id: s.f.cashAccountId }, data: { isActive: false } })
    await expect(s.review(deposit)).rejects.toThrow(/inactive/i)
    expect(await journals(organizationId, deposit)).toHaveLength(0)
    expect(await s.ledger()).toEqual(initial)
    await db.chartOfAccount.update({ where: { id: s.f.cashAccountId }, data: { isActive: true } })
    await s.review(deposit)
    const entries = await journals(organizationId, deposit)
    expect(entries.map(j => j.reversalOfEntryId).sort()).toEqual([receipt.entryId, allocation.journalEntryId].sort())
    expect(await s.ledger()).toMatchObject({ ...initial, cash: 0, receivable: 37500 })
    expect((await s.read(saleTarget)).sale).toMatchObject({ verified: "0.00", allocations: [] })
    await expect(s.request(saleTarget, "DUPLICATE-UNDO", undo)).rejects.toThrow()
    await expect(s.verify(receipt.lineId, "REUSE-OLD")).rejects.toThrow()
    expect((await s.read(statementTarget)).statement?.stale).toBe(true)
    await expect(s.request(statementTarget, "STALE-ACCRUAL", s.accrual)).rejects.toThrow()
    await s.apply(statementTarget, "RESET-MARCH", { operation: "REVISE", ratePercent: "10" })
    expect((await s.read(statementTarget)).statement).toMatchObject({ stale: false, netSales: "0.00", commissionAmount: "0.00" })
    const retained = await db.commercialAgentCommissionStatement.findUniqueOrThrow({ where: { id: statementTarget.statementId } })
    expect(retained.commissionAmount.toNumber()).toBe(3500)
    expect(retained.sourceEvidence).toMatchObject({ lines: [{ allocations: [{ id: allocation.id }] }] })
    const replacement = await postNativeCash(s.f, "37500", "2025-04-07")
    await s.verify(replacement.lineId, "NEW-RECEIPT")
    expect(await s.ledger()).toEqual(initial)
    fixtureClock("2025-05-07T11:00:00Z")
    const april = await s.calculate("2025-04")
    expect(april).toMatchObject({ eligibleSettlementCount: 1, netSales: "35000.00", commissionAmount: "3500.00" })
    expect((await s.calculate("2025-04")).id).toBe(april.id)
    expect(await s.physical()).toEqual(s.original)
  })

  it("blocks an in-flight accrual during source review, then revises tax without collecting twice", async () => {
    const s = await scenario()
    const { statementTarget } = await s.earned()
    const pending = await s.request(statementTarget, "FIRST-ACCRUAL", s.accrual)
    const proposal = await s.request(s.saleTarget, "CORRECT-TAX", { operation: "CORRECT_SALE", gross: "37500",
      tax: "1500", outputTaxAccountId: s.f.accounts.outputTaxAccountId, taxEvidenceReference: "TAX-REVIEW-2" })
    await expect(s.review(pending.id)).rejects.toThrow()
    expect(await journals(s.organizationId, pending.id)).toHaveLength(0)
    await s.review(proposal.id)
    await expect(s.review(pending.id)).rejects.toThrow()
    await s.review(pending.id, "REJECTED")
    expect((await s.read(statementTarget)).statement?.stale).toBe(true)
    await s.apply(statementTarget, "REVISED-AFTER-TAX", { operation: "REVISE", ratePercent: "10" })
    await s.apply(statementTarget, "ACCRUE-CORRECTED", s.accrual)
    expect((await s.read(statementTarget)).statement).toMatchObject({ stale: false, accrued: true, commissionAmount: "3600.00" })
    expect(await s.ledger()).toMatchObject({ cash: 37500, receivable: 0, revenue: -36000, tax: -1500, expense: 3600, payable: -3600 })
    expect(await s.physical()).toEqual(s.original)
  })

  it("accrues a revised statement, caps payments, and unwinds linked payments before the liability", async () => {
    const s = await scenario()
    const { organizationId, saleTarget, maker } = s
    const { statementTarget, allocation } = await s.earned()
    const statement = async () => (await s.read(statementTarget)).statement!
    const pay = (amount: string, paymentReference: string) =>
      ({ operation: "PAY" as const, cashAccountId: s.f.cashAccountId, amount, paymentReference })
    const first = pay("1000", "TRANSFER-1")
    await expect(s.request(statementTarget, "TOO-EARLY", first)).rejects.toThrow()
    const revision = await s.apply(statementTarget, "RATE-CORRECTION", { operation: "REVISE", ratePercent: "8" })
    expect(await journals(organizationId, revision)).toHaveLength(0)
    expect(await statement()).toMatchObject({ stale: false, accrued: false, commissionAmount: "2800.00" })
    await expect(s.request(statementTarget, "WRONG-ACCOUNT", { ...s.accrual, expenseAccountId: s.f.cashAccountId })).rejects.toThrow()
    const accrualId = await s.apply(statementTarget, "ACCRUE-MARCH", s.accrual)
    const accrualEntries = await journals(organizationId, accrualId)
    expect(accrualEntries).toHaveLength(1)
    expect(await s.ledger()).toMatchObject({ expense: 2800, payable: -2800, cash: 37500 })
    expect(await statement()).toMatchObject({ accrued: true, paid: "0.00", outstanding: "2800.00" })
    await expect(s.request(statementTarget, "DOUBLE-ACCRUAL", s.accrual)).rejects.toThrow()
    await expect(s.request(saleTarget, "REVERSE-EARNED", { operation: "REVERSE_DEPOSIT", allocationId: allocation.id })).rejects.toThrow()

    const part = await s.request(statementTarget, "PAY-1", first)
    await expect(s.review(part.id, "APPROVED", maker)).rejects.toThrow()
    await Promise.all([s.review(part.id), s.review(part.id)])
    const partEntries = await journals(organizationId, part.id)
    expect(partEntries).toHaveLength(1)
    expect(await statement()).toMatchObject({ paid: "1000.00", outstanding: "1800.00" })
    expect(await s.ledger()).toMatchObject({ expense: 2800, payable: -1800, cash: 36500 })
    await expect(reverseJournalEntry(organizationId, partEntries[0].id, s.checker.userId, "Bypass the payment decision", new Date(), {
      actorPermissions: ["accounting.journal.reverse"], lastAuthAt: new Date(),
    })).rejects.toThrow()
    await expect(s.request(statementTarget, "DUPLICATE-PROOF", first)).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(s.request(statementTarget, "EXCESS", pay("1800.01", "TRANSFER-2"))).rejects.toThrow(/exceeds/i)
    await expect(s.request(statementTarget, "UNDO-WITH-PAYMENT", { operation: "REVERSE_ACCRUAL" })).rejects.toThrow()
    const final = await s.apply(statementTarget, "PAY-2", pay("1800", "TRANSFER-2"))
    const finalEntries = await journals(organizationId, final)
    expect(finalEntries).toHaveLength(1)
    expect(await statement()).toMatchObject({ paid: "2800.00", outstanding: "0.00" })
    expect(await s.ledger()).toMatchObject({ expense: 2800, payable: 0, cash: 34700 })
    await expect(s.request(statementTarget, "AFTER-PAID", pay("1", "TRANSFER-3"))).rejects.toThrow()

    const undo = { operation: "REVERSE_PAYMENT" as const, paymentId: final }
    const reverseFinal = await s.apply(statementTarget, "RECALL-2", undo)
    expect((await journals(organizationId, reverseFinal)).map(j => j.reversalOfEntryId)).toEqual([finalEntries[0].id])
    expect(await statement()).toMatchObject({ paid: "1000.00", outstanding: "1800.00" })
    await expect(s.request(statementTarget, "DUPLICATE-RECALL", undo)).rejects.toThrow()
    const reverseFirst = await s.apply(statementTarget, "RECALL-1", { operation: "REVERSE_PAYMENT", paymentId: part.id })
    expect((await journals(organizationId, reverseFirst)).map(j => j.reversalOfEntryId)).toEqual([partEntries[0].id])
    expect(await s.ledger()).toMatchObject({ expense: 2800, payable: -2800, cash: 37500 })
    const reverseAccrual = await s.apply(statementTarget, "REVERSE-ACCRUAL", { operation: "REVERSE_ACCRUAL" })
    expect((await journals(organizationId, reverseAccrual)).map(j => j.reversalOfEntryId)).toEqual([accrualEntries[0].id])
    expect(await statement()).toMatchObject({ accrued: false, paid: "0.00", commissionAmount: "2800.00" })
    expect(await s.ledger()).toMatchObject({ expense: 0, payable: 0, cash: 37500 })
    expect(await s.physical()).toEqual(s.original)
  })
}
