import "server-only"

import { Prisma, type CommercialAgentChange, type CommercialAgentShortage } from "@prisma/client"
import { ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { Original } from "./commercial-agent-control-journal"
import { agentAccountingDate, agentTimezone, receiptDateValid } from "./commercial-agent-calendar"

type Tx = Prisma.TransactionClient
type Decision = CommercialAgentChange | CommercialAgentShortage
type ReadOriginal = (id: string, currency: string) => Promise<Original>
export type ReversalJournalInput = {
  organizationId: string; actorId: string; agentId: string; reversalId: string; settlementId: string
  changeId: string | null; shortageId: string | null; operation: string; now: Date; reference: string
}
type Context = ReversalJournalInput & { locationId: string; currency: string; submittedById: string }
const inconsistent = () => new ConflictError("The original agent decision and its accounting evidence no longer agree.")
const same = (a: unknown, b: unknown) => hashBusinessPayload(a) === hashBusinessPayload(b)

// Read the retained posting audit, including the explicit no-journal decision
// for a zero-cost loss. A missing journal alone never establishes a zero cost.
async function audit(tx: Tx, source: Decision, action: string) {
  const resource = source.operation === "DISPOSE" ? "CommercialAgentChange" : "CommercialAgentShortage"
  const rows = await tx.$queryRaw<{
    journalEntryId: string | null; postingBatchId: string | null; metadata: Prisma.JsonObject
  }[]>`SELECT "journalEntryId", "postingBatchId", metadata FROM ledger_audit_events
    WHERE "organizationId"=${source.organizationId} AND "resourceType"=${resource} AND "resourceId"=${source.id}
      AND "actorId"=${source.reviewedById} AND action=${action} FOR SHARE`
  if (rows.length !== 1 || !rows[0].metadata) throw inconsistent()
  return rows[0]
}

function checkSource(entry: Original, number: string, metadata?: Prisma.JsonObject) {
  const [link] = entry.sourceLinks
  if (entry.sourceLinks.length !== 1 || link.sourceNumber !== number || link.sourceDate?.getTime() !== entry.entryDate.getTime() ||
      (metadata && !same(link.metadata, metadata)) || entry.lines.length !== 2 ||
      entry.lines.some(l => l.account.organizationId !== entry.organizationId || l.commercialAgentDepositProof ||
        l.account.normalBalance !== "DEBIT" || l.debit.isZero() === l.credit.isZero())) throw inconsistent()
}

async function adjustment(tx: Tx, ctx: Context, source: Decision, read: ReadOriginal) {
  const { organizationId, currency, agentId, settlementId, locationId } = ctx
  const { id, operation, adjustmentId, carryingValue, stockEventId, reviewedAt, sourceTransactionId, dispatchLineId } = source
  const disposal = operation === "DISPOSE"
  const charge = operation === "CHARGE"
  const receivable = "receivableAccountId" in source ? source.receivableAccountId : null
  if (!adjustmentId || !stockEventId || !sourceTransactionId || !reviewedAt || !source.quantity?.gt(0) ||
      !carryingValue?.isFinite() || carryingValue.lt(0) || !dispatchLineId || source.reviewedById === source.requestedById ||
      (charge ? !("acknowledged" in source && source.acknowledged && source.amount?.eq(carryingValue) &&
        source.evidenceReference.trim() && receivable && carryingValue.gt(0)) : !!receivable)) throw inconsistent()

  const proof = await audit(tx, source, disposal ? "AGENT_QUARANTINE_DISPOSED" :
    charge ? "AGENT_SHORTAGE_CHARGED" : "AGENT_SHORTAGE_WRITTEN_OFF")
  const { metadata, postingBatchId, journalEntryId } = proof
  const rows = await tx.$queryRaw<{ itemId: string; dispatchedAt: Date }[]>`
    SELECT d."itemId", m."effectiveAt" AS "dispatchedAt"
    FROM stock_adjustments a
    JOIN commercial_agent_dispatch_lines d ON d."organizationId"=a."organizationId" AND d.id=${dispatchLineId}
    JOIN inventory_transactions m ON m."organizationId"=a."organizationId" AND m.id=${sourceTransactionId}
      AND m.type='TRANSFER_IN' AND m."itemId"=d."itemId" AND m."locationId"=a."locationId"
    JOIN stock_adjustment_lines l ON l."adjustmentId"=a.id AND l."itemId"=d."itemId"
      AND l."evidenceHash"=a."evidenceHash" AND l.metadata=a.metadata
      AND l."adjustedQuantity"=${source.quantity.negated()} AND l."totalCost"=${carryingValue}
    JOIN business_events e ON e."organizationId"=a."organizationId" AND e.id=a."postedBusinessEventId" AND e.id=${stockEventId}
      AND e."sourceType"='STOCK_ADJUSTMENT' AND e."sourceId"=a.id AND e.status='APPLIED' AND e."actorId"=a."approvedById"
      AND e."postingBatchId" IS NOT DISTINCT FROM a."ledgerPostingBatchId" AND e."documentHash"=a."documentHash"
      AND e.payload->'metadata'=a.metadata
    WHERE a."organizationId"=${organizationId} AND a.id=${adjustmentId} AND a.type='WRITE_OFF' AND a.status='COMPLETED'
      AND a."approvedById"=${source.reviewedById} AND a."createdById"=${source.requestedById} AND a."approvedAt"=${reviewedAt.toISOString()}::timestamp
      AND a."deletedAt" IS NULL AND a."documentHash"=a."evidenceHash" AND a."reversalOfAdjustmentId" IS NULL
      AND a."adjustmentNumber"=${(disposal ? "AGENT-DISPOSE-" : "AGENT-SHORTAGE-") + id}
      AND a."ledgerPostingBatchId" IS NOT DISTINCT FROM ${postingBatchId}::text
      AND a.metadata->>'sourceTransactionId'=m.id AND a.metadata->>'settlementId'=${settlementId}
      AND a.metadata->>'dispatchLineId'=d.id AND a.metadata->>'commercialAgentId'=${agentId}
      AND a.metadata->>'siteLocationId'=${locationId} AND a.metadata->>'reference'=${source.reference}
      AND NOT EXISTS (SELECT 1 FROM stock_adjustments r WHERE r."reversalOfAdjustmentId"=a.id)
      AND NOT EXISTS (SELECT 1 FROM stock_adjustment_lines other WHERE other."adjustmentId"=a.id AND other.id<>l.id)
    FOR SHARE OF a,d,m,l,e`
  if (rows.length !== 1 || source.journalEntryId !== journalEntryId || !metadata.periodId || !metadata.sourcePeriodId ||
      !same(metadata, {
        caseId: id, source: disposal ? "COMMERCIAL_AGENT_DISPOSAL" : "COMMERCIAL_AGENT_SHORTAGE",
        settlementId, dispatchLineId, sourceTransactionId, stockEventId, custody: disposal ? "AGENT_QUARANTINE" : "AGENT_CUSTODY",
        ...(disposal ? {} : { commercialAgentId: agentId, operation, receivableAccountId: receivable }),
        adjustmentId, currency, originalValue: carryingValue.toFixed(2), periodId: metadata.periodId,
        sourcePeriodId: metadata.sourcePeriodId, dispatchedAt: rows[0].dispatchedAt.toISOString(),
        disposition: carryingValue.isZero() ? "ZERO_CARRYING_VALUE" : "JOURNAL_POSTED",
      })) throw inconsistent()
  const key = (disposal ? "commercial-agent-disposal:" : "commercial-agent-shortage:") + id
  if (carryingValue.isZero()) {
    const origin = { organizationId, sourceType: "STOCK_ADJUSTMENT" as const, sourceId: adjustmentId }
    if (postingBatchId || journalEntryId ||
        await tx.ledgerPostingBatch.findFirst({ where: { organizationId, OR: [origin, { idempotencyKey: key }] }, select: { id: true } }) ||
        await tx.journalEntry.findFirst({ where: origin, select: { id: true } }) ||
        await tx.accountingSourceLink.findFirst({ where: origin, select: { id: true } })) throw inconsistent()
    return null
  }
  if (!journalEntryId || !postingBatchId) throw inconsistent()
  const entry = await read(journalEntryId, currency)
  const batch = entry.postingBatch!
  const batchMeta = batch.metadata as Prisma.JsonObject | null
  const number = (disposal ? "AGENT-DISPOSE-" : "AGENT-SHORTAGE-") + id
  checkSource(entry, number, metadata)
  const debit = entry.lines.find(l => l.debit.eq(carryingValue))
  const credit = entry.lines.find(l => l.credit.eq(carryingValue))
  if (entry.sourceType !== "STOCK_ADJUSTMENT" || entry.sourceId !== adjustmentId || entry.postingPurpose !== "INVENTORY_ADJUSTMENT" ||
      entry.journal.type !== "INVENTORY" || entry.reference !== number || entry.entryNumber !== (disposal ? "AD-" : "AS-") + id ||
      entry.createdById !== source.reviewedById || entry.postedById !== source.reviewedById || entry.periodId !== metadata.periodId ||
      [entry.postedAt, entry.entryDate, batch.postedAt].some(t => t?.getTime() !== reviewedAt.getTime()) ||
      batch.id !== postingBatchId || batch.idempotencyKey !== key || !batchMeta?.postingRuleId ||
      !same(batchMeta, { ...metadata, postingRuleId: batchMeta.postingRuleId }) ||
      entry.lines.some(l => l.locationId !== locationId || l.itemId !== rows[0].itemId ||
        l.commercialAgentRepaymentProof || !same(l.metadata, metadata)) ||
      credit?.account.mappingKey !== "INVENTORY" || credit.account.type !== "ASSET" || !debit ||
      (charge ? debit.accountId !== receivable || debit.account.mappingKey !== "ACCOUNTS_RECEIVABLE" ||
        debit.account.type !== "ASSET" || !same(debit.dimensions, { commercialAgentId: agentId })
        : debit.account.mappingKey !== "INVENTORY_VARIANCE" || debit.account.type !== "EXPENSE")) throw inconsistent()
  return entry
}

async function repayment(tx: Tx, ctx: Context, payment: CommercialAgentShortage, read: ReadOriginal) {
  const { organizationId, settlementId, currency, locationId, actorId, submittedById } = ctx
  const { amount, receiptLineId, chargeId } = payment
  if (!chargeId || !receiptLineId || payment.proposedReceiptLineId !== receiptLineId ||
      !amount?.gt(0) || payment.journalEntryId || payment.adjustmentId || payment.stockEventId) throw inconsistent()
  const charge = await tx.commercialAgentShortage.findFirst({ where: {
    organizationId, settlementId, id: chargeId, operation: "CHARGE", status: "APPROVED",
    reversals: { none: { status: { in: ["PENDING", "APPROVED"] } } },
  } })
  if (!charge?.reviewedAt || !charge.carryingValue?.gte(amount) || !await adjustment(tx, ctx, charge, read)) throw inconsistent()
  const proof = await audit(tx, payment, "AGENT_SHORTAGE_REPAID")
  if (!proof.journalEntryId || !same(proof.metadata, { chargeId, receiptLineId, amount: amount.toFixed(2),
    currency, locationId, settlementId })) throw inconsistent()
  const entry = await read(proof.journalEntryId, currency)
  const timezone = await agentTimezone(tx, organizationId)
  checkSource(entry, entry.entryNumber)
  const credit = entry.lines.find(l => l.id === receiptLineId)
  const debit = entry.lines.find(l => l.id !== receiptLineId)
  const cashKey = entry.journal.type === "BANK" ? "BANK" : entry.journal.type === "CASH" ? "CASH_ON_HAND" : null
  if (!cashKey || entry.sourceType !== "MANUAL" || entry.sourceId !== entry.id || entry.postingPurpose !== "MANUAL_JOURNAL" ||
      entry.postingBatchId !== proof.postingBatchId || entry.reference !== charge.reference ||
      entry.entryDate < agentAccountingDate(timezone, charge.reviewedAt) || !receiptDateValid(entry.entryDate, entry.postedAt!, timezone) ||
      entry.postedAt! < charge.reviewedAt || entry.postedAt! > payment.reviewedAt! ||
      entry.lines.some(l => l.itemId || (l.locationId && l.locationId !== locationId)) ||
      !credit || !debit || credit.locationId !== debit.locationId || credit.commercialAgentRepaymentProof?.id !== payment.id ||
      debit.commercialAgentRepaymentProof || credit.accountId !== charge.receivableAccountId || !credit.credit.eq(amount) ||
      !debit.debit.eq(amount) || debit.account.mappingKey !== cashKey || debit.account.type !== "ASSET") throw inconsistent()
  if (!entry.createdById || !entry.postedById || [entry.createdById, entry.postedById].includes(actorId) ||
      new Set([submittedById, entry.createdById, entry.postedById, payment.reviewedById]).size !== 4) {
    throw new ForbiddenError("An independent reviewer must reverse the repayment. The receipt preparer and poster cannot approve it.")
  }
  return entry
}

/** Caller holds the agent, settlement and pending review locks for the entire decision. */
export async function readReversalJournal(tx: Tx, input: ReversalJournalInput, read: ReadOriginal) {
  const { organizationId, settlementId, changeId, shortageId, operation, reversalId, actorId, reference, now, agentId } = input
  if (!Number.isFinite(now.getTime()) || !reference.trim() || !!changeId === !!shortageId ||
      !(changeId ? ["DISPOSE", "RELEASE"] : ["WRITE_OFF", "CHARGE", "REPAY"]).includes(operation)) throw inconsistent()
  const request = await tx.commercialAgentReversal.findFirst({
    where: { organizationId, settlementId, id: reversalId, changeId, shortageId, operation, reference,
      requestedById: { not: actorId }, status: "PENDING", journalEntryId: null,
      settlement: { status: "APPROVED", isCancelled: false, organizationId, agentId } },
    include: { change: true, shortage: true,
      settlement: { select: { currency: true, locationId: true, submittedById: true } } },
  })
  const source = request?.change ?? request?.shortage
  if (!request || !source || source.status !== "APPROVED" || source.operation !== operation || source.organizationId !== organizationId ||
      source.settlementId !== settlementId || source.id !== (changeId ?? shortageId) || !source.reviewedById ||
      !source.reviewedAt || source.reviewedAt > now || !/^[A-Z]{3}$/.test(request.settlement.currency) ||
      await tx.commercialAgentReversal.findFirst({ where: { organizationId, changeId, shortageId, status: "APPROVED" },
        select: { id: true } })) throw inconsistent()
  if ([request.settlement.submittedById, source.requestedById, source.reviewedById].includes(actorId)) {
    throw new ForbiddenError("An independent reviewer must reverse the original decision.")
  }
  const ctx = { ...input, ...request.settlement }
  if (operation === "RELEASE") {
    if (source.adjustmentId || source.journalEntryId) throw inconsistent()
    return null
  }
  if (operation === "REPAY") return repayment(tx, ctx, request.shortage!, read)
  if (operation === "CHARGE" && await tx.commercialAgentShortage.findFirst({
    where: { organizationId, chargeId: source.id, operation: "REPAY", status: { in: ["PENDING", "APPROVED"] },
      reversals: { none: { status: "APPROVED" } } }, select: { id: true },
  })) throw new ConflictError("Resolve pending repayments and reverse approved receipts before reversing the charge.")
  return adjustment(tx, ctx, source, read)
}
