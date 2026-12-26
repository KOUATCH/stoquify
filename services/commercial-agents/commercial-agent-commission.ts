import "server-only"

import { Prisma } from "@prisma/client"
import { commissionBalance, currentSale, orderedControls } from "./commercial-agent-balances"
import { db } from "@/prisma/db"
import { dailySalesPeriod } from "@/services/analytics/daily-sales-period"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"

type CommissionAllocation = {
  id: string
  evidenceJournalLineId: string
  journalEntryId: string
  postingBatchId: string
  verifiedAt: Date
  amount: Prisma.Decimal
}

type CommissionSale = {
  id: string
  settlementId: string
  journalEntryId: string
  postingBatchId: string
  grossAmount: Prisma.Decimal
  netAmount: Prisma.Decimal
  taxAmount: Prisma.Decimal
  correctionId?: string
  allocations: CommissionAllocation[]
}

type CalculateInput = {
  organizationId: string
  actorId: string
  agentId: string
  month: string
  ratePercent: string
}

function commissionRate(value: string) {
  if (!/^\d{1,3}(\.\d{1,4})?$/.test(value)) {
    throw new BusinessRuleError("Enter a commission percent from 0 to 100 with up to four decimal places.")
  }
  const rate = new Prisma.Decimal(value)
  if (rate.gt(100)) throw new BusinessRuleError("The commission percent cannot exceed 100.")
  return rate
}

export function commercialAgentCommissionPeriod(month: string, timezone: string, now = new Date()) {
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) || month >= "9999-12") {
    throw new BusinessRuleError("Choose a valid commission month.")
  }
  const firstDay = `${month}-01`
  const nextMonth = new Date(`${firstDay}T00:00:00.000Z`)
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1)
  const { calendarDate, start } = dailySalesPeriod(firstDay, timezone, now)
  const end = dailySalesPeriod(nextMonth.toISOString().slice(0, 10), timezone, now).start
  if (end > now) throw new BusinessRuleError("Calculate commissions after the selected month has ended in the organization timezone.")
  return { calendarDate, start, end }
}

/** A sale earns once, in the month its gross balance is fully verified. */
export function calculateCommissionFromCollections(input: {
  start: Date
  end: Date
  ratePercent: string
  scale: number
  sales: CommissionSale[]
}) {
  const rate = commissionRate(input.ratePercent)
  const netScale = 2
  if (!Number.isInteger(input.scale) || input.scale < 0 || input.scale > netScale) {
    throw new BusinessRuleError("Set an Accounting rounding scale from 0 to 2 before calculating commissions.")
  }
  const recordedAllocations = new Set<string>()
  const lines = [...input.sales].sort((left, right) => left.id.localeCompare(right.id)).flatMap(sale => {
    const amounts = [sale.grossAmount, sale.netAmount, sale.taxAmount]
    if (amounts.some(amount => !amount.isFinite() || amount.lt(0) || amount.decimalPlaces() > netScale)
        || !sale.netAmount.plus(sale.taxAmount).eq(sale.grossAmount)) {
      throw new ConflictError("A sale has inconsistent posted gross, net, and tax amounts.")
    }

    let verified = new Prisma.Decimal(0)
    const proof = [...sale.allocations].sort((left, right) => left.verifiedAt.getTime() - right.verifiedAt.getTime() || left.id.localeCompare(right.id))
    for (const allocation of proof) {
      if (recordedAllocations.has(allocation.id) || !Number.isFinite(allocation.verifiedAt.getTime())
          || !allocation.amount.isFinite() || !allocation.amount.gt(0) || allocation.amount.decimalPlaces() > netScale) {
        throw new ConflictError("A verified collection amount is invalid or repeated.")
      }
      recordedAllocations.add(allocation.id)
      if (allocation.verifiedAt < input.end) verified = verified.plus(allocation.amount)
    }
    if (verified.gt(sale.grossAmount)) throw new ConflictError("Verified collections exceed the sale’s posted balance.")
    const eligibleProof = proof.filter(allocation => allocation.verifiedAt < input.end)
    const paidAt = eligibleProof.at(-1)?.verifiedAt
    if (!paidAt || paidAt < input.start || !sale.netAmount.gt(0) || !verified.eq(sale.grossAmount)) return []

    return [{
      ...(sale.correctionId ? { correctionId: sale.correctionId } : {}),
      salePostingId: sale.id,
      settlementId: sale.settlementId,
      journalEntryId: sale.journalEntryId,
      postingBatchId: sale.postingBatchId,
      grossAmount: sale.grossAmount.toFixed(netScale),
      netAmount: sale.netAmount.toFixed(netScale),
      taxAmount: sale.taxAmount.toFixed(netScale),
      verifiedAt: paidAt.toISOString(),
      allocations: eligibleProof.map(allocation => ({
        id: allocation.id,
        evidenceJournalLineId: allocation.evidenceJournalLineId,
        journalEntryId: allocation.journalEntryId,
        postingBatchId: allocation.postingBatchId,
        amount: allocation.amount.toFixed(netScale),
        verifiedAt: allocation.verifiedAt.toISOString(),
      })),
    }]
  })

  const netSales = lines.reduce((total, line) => total.plus(line.netAmount), new Prisma.Decimal(0))
  if (netSales.decimalPlaces() > input.scale) {
    throw new BusinessRuleError("The posted net sales exceed the configured Accounting precision.")
  }
  const commissionAmount = netSales.times(rate).div(100).toDecimalPlaces(input.scale, Prisma.Decimal.ROUND_HALF_UP)
  if (netSales.gte("1000000000000") || commissionAmount.gte("1000000000000")) {
    throw new BusinessRuleError("The calculated statement exceeds the supported amount range.")
  }
  return { rate, netSales, commissionAmount, lines }
}

const journalFields = {
  id: true, organizationId: true, currency: true, status: true, postingBatchId: true, postedAt: true,
  sourceType: true, sourceId: true, postingPurpose: true, reversalOfEntryId: true, reversedAt: true,
} as const
const batchFields = {
  id: true, organizationId: true, status: true, sourceType: true, sourceId: true, postingPurpose: true, postedAt: true, reversedAt: true,
} as const

async function loadCommissionSales(tx: Prisma.TransactionClient, input: CalculateInput, currency: string, start: Date, end: Date) {
  const sales = await tx.commercialAgentSalePosting.findMany({
    where: {
      organizationId: input.organizationId,
      settlement: { organizationId: input.organizationId, agentId: input.agentId, status: "APPROVED" },
      allocations: { some: { organizationId: input.organizationId, verifiedAt: { gte: start, lt: end } } },
    },
    select: {
      id: true, settlementId: true, currency: true, grossAmount: true, netAmount: true, taxAmount: true,
      controls: orderedControls, postingBatchId: true, journalEntryId: true, depositClearingAccountId: true,
      journalEntry: { select: journalFields }, postingBatch: { select: batchFields },
      allocations: {
        where: { verifiedAt: { lt: end } },
        select: {
          id: true, organizationId: true, amount: true, currency: true, verifiedAt: true,
          evidenceJournalLineId: true, journalEntryId: true, postingBatchId: true,
          journalEntry: { select: journalFields }, postingBatch: { select: batchFields },
          evidenceJournalLine: { select: {
            organizationId: true, accountId: true, currency: true, credit: true, debit: true,
            baseCredit: true, baseDebit: true, exchangeRate: true,
            journalEntry: { select: { ...journalFields, postingBatch: { select: batchFields },
              lines: { select: { customerId: true, supplierId: true, itemId: true } },
            } },
          } },
        },
      },
    },
  })
  const postedBatch = (batch: { organizationId: string; status: string; postedAt: Date | null; reversedAt: Date | null }) => (
    batch.organizationId === input.organizationId && batch.status === "POSTED" && batch.postedAt !== null && batch.reversedAt === null
  )
  const postedJournal = (journal: { organizationId: string; status: string; currency: string; postedAt: Date | null; reversalOfEntryId: string | null; reversedAt: Date | null }) => (
    journal.organizationId === input.organizationId && journal.status === "POSTED" && journal.currency === currency
    && journal.postedAt !== null && journal.reversalOfEntryId === null && journal.reversedAt === null
  )
  type PostingSource = { sourceType: string | null; sourceId: string | null; postingPurpose: string | null }
  const matchesSource = (record: PostingSource, type: string, id: string, purpose: string) => (
    record.sourceType === type && record.sourceId === id && record.postingPurpose === purpose
  )
  function linkedPosting(record: typeof sales[number] | typeof sales[number]["allocations"][number], type: string, id: string, purpose: string) {
    return record.currency === currency && postedJournal(record.journalEntry) && postedBatch(record.postingBatch)
      && record.journalEntry.id === record.journalEntryId && record.postingBatch.id === record.postingBatchId
      && record.journalEntry.postingBatchId === record.postingBatchId
      && matchesSource(record.journalEntry, type, id, purpose) && matchesSource(record.postingBatch, type, id, purpose)
  }
  for (const sale of sales) {
    if (!linkedPosting(sale, "COMMERCIAL_AGENT_SETTLEMENT", sale.settlementId, "SALES_INVOICE")) {
      throw new ConflictError("A commission source sale requires current posted ledger evidence in the Accounting base currency.")
    }
    for (const allocation of sale.allocations) {
      const evidence = allocation.evidenceJournalLine
      const receipt = evidence.journalEntry
      const receiptBatch = receipt.postingBatch
      if (allocation.organizationId !== input.organizationId
          || !linkedPosting(allocation, "COMMERCIAL_AGENT_DEPOSIT", allocation.id, "PAYMENT_RECEIPT")
          || evidence.organizationId !== input.organizationId || evidence.accountId !== sale.depositClearingAccountId
          || evidence.currency !== currency || !evidence.debit.isZero() || !evidence.credit.eq(allocation.amount)
          || !evidence.baseDebit?.isZero() || !evidence.baseCredit?.eq(allocation.amount) || !evidence.exchangeRate.eq(1)
          || receipt.lines.length !== 2 || receipt.lines.some(line => line.customerId || line.supplierId || line.itemId)
          || !postedJournal(receipt) || !matchesSource(receipt, "MANUAL", receipt.id, "MANUAL_JOURNAL")
          || !receiptBatch || receiptBatch.id !== receipt.postingBatchId || !postedBatch(receiptBatch)
          || !matchesSource(receiptBatch, "MANUAL", receipt.id, "MANUAL_JOURNAL")) {
        throw new ConflictError("A verified collection requires current posted receipt and reclassification evidence in the Accounting base currency.")
      }
    }
  }
  return sales.map(sale => {
    const balance = currentSale(sale)
    return { ...sale, ...balance, correctionId: balance.correction?.id }
  })
}

export async function previewAgentCommission(tx: Prisma.TransactionClient, input: CalculateInput) {
  commissionRate(input.ratePercent)
  const org = await tx.organization.findUnique({ where: { id: input.organizationId }, select: { timezone: true } })
  const accounting = await tx.organizationAccountingSettings.findUnique({
    where: { organizationId: input.organizationId },
    select: { accountingEnabled: true, setupStatus: true, baseCurrency: true, roundingMode: true, roundingScale: true },
  })
  if (!org || !accounting?.accountingEnabled || accounting.setupStatus !== "READY" || !/^[A-Z]{3}$/.test(accounting.baseCurrency) || accounting.roundingMode !== "HALF_UP") {
    throw new BusinessRuleError("Complete Accounting currency and half-up rounding setup before calculating commissions.")
  }

  const period = commercialAgentCommissionPeriod(input.month, org.timezone)
  const sales = await loadCommissionSales(tx, input, accounting.baseCurrency, period.start, period.end)
  const calculation = calculateCommissionFromCollections({ ...period, ratePercent: input.ratePercent, scale: accounting.roundingScale, sales })
  const scope = { organizationId: input.organizationId, agentId: input.agentId, month: period.calendarDate }
  if (calculation.lines.length) {
    // A later timezone change can shift an earned sale across a month boundary.
    // Reserve the sale using the retained proof across this agent's statements.
    const previouslyEarned = await tx.$queryRaw<{ id: string }[]>`
      SELECT cs.id FROM commercial_agent_commission_statements cs
      WHERE cs."organizationId" = ${scope.organizationId} AND cs."agentId" = ${scope.agentId}
        AND cs.month <> ${`${input.month}-01`}::date
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE((SELECT c.proof FROM commercial_agent_finance_controls c
            WHERE c."statementId"=cs.id AND c.operation='REVISE' AND c.status='APPROVED'
            ORDER BY c.revision DESC LIMIT 1),cs."sourceEvidence")->'lines') AS evidence(value)
          WHERE evidence.value->>'salePostingId' IN (${Prisma.join(calculation.lines.map(line => line.salePostingId))})
        )
      LIMIT 1`
    if (previouslyEarned.length) throw new ConflictError("A commission source was already retained in a different month.")
  }
  const proof = {
    version: 1,
    earningBasis: "FULL_VERIFIED_GROSS_COLLECTION",
    currency: accounting.baseCurrency,
    timezone: org.timezone,
    start: period.start.toISOString(),
    end: period.end.toISOString(),
    roundingMode: accounting.roundingMode,
    roundingScale: accounting.roundingScale,
    ratePercent: calculation.rate.toFixed(4),
    lines: calculation.lines,
  }
  const pendingSales = sales.flatMap(sale => sale.controls.filter(c => c.status === "PENDING").map(c => c.id)).sort()
  return { scope, accounting, calculation, proof, pendingSales }
}

export async function calculateCommercialAgentCommission(
  input: CalculateInput, client = db, authorize?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  commissionRate(input.ratePercent)
  return client.$transaction(async tx => {
    await authorize?.(tx)
    // Finance and custody commands lock the scoped agent first. This keeps the closed-month proof and retained statement consistent.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM commercial_agents WHERE "organizationId" = ${input.organizationId} AND id = ${input.agentId} FOR UPDATE`
    if (locked.length !== 1) throw new NotFoundError("Commercial agent not found.")

    const { scope, accounting, calculation, proof, pendingSales } = await previewAgentCommission(tx, input)
    if (pendingSales.length) throw new ConflictError("Review pending sale and deposit decisions before calculating commissions.")
    const original = await tx.commercialAgentCommissionStatement.findFirst({ where: scope, include: { controls: orderedControls } })
    const retained = original && { ...original, ...commissionBalance(original) }
    if (retained && (!retained.ratePercent.eq(calculation.rate) || !retained.netSales.eq(calculation.netSales)
        || !retained.commissionAmount.eq(calculation.commissionAmount) || retained.currency !== accounting.baseCurrency
        || hashBusinessPayload(retained.sourceEvidence) !== hashBusinessPayload(proof))) {
      throw new ConflictError("A retained commission statement differs from this rate or source evidence. Review the retained statement before correcting it.")
    }

    const statement = retained ?? await tx.commercialAgentCommissionStatement.create({
      data: {
        ...scope,
        currency: accounting.baseCurrency,
        ratePercent: calculation.rate,
        netSales: calculation.netSales,
        commissionAmount: calculation.commissionAmount,
        createdById: input.actorId,
        sourceEvidence: proof,
      },
    })
    return {
      id: statement.id,
      agentId: statement.agentId,
      month: statement.month.toISOString().slice(0, 7),
      currency: statement.currency,
      ratePercent: statement.ratePercent.toFixed(4),
      netSales: statement.netSales.toFixed(2),
      commissionAmount: statement.commissionAmount.toFixed(2),
      eligibleSettlementCount: calculation.lines.length,
      createdAt: statement.createdAt.toISOString(),
    }
  })
}
