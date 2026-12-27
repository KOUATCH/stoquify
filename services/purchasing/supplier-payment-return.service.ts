import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { paymentRequestScopeSchema, type PaymentRequestScope } from "./payment-request-contracts"
import { paymentReconciliationAuthority } from "./payment-reconciliation-authority"
import { readCurrentPaymentReconciliationEvidenceInTx, readPaymentReconciliationSourceInTx, reconciliationRecord } from "./payment-reconciliation-evidence"
import type { SupplierPaymentReturnCommand, SupplierPaymentReturnReview, SupplierPaymentReturnView } from "./supplier-payment-return.contracts"

type Tx = Prisma.TransactionClient
const id = z.string().trim().min(1).max(191)
const commandSchema = z.object({ paymentId: id, statementLineId: id, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), idempotencyKey: z.string().uuid() }).strict()
const enabled = () => process.env.SUPPLIER_PAYMENT_RETURN_REVIEW_ENABLED === "true"
const activeMatch = ["PROPOSED","AUTO_MATCHED","APPROVED","CORRECTED"] as const
const hash = (value: unknown) => hashBusinessPayload(JSON.parse(JSON.stringify(value)))
type Stored = { review: SupplierPaymentReturnReview; requestHash: string; requestId: string }

async function storageReady(tx: Tx) {
  if (enabled()) return true
  const [row] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('supplier_payment_return_reviews') IS NOT NULL AS ready`
  return row.ready
}
async function stored(tx: Tx, organizationId: string, paymentId: string, requestId?: string) {
  const rows = await tx.$queryRaw<Stored[]>(Prisma.sql`SELECT review,"requestHash","requestId" FROM supplier_payment_return_reviews
    WHERE "organizationId"=${organizationId} AND ${requestId ? Prisma.sql`"requestId"=${requestId}` : Prisma.sql`"paymentId"=${paymentId}`} LIMIT 1`)
  return rows[0]
}

async function originalPayment(tx: Tx, organizationId: string, paymentId: string) {
  const verified = await readCurrentPaymentReconciliationEvidenceInTx(tx, organizationId, paymentId)
  if (verified?.kind !== "BANK_STATEMENT" || verified.status !== "RECONCILED") return null
  const source = await readPaymentReconciliationSourceInTx(tx, organizationId, paymentId)
  const event = await tx.businessEvent.findFirstOrThrow({ where: { id: verified.receiptId, organizationId }, select: { payload: true } })
  const snapshot = reconciliationRecord(reconciliationRecord(event.payload).evidenceSnapshot)
  if (typeof snapshot.statementLineId !== "string" || typeof snapshot.providerAccountId !== "string") return null
  const debit = await tx.statementLine.findFirst({ where: { organizationId, id: snapshot.statementLineId, providerAccountId: snapshot.providerAccountId,
    direction: "DEBIT", status: "MATCHED", archivedAt: null, statementFile: { organizationId, sourceType: "BANK_STATEMENT" } } })
  if (!debit || debit.providerReference !== snapshot.reference || debit.providerTransactionId !== snapshot.providerTransactionId) return null
  const period = await tx.accountingPeriod.findFirstOrThrow({ where: { organizationId, id: source.journal.periodId }, select: { id: true, name: true, status: true } })
  const allocations = source.payment.allocations
  const invoices = await tx.supplierInvoice.findMany({ where: { organizationId, supplierId: source.payment.supplierId, id: { in: allocations.map(a => a.supplierInvoiceId) } },
    select: { id: true, invoiceNumber: true } })
  if (!allocations.length || invoices.length !== allocations.length) throw new BusinessRuleError("The original supplier allocations require review.")
  const names = new Map(invoices.map(i => [i.id, i.invoiceNumber]))
  return { payment: source.payment, supplierName: source.supplier.name, debit, verified, snapshot, period, journalId: source.journal.id,
    allocations: allocations.map(a => ({ invoiceId: a.supplierInvoiceId, invoiceNumber: names.get(a.supplierInvoiceId)!, amount: a.amount.toFixed(2) })) }
}
type Original = NonNullable<Awaited<ReturnType<typeof originalPayment>>>

async function candidatesFor(tx: Tx, original: Original) {
  const { debit, payment } = original
  const { organizationId, currency } = payment, providerAccountId = debit.providerAccountId
  const identities: Prisma.StatementLineWhereInput[] = []
  if (debit.providerTransactionId) identities.push({ metadata: { path: ["bankReturn","originalProviderTransactionId"], equals: debit.providerTransactionId } })
  if (debit.providerReference) identities.push({ metadata: { path: ["bankReturn","originalProviderReference"], equals: debit.providerReference } })
  const eligible = []
  let after: string | undefined
  while (identities.length) {
    const lines = await tx.statementLine.findMany({ where: { organizationId, providerAccountId, direction: "CREDIT", status: "UNMATCHED",
      archivedAt: null, amount: payment.amount, currencyCode: currency, occurredAt: { gte: debit.occurredAt, lte: new Date() },
      providerTransactionId: { not: null }, rawLineHash: { not: null }, OR: identities, ...(after ? { id: { gt: after } } : {}),
      statementFile: { organizationId, providerAccountId, sourceType: "BANK_STATEMENT", archivedAt: null, status: { in: ["IMPORTED","PROCESSED"] } },
      matchRecords: { none: { status: { in: [...activeMatch] } } } },
      include: { statementFile: { select: { fileHash: true } } }, orderBy: { id: "asc" }, take: 25 })
    for (const line of lines) {
      const tagged = reconciliationRecord(reconciliationRecord(line.metadata).bankReturn)
      const txId = tagged.originalProviderTransactionId, ref = tagged.originalProviderReference
      if ((!txId && !ref) || (txId != null && txId !== debit.providerTransactionId) || (ref != null && ref !== debit.providerReference)
        || !line.providerTransactionId?.trim() || line.providerTransactionId === debit.providerTransactionId
        || !line.statementFile.fileHash || !line.rawLineHash || !line.fingerprint || (line.feeAmount && !line.feeAmount.isZero())) continue
      const [sameReturn, sameOriginal] = await Promise.all([
        tx.statementLine.count({ where: { organizationId, providerAccountId, providerTransactionId: line.providerTransactionId,
          archivedAt: null, statementFile: { archivedAt: null, status: { in: ["IMPORTED","PROCESSED"] } } } }),
        tx.statementLine.count({ where: { organizationId, providerAccountId, direction: "DEBIT", archivedAt: null,
          ...(typeof txId === "string" ? { providerTransactionId: txId } : {}), ...(typeof ref === "string" ? { providerReference: ref } : {}),
          statementFile: { organizationId, providerAccountId, sourceType: "BANK_STATEMENT", archivedAt: null, status: { in: ["IMPORTED","PROCESSED"] } } } }),
      ])
      if (sameReturn !== 1 || sameOriginal !== 1) continue
      const periods = await tx.accountingPeriod.findMany({ where: { organizationId, startDate: { lte: line.occurredAt }, endDate: { gte: line.occurredAt } },
        select: { id: true, name: true, status: true }, take: 2 })
      const period = periods.length === 1 ? periods[0] : null
      const evidence = { original: original.verified, debit: original.snapshot, allocations: original.allocations, originalPeriod: original.period,
        returnPeriod: period, originalJournalId: original.journalId, returnCredit: { id: line.id, providerAccountId, fileId: line.statementFileId,
          fileHash: line.statementFile.fileHash, rawLineHash: line.rawLineHash, fingerprint: line.fingerprint, amount: line.amount.toFixed(2), currency,
          occurredAt: line.occurredAt.toISOString(), providerReference: line.providerReference, providerTransactionId: line.providerTransactionId,
          originalProviderTransactionId: txId ?? null, originalProviderReference: ref ?? null, reason: typeof tagged.reason === "string" ? tagged.reason : null } }
      const candidate = { statementLineId: line.id, amount: line.amount.toFixed(2), currency, occurredAt: line.occurredAt.toISOString(),
        returnTransactionId: line.providerTransactionId, revision: hash(evidence) }
      eligible.push({ candidate, evidence, period, line })
      if (eligible.length === 2) return eligible
    }
    if (lines.length < 25) break
    after = lines[lines.length-1].id
  }
  return eligible
}
function independent(original: Original, actorId: string) {
  return ![original.payment.requestedById,original.payment.approvedById,original.payment.releasedById].includes(actorId)
}

export async function loadSupplierPaymentReturnReview(paymentIdInput: string, scopeInput: PaymentRequestScope): Promise<SupplierPaymentReturnView> {
  const paymentId = id.parse(paymentIdInput), scope = paymentRequestScopeSchema.parse(scopeInput)
  return db.$transaction(async tx => {
    const access = await paymentReconciliationAuthority(tx, scope, "read", false)
    const base = { paymentId, enabled: enabled(), eligible: false, ambiguous: false, canPrepare: false, original: null, candidates: [], review: null }
    if (!await storageReady(tx)) return base
    const prior = await stored(tx, scope.organizationId, paymentId)
    if (prior) return { ...base, eligible: true, review: prior.review }
    if (!enabled()) return base
    const original = await originalPayment(tx, scope.organizationId, paymentId)
    if (!original) return base
    const candidates = await candidatesFor(tx, original)
    const ambiguous = candidates.length > 1
    return { ...base, eligible: true, ambiguous, original: { originalDebitLineId: original.debit.id,
      originalBankReference: original.debit.providerReference, originalBankTransactionId: original.debit.providerTransactionId,
      originalDebitAt: original.debit.occurredAt.toISOString(), originalPeriodName: original.period.name, allocations: original.allocations },
      canPrepare: !ambiguous && independent(original, scope.actorId)
      && hasRbacPermission(access.permissions,"payments.reconciliation.exception.resolve"), candidates: ambiguous ? [] : candidates.map(c => c.candidate) }
  }, { isolationLevel: "RepeatableRead", timeout: 20000 })
}

export async function listSupplierPaymentReturnReviews(input: { after?: string }, scopeInput: PaymentRequestScope) {
  const { after } = z.object({ after: z.string().uuid().optional() }).strict().parse(input), scope = paymentRequestScopeSchema.parse(scopeInput)
  return db.$transaction(async tx => {
    await paymentReconciliationAuthority(tx, scope, "read", false)
    if (!await storageReady(tx)) return { rows: [], nextCursor: null }
    const result = await tx.$queryRaw<{ review: SupplierPaymentReturnReview }[]>(Prisma.sql`SELECT review FROM supplier_payment_return_reviews
      WHERE "organizationId"=${scope.organizationId} ${after ? Prisma.sql`AND ("recordedAt",id)<(SELECT "recordedAt",id FROM supplier_payment_return_reviews
        WHERE id=${after} AND "organizationId"=${scope.organizationId})` : Prisma.empty}
      ORDER BY "recordedAt" DESC,id DESC LIMIT 26`)
    const rows = result.slice(0,25).map(r => r.review)
    return { rows, nextCursor: result.length > 25 ? rows[24].id : null }
  }, { isolationLevel: "RepeatableRead" })
}

export async function queueSupplierPaymentReturn(input: SupplierPaymentReturnCommand, scopeInput: PaymentRequestScope) {
  const cmd = commandSchema.parse(input), scope = paymentRequestScopeSchema.parse(scopeInput)
  const { organizationId, actorId } = scope, requestHash = hash({ cmd, actorId })
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async tx => {
        await paymentReconciliationAuthority(tx, scope, "propose", false)
        if (!await storageReady(tx)) throw new BusinessRuleError("New supplier return reviews are paused.")
        const prior = await stored(tx, organizationId, cmd.paymentId, cmd.idempotencyKey)
        if (prior) {
          if (prior.requestHash !== requestHash) throw new IdempotencyConflictError()
          return { review: prior.review, replayed: true }
        }
        if (!enabled()) throw new BusinessRuleError("New supplier return reviews are paused.")
        await tx.$queryRaw`SELECT id FROM supplier_payments WHERE id=${cmd.paymentId} AND "organizationId"=${organizationId} FOR UPDATE`
        await tx.$queryRaw`SELECT id FROM statement_lines WHERE id=${cmd.statementLineId} AND "organizationId"=${organizationId} FOR UPDATE`
        if (await stored(tx, organizationId, cmd.paymentId)) throw new ConflictError("A return for this payment is already in Finance review.")
        const original = await originalPayment(tx, organizationId, cmd.paymentId)
        if (!original) throw new NotFoundError("A verified original bank payment is required.")
        if (!independent(original,actorId)) throw new ForbiddenError("An independent Treasury reviewer must prepare this return.")
        const matches = await candidatesFor(tx, original), found = matches[0]
        if (matches.length !== 1 || found.candidate.statementLineId !== cmd.statementLineId || found.candidate.revision !== cmd.expectedRevision)
          throw new ConflictError("Return evidence changed or is ambiguous. Review the reconciled debit and incoming credit again.")
        await paymentReconciliationAuthority(tx, scope, "propose", true)
        const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId }, select: { firstName: true, lastName: true } })
        const now = new Date(), review: SupplierPaymentReturnReview = { id: randomUUID(), organizationId, paymentId: cmd.paymentId,
          paymentNumber: original.payment.paymentNumber, supplierName: original.supplierName, status: "FINANCE_REVIEW", amount: found.candidate.amount,
          currency: found.candidate.currency, statementLineId: found.line.id, originalDebitLineId: original.debit.id, originalReceiptId: original.verified.receiptId,
          originalJournalId: original.journalId, originalPeriodId: original.period.id, originalPeriodStatus: original.period.status, originalPeriodName: original.period.name,
          returnPeriodId: found.period?.id ?? null, returnPeriodName: found.period?.name ?? null, originalBankReference: original.debit.providerReference,
          originalBankTransactionId: original.debit.providerTransactionId, originalDebitAt: original.debit.occurredAt.toISOString(),
          returnBankReference: found.line.providerReference, returnTransactionId: found.candidate.returnTransactionId, returnedAt: found.candidate.occurredAt,
          allocations: original.allocations, actorId, actorName: [actor.firstName,actor.lastName].filter(Boolean).join(" "), recordedAt: now.toISOString() }
        await tx.$executeRaw`INSERT INTO supplier_payment_return_reviews
          (id,"organizationId","paymentId","providerAccountId","originalDebitLineId","statementLineId","returnTransactionId","originalReceiptId","actorId",
           "requestId","requestHash","reviewRevision","recordedAt",evidence,review)
          VALUES (${review.id},${organizationId},${cmd.paymentId},${original.debit.providerAccountId},${original.debit.id},${found.line.id},
            ${review.returnTransactionId},${review.originalReceiptId},${actorId},${cmd.idempotencyKey},${requestHash},${cmd.expectedRevision},
            ${now},${JSON.stringify(found.evidence)}::jsonb,${JSON.stringify(review)}::jsonb)`
        await tx.auditLog.create({ data: { organizationId, userId: actorId, entityType: "SupplierPayment", entityId: cmd.paymentId,
          action: "SUPPLIER_PAYMENT_RETURN_FINANCE_REVIEW", changes: { reviewId: review.id, originalReceiptId: review.originalReceiptId,
            creditLineId: found.line.id, evidenceRevision: cmd.expectedRevision } } })
        return { review, replayed: false }
      }, { isolationLevel: "Serializable", timeout: 25000 })
    } catch(error) {
      const retryable = error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2034"
        || error.code === "P2010" && ["40001","40P01","23505"].includes(String(error.meta?.code)))
      if (!retryable) throw error
      if (attempt >= 3) throw new ConflictError("The payment return changed concurrently. Refresh the review and retry the original request.")
    }
  }
}
