import "server-only"

import { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { lockJournalPostingCatalogInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { currentPosting, lockProofJournal, nativeAmounts } from "./commercial-agent-deposit"
import { agentAccountingDate, agentTimezone, receiptDateValid } from "./commercial-agent-calendar"
import { isCommercialAgentSaleAccount } from "./commercial-agent-posting"

// The physical adjustment and the loss journal use the inventory posting owner.
export { postCommercialAgentShortageJournalInTx as postMissingLossFinance } from "@/services/inventory/transfer-loss-accounting.service"

type Tx = Prisma.TransactionClient
type ChargeScope = { organizationId: string; chargeId: string }
type Repayment = ChargeScope & {
  actorId: string; actorPermissions: string[]; lastAuthAt: Date; now: Date
  shortageId: string; receiptLineId: string; amount: Prisma.Decimal
}

export async function findMissingReceivableAccounts(tx: Tx, organizationId: string, currency: string) {
  const account = await tx.chartOfAccount.findFirst({
    where: { organizationId, mappingKey: "ACCOUNTS_RECEIVABLE", type: "ASSET", normalBalance: "DEBIT",
      allowManualPost: true, deletedAt: null, isActive: true, children: { none: {} }, OR: [{ currency }, { currency: null }] },
    select: { id: true, code: true, nameEn: true, type: true, normalBalance: true, mappingKey: true, syscohadaClass: true },
  })
  return account && isCommercialAgentSaleAccount(account) ? [{ id: account.id, label: account.code + " · " + account.nameEn }] : []
}

async function readCharge(tx: Tx, { organizationId, chargeId }: ChargeScope) {
  const charge = await tx.commercialAgentShortage.findFirst({
    where: { organizationId, id: chargeId, status: "APPROVED", operation: "CHARGE", acknowledged: true, reversals: { none: { status: "APPROVED" } } },
    select: { settlementId: true, reference: true, reviewedAt: true, carryingValue: true,
      adjustmentId: true, journalEntryId: true, receivableAccountId: true,
      settlement: { select: { currency: true, locationId: true, submittedById: true } } },
  })
  if (!charge?.receivableAccountId || !charge.journalEntryId || !charge.adjustmentId || !charge.reviewedAt ||
    !charge.carryingValue?.gt(0)) return null
  const repayments = await tx.commercialAgentShortage.aggregate({
    where: { organizationId, chargeId, operation: "REPAY", status: "APPROVED", reversals: { none: { status: "APPROVED" } } }, _sum: { amount: true },
  })
  return {
    ...charge, reviewedAt: charge.reviewedAt,
    accountId: charge.receivableAccountId, entryId: charge.journalEntryId, value: charge.carryingValue,
    balance: charge.carryingValue.minus(repayments._sum.amount ?? 0),
  }
}

// Read only from the scoped settlement. Approval rechecks the complete journal
// and the open amount under the same locks as receipt verification and reversal.
export async function findMissingRepaymentReceipts(tx: Tx, input: ChargeScope) {
  return findMissingReceiptsForCharges(tx, input.organizationId, [input.chargeId])
}

// One lookup for the complete page, even when many dispatch lines are charged.
export async function findMissingReceiptsForCharges(tx: Tx, organizationId: string, chargeIds: string[]) {
  if (!chargeIds.length) return []
  const timezone = await agentTimezone(tx, organizationId)
  return tx.$queryRaw<{ chargeId: string; id: string; entryNumber: string; amount: string }[]>`
    SELECT c.id AS "chargeId", l.id, e."entryNumber", l.credit::text AS amount
    FROM commercial_agent_shortages c
    JOIN commercial_agent_settlements s ON s."organizationId"=c."organizationId" AND s.id=c."settlementId"
    JOIN journal_entries e ON e."organizationId"=s."organizationId" AND e.reference=c.reference AND e.currency=s.currency
      AND e."entryDate">=(c."reviewedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${timezone})::date AND e."postedAt">=c."reviewedAt"
      AND e.status='POSTED' AND e."reversedAt" IS NULL AND e."reversalOfEntryId" IS NULL
      AND e."sourceType"='MANUAL' AND e."postingPurpose"='MANUAL_JOURNAL' AND e."sourceId"=e.id
    JOIN journals j ON j."organizationId"=e."organizationId" AND j.id=e."journalId" AND j.type IN ('CASH','BANK')
    JOIN journal_entry_lines l ON l."organizationId"=e."organizationId" AND l."journalEntryId"=e.id
      AND l."accountId"=c."receivableAccountId" AND l.currency=s.currency AND l.debit=0 AND l.credit>0
      AND l."customerId" IS NULL AND l."supplierId" IS NULL AND (l."locationId" IS NULL OR l."locationId"=s."locationId")
    WHERE c."organizationId"=${organizationId} AND c.id IN (${Prisma.join(chargeIds)})
      AND NOT EXISTS (SELECT 1 FROM journal_entry_lines x WHERE x."journalEntryId"=e.id AND
        (x."itemId" IS NOT NULL OR x."customerId" IS NOT NULL OR x."supplierId" IS NOT NULL))
      AND c.operation='CHARGE' AND c.status='APPROVED' AND c.acknowledged
      AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals v WHERE v."shortageId"=c.id AND v.status='APPROVED')
      AND l.credit<=c."carryingValue"-COALESCE((SELECT sum(p.amount) FROM commercial_agent_shortages p
        WHERE p."chargeId"=c.id AND p.status='APPROVED' AND p.operation='REPAY'
          AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals v WHERE v."shortageId"=p.id AND v.status='APPROVED')),0)
      AND NOT EXISTS (SELECT 1 FROM commercial_agent_shortages p WHERE p."receiptLineId"=l.id)
      AND NOT EXISTS (SELECT 1 FROM commercial_agent_deposit_allocations a WHERE a."evidenceJournalLineId"=l.id)
    ORDER BY l."createdAt" DESC, l.id DESC`
}

export async function verifyMissingRepayment(tx: Tx, input: Repayment) {
  const { organizationId, chargeId, shortageId, actorId, actorPermissions, now, amount, receiptLineId } = input
  const access = await evaluateModuleAccessInTx(tx, { organizationId, userId: actorId, actorPermissions, moduleSlug: "accounting",
    surfaceType: "action", surface: "commercial-agents.shortage.repay", mode: "enforce", accessIntent: "write" })
  if (!access.allowed || !hasRbacPermission(actorPermissions, "commercial-agents.finance.reconcile") ||
    input.lastAuthAt > now || now.getTime() - input.lastAuthAt.getTime() > 300000) {
    throw new ForbiddenError("Confirm your identity and accounting reconciliation authority.")
  }
  await tx.$queryRaw`SELECT id FROM commercial_agent_shortages WHERE "organizationId"=${organizationId} AND id=${chargeId} FOR UPDATE`
  const charge = await readCharge(tx, input)
  if (!charge || !amount.isFinite() || !amount.gt(0) || amount.gt(charge.balance)) {
    throw new ConflictError("The agent charge is unavailable or the payment exceeds its remaining balance.")
  }
  const request = await tx.commercialAgentShortage.findFirst({ where: {
    organizationId, id: shortageId, chargeId, settlementId: charge.settlementId, operation: "REPAY", status: "PENDING",
    proposedReceiptLineId: receiptLineId, amount, requestedById: { not: actorId },
  }, select: { id: true } })
  if (!request) throw new ConflictError("Recheck the pending repayment and its selected receipt.")

  await lockJournalPostingCatalogInTx(tx, organizationId)
  const receipt = await lockProofJournal(tx, { organizationId, evidenceJournalLineId: receiptLineId })
  const timezone = await agentTimezone(tx, organizationId)
  const { currency, locationId, submittedById } = charge.settlement
  const original = await tx.journalEntry.findFirst({ where: {
    organizationId, id: charge.entryId, sourceType: "STOCK_ADJUSTMENT", sourceId: charge.adjustmentId,
    postingPurpose: "INVENTORY_ADJUSTMENT", currency,
  }, include: { postingBatch: true, lines: true } })
  const sourceLine = original?.lines.find(line => line.accountId === charge.accountId)
  if (!original || !currentPosting(original, original.postingBatch) || original.postingBatch?.sourceId !== charge.adjustmentId ||
    original.postingBatch?.organizationId !== organizationId || !sourceLine || sourceLine.organizationId !== organizationId ||
    sourceLine.locationId !== locationId || !sourceLine.debit.eq(charge.value) || !sourceLine.credit.isZero() || !nativeAmounts(sourceLine, currency)) {
    throw new ConflictError("The agent receivable no longer matches the retained shortage posting.")
  }

  const batch = receipt.postingBatch
  const credit = receipt.lines.find(line => line.id === receiptLineId)
  const debit = receipt.lines.find(line => line.id !== receiptLineId)
  const cashKey = receipt.journal.type === "CASH" ? "CASH_ON_HAND" : receipt.journal.type === "BANK" ? "BANK" : null
  if (!batch || !currentPosting(receipt, batch) || batch.organizationId !== organizationId || batch.sourceType !== "MANUAL" ||
    receipt.sourceType !== "MANUAL" || batch.sourceId !== receipt.id || receipt.sourceId !== receipt.id ||
    receipt.postingPurpose !== "MANUAL_JOURNAL" || batch.postingPurpose !== "MANUAL_JOURNAL" || batch.periodId !== receipt.periodId ||
    !cashKey || receipt.journal.organizationId !== organizationId || receipt.reference !== charge.reference ||
    receipt.entryDate < agentAccountingDate(timezone, charge.reviewedAt) ||
    !receiptDateValid(receipt.entryDate, receipt.postedAt!, timezone) || receipt.postedAt! < charge.reviewedAt ||
    receipt.postedAt! > now || receipt.currency !== currency || receipt.lines.length !== 2 || !credit || !debit) {
    throw new BusinessRuleError("Select a posted cash or bank receipt dated for this charge and using its exact reference.")
  }
  if (!receipt.createdById || !receipt.postedById || new Set([submittedById, receipt.createdById, receipt.postedById, actorId]).size !== 4) {
    throw new ForbiddenError("The cashier, receipt preparer, poster and repayment verifier must be independent.")
  }
  // The native manual journal screen creates two site-neutral legs. In this
  // case the unique charge reference binds both to the same sales point.
  if (credit.locationId !== debit.locationId || (credit.locationId !== null && credit.locationId !== locationId) ||
    credit.accountId !== charge.accountId || !credit.credit.eq(amount) || !debit.debit.eq(amount) ||
    !credit.debit.isZero() || !debit.credit.isZero() || debit.account.mappingKey !== cashKey ||
    debit.account.type !== "ASSET" || debit.account.normalBalance !== "DEBIT" ||
    receipt.lines.some(line => line.organizationId !== organizationId || line.account.organizationId !== organizationId ||
      line.customerId || line.supplierId || line.itemId || line.commercialAgentDepositProof || line.commercialAgentRepaymentProof ||
      !nativeAmounts(line, currency))) {
    throw new ConflictError("The entire unused receipt must debit mapped cash or bank and credit this charge’s receivable.")
  }
  const accounts = await findMissingReceivableAccounts(tx, organizationId, currency)
  if (!accounts.some(a => a.id === charge.accountId)) throw new ConflictError("Review the agent receivable mapping.")
  await getOpenPeriodForDate(organizationId, agentAccountingDate(timezone, now), tx)
  // Cash and receivables were already posted by Accounting. Bind the proof
  // without posting another journal or creating a commission-eligible sale.
  await tx.ledgerAuditEvent.create({ data: { organizationId, actorId, resourceType: "CommercialAgentShortage",
    resourceId: shortageId, action: "AGENT_SHORTAGE_REPAID", journalEntryId: receipt.id, postingBatchId: batch.id,
    metadata: { chargeId, receiptLineId, amount: amount.toFixed(2), currency, locationId, settlementId: charge.settlementId } } })
}
