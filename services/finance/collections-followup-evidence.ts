import "server-only"
import { Prisma } from "@prisma/client"
import { ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { receivableCreditedAmount } from "@/services/accounting/customer-receivable-credit-balance"
import { invoiceReceiptCreditHistory } from "@/services/accounting/customer-receipt-credit-history"
import { readVerifiedStatementResponseInTx } from "@/services/accounting/customer-statement-response.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { CollectionsFollowupCash, CollectionsFollowupResponse } from "./collections-followup.contract"

type Tx = Prisma.TransactionClient
type Identity = { organizationId: string; customerId: string; documentId: string }
export function collectionsDay(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date)
  const part = (k: string) => parts.find((p) => p.type === k)!.value
  return [part("year"), part("month"), part("day")].join("-")
}
export async function collectionsDocument(tx: Tx, scope: Identity, at: Date) {
  const d = await tx.customerReceivableDocument.findFirst({
    where: {
      id: scope.documentId,
      organizationId: scope.organizationId,
      customerId: scope.customerId,
      issuedAt: { lte: at },
      createdAt: { lte: at },
      customer: { organizationId: scope.organizationId },
    },
    select: {
      id: true,
      customerId: true,
      currency: true,
      documentHash: true,
      documentNumber: true,
      totalAmount: true,
      customer: { select: { name: true } },
      lifecycleStates: {
        where: { organizationId: scope.organizationId, effectiveAt: { lte: at }, createdAt: { lte: at } },
        orderBy: { version: "desc" },
        take: 1,
        select: { status: true, unpaidAmount: true, paidAmount: true, metadata: true, stateHash: true },
      },
    },
  })
  if (!d) throw new NotFoundError("The receivable was not found for this customer.")
  const s = d.lifecycleStates[0]
  if (!s?.stateHash) throw new ConflictError("The receivable is missing its dated balance evidence.")
  const inactive = s.status === "CANCELLED" || s.status === "VOIDED"
  if (
    !inactive &&
    (s.paidAmount.lt(0) ||
      s.unpaidAmount.lt(0) ||
      !s.paidAmount.plus(s.unpaidAmount).plus(receivableCreditedAmount(s.metadata)).eq(d.totalAmount))
  )
    throw new ConflictError("Review the receivable's posted balance.")
  const fullySettled =
    s.status === "PAID" &&
    d.totalAmount.gt(0) &&
    s.paidAmount.eq(d.totalAmount) &&
    s.unpaidAmount.isZero() &&
    receivableCreditedAmount(s.metadata).isZero()
  const invoicePaidByCash = fullySettled &&
    !((await invoiceReceiptCreditHistory(tx, scope.organizationId, [d.id], at, at)).byDocument.get(d.id)?.gt(0))
  return { ...d, openAmount: inactive ? new Prisma.Decimal(0) : s.unpaidAmount, invoicePaidByCash }
}

export async function collectionsResponse(tx: Tx, scope: Identity, actionId: string) {
  const row = await readVerifiedStatementResponseInTx(tx, scope.organizationId, scope.customerId, actionId)
  const result: CollectionsFollowupResponse = {
    id: row.actionId,
    type: row.actionType,
    amount: row.amount,
    promisedFor: row.promisedFor,
    eligible: false,
    reviewReason: null,
  }
  const hold = (reason: string) => ({ ...result, reviewReason: reason })
  if (!row.documentId)
    return hold("The response covers the statement. Review it with the customer before attributing any cash.")
  if (row.documentId !== scope.documentId) throw new NotFoundError("Response not found for this invoice.")
  if (row.current.status === "CANCELLED" || row.current.status === "REJECTED")
    return hold("The customer response was cancelled or rejected.")
  const submittedAt = new Date(row.submittedAt)
  const doc = await collectionsDocument(tx, scope, submittedAt)
  const statement = await tx.customerStatementSnapshot.findFirstOrThrow({
    where: { id: row.statementId, organizationId: scope.organizationId, customerId: scope.customerId },
    select: { statementPayload: true, contentHash: true, currency: true },
  })
  const payload = statement.statementPayload
  const lines =
    payload && typeof payload === "object" && !Array.isArray(payload) && Array.isArray(payload.lines)
      ? payload.lines
      : []
  const matching = lines.filter(
    (l) =>
      l &&
      typeof l === "object" &&
      !Array.isArray(l) &&
      l.customerReceivableDocumentId === doc.id &&
      l.documentHash === doc.documentHash,
  )
  if (
    hashBusinessPayload(payload) !== statement.contentHash ||
    matching.length !== 1 ||
    statement.currency !== doc.currency
  )
    return hold("Review the statement's original invoice and currency evidence.")
  if (new Prisma.Decimal(result.amount).gt(doc.openAmount))
    return hold("The requested amount exceeds the invoice balance when the response was recorded.")
  return { ...result, eligible: true }
}

export async function collectionsCash(
  tx: Tx,
  scope: Identity,
  responseId: string,
  promisedAmount: string,
  timezone: string,
  now: Date,
): Promise<CollectionsFollowupCash> {
  const promise = await tx.customerStatementRecipientAction.findFirstOrThrow({
    where: {
      id: responseId,
      organizationId: scope.organizationId,
      customerReceivableDocumentId: scope.documentId,
      actionType: "PROMISE_TO_PAY",
    },
    select: { createdAt: true, promisedFor: true },
  })
  if (!promise.promisedFor) throw new ConflictError("This promise has no verified deadline.")
  const startDay = collectionsDay(promise.createdAt, timezone),
    deadline = collectionsDay(promise.promisedFor, timezone)
  const [facts] = await tx.$queryRaw<
    {
      invalid: boolean
      byDeadline: string
      afterDeadline: string
      reversed: string
      entryCount: number
      entries: CollectionsFollowupCash["entries"]
    }[]
  >`
  WITH rows AS (
    SELECT a.id,a.amount,s."settlementNumber",
      ((s."settlementDate" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date AS paid_day,
      CASE WHEN s.status='REVERSED' AND s."reversalDate"<= (${now}::timestamptz AT TIME ZONE 'UTC')
        THEN ((s."reversalDate" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date END AS reversed_day,
      s."organizationId"=${scope.organizationId} AND s."customerId"=${scope.customerId} AND s.currency=d.currency
        AND s.status IN ('POSTED','REVERSED') AND e.id IS NOT NULL AND j.id IS NOT NULL AND l.id IS NOT NULL AND st.id IS NOT NULL
        AND (s.status<>'REVERSED' OR (r.id IS NOT NULL AND jr.id IS NOT NULL AND er.id IS NOT NULL AND sr.id IS NOT NULL AND s."reversalDate" IS NOT NULL)) AS valid
    FROM customer_settlement_allocations a JOIN customer_settlements s ON s.id=a."customerSettlementId"
    JOIN customer_receivable_documents d ON d.id=a."customerReceivableDocumentId" AND d."organizationId"=a."organizationId" AND d."customerId"=${scope.customerId}
    LEFT JOIN customer_ledger_entries l ON l.id=a."customerLedgerEntryId" AND l."organizationId"=d."organizationId" AND l."customerId"=d."customerId"
      AND l."referenceType"='CUSTOMER_RECEIVABLE_DOCUMENT' AND l."referenceId"=d.id AND l.type='PAYMENT' AND l.credit=a.amount AND l.debit=0
    LEFT JOIN business_events e ON e.id=s."postedBusinessEventId" AND e."organizationId"=d."organizationId" AND e.status='APPLIED' AND e."sourceId"=s.id AND e."eventType"='customer.settlement.posted'
    LEFT JOIN journal_entries j ON j.id=s."journalEntryId" AND j."organizationId"=d."organizationId" AND j."postingBatchId"=s."ledgerPostingBatchId" AND j."sourceId"=s.id AND j."sourceType"='CUSTOMER_SETTLEMENT' AND j."postingPurpose"='CUSTOMER_SETTLEMENT'
      AND ((s.status='POSTED' AND j.status='POSTED') OR (s.status='REVERSED' AND j.status='REVERSED'))
    LEFT JOIN LATERAL (SELECT st.id FROM customer_receivable_document_states st WHERE st."documentId"=d.id AND st."organizationId"=d."organizationId" AND st."sourceType"='CUSTOMER_SETTLEMENT_ALLOCATION' AND st."sourceId"=a.id LIMIT 1) st ON true
    LEFT JOIN customer_ledger_entries r ON r.id=a."reversalCustomerLedgerEntryId" AND r."organizationId"=d."organizationId" AND r."customerId"=d."customerId"
      AND r."referenceType"='CUSTOMER_RECEIVABLE_DOCUMENT' AND r."referenceId"=d.id AND r.type='PAYMENT_REVERSAL' AND r.debit=a.amount AND r.credit=0
    LEFT JOIN journal_entries jr ON jr.id=s."reversalJournalEntryId" AND jr."organizationId"=d."organizationId" AND jr."postingBatchId"=s."reversalLedgerPostingBatchId" AND jr."sourceId"=s.id AND jr."sourceType"='CUSTOMER_SETTLEMENT' AND jr."postingPurpose"='REVERSAL' AND jr.status='POSTED' AND jr."reversalOfEntryId"=j.id
    LEFT JOIN business_events er ON er.id=s."reversalBusinessEventId" AND er."organizationId"=d."organizationId" AND er.status='APPLIED' AND er."sourceId"=s.id AND er."eventType"='customer.settlement.reversed'
    LEFT JOIN LATERAL (SELECT st.id FROM customer_receivable_document_states st WHERE st."documentId"=d.id AND st."organizationId"=d."organizationId" AND st."sourceType"='CUSTOMER_SETTLEMENT_REVERSAL' AND st."sourceId"=a.id LIMIT 1) sr ON true
    WHERE a."organizationId"=${scope.organizationId} AND a."customerReceivableDocumentId"=${scope.documentId}
      AND s."createdAt">=(${promise.createdAt}::timestamptz AT TIME ZONE 'UTC') AND s."settlementDate"<=(${now}::timestamptz AT TIME ZONE 'UTC')
  ), eligible AS (SELECT * FROM rows WHERE paid_day>=${startDay}::date)
  SELECT coalesce(bool_or(valid IS NOT TRUE),false) invalid,count(*)::int AS "entryCount",
    coalesce(sum(amount) FILTER(WHERE reversed_day IS NULL AND paid_day<=${deadline}::date),0)::numeric(18,2)::text AS "byDeadline",
    coalesce(sum(amount) FILTER(WHERE reversed_day IS NULL AND paid_day>${deadline}::date),0)::numeric(18,2)::text AS "afterDeadline",
    coalesce(sum(amount) FILTER(WHERE reversed_day IS NOT NULL),0)::numeric(18,2)::text AS reversed,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('allocationId',x.id,'settlementNumber',x."settlementNumber",'settlementDate',x.paid_day,
      'amount',x.amount::text,'reversalDate',x.reversed_day) ORDER BY x.paid_day DESC,x.id),'[]'::jsonb) FROM (SELECT * FROM eligible ORDER BY paid_day DESC,id LIMIT 40) x) entries FROM eligible`
  if (facts.invalid)
    throw new ConflictError(
      "Review the invoice's settlement, ledger and reversal evidence before using collection totals.",
    )
  const { invalid: _, ...result } = facts
  const amount = new Prisma.Decimal(promisedAmount)
  return { ...result, fulfilledOnTime: amount.gt(0) && new Prisma.Decimal(facts.byDeadline).gte(amount) }
}
