import "server-only"

import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { lockJournalPostingCatalogInTx, lockJournalPostingClosePeriodsInTx } from "@/services/accounting/journal-posting-order.service"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { createAPLedgerPosting, resolveAPCountryPackStatus } from "./ap-control.service"
import { invoiceLineNet } from "./invoice-commercial-basis"
import { invoiceOnlyCreditAuthority } from "./invoice-only-credit-authority"
import { invoicePreparationScopeSchema, type InvoicePreparationScope } from "./invoice-preparation-authority"
import { readSupplierCreditAllocationProof } from "./supplier-credit-allocation"
import { readSupplierPaymentBalances, refreshSupplierInvoiceBalanceStatus } from "./supplier-payment-balance"
import {
  assertInvoiceOnlyCreditEvidence, invoiceCreditPostedEvent, invoiceCreditRequestEvent,
  invoiceOnlyCreditResult, parseInvoiceCreditRequest,
} from "./invoice-only-credit-evidence"
import {
  approveInvoiceOnlyCreditSchema, invoiceOnlyCreditDraftSchema, requestInvoiceOnlyCreditSchema,
  type ApproveInvoiceOnlyCredit, type InvoiceOnlyCreditDraft, type InvoiceOnlyCreditPreview, type InvoiceOnlyCreditStage,
  type RequestInvoiceOnlyCredit,
} from "./invoice-only-credit-contracts"

const sourceType = "SUPPLIER_INVOICE_CREDIT" as const
const opening = () => new Prisma.Decimal(0)
const normalizeNumber = (number: string) => number.trim().replace(/\s+/g, " ").toUpperCase()
const date = (value: string) => new Date(`${value}T00:00:00Z`)
const requestKey = (reference: string) => `invoice-only-credit:request:${reference}`
const postKey = (reference: string) => `invoice-only-credit:approve:${reference}`

function normalizeDraft(draft: InvoiceOnlyCreditDraft): InvoiceOnlyCreditDraft {
  return { ...draft, lines: draft.lines.map(line => ({
    ...line, net: new Prisma.Decimal(line.net).toFixed(2), tax: new Prisma.Decimal(line.tax).toFixed(2),
  })).sort((a, b) => a.invoiceLineId.localeCompare(b.invoiceLineId)) }
}

async function transaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(work, { timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    } catch (error) {
      const retry = error instanceof Prisma.PrismaClientKnownRequestError &&
        (["P2034", "P2002"].includes(error.code) || (error.code === "P2010" && ["40001", "40P01"].includes(String(error.meta?.code))))
      if (!retry) throw error
      if (attempt >= 2) throw new ConflictError("Concurrent AP changes interrupted this credit. Retry the same confirmation.")
    }
  }
}

async function lockInvoice(tx: Prisma.TransactionClient, organizationId: string, invoiceId: string) {
  // Invoice correction and return credit writers both lock supplier then invoice.
  await tx.$queryRaw`SELECT s.id FROM suppliers s JOIN supplier_invoices i ON i."supplierId" = s.id WHERE i.id = ${invoiceId} AND i."organizationId" = ${organizationId} AND s."organizationId" = ${organizationId} FOR UPDATE OF s`
  await tx.$queryRaw`SELECT id FROM supplier_invoices WHERE id = ${invoiceId} AND "organizationId" = ${organizationId} FOR UPDATE`
}

const invoiceInclude = {
  lines: { orderBy: { id: "asc" }, take: 51 },
  supplier: { select: { id: true, name: true, organizationId: true, isActive: true, deletedAt: true, currentBalance: true } },
} satisfies Prisma.SupplierInvoiceInclude
type Invoice = Prisma.SupplierInvoiceGetPayload<{ include: typeof invoiceInclude }>

async function readInvoice(tx: Prisma.TransactionClient, organizationId: string, invoiceId: string) {
  const invoice = await tx.supplierInvoice.findFirst({ where: { id: invoiceId, organizationId, deletedAt: null }, include: invoiceInclude })
  if (!invoice || invoice.supplier.organizationId !== organizationId) throw new NotFoundError("Posted supplier invoice is unavailable.")
  if (invoice.status !== "POSTED" || !invoice.postedAt || !invoice.postedBusinessEventId || !invoice.ledgerPostingBatchId ||
    !invoice.createdById || !invoice.approvedById || invoice.createdById === invoice.approvedById ||
    !invoice.amountPaid.eq(0) || !invoice.supplier.isActive || invoice.supplier.deletedAt ||
    invoice.lines.length < 1 || invoice.lines.length > 50 || invoice.lines.some(line => line.organizationId !== organizationId)) {
    throw new BusinessRuleError("Select a verified posted invoice without payment or settlement effects.", "INVOICE_EVIDENCE_REQUIRED")
  }
  const allocations = await tx.supplierPaymentAllocation.count({ where: { organizationId, supplierInvoiceId: invoice.id } })
  if (allocations) throw new BusinessRuleError("Resolve this invoice's payment allocation before recording an invoice-only credit.")
  return invoice
}

async function postedSource(tx: Prisma.TransactionClient, invoice: Invoice) {
  const source = { organizationId: invoice.organizationId, sourceType: "SUPPLIER_INVOICE" as const, sourceId: invoice.id }
  const [event, batch, journals, links, ledger] = await Promise.all([
    tx.businessEvent.findFirst({ where: { organizationId: invoice.organizationId, id: invoice.postedBusinessEventId! } }),
    tx.ledgerPostingBatch.findFirst({ where: { ...source, id: invoice.ledgerPostingBatchId!, postingPurpose: "SUPPLIER_INVOICE", status: "POSTED", reversedAt: null } }),
    tx.journalEntry.findMany({ where: source, take: 2, include: { lines: { include: { account: { select: { mappingKey: true, organizationId: true } } } } } }),
    tx.accountingSourceLink.findMany({ where: source, take: 2 }),
    tx.supplierLedgerEntry.findMany({ where: { organizationId: invoice.organizationId, referenceType: "SUPPLIER_INVOICE", referenceId: invoice.id }, take: 2 }),
  ])
  const journal = journals[0], link = links[0], movement = ledger[0]
  const document = event?.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : null
  if (!event || event.eventSource !== "INTERNAL" || event.eventType !== "purchase.supplier_invoice.posted" ||
    event.status !== "APPLIED" || !event.processedAt || event.schemaVersion !== 1 || event.sourceType !== source.sourceType ||
    event.sourceId !== invoice.id || event.actorId !== invoice.approvedById ||
    event.occurredAt.getTime() !== invoice.postedAt!.getTime() || event.payloadHash !== hashBusinessPayload(event.payload) ||
    event.postingBatchId !== invoice.ledgerPostingBatchId || event.documentHash !== invoice.documentHash ||
    !document || document.invoiceId !== invoice.id || document.supplierId !== invoice.supplierId ||
    document.total !== invoice.total.toFixed(2) || document.currency !== invoice.currency ||
    document.makerId !== invoice.createdById || document.approverId !== invoice.approvedById ||
    !batch?.postedAt || !batch.periodId ||
    journals.length !== 1 || journal.status !== "POSTED" || !journal.postedAt || journal.reversedAt ||
    journal.periodId !== batch.periodId || journal.postingBatchId !== batch.id || journal.currency !== invoice.currency ||
    links.length !== 1 || link.postingBatchId !== batch.id || link.journalEntryId !== journal.id ||
    ledger.length !== 1 || movement.type !== "PURCHASE" || movement.supplierId !== invoice.supplierId ||
    movement.entryDate.getTime() !== invoice.invoiceDate.getTime() || !movement.credit.eq(0) || !movement.debit.eq(invoice.total)) {
    throw new BusinessRuleError("The original invoice posting evidence requires review.", "INVOICE_EVIDENCE_REQUIRED")
  }
  const payable = journal.lines.filter(line => line.account.mappingKey === "ACCOUNTS_PAYABLE")
  const vat = journal.lines.filter(line => line.account.mappingKey === "INPUT_VAT")
  if (payable.length !== 1 || !payable[0].debit.eq(0) || !payable[0].credit.eq(invoice.total) ||
    !payable[0].account || payable[0].account.organizationId !== invoice.organizationId ||
    (invoice.taxAmount.gt(0) ? vat.length !== 1 || !vat[0].debit.eq(invoice.taxAmount) || !vat[0].credit.eq(0) ||
      vat[0].account.organizationId !== invoice.organizationId : vat.some(line => !line.debit.eq(0) || !line.credit.eq(0)))) {
    throw new BusinessRuleError("The source payable or input tax account does not reconcile.", "INVOICE_EVIDENCE_REQUIRED")
  }
  return { periodId: batch.periodId, journalEntryId: journal.id, postingBatchId: batch.id, payableAccountId: payable[0].accountId, vatAccountId: vat[0]?.accountId ?? null }
}

async function lineAvailability(tx: Prisma.TransactionClient, invoice: Invoice) {
  const [physical, adjusted] = await Promise.all([
    tx.supplierCreditNote.findMany({ where: { organizationId: invoice.organizationId, supplierInvoiceId: invoice.id }, include: { lines: true }, orderBy: { id: "asc" } }),
    tx.supplierInvoiceCredit.findMany({ where: { organizationId: invoice.organizationId, supplierInvoiceId: invoice.id }, include: { lines: true }, orderBy: { id: "asc" } }),
  ])
  for (const credit of physical) {
    if (credit.supplierId !== invoice.supplierId || credit.currency !== invoice.currency) throw new BusinessRuleError("Existing return credit evidence requires review.")
    await readSupplierCreditAllocationProof(tx, credit)
  }
  for (const credit of adjusted) {
    if (credit.supplierId !== invoice.supplierId || credit.currency !== invoice.currency) throw new BusinessRuleError("Existing invoice credit evidence requires review.")
    await assertInvoiceOnlyCreditEvidence(tx, credit)
  }
  return invoice.lines.map(line => {
    let net = invoiceLineNet(line)
    let tax = line.taxAmount
    for (const credit of physical) {
      const sign = credit.direction === "REVERSAL" ? -1 : 1
      for (const entry of credit.lines.filter(value => value.sourceSupplierInvoiceLineId === line.id)) {
        net = net.minus(entry.lineTotal.minus(entry.taxAmount).times(sign))
        tax = tax.minus(entry.taxAmount.times(sign))
      }
    }
    for (const credit of adjusted) for (const entry of credit.lines.filter(value => value.supplierInvoiceLineId === line.id)) {
      net = net.minus(entry.netAmount)
      tax = tax.minus(entry.taxAmount)
    }
    if (net.lt(0) || tax.lt(0) || net.gt(invoiceLineNet(line)) || tax.gt(line.taxAmount)) {
      throw new BusinessRuleError("Prior credit allocations do not reconcile to the invoice line.", "INVOICE_EVIDENCE_REQUIRED")
    }
    return { id: line.id, description: line.description, remainingNet: net.toFixed(2), remainingTax: tax.toFixed(2) }
  })
}

async function plan(tx: Prisma.TransactionClient, scope: InvoicePreparationScope, draft: InvoiceOnlyCreditDraft, fresh: boolean) {
  await lockInvoice(tx, scope.organizationId, draft.invoiceId)
  const invoice = await readInvoice(tx, scope.organizationId, draft.invoiceId)
  const source = await postedSource(tx, invoice)
  const creditDate = date(draft.creditDate)
  if (creditDate < invoice.invoiceDate || creditDate > new Date()) throw new BusinessRuleError("The credit date must be on or after the invoice date and cannot be in the future.")
  const [period, originalPeriod, existingPhysical, existingAdjustment] = await Promise.all([
    getOpenPeriodForDate(scope.organizationId, creditDate, tx),
    getOpenPeriodForDate(scope.organizationId, invoice.invoiceDate, tx),
    tx.supplierCreditNote.findFirst({
      where: { organizationId: scope.organizationId, supplierId: invoice.supplierId,
        OR: [{ normalizedCreditNoteNumber: normalizeNumber(draft.creditNumber) }, { documentHash: draft.documentHash }] },
      select: { id: true },
    }),
    tx.supplierInvoiceCredit.findFirst({
      where: { organizationId: scope.organizationId, supplierId: invoice.supplierId,
        OR: [{ normalizedCreditNumber: normalizeNumber(draft.creditNumber) }, { documentHash: draft.documentHash }] },
      select: { id: true },
    }),
  ])
  if (originalPeriod.id !== source.periodId) throw new BusinessRuleError("The source invoice period no longer matches its retained evidence.")
  if (existingPhysical || existingAdjustment) throw new ConflictError("This supplier document has already been credited.")
  const available = await lineAvailability(tx, invoice)
  const balance = (await readSupplierPaymentBalances(tx, scope.organizationId, [invoice], invoice.currency)).get(invoice.id)!
  let subtotal = opening(), tax = opening()
  for (const line of draft.lines) {
    const limit = available.find(item => item.id === line.invoiceLineId)
    const net = new Prisma.Decimal(line.net), taxAmount = new Prisma.Decimal(line.tax)
    if (!limit || net.plus(taxAmount).lte(0) || net.gt(limit.remainingNet) || taxAmount.gt(limit.remainingTax)) {
      throw new BusinessRuleError("The selected credit exceeds the remaining net or tax for a source invoice line.")
    }
    subtotal = subtotal.plus(net)
    tax = tax.plus(taxAmount)
  }
  const total = subtotal.plus(tax)
  if (total.gt(balance)) throw new BusinessRuleError("The credit exceeds the outstanding payable.")
  const country = await resolveAPCountryPackStatus(tx, { organizationId: scope.organizationId, documentDate: creditDate, taxAmount: tax, purpose: "SUPPLIER_INVOICE" })
  if (tax.gt(0) && (country.countryPackStatus !== "RESOLVED" || country.operatorActionRequired || !source.vatAccountId)) {
    throw new BusinessRuleError("Verify input tax treatment before recording a tax credit.")
  }
  const preview: InvoiceOnlyCreditPreview = {
    invoiceNumber: invoice.invoiceNumber, currency: invoice.currency, draft, subtotal: subtotal.toFixed(2),
    taxAmount: tax.toFixed(2), total: total.toFixed(2), outstanding: balance.toFixed(2), fresh,
    allocations: draft.lines.map(line => ({ ...line, description: available.find(row => row.id === line.invoiceLineId)!.description })),
    revision: hashBusinessPayload({ version: 1, draft, invoiceId: invoice.id, invoiceStatus: invoice.status,
      supplierId: invoice.supplierId, currency: invoice.currency, outstanding: balance.toFixed(2), available, source, periodId: period.id, country }),
  }
  return { preview, invoice, source, period, creditDate, subtotal, tax, total, country }
}

export function loadInvoiceOnlyCreditWorkbench(scopeInput: InvoicePreparationScope, stage: InvoiceOnlyCreditStage) {
  const scope = invoicePreparationScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    const authority = await invoiceOnlyCreditAuthority(tx, scope, stage, "load")
    if (stage === "prepare") {
      const rows = await tx.supplierInvoice.findMany({
        where: { organizationId: scope.organizationId, deletedAt: null, status: "POSTED", amountPaid: 0,
          postedAt: { not: null }, ledgerPostingBatchId: { not: null }, paymentAllocations: { none: {} },
          supplier: { isActive: true, deletedAt: null } },
        orderBy: [{ invoiceDate: "desc" }, { id: "asc" }], take: 51,
        select: { id: true, invoiceNumber: true, currency: true, supplier: { select: { name: true } } },
      })
      return { fresh: authority.fresh, invoices: rows.slice(0, 50).map(({ supplier, ...row }) => ({ ...row, supplierName: supplier.name })), requests: [] }
    }
    const events = await tx.businessEvent.findMany({
      where: { organizationId: scope.organizationId, eventType: invoiceCreditRequestEvent, eventSource: "INTERNAL",
        status: "APPLIED", actorId: { not: scope.actorId } },
      orderBy: [{ occurredAt: "desc" }, { id: "asc" }], take: 51,
    })
    const credits = await tx.supplierInvoiceCredit.findMany({ where: { organizationId: scope.organizationId, requestEventId: { in: events.map(event => event.id) } }, select: { requestEventId: true } })
    const used = new Set(credits.map(credit => credit.requestEventId))
    const requests = events.filter(event => !used.has(event.id)).slice(0, 50).map(event => {
      const evidence = parseInvoiceCreditRequest(event, scope.organizationId)
      return { id: event.id, invoiceNumber: evidence.invoiceNumber, creditNumber: evidence.command.draft.creditNumber, currency: evidence.currency, total: evidence.total }
    })
    return { fresh: authority.fresh, invoices: [], requests }
  })
}

export function loadInvoiceOnlyCreditLines(scopeInput: InvoicePreparationScope, invoiceId: string) {
  const scope = invoicePreparationScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    await invoiceOnlyCreditAuthority(tx, scope, "prepare", "load")
    const invoice = await readInvoice(tx, scope.organizationId, invoiceId)
    await postedSource(tx, invoice)
    const lines = await lineAvailability(tx, invoice)
    return { invoiceNumber: invoice.invoiceNumber, currency: invoice.currency, lines }
  })
}

export function previewInvoiceOnlyCredit(scopeInput: InvoicePreparationScope, input: InvoiceOnlyCreditDraft) {
  const scope = invoicePreparationScopeSchema.parse(scopeInput)
  const draft = normalizeDraft(invoiceOnlyCreditDraftSchema.parse(input))
  return transaction(async tx => {
    const { fresh } = await invoiceOnlyCreditAuthority(tx, scope, "prepare", "review")
    return (await plan(tx, scope, draft, fresh)).preview
  })
}

export function requestInvoiceOnlyCredit(scopeInput: InvoicePreparationScope, input: RequestInvoiceOnlyCredit) {
  const scope = invoicePreparationScopeSchema.parse(scopeInput)
  const parsed = requestInvoiceOnlyCreditSchema.parse(input)
  const command = { ...parsed, draft: normalizeDraft(parsed.draft) }
  const commandHash = hashBusinessPayload({ actorId: scope.actorId, command })
  return transaction(async tx => {
    await invoiceOnlyCreditAuthority(tx, scope, "prepare", "submit")
    const key = requestKey(command.requestReference)
    const findExisting = () => tx.businessEvent.findFirst({ where: { organizationId: scope.organizationId, eventSource: "INTERNAL", idempotencyKey: key } })
    const replay = (existing: NonNullable<Awaited<ReturnType<typeof findExisting>>>) => {
      const retained = parseInvoiceCreditRequest(existing, scope.organizationId)
      if (retained.commandHash !== commandHash) throw new IdempotencyConflictError()
      return { requestEventId: existing.id, replayed: true }
    }
    const existing = await findExisting()
    if (existing) return replay(existing)
    await lockInvoice(tx, scope.organizationId, command.draft.invoiceId)
    const lockedExisting = await findExisting()
    if (lockedExisting) return replay(lockedExisting)
    const { preview, invoice } = await plan(tx, scope, command.draft, true)
    if (preview.revision !== command.reviewedRevision) throw new ConflictError("Invoice credit sources changed. Review the updated amounts.")
    await invoiceOnlyCreditAuthority(tx, scope, "prepare", "submit")
    const event = await recordBusinessEventInTx(tx, {
      organizationId: scope.organizationId, eventType: invoiceCreditRequestEvent, eventSource: "INTERNAL", schemaVersion: 1,
      idempotencyKey: key, actorId: scope.actorId, sourceType: "SUPPLIER_INVOICE", sourceId: invoice.id,
      documentHash: command.draft.documentHash,
      payload: { version: 1, command, commandHash, organizationId: scope.organizationId, invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber, supplierId: invoice.supplierId, preparedById: scope.actorId,
        currency: preview.currency, subtotal: preview.subtotal, taxAmount: preview.taxAmount, total: preview.total },
    })
    if (!event.created) throw new ConflictError("Credit request changed. Retry the same request reference.")
    await markBusinessEventAppliedInTx(tx, scope.organizationId, event.event.id)
    return { requestEventId: event.event.id, replayed: false }
  })
}

async function approvedPlan(tx: Prisma.TransactionClient, scope: InvoicePreparationScope, requestEventId: string, fresh: boolean) {
  const request = await tx.businessEvent.findFirst({ where: { organizationId: scope.organizationId, id: requestEventId, eventType: invoiceCreditRequestEvent } })
  if (!request) throw new NotFoundError("Invoice credit request is unavailable.")
  const evidence = parseInvoiceCreditRequest(request, scope.organizationId)
  if (evidence.preparedById === scope.actorId) throw new ForbiddenError("An independent AP reviewer must approve this credit.")
  const current = await plan(tx, scope, evidence.command.draft, fresh)
  if (evidence.command.reviewedRevision !== current.preview.revision) {
    throw new ConflictError("Credit sources changed since preparation. Ask the maker to submit updated evidence.")
  }
  if (await tx.supplierInvoiceCredit.findUnique({ where: { requestEventId }, select: { id: true } })) throw new ConflictError("This invoice credit request is already posted.")
  return { ...current, evidence }
}

export function previewInvoiceOnlyCreditApproval(scopeInput: InvoicePreparationScope, requestEventId: string) {
  const scope = invoicePreparationScopeSchema.parse(scopeInput)
  return transaction(async tx => {
    const { fresh } = await invoiceOnlyCreditAuthority(tx, scope, "approve", "review")
    return (await approvedPlan(tx, scope, requestEventId, fresh)).preview
  })
}

export function approveInvoiceOnlyCredit(scopeInput: InvoicePreparationScope, input: ApproveInvoiceOnlyCredit) {
  const scope = invoicePreparationScopeSchema.parse(scopeInput)
  const command = approveInvoiceOnlyCreditSchema.parse(input)
  const commandHash = hashBusinessPayload({ actorId: scope.actorId, command })
  return transaction(async tx => {
    await invoiceOnlyCreditAuthority(tx, scope, "approve", "submit")
    const key = postKey(command.requestReference)
    const findExisting = () => tx.supplierInvoiceCredit.findFirst({ where: { organizationId: scope.organizationId, idempotencyKey: key }, include: { lines: true } })
    const replay = async (existing: NonNullable<Awaited<ReturnType<typeof findExisting>>>) => {
      if (existing.postedById !== scope.actorId) throw new IdempotencyConflictError()
      return { ...await assertInvoiceOnlyCreditEvidence(tx, existing, commandHash), replayed: true }
    }
    const existing = await findExisting()
    if (existing) return replay(existing)
    await lockJournalPostingCatalogInTx(tx, scope.organizationId)
    const request = await tx.businessEvent.findFirst({ where: { organizationId: scope.organizationId, id: command.requestEventId, eventType: invoiceCreditRequestEvent } })
    if (!request) throw new NotFoundError("Invoice credit request is unavailable.")
    await lockInvoice(tx, scope.organizationId, parseInvoiceCreditRequest(request, scope.organizationId).invoiceId)
    const lockedExisting = await findExisting()
    if (lockedExisting) return replay(lockedExisting)
    const current = await approvedPlan(tx, scope, command.requestEventId, true)
    if (current.preview.revision !== command.reviewedRevision) throw new ConflictError("Credit sources changed. Review the current evidence again.")
    const { invoice, evidence, source, period, creditDate, subtotal, tax, total, country } = current
    const draft = evidence.command.draft
    const affectedPeriodIds = await lockJournalPostingClosePeriodsInTx(tx, scope.organizationId, {
      periodId: source.periodId, entryDate: invoice.invoiceDate, includeLaterPeriods: true,
    })
    if (!affectedPeriodIds.includes(period.id)) throw new ConflictError("The credit date falls outside the locked accounting periods.")
    if ((await getOpenPeriodForDate(scope.organizationId, creditDate, tx)).id !== period.id ||
      (await getOpenPeriodForDate(scope.organizationId, invoice.invoiceDate, tx)).id !== source.periodId) {
      throw new ConflictError("Accounting periods changed. Review the credit again.")
    }
    await invoiceOnlyCreditAuthority(tx, scope, "approve", "submit")
    const id = randomUUID(), now = new Date()
    const posting = await createAPLedgerPosting(tx, {
      organizationId: scope.organizationId, periodId: period.id, sourceType, sourceId: id, sourceNumber: draft.creditNumber,
      sourceDate: creditDate, postingPurpose: sourceType, journalType: "PURCHASE", journalPrefix: "APCR",
      actorId: scope.actorId, supplierId: invoice.supplierId, currency: invoice.currency,
      memo: `Invoice-only supplier credit ${draft.creditNumber}`, documentHash: draft.documentHash,
      amounts: { sourceAmount: total, netAmount: subtotal, grossAmount: total, taxAmount: tax },
      conditionContext: { invoiceCreditSourceAccount: source.payableAccountId, invoiceCreditTaxAccount: source.vatAccountId },
      metadata: { ...country, approvedInvoiceId: invoice.id, originalJournalEntryId: source.journalEntryId, requestEventId: command.requestEventId },
      blockerCode: "INVOICE_ONLY_CREDIT_RULE_REQUIRED", blockerMessage: "Activate the invoice-only supplier credit rule before approving this request.",
    })
    if (posting.ledgerStatus !== "POSTED" || !posting.ledgerBatch || !posting.journalEntryId) {
      throw new BusinessRuleError(posting.blockerMessage ?? "Invoice credit accounting requires review.", "INVOICE_EVIDENCE_REQUIRED")
    }
    const ledgerPostingBatchId = posting.ledgerBatch.id, journalEntryId = posting.journalEntryId
    const result = {
      id, organizationId: scope.organizationId, supplierId: invoice.supplierId, invoiceId: invoice.id,
      requestEventId: command.requestEventId, creditNumber: draft.creditNumber, documentHash: draft.documentHash,
      creditDate: creditDate.toISOString(), currency: invoice.currency, subtotal: subtotal.toFixed(2), taxAmount: tax.toFixed(2),
      total: total.toFixed(2), preparedById: evidence.preparedById, postedById: scope.actorId,
      journalEntryId, ledgerPostingBatchId, lines: draft.lines,
    }
    const postedEvent = await recordBusinessEventInTx(tx, {
      organizationId: scope.organizationId, eventSource: "INTERNAL", schemaVersion: 1, eventType: invoiceCreditPostedEvent,
      idempotencyKey: key, actorId: scope.actorId, sourceType, sourceId: id, occurredAt: now, documentHash: draft.documentHash, postingBatchId: ledgerPostingBatchId,
      payload: { version: 1, reviewedRevision: command.reviewedRevision, commandHash, result },
    })
    if (!postedEvent.created) throw new ConflictError("Credit approval evidence already exists. Retry the same confirmation.")
    await markBusinessEventAppliedInTx(tx, scope.organizationId, postedEvent.event.id)
    const balanceAfter = invoice.supplier.currentBalance.minus(total)
    await tx.supplier.update({ where: { organizationId: scope.organizationId, id: invoice.supplierId }, data: { currentBalance: balanceAfter } })
    await tx.supplierLedgerEntry.create({ data: {
      organizationId: scope.organizationId, supplierId: invoice.supplierId, entryDate: creditDate, type: "CREDIT_NOTE",
      credit: total, balanceAfter, referenceType: sourceType, referenceId: id, description: `Invoice-only credit ${draft.creditNumber}`,
    } })
    const created = await tx.supplierInvoiceCredit.create({
      data: {
        id, organizationId: scope.organizationId, supplierId: invoice.supplierId, supplierInvoiceId: invoice.id,
        requestEventId: command.requestEventId, idempotencyKey: key,
        creditNumber: draft.creditNumber, normalizedCreditNumber: normalizeNumber(draft.creditNumber),
        documentHash: draft.documentHash, creditDate, currency: invoice.currency, subtotal, taxAmount: tax, total,
        preparedById: evidence.preparedById, postedById: scope.actorId, postedBusinessEventId: postedEvent.event.id,
        ledgerPostingBatchId, journalEntryId, reason: draft.reason,
        lines: { create: draft.lines.map(line => ({
          supplierInvoiceLineId: line.invoiceLineId,
          netAmount: new Prisma.Decimal(line.net), taxAmount: new Prisma.Decimal(line.tax),
        })) },
      },
      include: { lines: true },
    })
    await refreshSupplierInvoiceBalanceStatus(tx, scope.organizationId, invoice)
    await recordPostedJournalCloseInvalidationInTx(tx, scope.organizationId, { journalEntryId, periodId: period.id, affectedPeriodIds,
      entryDate: creditDate, staleReason: "Invoice-only supplier credit changed payable evidence.", correlationId: ledgerPostingBatchId },
    { actorId: scope.actorId, now })
    await tx.auditLog.create({ data: { organizationId: scope.organizationId, userId: scope.actorId,
      entityType: "SupplierInvoiceCredit", entityId: id, action: "SUPPLIER_INVOICE_CREDIT_POSTED",
      changes: { requestEventId: command.requestEventId, invoiceId: invoice.id, documentHash: draft.documentHash, journalEntryId, total: result.total } } })
    return { ...invoiceOnlyCreditResult(created), replayed: false }
  })
}
