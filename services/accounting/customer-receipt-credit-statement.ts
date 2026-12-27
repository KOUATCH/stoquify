import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { receiptCreditSchemaInstalled } from "./customer-receipt-credit-schema"

type CreditOperation = "APPROVE" | "APPLY" | "UNDO" | "REVERSE"
type CreditFact = {
  id: string
  operation: CreditOperation
  effectiveAt: Date
  amount: Prisma.Decimal
  documentId: string | null
}

export function retainedStatementCreditSummary(payload: Prisma.JsonValue) {
  const credit =
    payload && typeof payload === "object" && !Array.isArray(payload) ? payload.customerCredit : undefined
  if (credit === undefined) return {}
  if (
    !credit ||
    typeof credit !== "object" ||
    Array.isArray(credit) ||
    typeof credit.closing !== "string" ||
    !/^\d+\.\d{2}$/.test(credit.closing) ||
    typeof credit.netCustomerBalance !== "string" ||
    !/^-?\d+\.\d{2}$/.test(credit.netCustomerBalance)
  ) {
    throw new ConflictError("The retained statement credit balances require review.")
  }
  return { customerCredit: { closing: credit.closing, netCustomerBalance: credit.netCustomerBalance } }
}

/** Invoice balances are gross receivables. Unapplied receipts are a separate liability. */
export async function statementReceiptCreditInTx(
  tx: Prisma.TransactionClient,
  scope: {
    organizationId: string
    customerId: string
    currency: string
    periodStart: Date
    periodEnd: Date
    generatedAt: Date
  },
  invoiceClosing: Prisma.Decimal,
  limit: number,
) {
  if (!(await receiptCreditSchemaInstalled(tx))) return null
  const facts = Prisma.sql`FROM customer_receipt_credit_events e
    JOIN customer_receipt_credits c ON c.id=e."creditId" AND c."organizationId"=e."organizationId"
    WHERE c."organizationId"=${scope.organizationId} AND c."customerId"=${scope.customerId} AND c.currency=${scope.currency}
      AND e.operation IN ('APPROVE','APPLY','UNDO','REVERSE')
      AND e."createdAt"<=(${scope.generatedAt}::timestamptz AT TIME ZONE 'UTC')`
  const [prior] = await tx.$queryRaw<Array<{ balance: Prisma.Decimal }>>`SELECT
    coalesce(sum(CASE WHEN e.operation IN ('APPROVE','UNDO') THEN e.amount ELSE -e.amount END),0) AS balance
    ${facts} AND e."effectiveAt"<(${scope.periodStart}::timestamptz AT TIME ZONE 'UTC')`
  const rows = await tx.$queryRaw<
    CreditFact[]
  >`SELECT e.id,e.operation,e."effectiveAt",e.amount,e."documentId"
    ${facts} AND e."effectiveAt" BETWEEN (${scope.periodStart}::timestamptz AT TIME ZONE 'UTC') AND (${scope.periodEnd}::timestamptz AT TIME ZONE 'UTC')
    ORDER BY e."effectiveAt",e."createdAt",e.id LIMIT ${limit + 1}`
  if (rows.length > limit)
    throw new BusinessRuleError(
      "Choose a shorter statement period to include every customer credit movement.",
    )
  if (!rows.length && prior.balance.isZero()) return null
  const amounts = {
    APPROVE: new Prisma.Decimal(0),
    APPLY: new Prisma.Decimal(0),
    UNDO: new Prisma.Decimal(0),
    REVERSE: new Prisma.Decimal(0),
  }
  for (const row of rows) amounts[row.operation] = amounts[row.operation].plus(row.amount)
  const closing = prior.balance
    .plus(amounts.APPROVE)
    .minus(amounts.APPLY)
    .plus(amounts.UNDO)
    .minus(amounts.REVERSE)
  if (prior.balance.lt(0) || closing.lt(0))
    throw new ConflictError("The retained customer credit movements require review.")
  return {
    opening: prior.balance.toFixed(2),
    received: amounts.APPROVE.toFixed(2),
    applied: amounts.APPLY.toFixed(2),
    restored: amounts.UNDO.toFixed(2),
    reversed: amounts.REVERSE.toFixed(2),
    closing: closing.toFixed(2),
    netCustomerBalance: invoiceClosing.minus(closing).toFixed(2),
    movements: rows.map((row) => ({
      eventId: row.id,
      operation: row.operation,
      amount: row.amount.toFixed(2),
      effectiveAt: row.effectiveAt.toISOString(),
      documentId: row.documentId,
    })),
  }
}
