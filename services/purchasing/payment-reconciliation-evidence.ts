import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { apJournalEvidenceHash } from "./ap-control.service"
import { bankDebitTiming, readBankDebitCalendarInTx } from "./supplier-bank-debit-calendar"
import { readVerifiedPaymentExecution } from "./payment-release-evidence"
import { paymentReconciliationDraftSchema, paymentReconciliationCommandSchema, paymentReconciliationDecisionSchema, paymentReconciliationReopenSchema, paymentReconciliationFinalizeSchema, type PaymentReconciliationDraft } from "./payment-reconciliation-contracts"

export const PAYMENT_RECONCILIATION_EVENT = "supplier.payment.reconciliation_reviewed"
export const reconciliationRecord = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
export const paymentReconciliationRequired = () => new BusinessRuleError("Payment reconciliation evidence changed or is incomplete. Review the retained source and evidence.", "REVIEW_REQUIRED")
export const reconciliationJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue
const hash = (value: unknown) => hashBusinessPayload(reconciliationJson(value))

/** Source owner: no substitute payment, ledger, suspense, or artificial provider. */
export async function readPaymentReconciliationSourceInTx(tx: Prisma.TransactionClient, organizationId: string, paymentId: string, requirePosted = true) {
  const execution = await readVerifiedPaymentExecution(tx, organizationId, paymentId), payment = execution.payment
  const transactions = await tx.paymentTransaction.findMany({ where: { organizationId, sourceType: "SUPPLIER_PAYMENT", sourceId: paymentId } }), transaction = transactions[0]
  const batch = await tx.ledgerPostingBatch.findFirst({ where: { id: payment.ledgerPostingBatchId!, organizationId, sourceType: "SUPPLIER_PAYMENT", sourceId: paymentId, postingPurpose: "SUPPLIER_PAYMENT" }, include: { journalEntries: { include: { lines: true } }, sourceLinks: true } })
  const journal = batch?.journalEntries[0], link = batch?.sourceLinks[0]
  if (!["RELEASED", "POSTED"].includes(payment.status) || transactions.length !== 1 || !transaction || transaction.id !== execution.payload.paymentTransactionId
    || transaction.ledgerPostingBatchId !== batch?.id || transaction.direction !== "OUTBOUND" || !transaction.amount.eq(payment.amount) || transaction.currencyCode !== payment.currency
    || transaction.occurredAt?.getTime() !== payment.paymentDate.getTime() || !batch || batch.journalEntries.length !== 1 || batch.sourceLinks.length !== 1 || !journal || !link
    || journal.organizationId !== organizationId || journal.sourceType !== "SUPPLIER_PAYMENT" || journal.sourceId !== paymentId || journal.postingBatchId !== batch.id
    || journal.lines.some(line => line.organizationId !== organizationId) || link.organizationId !== organizationId || link.journalEntryId !== journal.id || link.sourceType !== "SUPPLIER_PAYMENT" || link.sourceId !== paymentId
    || reconciliationRecord(batch.metadata).apJournalEvidenceHash !== apJournalEvidenceHash(journal)) throw paymentReconciliationRequired()
  if (requirePosted && (batch.status !== "POSTED" || journal.status !== "POSTED" || journal.reversedAt || batch.reversedAt)) throw paymentReconciliationRequired()
  const exceptions = await tx.paymentException.findMany({ where: { organizationId, paymentTransactionId: transaction.id, sourceType: "SUPPLIER_PAYMENT", sourceId: paymentId, OR: [{type:"MISSING_STATEMENT_LINE"}, ...(payment.method === "CASH" ? [{type:"MANUAL_REVIEW_REQUIRED" as const, metadata:{path:["reconciliationStatus"],equals:"AWAITING_CASH_VOUCHER"}}] : [])] } })
  const exception = exceptions[0]
  if (exceptions.length !== 1 || !exception || exception.suspenseItemId) throw paymentReconciliationRequired()
  if (exception.id !== reconciliationRecord(execution.release.payload).paymentExceptionId) {
    const recoveries = await tx.businessEvent.findMany({ where: { organizationId, sourceType: "SUPPLIER_PAYMENT", sourceId: paymentId, eventType: "supplier.payment.posting_recovered" } }), recovery = recoveries[0], data = reconciliationRecord(recovery?.payload), result = reconciliationRecord(data.result)
    if (recoveries.length !== 1 || !recovery || recovery.status !== "APPLIED" || recovery.eventSource !== "INTERNAL" || !recovery.processedAt || recovery.payloadHash !== hash(recovery.payload)
      || result.nextExceptionId !== exception.id || result.resolvedExceptionId !== reconciliationRecord(execution.release.payload).paymentExceptionId || result.paymentTransactionId !== transaction.id
      || data.executionHash !== execution.event.payloadHash || result.journalEntryId !== journal.id || data.journalEvidenceHash !== apJournalEvidenceHash(journal)) throw paymentReconciliationRequired()
  }
  const supplier = await tx.supplier.findFirst({ where: { id: payment.supplierId, organizationId }, select: { name: true } })
  if (!supplier) throw paymentReconciliationRequired()
  const sourceHash = hash({ executionId: execution.event.id, executionHash: execution.event.payloadHash, releaseHash: execution.release.payloadHash,
    paymentId, transactionId: transaction.id, payloadHash: transaction.payloadHash, amount: transaction.amount, currency: transaction.currencyCode,
    batchId: batch.id, journalHash: apJournalEvidenceHash(journal), sourceLink: link, exceptionId: exception.id, originalExceptionEvidence: exception.evidence })
  return { execution, payment, transaction, batch, journal, exception, supplier, sourceHash }
}
export type PaymentReconciliationSource = Awaited<ReturnType<typeof readPaymentReconciliationSourceInTx>>

const bankDebitRelations = {
  statementFile: true, providerAccount: { include: { paymentRail: true, settlementAccounts: true, settlementLedgerAccount:{select:{id:true,organizationId:true,isActive:true}} } },
} satisfies Prisma.StatementLineInclude
type BankDebit = Prisma.StatementLineGetPayload<{ include: typeof bankDebitRelations }>

class BankDebitDateReview extends Error {}

async function bankDebitEvidenceInTx(
  tx: Prisma.TransactionClient, source: PaymentReconciliationSource, line: BankDebit,
  calendarFor: (providerId: string) => Promise<Awaited<ReturnType<typeof readBankDebitCalendarInTx>>>,
  retainedCalendarId: string | null,
) {
  const organizationId = source.payment.organizationId
  const provider = line.providerAccount, file = line.statementFile, now = new Date()
  if (source.payment.method !== "BANK_TRANSFER" || line.organizationId !== organizationId || !provider || !file || provider.organizationId !== organizationId || file.organizationId !== organizationId || file.providerAccountId !== provider.id
    || provider.status !== "ACTIVE" || provider.archivedAt || !provider.paymentRail.isActive || provider.paymentRail.type !== "BANK_TRANSFER" || provider.currencyCode !== source.payment.currency
    || !provider.settlementLedgerAccountId || !provider.suspenseLedgerAccountId || !provider.settlementAccounts.some(account => account.organizationId === organizationId && account.ledgerAccountId === provider.settlementLedgerAccountId && account.approvalStatus === "APPROVED" && account.effectiveFrom <= now && (!account.effectiveTo || account.effectiveTo > now))
    || !["IMPORTED", "PROCESSED"].includes(file.status) || file.archivedAt || line.archivedAt || !["UNMATCHED", "MATCHED"].includes(line.status) || !file.fileHash || !line.rawLineHash || line.direction !== "DEBIT" || line.occurredAt > now || !line.amount.eq(source.payment.amount) || line.currencyCode !== source.payment.currency
    || line.providerReference !== source.execution.command.draft.executionReference
    || !source.journal.lines.some(row => row.accountId === provider.settlementLedgerAccountId && row.currency === source.payment.currency && row.credit.eq(source.payment.amount) && row.debit.eq(0))) throw paymentReconciliationRequired()
  const retained = source.execution.payload?.settlementRoute ?? source.execution.request?.approvalPayload?.settlementRoute ?? source.execution.request?.payload?.settlementRoute ?? reconciliationRecord(source.payment.metadata).settlementRoute
  if (retained !== undefined) {
    const route = reconciliationRecord(retained)
    if (route.providerAccountId !== provider.id || route.railId !== provider.paymentRailId || route.ledgerAccountId !== provider.settlementLedgerAccountId || !provider.settlementAccounts.some(account => account.id === route.settlementAccountId && account.organizationId === organizationId && account.ledgerAccountId === route.ledgerAccountId && account.approvalStatus === "APPROVED" && account.effectiveFrom <= now && (!account.effectiveTo || account.effectiveTo > now))) throw paymentReconciliationRequired()
  }
  const ledger = provider.settlementLedgerAccount
  if (!ledger?.isActive || ledger.organizationId !== organizationId || ledger.id !== provider.settlementLedgerAccountId)
    throw paymentReconciliationRequired()
  const calendar = await calendarFor(provider.id)
  const timing = calendar ? bankDebitTiming(calendar, new Date(source.execution.command.draft.executedAt), line.occurredAt, source.payment.paymentDate) : null
  const statementDay = line.occurredAt.toISOString().slice(0, 10), paymentDay = source.payment.paymentDate.toISOString().slice(0, 10)
  if ((calendar && !timing) || (!calendar && (retainedCalendarId || statementDay !== paymentDay))) {
    if (statementDay >= paymentDay) throw new BankDebitDateReview()
    throw paymentReconciliationRequired()
  }
  const snapshot = { kind: "BANK_STATEMENT", statementLineId: line.id, providerAccountId: provider.id, settlementLedgerAccountId: provider.settlementLedgerAccountId,
    fileId: file.id, fileHash: file.fileHash, fingerprint: line.fingerprint, rawLineHash: line.rawLineHash, direction: line.direction,
    total: line.amount.toFixed(2), currency: line.currencyCode, reference: line.providerReference, providerTransactionId: line.providerTransactionId,
    occurredAt: line.occurredAt.toISOString(), postedAt: line.postedAt?.toISOString() ?? null, ...(timing ? { timing } : {}) }
  return { line, provider, snapshot, evidenceHash: hash(snapshot) }
}

/** Reads all attributable candidates in bounded pages. A second eligible debit proves ambiguity. */
export async function findSupplierBankDebitInTx(tx: Prisma.TransactionClient, source: PaymentReconciliationSource, requireUnused: boolean, retainedEvidence?: unknown): Promise<{
  proof: Awaited<ReturnType<typeof bankDebitEvidenceInTx>> | null; ambiguous: boolean; dateReview?: boolean
}> {
  if (source.payment.method !== "BANK_TRANSFER") return {proof:null,ambiguous:false}
  const retained = reconciliationRecord(source.execution.payload?.settlementRoute ?? source.execution.request?.approvalPayload?.settlementRoute ?? source.execution.request?.payload?.settlementRoute ?? reconciliationRecord(source.payment.metadata).settlementRoute)
  const providerAccountId = typeof retained.providerAccountId === "string" ? retained.providerAccountId : source.transaction.providerAccountId
  const timing = reconciliationRecord(reconciliationRecord(retainedEvidence).timing)
  const retainedCalendarId = typeof timing.calendarId === "string" ? timing.calendarId : null
  const useCalendar = retainedEvidence !== undefined ? retainedCalendarId !== null : process.env.SUPPLIER_DELAYED_BANK_DEBITS_ENABLED === "true"
  const calendars = new Map<string, Awaited<ReturnType<typeof readBankDebitCalendarInTx>>>()
  async function calendarFor(id: string) {
    if (!useCalendar) return null
    if (!calendars.has(id)) {
      const rule = await readBankDebitCalendarInTx(tx, source.payment.organizationId, id, source.payment.currency,
        new Date(source.execution.command.draft.executedAt), retainedCalendarId)
      calendars.set(id, rule)
    }
    return calendars.get(id) ?? null
  }
  let dateReview = false
  let after: string | undefined
  let proof: Awaited<ReturnType<typeof bankDebitEvidenceInTx>> | null = null
  for (;;) {
    const page: BankDebit[] = await tx.statementLine.findMany({
      where: { organizationId: source.payment.organizationId, ...(providerAccountId ? {providerAccountId} : {}), ...(after ? {id:{gt:after}} : {}),
        providerReference: source.execution.command.draft.executionReference, direction:"DEBIT", amount:source.payment.amount, currencyCode:source.payment.currency, archivedAt:null,
        status: {in:["UNMATCHED","MATCHED"]}, rawLineHash:{not:null}, statementFile:{organizationId:source.payment.organizationId,archivedAt:null,status:{in:["IMPORTED","PROCESSED"]},fileHash:{not:""}} },
      orderBy:{id:"asc"},include:bankDebitRelations,take:50,
    })
    for (const row of page) {
      let candidate: Awaited<ReturnType<typeof bankDebitEvidenceInTx>>
      try { candidate = await bankDebitEvidenceInTx(tx,source,row,calendarFor,retainedCalendarId) }
      catch(error) {
        if (error instanceof BankDebitDateReview) { dateReview = true; continue }
        if (error instanceof BusinessRuleError && error.code === "REVIEW_REQUIRED") continue
        throw error
      }
      if (proof) return {proof:null,ambiguous:true}
      proof = candidate
    }
    if (page.length < 50) break
    after = page[page.length-1].id
  }
  if (proof && requireUnused && (proof.line.status !== "UNMATCHED" || await tx.matchRecord.count({where:{organizationId:source.payment.organizationId,statementLineId:proof.line.id,status:{in:["PROPOSED","AUTO_MATCHED","APPROVED","CORRECTED"]}}}))) proof=null
  return {proof,ambiguous:false, ...(!proof && dateReview ? {dateReview:true} : {})}
}

export async function readPaymentReconciliationBankEvidenceInTx(tx: Prisma.TransactionClient, source: PaymentReconciliationSource, lineId: string, requireUnused: boolean, retainedEvidence?: unknown) {
  const {proof}=await findSupplierBankDebitInTx(tx,source,requireUnused,retainedEvidence)
  if (!proof || proof.line.id!==lineId) throw paymentReconciliationRequired()
  return proof
}

export async function paymentReconciliationEvidenceSnapshotInTx(tx: Prisma.TransactionClient, source: PaymentReconciliationSource, evidence: PaymentReconciliationDraft["evidence"], requireUnused: boolean, retainedEvidence?: unknown) {
  if (evidence.kind === "BANK_STATEMENT") return (await readPaymentReconciliationBankEvidenceInTx(tx, source, evidence.statementLineId, requireUnused, retainedEvidence)).snapshot
  const acknowledgedAt = new Date(evidence.acknowledgedAt)
  if (source.payment.method !== "CASH" || evidence.evidenceSha256 === source.execution.command.draft.evidenceSha256 || acknowledgedAt < new Date(source.execution.command.draft.executedAt) || acknowledgedAt > new Date()) throw paymentReconciliationRequired()
  // This records independent internal review. A URI/hash does not authenticate a recipient or fetch private content.
  return { ...evidence, total: source.payment.amount.toFixed(2), currency: source.payment.currency, supplierId: source.payment.supplierId, executionEventId: source.execution.event.id }
}

export async function readPaymentReconciliationHistoryInTx(tx: Prisma.TransactionClient, organizationId: string, paymentId: string) {
  const events = await tx.businessEvent.findMany({ where: { organizationId, sourceType: "SUPPLIER_PAYMENT", sourceId: paymentId, eventType: PAYMENT_RECONCILIATION_EVENT }, orderBy: [{ occurredAt: "asc" }, { id: "asc" }] })
  // Link order is authoritative even when two database timestamps have equal milliseconds.
  const ordered: typeof events = [], pending = [...events]
  let previousId: string | null = null
  while (pending.length) {
    const next = pending.filter(event => reconciliationRecord(event.payload).previousId === previousId)
    if (next.length !== 1) throw paymentReconciliationRequired()
    const event = next[0], data = reconciliationRecord(event.payload)
    const schema = data.operation === "propose" ? paymentReconciliationCommandSchema : data.operation === "decide" ? paymentReconciliationDecisionSchema : data.operation === "reopen" ? paymentReconciliationReopenSchema : data.operation === "finalize" ? paymentReconciliationFinalizeSchema : null
    const command = schema?.safeParse(data.command)
    if (event.schemaVersion !== 1 || event.eventSource !== "INTERNAL" || event.status !== "APPLIED" || !event.processedAt || !event.actorId
      || event.payloadHash !== hash(event.payload) || data.version !== 1 || data.paymentRequestId !== paymentId || data.organizationId !== organizationId
      || data.actorId !== event.actorId || data.recordedAt !== event.occurredAt.toISOString() || typeof data.requestReference !== "string"
      || event.idempotencyKey !== `payment-reconciliation:${data.requestReference}` || !command?.success || data.commandHash !== hash({ command: command.data, actorId: event.actorId, operation: data.operation })
      || command.data.idempotencyKey !== data.requestReference || command.data.expectedRevision !== data.reviewedRevision
      || ("draft" in command.data ? command.data.draft.paymentRequestId : command.data.paymentRequestId) !== paymentId
      || !await tx.auditLog.findFirst({ where: { organizationId, userId: event.actorId, entityType: "SupplierPayment", entityId: paymentId, action: "SUPPLIER_PAYMENT_RECONCILIATION", changes: { path: ["receiptId"], equals: event.id } }, select: { id: true } })) throw paymentReconciliationRequired()
    const prior = ordered.at(-1), priorData = reconciliationRecord(prior?.payload), priorStatus = priorData.status ?? "AWAITING_EVIDENCE"
    const expectedStatus = data.operation === "propose" ? "PROPOSED" : data.operation === "reopen" ? "REOPENED" : data.operation === "finalize" ? "RECONCILED"
      : "decision" in command.data && command.data.decision === "REJECT" ? "REJECTED" : reconciliationRecord(reconciliationRecord(data.draft).evidence).kind === "CASH_VOUCHER" ? "CASH_REVIEWED" : "ADMITTED"
    if (data.status !== expectedStatus || (prior && event.occurredAt < prior.occurredAt)
      || (data.operation === "propose" && !["AWAITING_EVIDENCE", "REJECTED", "REOPENED"].includes(String(priorStatus)))
      || (data.operation === "decide" && (priorStatus !== "PROPOSED" || data.proposalId !== prior?.id))
      || (data.operation === "finalize" && (priorStatus !== "ADMITTED" || data.approvalId !== prior?.id || data.proposalId !== priorData.proposalId))
      || (data.operation === "reopen" && !["ADMITTED", "CASH_REVIEWED", "RECONCILED"].includes(String(priorStatus)))) throw paymentReconciliationRequired()
    ordered.push(event); pending.splice(pending.indexOf(event), 1); previousId = event.id
  }
  return ordered
}

export async function readPaymentReconciliationMatchInTx(tx: Prisma.TransactionClient, source: PaymentReconciliationSource, statementLineId: string) {
  const matches = await tx.matchRecord.findMany({ where: { organizationId: source.payment.organizationId, OR: [{ paymentTransactionId: source.transaction.id }, { statementLineId }], status: { in: ["AUTO_MATCHED", "APPROVED", "CORRECTED"] } } }), match = matches[0]
  if (matches.length !== 1 || !match || match.paymentTransactionId !== source.transaction.id || match.statementLineId !== statementLineId || match.providerEventId || !match.reconciliationRunId || match.providerAccountId !== source.transaction.providerAccountId || !match.amountMatched || !match.amountMatched.eq(source.payment.amount) || match.currencyCode !== source.payment.currency) throw paymentReconciliationRequired()
  const run = await tx.reconciliationRun.findFirst({ where: { id: match.reconciliationRunId, organizationId: source.payment.organizationId, providerAccountId: match.providerAccountId! } })
  if (!run || run.voidedAt || !["READY_FOR_SIGNOFF", "SIGNED"].includes(run.status) || !source.transaction.occurredAt || source.transaction.occurredAt < run.periodStart || source.transaction.occurredAt >= run.periodEnd
    || await tx.paymentException.count({ where: { organizationId: source.payment.organizationId, reconciliationRunId: run.id, status: { notIn: ["RESOLVED", "DISMISSED"] } } })
    || await tx.suspenseItem.count({ where: { organizationId: source.payment.organizationId, reconciliationRunId: run.id, status: { not: "RESOLVED" } } })) throw paymentReconciliationRequired()
  return { matchId: match.id, matchHash: hash(match), runId: run.id, providerAccountId: match.providerAccountId, statementLineId }
}

/** Returns only a current independently verified terminal disposition. Pending evidence is null. */
export async function readCurrentPaymentReconciliationEvidenceInTx(tx: Prisma.TransactionClient, organizationId: string, paymentId: string) {
  const history = await readPaymentReconciliationHistoryInTx(tx, organizationId, paymentId), event = history.at(-1), data = reconciliationRecord(event?.payload)
  if (!event || !["RECONCILED", "CASH_REVIEWED"].includes(String(data.status))) return null
  const source = await readPaymentReconciliationSourceInTx(tx, organizationId, paymentId), draft = paymentReconciliationDraftSchema.parse(data.draft)
  const proposal = history.find(row => row.id === data.proposalId), proposed = reconciliationRecord(proposal?.payload), approval = data.status === "RECONCILED" ? history.find(row => row.id === data.approvalId) : event, approved = reconciliationRecord(approval?.payload)
  const excluded = [source.payment.requestedById, source.payment.approvedById, source.payment.releasedById, proposal?.actorId]
  if (draft.paymentRequestId !== paymentId || !proposal || proposed.status !== "PROPOSED" || !approval || !["CASH_REVIEWED", "ADMITTED"].includes(String(approved.status))
    || event.postingBatchId !== source.batch.id || approval.postingBatchId !== source.batch.id || proposal.postingBatchId !== source.batch.id
    || excluded.includes(event.actorId) || excluded.includes(approval.actorId) || approved.proposalId !== proposal.id || data.sourceHash !== source.sourceHash || proposed.sourceHash !== source.sourceHash
    || hash(proposed.draft) !== hash(draft) || hash(approved.draft) !== hash(draft) || source.exception.status !== "RESOLVED" || source.exception.resolvedAt?.toISOString() !== data.recordedAt
    || reconciliationRecord(source.exception.metadata).paymentReconciliationReceiptId !== event.id || !["CONFIRMED", "SETTLED"].includes(source.transaction.state)
    || reconciliationRecord(source.transaction.metadata).paymentReconciliationReceiptId !== event.id) throw paymentReconciliationRequired()
  const evidence = await paymentReconciliationEvidenceSnapshotInTx(tx, source, draft.evidence, false, data.evidenceSnapshot)
  if (hash(evidence) !== data.evidenceHash || hash(evidence) !== proposed.evidenceHash || hash(evidence) !== approved.evidenceHash) throw paymentReconciliationRequired()
  if (draft.evidence.kind === "BANK_STATEMENT") {
    const match = await readPaymentReconciliationMatchInTx(tx, source, draft.evidence.statementLineId)
    if (data.status !== "RECONCILED" || hash(match) !== hash(data.match) || source.transaction.providerAccountId !== reconciliationRecord(evidence).providerAccountId
      || source.transaction.providerReference !== source.execution.command.draft.executionReference || source.transaction.providerTransactionId !== reconciliationRecord(evidence).providerTransactionId || source.transaction.providerAuthorityEventId) throw paymentReconciliationRequired()
  } else if (data.status !== "CASH_REVIEWED" || source.transaction.providerAccountId || source.transaction.providerAuthorityEventId) throw paymentReconciliationRequired()
  return { receiptId: event.id, receiptHash: event.payloadHash, decisionId: event.id, decisionHash: event.payloadHash, proposalId: proposal.id, proposalHash: proposal.payloadHash, status: data.status as "RECONCILED" | "CASH_REVIEWED",
    kind: draft.evidence.kind, mode: draft.evidence.kind, recordedAt: event.occurredAt.toISOString(), paymentRequestId: paymentId, paymentTransactionId: source.transaction.id, exceptionId: source.exception.id,
    sourceHash: source.sourceHash, evidenceHash: String(data.evidenceHash), approvalId: approval.id, approvalHash: approval.payloadHash }
}
