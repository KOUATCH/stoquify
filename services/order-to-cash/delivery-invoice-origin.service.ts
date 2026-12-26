import "server-only"
import { Prisma } from "@prisma/client"
import { ConflictError, NotFoundError } from "@/services/_shared/action-errors"

export type DeliveryInvoiceOriginEvidence = {
  organizationId: string
  billingOutcomeId: string
  salesOrderId: string
  receivableDocumentId: string
  customerLedgerEntryId: string
  postingBatchId: string
  journalEntryId: string
  fiscalDocumentId: string | null
}

type InvoiceOriginCheck = {
  billingOutcomeId: string
  salesOrderId: string
  invoiceNumber: string
  reviewReason: string | null
  retained: boolean
}

/** Internal migration/review input. The caller supplies its authorized organization. */
export async function inspectDeliveryInvoiceOriginsInTx(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    after?: string
    limit?: number
  },
) {
  const limit = Math.min(200, Math.max(1, input.limit ?? 100))
  return tx.$queryRaw<InvoiceOriginCheck[]>(Prisma.sql`
    SELECT c."billingOutcomeId", c."salesOrderId", c."invoiceNumber", c."reviewReason", o."billingOutcomeId" IS NOT NULL AS retained
    FROM delivery_invoice_origin_candidates c LEFT JOIN delivery_invoice_origins o ON o."billingOutcomeId"=c."billingOutcomeId" AND o."organizationId"=c."organizationId"
    WHERE c."organizationId"=${input.organizationId} ${input.after ? Prisma.sql`AND c."billingOutcomeId">${input.after}` : Prisma.empty}
    ORDER BY c."billingOutcomeId" LIMIT ${limit}`)
}

/** Read original statutory IDs, including a later authorized issuance, without changing either document. */
export async function readDeliveryInvoiceFiscalIdsInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  billingOutcomeIds: readonly string[],
) {
  if (!billingOutcomeIds.length) return new Map<string, string>()
  const rows = await tx.$queryRaw<{ billingOutcomeId: string; fiscalDocumentId: string }[]>(Prisma.sql`
    SELECT "billingOutcomeId","fiscalDocumentId" FROM delivery_invoice_origin_candidates
    WHERE "organizationId"=${organizationId} AND "billingOutcomeId" IN (${Prisma.join([...new Set(billingOutcomeIds)])})
      AND "reviewReason" IS NULL AND "fiscalDocumentId" IS NOT NULL`)
  return new Map(rows.map((row) => [row.billingOutcomeId, row.fiscalDocumentId]))
}

/** Call inside the authorized billing transaction after writing its original accounting references. */
export async function retainDeliveryInvoiceOriginInTx(
  tx: Prisma.TransactionClient,
  input: { organizationId: string; billingOutcomeId: string },
) {
  const locked = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM delivery_billing_outcomes WHERE "organizationId"=${input.organizationId} AND id=${input.billingOutcomeId} FOR UPDATE`
  if (!locked.length) throw new NotFoundError("Trade invoice was not found in this organization.")
  const [candidate] = await tx.$queryRaw<(DeliveryInvoiceOriginEvidence & { reviewReason: string | null })[]>`
    SELECT "organizationId","billingOutcomeId","salesOrderId","receivableDocumentId","customerLedgerEntryId","postingBatchId","journalEntryId","fiscalDocumentId","reviewReason"
    FROM delivery_invoice_origin_candidates WHERE "organizationId"=${input.organizationId} AND "billingOutcomeId"=${input.billingOutcomeId}`
  if (!candidate || candidate.reviewReason)
    throw new ConflictError(
      "Trade invoice requires Finance review. " +
        (candidate?.reviewReason ?? "Original evidence is unavailable."),
    )
  const { reviewReason: _reason, ...proof } = candidate
  await tx.$executeRaw`INSERT INTO delivery_invoice_origins ("organizationId","billingOutcomeId","salesOrderId","receivableDocumentId","customerLedgerEntryId","postingBatchId","journalEntryId","fiscalDocumentId")
    VALUES (${proof.organizationId},${proof.billingOutcomeId},${proof.salesOrderId},${proof.receivableDocumentId},${proof.customerLedgerEntryId},${proof.postingBatchId},${proof.journalEntryId},${proof.fiscalDocumentId})
    ON CONFLICT ("billingOutcomeId") DO NOTHING`
  return proof
}
