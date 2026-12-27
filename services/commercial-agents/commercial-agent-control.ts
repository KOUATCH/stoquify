import "server-only"
import { Prisma, type CommercialAgentFinanceControl as Control } from "@prisma/client"
import type { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { lockJournalPostingCatalogInTx } from "@/services/accounting/journal-posting-order.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { CommercialAgentActor as Actor } from "./commercial-agent-access"
import { fieldsOf } from "./commercial-agent-balances"
import { previewAgentCommission } from "./commercial-agent-commission"
import type { FinanceOperation } from "./commercial-agent-control.contracts"
import { assertFinanceTarget, controlRequest, controlReview, controlTarget, denied, financeAuthority, mayRequest, mayReview } from "./commercial-agent-control-policy"
import { controlState, independent, lockAgent, money, presentControl, stale, type State } from "./commercial-agent-control-state"
import { postAgentControlJournal } from "./commercial-agent-control-journal"
import { assertSaleAccounts, type CommercialAgentSaleAccounts } from "./commercial-agent-posting"

type Tx = Prisma.TransactionClient
type Request = z.infer<typeof controlRequest>
const D = Prisma.Decimal
const writeOptions = { timeout: 45000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
const unique = (error: unknown): never => {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    throw new ConflictError("This request or payment reference is already retained. Check the finance history.")
  }
  throw error
}
function checkAccount(s: State, id: string, type: "cash" | "tax" | "expense" | "payable") {
  if (!s.accounts.some(a => a.type === type && a.id === id)) throw new BusinessRuleError("Select a current account for the required role and currency.")
  return id
}

export async function readAgentControl(actor: Actor, raw: unknown, client = db) {
  const target = controlTarget.parse(raw)
  return client.$transaction(async tx => {
    const { grants, siteIds } = await financeAuthority(tx, actor, false)
    await assertFinanceTarget(tx, actor.orgId, siteIds, target)
    return presentControl(tx, actor, grants, siteIds, await controlState(tx, actor, target))
  }, { timeout: 30000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

// Calculate and retain the exact evidence an independent approver will review.
async function proposal(tx: Tx, s: State, input: Request) {
  if (!s.operations.includes(input.operation) || s.version !== input.version) throw stale()
  const fields: Record<string, string> = {}
  const data: Pick<Prisma.CommercialAgentFinanceControlUncheckedCreateInput,
    "amount" | "gross" | "tax" | "allocationId" | "previousId" | "paymentReference" | "proof"> = {}
  if (s.kind === "sale") {
    const { balance } = s
    if (input.operation === "REVERSE_DEPOSIT") {
      const row = balance.allocations.find(a => a.id === input.allocationId)
      if (!row) throw stale()
      fields.allocationId = row.id
      fields.receipt = row.evidenceJournalLine.journalEntry.entryNumber
      fields.amount = money(row.amount)
      data.amount = row.amount
      data.allocationId = row.id
    } else if (input.operation === "CORRECT_SALE" || input.operation === "REVERSE_SALE") {
      const gross = new D(input.operation === "CORRECT_SALE" ? input.gross : 0)
      const tax = new D(input.operation === "CORRECT_SALE" ? input.tax : 0)
      if (gross.lt(balance.verified) || tax.gt(gross) || (input.operation === "CORRECT_SALE" && gross.isZero())) {
        throw new BusinessRuleError("The corrected gross must cover tax and verified deposits. Reverse mistaken collections first.")
      }
      if (input.operation === "CORRECT_SALE") {
        fields.taxEvidenceReference = input.taxEvidenceReference
        if (tax.gt(0)) fields.outputTaxAccountId = checkAccount(s, input.outputTaxAccountId ?? "", "tax")
        else if (input.outputTaxAccountId) throw new BusinessRuleError("Omit the tax account when tax is zero.")
      }
      fields.originalGross = money(balance.grossAmount)
      fields.gross = money(gross)
      fields.tax = money(tax)
      fields.net = money(gross.minus(tax))
      fields.verified = money(balance.verified)
      data.gross = gross
      data.tax = tax
    } else throw stale()
  } else {
    const { balance } = s
    if (input.operation === "REVISE") {
      const { calculation, proof } = await previewAgentCommission(tx, { ...s.input, ratePercent: input.ratePercent })
      if (hashBusinessPayload(proof) === hashBusinessPayload(balance.sourceEvidence)) {
        throw new BusinessRuleError("The current statement already reflects this rate and these verified sales.")
      }
      fields.ratePercent = calculation.rate.toFixed(4)
      fields.netSales = money(calculation.netSales)
      fields.commissionAmount = money(calculation.commissionAmount)
      data.proof = proof
      data.amount = calculation.commissionAmount
    } else if (input.operation === "ACCRUE") {
      fields.expenseAccountId = checkAccount(s, input.expenseAccountId, "expense")
      fields.payableAccountId = checkAccount(s, input.payableAccountId, "payable")
      fields.ratePercent = balance.ratePercent.toFixed(4)
      fields.netSales = money(balance.netSales)
      data.amount = balance.commissionAmount
    } else if (input.operation === "PAY") {
      const amount = new D(input.amount)
      if (amount.lte(0) || amount.gt(balance.outstanding)) throw new BusinessRuleError("Payment exceeds the remaining commission or is zero.")
      fields.payableAccountId = checkAccount(s, fieldsOf(balance.accrual!).payableAccountId, "payable")
      fields.cashAccountId = checkAccount(s, input.cashAccountId, "cash")
      fields.paymentReference = input.paymentReference
      data.paymentReference = input.paymentReference
      data.amount = amount
    } else if (input.operation === "REVERSE_PAYMENT" || input.operation === "REVERSE_ACCRUAL") {
      const previous = input.operation === "REVERSE_PAYMENT" ? balance.payments.find(c => c.id === input.paymentId) : balance.accrual
      if (!previous?.amount) throw stale()
      data.previousId = previous.id
      data.amount = previous.amount
      if (previous.paymentReference) fields.paymentReference = previous.paymentReference
      fields.originalReference = previous.reference
    } else throw stale()
    fields.amount = money(data.amount as Prisma.Decimal)
  }
  return { ...data, fields }
}

export async function requestAgentControl(actor: Actor, raw: unknown, client = db) {
  const input = controlRequest.parse(raw)
  const { orgId: organizationId, userId: requestedById } = actor
  const { version, reason, reference, operation, evidenceReference } = input
  const payloadHash = hashBusinessPayload({ ...input, requestedById })
  return client.$transaction(async tx => {
    const { grants, siteIds } = await financeAuthority(tx, actor, true)
    if (!mayRequest(grants, operation)) throw denied()
    await assertFinanceTarget(tx, organizationId, siteIds, input)
    await lockAgent(tx, organizationId, input)
    const prior = await tx.commercialAgentFinanceControl.findUnique({ where: { organizationId_reference: { organizationId, reference } } })
    if (prior) {
      if (prior.payloadHash !== payloadHash) throw new IdempotencyConflictError("The reference belongs to another finance request.")
      return { id: prior.id }
    }
    const s = await controlState(tx, actor, input)
    if (s.controls.some(c => c.status === "PENDING")) throw stale()
    const details = await proposal(tx, s, input)
    return tx.commercialAgentFinanceControl.create({ data: { organizationId, requestedById, reason, evidenceReference, operation,
      reference, version, payloadHash, createdAt: new Date(), revision: (s.controls[0]?.revision ?? 0) + 1,
      ...(s.kind === "sale" ? { salePostingId: s.sale.id } : { statementId: s.statement.id }), ...details,
    }, select: { id: true } })
  }, writeOptions).catch(unique)
}

async function applyDecision(tx: Tx, actor: Actor, s: State, c: Control, now: Date) {
  const { orgId: organizationId, userId: actorId } = actor
  const context = { organizationId, actorId, agentId: s.agentId, controlId: c.id, reference: c.reference, now, currency: s.currency }
  const reverse = async (leg: string, reverseJournalId: string) =>
    (await postAgentControlJournal(tx, { ...context, leg, reverseJournalId })).journalEntryId
  const line = (accountId: string, debit: Prisma.Decimal | number, credit: Prisma.Decimal | number) => ({
    accountId, debit: new D(debit), credit: new D(credit), locationId: s.kind === "sale" ? s.sale.settlement.locationId : null,
  })
  const post = async (leg: string, lines: ReturnType<typeof line>[]) =>
    (await postAgentControlJournal(tx, { ...context, leg, lines })).journalEntryId
  const f = fieldsOf(c)
  if (s.kind === "sale") {
    if (c.operation === "REVERSE_DEPOSIT") {
      const row = s.balance.allocations.find(a => a.id === c.allocationId)
      if (!row || !row.amount.eq(c.amount!)) throw stale()
      return { journalEntryId: await reverse("ALLOCATION", row.journalEntryId),
        secondJournalId: await reverse("RECEIPT", row.evidenceJournalLine.journalEntryId) }
    }
    const sale = s.sale, previous = s.balance.correction
    const gross = c.gross!, tax = c.tax!, cost = sale.costAmount
    if (gross.lt(s.balance.verified)) throw stale()
    const { payloadHash, ...metadata } = sale.postingBatch.metadata as Prisma.JsonObject
    if (metadata.stockEventId !== sale.settlement.stockEventId || payloadHash !== sale.payloadHash || hashBusinessPayload(metadata) !== payloadHash) throw stale()
    const a = { ...(metadata.accounts as CommercialAgentSaleAccounts), outputTaxAccountId: f.outputTaxAccountId || null }
    await assertSaleAccounts(tx, organizationId, s.currency, a, tax.gt(0))
    // A zero-cost cancelled sale can be reinstated without reversing an absent replacement.
    const existing = !previous ? sale.journalEntryId : previous.secondJournalId ??
      (previous.operation === "CORRECT_SALE" ? previous.journalEntryId : null)
    const undo = existing ? await reverse("SALE_REVERSAL", existing) : null
    const lines = [line(a.agentReceivableAccountId, gross, 0), line(a.salesRevenueAccountId, 0, gross.minus(tax)),
      ...(tax.gt(0) ? [line(a.outputTaxAccountId!, 0, tax)] : []),
      line(a.costOfGoodsSoldAccountId, cost, 0), line(a.inventoryAssetAccountId, 0, cost)]
      .filter(l => l.debit.gt(0) || l.credit.gt(0))
    const replacement = lines.length ? await post("REPLACEMENT", lines) : null
    if (!undo && !replacement) throw stale()
    return { journalEntryId: undo ?? replacement, secondJournalId: undo ? replacement : null }
  }
  switch (c.operation) {
    case "REVISE": {
      const { proof, calculation } = await previewAgentCommission(tx, { ...s.input, ratePercent: f.ratePercent })
      if (!calculation.commissionAmount.eq(c.amount!) || hashBusinessPayload(proof) !== hashBusinessPayload(c.proof)) throw stale()
      return {}
    }
    case "ACCRUE": {
      if (!c.amount?.eq(s.balance.commissionAmount)) throw stale()
      const debit = checkAccount(s, f.expenseAccountId, "expense"), credit = checkAccount(s, f.payableAccountId, "payable")
      return { journalEntryId: await post("ACCRUAL", [line(debit, c.amount, 0), line(credit, 0, c.amount)]) }
    }
    case "PAY": {
      if (!s.balance.accrual || !c.amount || c.amount.gt(s.balance.outstanding) ||
        fieldsOf(s.balance.accrual).payableAccountId !== f.payableAccountId) throw stale()
      const debit = checkAccount(s, f.payableAccountId, "payable"), credit = checkAccount(s, f.cashAccountId, "cash")
      return { journalEntryId: await post("PAYMENT", [line(debit, c.amount, 0), line(credit, 0, c.amount)]) }
    }
    case "REVERSE_PAYMENT":
    case "REVERSE_ACCRUAL": {
      const prior = c.operation === "REVERSE_PAYMENT" ? s.balance.payments.find(p => p.id === c.previousId) : s.balance.accrual
      if (!prior?.journalEntryId || prior.id !== c.previousId || !prior.amount?.eq(c.amount!)) throw stale()
      return { journalEntryId: await reverse(c.operation, prior.journalEntryId) }
    }
    default: throw stale()
  }
}

export async function reviewAgentControl(actor: Actor, raw: unknown, client = db) {
  const { controlId: id, decision: status, reason: reviewNote, evidenceReference: reviewEvidence } = controlReview.parse(raw)
  const { orgId: organizationId, userId: reviewedById } = actor
  return client.$transaction(async tx => {
    const { grants, siteIds } = await financeAuthority(tx, actor, true)
    const source = await tx.commercialAgentFinanceControl.findFirst({ where: { id, organizationId },
      select: { statementId: true, salePosting: { select: { settlementId: true } } } })
    if (!source) throw new NotFoundError("Finance request unavailable.")
    const target = source.salePosting ?? { statementId: source.statementId! }
    await assertFinanceTarget(tx, organizationId, siteIds, target)
    await lockAgent(tx, organizationId, target)
    if (status === "APPROVED") await lockJournalPostingCatalogInTx(tx, organizationId)
    const s = await controlState(tx, actor, target)
    const c = s.controls.find(row => row.id === id)
    if (!c || !independent(s, c, reviewedById) || !mayReview(grants, c.operation as FinanceOperation)) throw denied()
    if (c.status !== "PENDING") {
      if (c.status === status && c.reviewedById === reviewedById && c.reviewNote === reviewNote && c.reviewEvidence === reviewEvidence) return { id }
      throw new IdempotencyConflictError("A decision is already retained for this request.")
    }
    const reviewedAt = new Date()
    const data: Prisma.CommercialAgentFinanceControlUncheckedUpdateInput = { reviewedAt, reviewedById, reviewNote, reviewEvidence, status }
    if (status === "APPROVED") {
      if (s.version !== c.version || !s.operations.includes(c.operation as FinanceOperation)) throw stale()
      Object.assign(data, await applyDecision(tx, actor, s, c, reviewedAt))
      // A catalog or period lock wait can outlast the reviewer's step-up window.
      await financeAuthority(tx, actor, true)
    }
    return tx.commercialAgentFinanceControl.update({ where: { id, organizationId, status: "PENDING" }, data, select: { id: true } })
  }, writeOptions).catch(unique)
}
