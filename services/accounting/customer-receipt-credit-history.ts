import { Prisma } from "@prisma/client"
import { receiptCreditSchemaInstalled } from "./customer-receipt-credit-schema"

/** A credit application settles an invoice from money already received. It is not a second cash receipt. */
export async function invoiceReceiptCreditHistory(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  organizationId: string,
  documentIds: string[],
  asOf: Date,
  recordedThrough: Date,
) {
  const byDocument = new Map<string, Prisma.Decimal>()
  const byLedgerEntry = new Map<string, "APPLY" | "UNDO">()
  if (documentIds.length && (await receiptCreditSchemaInstalled(tx))) {
    const rows = await tx.$queryRaw<
      { documentId: string; ledgerId: string; operation: "APPLY" | "UNDO"; amount: Prisma.Decimal }[]
    >`
      SELECT e."documentId",e."customerLedgerEntryId" AS "ledgerId",e.operation,e.amount
      FROM customer_receipt_credit_events e
      WHERE e."organizationId"=${organizationId} AND e."documentId"=ANY(${documentIds}::text[])
        AND e.operation IN ('APPLY','UNDO') AND e."effectiveAt"<=(${asOf}::timestamptz AT TIME ZONE 'UTC')
        AND e."createdAt"<=(${recordedThrough}::timestamptz AT TIME ZONE 'UTC')`
    for (const row of rows) {
      const amount = byDocument.get(row.documentId) ?? new Prisma.Decimal(0)
      byDocument.set(
        row.documentId,
        row.operation === "APPLY" ? amount.plus(row.amount) : amount.minus(row.amount),
      )
      byLedgerEntry.set(row.ledgerId, row.operation)
    }
  }
  return { byDocument, byLedgerEntry }
}
