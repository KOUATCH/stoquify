import { Prisma } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError, IdempotencyConflictError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { requestInvoiceOnlyCreditSchema } from "./invoice-only-credit-contracts"

export const invoiceCreditRequestEvent = "purchase.invoice_only_credit.requested"
export const invoiceCreditPostedEvent = "purchase.invoice_only_credit.posted"

const requestPayloadSchema = z.object({
  version: z.literal(1),
  command: requestInvoiceOnlyCreditSchema,
  commandHash: z.string(),
  organizationId: z.string(),
  invoiceId: z.string(),
  supplierId: z.string(),
  invoiceNumber: z.string(),
  preparedById: z.string(),
  currency: z.string(),
  subtotal: z.string(),
  taxAmount: z.string(),
  total: z.string(),
}).strict()

export type InvoiceOnlyCreditRequestEvidence = z.infer<typeof requestPayloadSchema>
type Event = Prisma.BusinessEventGetPayload<Record<string, never>>
type InvoiceCredit = Prisma.SupplierInvoiceCreditGetPayload<{ include: { lines: true } }>
type Reader = Pick<Prisma.TransactionClient, "businessEvent" | "ledgerPostingBatch" | "journalEntry" | "accountingSourceLink" | "supplierLedgerEntry">

function invalid() {
  return new BusinessRuleError("Invoice-only credit evidence requires review.", "INVOICE_EVIDENCE_REQUIRED")
}

function applied(event: Event | null, organizationId: string, eventType: string) {
  return event && event.organizationId === organizationId && event.eventType === eventType &&
    event.eventSource === "INTERNAL" && event.schemaVersion === 1 && event.status === "APPLIED" &&
    !!event.processedAt && event.payloadHash === hashBusinessPayload(event.payload)
}

export function parseInvoiceCreditRequest(event: Event | null, organizationId: string) {
  if (!event || !applied(event, organizationId, invoiceCreditRequestEvent) || event.sourceType !== "SUPPLIER_INVOICE") throw invalid()
  const parsed = requestPayloadSchema.safeParse(event.payload)
  if (!parsed.success) throw invalid()
  const payload = parsed.data
  if (payload.organizationId !== organizationId || payload.invoiceId !== event.sourceId ||
    payload.invoiceId !== payload.command.draft.invoiceId || payload.preparedById !== event.actorId ||
    payload.command.draft.documentHash !== event.documentHash ||
    payload.commandHash !== hashBusinessPayload({ actorId: payload.preparedById, command: payload.command })) throw invalid()
  return payload
}

export function invoiceOnlyCreditResult(row: InvoiceCredit) {
  return {
    id: row.id, organizationId: row.organizationId, supplierId: row.supplierId,
    invoiceId: row.supplierInvoiceId, requestEventId: row.requestEventId,
    creditNumber: row.creditNumber, documentHash: row.documentHash,
    creditDate: row.creditDate.toISOString(), currency: row.currency,
    subtotal: row.subtotal.toFixed(2), taxAmount: row.taxAmount.toFixed(2), total: row.total.toFixed(2),
    preparedById: row.preparedById, postedById: row.postedById, journalEntryId: row.journalEntryId,
    ledgerPostingBatchId: row.ledgerPostingBatchId,
    lines: row.lines.map(line => ({ invoiceLineId: line.supplierInvoiceLineId, net: line.netAmount.toFixed(2), tax: line.taxAmount.toFixed(2) }))
      .sort((a, b) => a.invoiceLineId.localeCompare(b.invoiceLineId)),
  }
}

/** A posted amount is usable by payments and closing only with its own lasting
 * request, journal, accounting link and supplier subledger credit. */
export async function assertInvoiceOnlyCreditEvidence(tx: Reader, row: InvoiceCredit, expectedCommandHash?: string) {
  const key = { organizationId: row.organizationId, sourceType: "SUPPLIER_INVOICE_CREDIT" as const, sourceId: row.id }
  const [request, event, batches, journals, links, movements] = await Promise.all([
    tx.businessEvent.findFirst({ where: { id: row.requestEventId, organizationId: row.organizationId } }),
    tx.businessEvent.findFirst({ where: { id: row.postedBusinessEventId, organizationId: row.organizationId } }),
    tx.ledgerPostingBatch.findMany({ where: key, take: 2 }),
    tx.journalEntry.findMany({ where: key, include: { lines: { include: { account: { select: { mappingKey: true, organizationId: true } } } } }, take: 2 }),
    tx.accountingSourceLink.findMany({ where: key, take: 2 }),
    tx.supplierLedgerEntry.findMany({ where: { organizationId: row.organizationId, referenceType: "SUPPLIER_INVOICE_CREDIT", referenceId: row.id }, take: 2 }),
  ])
  const source = parseInvoiceCreditRequest(request, row.organizationId)
  if (!event || !applied(event, row.organizationId, invoiceCreditPostedEvent) || event.sourceType !== key.sourceType ||
    event.sourceId !== row.id || event.actorId !== row.postedById || event.documentHash !== row.documentHash ||
    event.postingBatchId !== row.ledgerPostingBatchId || source.invoiceId !== row.supplierInvoiceId ||
    source.supplierId !== row.supplierId || source.preparedById !== row.preparedById ||
    row.preparedById === row.postedById || source.currency !== row.currency || source.total !== row.total.toFixed(2)) throw invalid()
  const result = invoiceOnlyCreditResult(row)
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : null
  const draft = source.command.draft
  if (!payload || !("result" in payload) || hashBusinessPayload(payload.result) !== hashBusinessPayload(result) ||
    draft.creditNumber !== row.creditNumber || draft.documentHash !== row.documentHash || draft.reason !== row.reason ||
    draft.creditDate !== row.creditDate.toISOString().slice(0, 10) ||
    hashBusinessPayload(draft.lines) !== hashBusinessPayload(result.lines) ||
    !row.total.gt(0) || !row.subtotal.plus(row.taxAmount).eq(row.total) ||
    !row.lines.length || row.lines.some(line => line.organizationId !== row.organizationId)) throw invalid()

  const batch = batches[0], journal = journals[0], link = links[0], movement = movements[0]
  if ([batches, journals, links, movements].some(values => values.length !== 1) ||
    batch.id !== row.ledgerPostingBatchId || batch.status !== "POSTED" || !batch.postedAt || batch.reversedAt ||
    batch.postingPurpose !== "SUPPLIER_INVOICE_CREDIT" ||
    journal.id !== row.journalEntryId || journal.postingBatchId !== batch.id || journal.periodId !== batch.periodId ||
    journal.currency !== row.currency || journal.entryDate.getTime() !== row.creditDate.getTime() ||
    journal.status !== "POSTED" || !journal.postedAt || journal.reversedAt ||
    link.postingBatchId !== batch.id || link.journalEntryId !== journal.id || link.sourceNumber !== row.creditNumber ||
    link.sourceDate?.getTime() !== row.creditDate.getTime() ||
    movement.supplierId !== row.supplierId || movement.type !== "CREDIT_NOTE" ||
    movement.entryDate.getTime() !== row.creditDate.getTime() || !movement.debit.eq(0) || !movement.credit.eq(row.total)) throw invalid()
  const expected = new Map<string, { debit: Prisma.Decimal | number; credit: Prisma.Decimal | number }>([
    ["ACCOUNTS_PAYABLE", { debit: row.total, credit: 0 }],
    ["INVENTORY_VARIANCE", { debit: 0, credit: row.subtotal }],
    ["INPUT_VAT", { debit: 0, credit: row.taxAmount }],
  ])
  if (journal.lines.some(line => line.organizationId !== row.organizationId || line.account.organizationId !== row.organizationId ||
    line.supplierId !== row.supplierId || line.currency !== row.currency || !expected.has(line.account.mappingKey ?? "")) ||
    [...expected].some(([mapping, amounts]) => {
      const lines = journal.lines.filter(line => line.account.mappingKey === mapping)
      return !lines.reduce((sum, line) => sum.plus(line.debit), new Prisma.Decimal(0)).eq(amounts.debit) ||
        !lines.reduce((sum, line) => sum.plus(line.credit), new Prisma.Decimal(0)).eq(amounts.credit)
    })) throw invalid()
  if (expectedCommandHash !== undefined && (!("commandHash" in payload) || payload.commandHash !== expectedCommandHash)) {
    throw new IdempotencyConflictError()
  }
  return result
}

export async function readInvoiceOnlyCreditConsumption(
  tx: Reader & Pick<Prisma.TransactionClient, "supplierInvoiceCredit">,
  invoice: { id: string; organizationId: string; supplierId: string; currency: string },
) {
  const credits = await tx.supplierInvoiceCredit.findMany({
    where: { organizationId: invoice.organizationId, supplierInvoiceId: invoice.id }, include: { lines: true },
  })
  const amounts = new Map<string, { net: Prisma.Decimal; tax: Prisma.Decimal }>()
  for (const credit of credits) {
    if (credit.currency !== invoice.currency || credit.supplierId !== invoice.supplierId) throw invalid()
    await assertInvoiceOnlyCreditEvidence(tx, credit)
    for (const line of credit.lines) {
      const current = amounts.get(line.supplierInvoiceLineId) ?? { net: new Prisma.Decimal(0), tax: new Prisma.Decimal(0) }
      amounts.set(line.supplierInvoiceLineId, { net: current.net.plus(line.netAmount), tax: current.tax.plus(line.taxAmount) })
    }
  }
  return amounts
}
