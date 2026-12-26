import type { Prisma } from "@prisma/client"

export async function receiptCreditSchemaInstalled(tx: Pick<Prisma.TransactionClient, "$queryRaw">) {
  const [row] = await tx.$queryRaw<{ installed: boolean }[]>`
    SELECT to_regclass('customer_receipt_credit_events') IS NOT NULL AS installed`
  return row.installed
}
