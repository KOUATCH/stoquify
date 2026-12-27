import "server-only"

import { Prisma, type ChartAccountType, type ChartOfAccount } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError, ConflictError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { assertBalancedJournalEntry } from "@/services/accounting/invariants"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { lockJournalPostingCatalogInTx, lockJournalPostingClosePeriodsInTx } from "@/services/accounting/journal-posting-order.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { createLedgerPostingBatch } from "@/services/accounting/posting.service"
import { createAccountingSourceLink } from "@/services/accounting/source-link.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { traceKey } from "./commercial-agent-trace"
import { corrections, effectiveSettlement } from "./commercial-agent-revisions"

const posting = { sourceType: "COMMERCIAL_AGENT_SETTLEMENT", postingPurpose: "SALES_INVOICE" } as const
const stockEventType = "stock.commercial_agent.settlement"
const D = Prisma.Decimal

export type CommercialAgentSaleAccounts = {
  agentReceivableAccountId: string
  depositClearingAccountId: string
  salesRevenueAccountId: string
  outputTaxAccountId?: string | null
  costOfGoodsSoldAccountId: string
  inventoryAssetAccountId: string
}

type SalePostingInput = {
  expectedCorrectionCount?: number
  organizationId: string
  actorId: string
  settlementId: string
  taxAmount: string
  taxEvidenceReference: string
  accounts: CommercialAgentSaleAccounts
}

type CostScope = {
  organizationId: string
  settlementId: string
  stockEventId: string | null
  custodyLocationId: string
  reviewedById: string
}

const stockPayload = z.object({
  sourceId: z.string(), eventType: z.literal(stockEventType),
  metadata: z.object({ commercialAgentId: z.string(), custodyLocationId: z.string() }),
  lines: z.array(z.object({
    itemId: z.string(), locationId: z.string(), movementType: z.string(), referenceId: z.string(), referenceNumber: z.string(),
    quantity: z.string().regex(/^-?\d+(\.\d{1,3})?$/), acquisitionValue: z.string().regex(/^-?\d+(\.\d{1,2})?$/),
    batchNumber: z.string().nullish(), expiryDate: z.string().nullish(), serialNumbers: z.array(z.string()).max(1).optional(),
  })),
})

async function readSaleCost(
  tx: Prisma.TransactionClient, scope: CostScope, agentId: string, sold: Map<string, Prisma.Decimal>,
) {
  if (!sold.size) return { costAmount: new D(0), movementIds: [] as string[] }
  const referenceNumber = `commercial-agent-settlement-stock:${scope.settlementId}`
  const event = await tx.businessEvent.findFirst({ where: {
    id: scope.stockEventId ?? undefined, organizationId: scope.organizationId, eventSource: "INTERNAL", eventType: stockEventType,
    sourceId: scope.settlementId, idempotencyKey: referenceNumber, actorId: scope.reviewedById,
    status: "APPLIED", schemaVersion: 1,
  }, select: { payload: true, payloadHash: true } })
  const evidence = stockPayload.safeParse(event?.payload)
  if (!scope.stockEventId || !event || !evidence.success || hashBusinessPayload(event.payload) !== event.payloadHash ||
    evidence.data.sourceId !== scope.settlementId || evidence.data.metadata.commercialAgentId !== agentId ||
    evidence.data.metadata.custodyLocationId !== scope.custodyLocationId) {
    throw new ConflictError("The approved commercial agent stock issue evidence is missing or inconsistent.")
  }

  const issues = evidence.data.lines.filter(line => line.movementType === "SALE")
  const issueByTrace = new Map(issues.map(line => [traceKey(line), line]))
  const movements = await tx.inventoryTransaction.findMany({ where: {
    organizationId: scope.organizationId, type: "SALE", referenceId: scope.settlementId,
  }, select: {
    id: true, itemId: true, locationId: true, referenceNumber: true, quantity: true, totalCost: true,
    batchNumber: true, expiryDate: true, serialNumbers: true,
    reversalOfTransactionId: true, reversedByTransaction: { select: { id: true } },
  }, orderBy: { id: "asc" } })
  const movementByTrace = new Map(movements.map(movement => [traceKey(movement), movement]))
  if (issues.length !== sold.size || issueByTrace.size !== sold.size || movements.length !== sold.size || movementByTrace.size !== sold.size) {
    throw new ConflictError("The sold quantities do not have matching custody stock issues.")
  }
  let costAmount = new D(0)
  for (const [key, soldQuantity] of sold) {
    const issue = issueByTrace.get(key)
    const movement = movementByTrace.get(key)
    if (!issue || !movement || issue.locationId !== scope.custodyLocationId || movement.locationId !== scope.custodyLocationId ||
      issue.referenceId !== scope.settlementId || issue.referenceNumber !== referenceNumber || movement.referenceNumber !== referenceNumber ||
      movement.reversalOfTransactionId || movement.reversedByTransaction || !movement.quantity.eq(soldQuantity.negated()) ||
      !movement.quantity.eq(issue.quantity) || movement.totalCost.lt(0) || !movement.totalCost.eq(new D(issue.acquisitionValue).negated())) {
      throw new ConflictError("The retained sale cost or quantity differs from the approved custody stock issue.")
    }
    costAmount = costAmount.plus(movement.totalCost)
  }
  return { costAmount, movementIds: movements.map(movement => movement.id) }
}

const paymentMappings = new Set(["CASH_ON_HAND", "BANK", "CARD_CLEARING", "CHEQUE_CLEARING", "MOBILE_MONEY_CLEARING"])

/** Only the independent deposit receipt can recognize funds in treasury accounts. */
export function isCommercialAgentSaleAccount(
  account: Pick<ChartOfAccount, "type" | "normalBalance" | "mappingKey" | "syscohadaClass">,
) {
  if (account.syscohadaClass?.startsWith("5") || paymentMappings.has(account.mappingKey ?? "")) return false
  if (account.type === "ASSET" || account.type === "EXPENSE") return account.normalBalance === "DEBIT"
  return (account.type === "LIABILITY" || account.type === "REVENUE") && account.normalBalance === "CREDIT"
}

export async function assertSaleAccounts(
  tx: Prisma.TransactionClient, organizationId: string, currency: string, accounts: CommercialAgentSaleAccounts, hasTax: boolean,
) {
  if (hasTax && !accounts.outputTaxAccountId) throw new BusinessRuleError("Select an output tax account for this agent sale.")
  const accountTypes: Array<[string, ChartAccountType]> = [
    [accounts.agentReceivableAccountId, "ASSET"], [accounts.depositClearingAccountId, "LIABILITY"],
    [accounts.salesRevenueAccountId, "REVENUE"], [accounts.costOfGoodsSoldAccountId, "EXPENSE"],
    [accounts.inventoryAssetAccountId, "ASSET"],
  ]
  if (accounts.outputTaxAccountId) accountTypes.push([accounts.outputTaxAccountId, "LIABILITY"])
  const ids = accountTypes.map(([id]) => id)
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw new BusinessRuleError("Select distinct accounts for the commercial agent sale and collection roles.")
  await tx.$queryRaw`SELECT id FROM chart_of_accounts WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`
  const active = await tx.chartOfAccount.findMany({ where: {
    organizationId, id: { in: ids }, isActive: true, deletedAt: null, children: { none: {} },
    OR: [{ currency }, { currency: null }],
  }, select: { id: true, type: true, normalBalance: true, mappingKey: true, syscohadaClass: true, allowManualPost: true } })
  const byId = new Map(active.map(account => [account.id, account]))
  if (accountTypes.some(([id, expected]) => byId.get(id)?.type !== expected) || !active.every(isCommercialAgentSaleAccount)) {
    throw new BusinessRuleError("Choose active non-treasury accounts with the required type, normal balance and currency in this organization.")
  }
  if (!byId.get(accounts.depositClearingAccountId)?.allowManualPost) {
    throw new BusinessRuleError("The deposit clearing account must allow manual receipt journals.")
  }
  return byId
}

/** Only call from the protected finance command with its current actor and transaction. */
export async function postCommercialAgentSaleInTx(tx: Prisma.TransactionClient, input: SalePostingInput) {
  const { organizationId, actorId, settlementId, accounts } = input
  const scope = await tx.commercialAgentSettlement.findFirst({ where: { id: settlementId, organizationId }, select: { agentId: true } })
  if (!scope) throw new NotFoundError("Commercial agent settlement not found.")
  await tx.$queryRaw`SELECT id FROM commercial_agents WHERE "organizationId" = ${organizationId} AND id = ${scope.agentId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM commercial_agent_settlements WHERE "organizationId" = ${organizationId} AND id = ${settlementId} FOR UPDATE`
  const original = await tx.commercialAgentSettlement.findFirst({ where: { id: settlementId, organizationId, agentId: scope.agentId }, include: {
    changes: { ...corrections, where: { operation: "CORRECT", status: { in: ["PENDING", "APPROVED"] } },
      select: { ...corrections.select, status: true } },
    cases: { where: { category: "CORRECTION_REQUEST", resolvedAt: null }, select: { id: true } },
    agent: { select: { custodyLocationId: true } },
    lines: { select: { dispatchLineId: true, soldQuantity: true, lineAmount: true, dispatchLine: { select: {
      itemId: true, batchNumber: true, expiryDate: true, serialNumber: true, dispatch: { select: { agentId: true } },
    } } } },
  } })
  if (original?.changes?.some(c => c.status === "PENDING") || original?.cases?.length) {
    throw new ConflictError("Complete the outstanding settlement correction review before posting.")
  }
  const settlement = original && effectiveSettlement(original)
  if (settlement?.status !== "APPROVED" || !settlement.reviewedById || !settlement.reviewedAt) {
    throw new BusinessRuleError("Approve the daily commercial agent settlement before posting its sale.")
  }
  if ((input.expectedCorrectionCount ?? 0) !== (settlement.changes?.length ?? 0)) {
    throw new ConflictError("The settlement was corrected. Reload and review the revised sales and tax evidence before posting.")
  }
  const taxEvidenceReference = input.taxEvidenceReference?.trim()
  if (!taxEvidenceReference || taxEvidenceReference.length > 160 || !/^\d{1,12}(?:\.\d{1,2})?$/.test(input.taxAmount)) {
    throw new BusinessRuleError("Enter the reviewed output tax amount and its evidence reference, including when tax is zero.")
  }
  const grossAmount = settlement.salesTotal
  const taxAmount = new D(input.taxAmount)
  if (taxAmount.gt(grossAmount)) throw new BusinessRuleError("Output tax cannot exceed the approved sales total.")
  const netAmount = grossAmount.minus(taxAmount)
  const sold = new Map<string, Prisma.Decimal>()
  let lineGross = new D(0)
  for (const row of settlement.lines) {
    if (row.dispatchLine.dispatch.agentId !== settlement.agentId || row.lineAmount.lt(0) || row.soldQuantity.lt(0) ||
      row.soldQuantity.isZero() && !row.lineAmount.isZero()) throw new ConflictError("The approved settlement lines are inconsistent.")
    lineGross = lineGross.plus(row.lineAmount)
    if (row.soldQuantity.gt(0)) {
      const key = traceKey(row.dispatchLine)
      sold.set(key, (sold.get(key) ?? new D(0)).plus(row.soldQuantity))
    }
  }
  if (!lineGross.eq(grossAmount)) throw new ConflictError("The approved line amounts do not reconcile to the settlement total.")
  const { costAmount, movementIds } = await readSaleCost(tx, {
    organizationId, settlementId, stockEventId: settlement.stockEventId, custodyLocationId: settlement.agent.custodyLocationId,
    reviewedById: settlement.reviewedById,
  }, settlement.agentId, sold)
  if (grossAmount.isZero() && costAmount.isZero()) throw new BusinessRuleError("This settlement has no sale or inventory cost to post.")

  const { currency, businessDate: entryDate } = settlement
  const roleAccounts = { ...accounts, outputTaxAccountId: accounts.outputTaxAccountId || null }
  const approval = {
    ...(settlement.changes?.length ? { correctionIds: settlement.changes.map(c => c.id) } : {}),
    settlementId, agentId: settlement.agentId, approvedAt: settlement.reviewedAt.toISOString(), reviewedById: settlement.reviewedById,
    grossAmount: grossAmount.toFixed(2), netAmount: netAmount.toFixed(2), taxAmount: taxAmount.toFixed(2), costAmount: costAmount.toFixed(2),
    currency, taxEvidenceReference, stockEventId: settlement.stockEventId, inventorySaleMovementIds: movementIds,
    accounts: roleAccounts, entryDate: entryDate.toISOString(),
  }
  const payloadHash = hashBusinessPayload(approval)
  const retained = await tx.commercialAgentSalePosting.findFirst({ where: { organizationId, settlementId } })
  if (retained) {
    if (retained.payloadHash !== payloadHash) throw new IdempotencyConflictError("This settlement was posted with different accounting evidence.")
    const ledger = await tx.accountingSourceLink.findFirst({ where: {
      organizationId, sourceType: posting.sourceType, sourceId: settlementId, postingBatchId: retained.postingBatchId,
      journalEntryId: retained.journalEntryId,
      postingBatch: { organizationId, ...posting, sourceId: settlementId, status: "POSTED" },
      journalEntry: { is: { organizationId, ...posting, sourceId: settlementId, status: "POSTED", postingBatchId: retained.postingBatchId } },
    }, select: { id: true } })
    if (!ledger) throw new ConflictError("The retained commercial agent sale journal requires reconciliation.")
    return retained
  }

  await tx.$queryRaw`SELECT id FROM organization_accounting_settings WHERE "organizationId" = ${organizationId} FOR SHARE`
  const settings = await tx.organizationAccountingSettings.findUnique({ where: { organizationId }, select: {
    accountingEnabled: true, setupStatus: true, baseCurrency: true, roundingScale: true,
  } })
  if (!settings?.accountingEnabled || settings.setupStatus !== "READY" || settings.baseCurrency !== currency) {
    throw new BusinessRuleError("Complete Accounting setup in the settlement currency before posting commercial agent sales.")
  }
  if ([grossAmount, taxAmount, netAmount, costAmount].some(amount => amount.decimalPlaces() > Math.min(settings.roundingScale, 2))) {
    throw new BusinessRuleError("Sale or inventory cost evidence exceeds the configured accounting precision.")
  }
  await lockJournalPostingCatalogInTx(tx, organizationId)
  const period = await getOpenPeriodForDate(organizationId, entryDate, tx)
  const journals = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM journals
    WHERE "organizationId" = ${organizationId} AND type = 'SALES' AND "isActive" AND "isDefault" ORDER BY id LIMIT 2 FOR SHARE`
  if (journals.length !== 1) throw new BusinessRuleError("Configure one active default sales journal before posting commercial agent sales.")
  const saleAccounts = await assertSaleAccounts(tx, organizationId, currency, accounts, taxAmount.gt(0))

  const zero = new D(0), now = new Date()
  const metadata = { ...approval, payloadHash }
  const lines = [
    { accountId: accounts.agentReceivableAccountId, debit: grossAmount, credit: zero, description: "Commercial agent receivable" },
    { accountId: accounts.salesRevenueAccountId, debit: zero, credit: netAmount, description: "Approved agent sales, excluding output tax" },
    ...(taxAmount.gt(0) && accounts.outputTaxAccountId ? [
      { accountId: accounts.outputTaxAccountId, debit: zero, credit: taxAmount, description: "Reviewed output tax" },
    ] : []),
    { accountId: accounts.costOfGoodsSoldAccountId, debit: costAmount, credit: zero, description: "Cost from the approved custody issue" },
    { accountId: accounts.inventoryAssetAccountId, debit: zero, credit: costAmount, description: "Inventory value relieved by the original stock issue" },
  ].filter(line => !line.debit.isZero() || !line.credit.isZero())
  assertBalancedJournalEntry(lines.map(line => ({ ...line, currency })))
  const affectedPeriodIds = await lockJournalPostingClosePeriodsInTx(tx, organizationId, {
    periodId: period.id, entryDate,
    includeLaterPeriods: lines.some(line => saleAccounts.get(line.accountId)?.syscohadaClass?.startsWith("3")),
  })
  const batch = await createLedgerPostingBatch({ organizationId, ...posting, sourceId: settlementId, periodId: period.id, metadata }, tx)
  if (batch.status !== "PENDING" || await tx.journalEntry.findFirst({ where: { organizationId, postingBatchId: batch.id }, select: { id: true } })) {
    throw new ConflictError("A prior commercial agent sale posting requires reconciliation.")
  }
  const entry = await tx.journalEntry.create({ data: {
    organizationId, ...posting, sourceId: settlementId, journalId: journals[0].id, periodId: period.id, postingBatchId: batch.id,
    entryNumber: `CAS-${settlementId}`, entryDate, status: "POSTED", currency, reference: settlement.reference,
    memo: `Commercial agent sales settlement ${settlement.reference}`, createdById: actorId, postedById: actorId, postedAt: now,
    lines: { create: lines.map((line, index) => ({ ...line, organizationId, lineNumber: index + 1, currency,
      exchangeRate: 1, baseDebit: line.debit, baseCredit: line.credit, locationId: settlement.locationId,
      dimensions: { commercialAgentId: settlement.agentId }, metadata: { settlementId, payloadHash },
    })) },
  }, select: { id: true } })
  await tx.ledgerPostingBatch.update({ where: { id: batch.id, organizationId }, data: { status: "POSTED", postedAt: now } })
  await createAccountingSourceLink({ organizationId, sourceType: posting.sourceType, sourceId: settlementId, sourceDate: entryDate,
    sourceNumber: settlement.reference, journalEntryId: entry.id, postingBatchId: batch.id, metadata,
  }, tx, { actorId })
  const result = await tx.commercialAgentSalePosting.create({ data: {
    organizationId, settlementId, grossAmount, netAmount, taxAmount, costAmount, currency, taxEvidenceReference,
    agentReceivableAccountId: accounts.agentReceivableAccountId, depositClearingAccountId: accounts.depositClearingAccountId,
    journalEntryId: entry.id, postingBatchId: batch.id, postedById: actorId, postedAt: now, payloadHash,
  } })
  await recordPostedJournalCloseInvalidationInTx(tx, organizationId, {
    journalEntryId: entry.id, periodId: period.id, affectedPeriodIds, entryDate, correlationId: batch.id,
  }, { actorId, now })
  return result
}
