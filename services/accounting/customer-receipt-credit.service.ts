import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { resolveCustomerSettlementPaymentAuthority } from "@/services/payments/customer-settlement-payment-authority.service"
import { postApprovedReceiptSettlementInTx } from "./customer-settlement.service"
import { reverseApprovedReceiptSettlementInTx } from "./customer-settlement-reversal.service"
import { getOpenPeriodForDate } from "./periods.service"
import { postCreditApplicationInTx } from "./customer-receipt-credit-posting"
import {
  access,
  asMoney,
  ensureSite,
  eventsFor,
  installed,
  invoice,
  mappedAccounts,
  pilotEnabled,
  postingDate,
  remaining,
  requireOpen,
  requireOperation,
  type CreditActor,
  type CreditAccess,
  type CreditEvent,
  type CreditOperation,
  type CreditRow,
  type Tx,
} from "./customer-receipt-credit-data"

const id = z.string().trim().min(1).max(191),
  command = z.string().uuid(),
  day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason = z.string().trim().min(3).max(500)
const proposeSchema = z
  .object({
    commandId: command,
    customerId: id,
    paymentTransactionId: id,
    allocations: z
      .array(z.object({ documentId: id, amount: z.string() }))
      .min(1)
      .max(50),
    effectiveDate: day,
    reason,
  })
  .strict()
const decision = z.object({ creditId: id, commandId: command }).strict()
const correction = decision.extend({ effectiveDate: day, reason })
const application = correction.extend({ documentId: id, amount: z.string() })
const undo = correction.extend({ applicationId: id })

type CommandInput = { commandId: string }
type Result = {
  creditId: string
  replayed: boolean
  applicationId?: string
  settlementId?: string
  journalEntryId?: string
}
type Fact = {
  creditId: string
  amount: Prisma.Decimal
  effectiveAt: Date
  reason: string
  applicationId?: string
  documentId?: string
  settlementId?: string
  journalEntryId?: string
  customerLedgerEntryId?: string
}
type Context = { tx: Tx; auth: CreditAccess; digest: string }
const result = (e: Fact | CreditEvent, replayed: boolean): Result => ({
  creditId: e.creditId,
  replayed,
  ...(e.applicationId ? { applicationId: e.applicationId } : {}),
  ...(e.settlementId ? { settlementId: e.settlementId } : {}),
  ...(e.journalEntryId ? { journalEntryId: e.journalEntryId } : {}),
})

async function transact(
  input: CommandInput,
  actor: CreditActor,
  op: CreditOperation,
  execute: (ctx: Context) => Promise<Fact>,
) {
  const org = actor.organizationId,
    digest = hashBusinessPayload({ organizationId: org, actorId: actor.actorId, operation: op, input })
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(
        async (tx) => {
          const auth = await access(tx, actor, true)
          requireOperation(auth, actor, op)
          if (!(await installed(tx))) throw new BusinessRuleError("Customer credit controls are unavailable.")
          await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${org + "|receipt-credit|" + input.commandId},0))`
          const [prior] = await tx.$queryRaw<
            CreditEvent[]
          >`SELECT * FROM customer_receipt_credit_events WHERE "organizationId"=${org} AND "commandId"=${input.commandId}`
          if (prior) {
            const [bound] = await tx.$queryRaw<
              { locationId: string; customerId: string }[]
            >`SELECT "locationId","customerId" FROM customer_receipt_credits WHERE id=${prior.creditId} AND "organizationId"=${org}`
            if (!bound || (actor.expectedCustomerId && bound.customerId !== actor.expectedCustomerId))
              throw new NotFoundError("Customer credit was not found.")
            await ensureSite(tx, actor, auth, bound.locationId)
            if (prior.commandHash !== digest || prior.operation !== op || prior.actorId !== actor.actorId)
              throw new ConflictError("This command already has different receipt evidence.")
            return result(prior, true)
          }
          if (!pilotEnabled() && (op === "PROPOSE" || op === "APPROVE"))
            throw new BusinessRuleError("New customer credit transactions are paused.")
          const fact = await execute({ tx, auth, digest })
          requireOperation(auth, actor, op)
          await tx.$executeRaw`INSERT INTO customer_receipt_credit_events
          (id,"organizationId","creditId",operation,"actorId","commandId","commandHash","effectiveAt",amount,reason,"applicationId","documentId","settlementId","journalEntryId","customerLedgerEntryId")
          VALUES(${randomUUID()},${org},${fact.creditId},${op},${actor.actorId},${input.commandId},${digest},${fact.effectiveAt.toISOString()}::timestamp,${fact.amount},${fact.reason},
          ${fact.applicationId ?? null},${fact.documentId ?? null},${fact.settlementId ?? null},${fact.journalEntryId ?? null},${fact.customerLedgerEntryId ?? null})`
          return result(fact, false)
        },
        { isolationLevel: "ReadCommitted", timeout: 60000, maxWait: 10000 },
      )
    } catch (error) {
      const e = error as { code?: string; meta?: { code?: string } }
      if (
        attempt < 2 &&
        (e.code === "P2034" || (e.code === "P2010" && ["40001", "40P01"].includes(e.meta?.code ?? "")))
      )
        continue
      throw error
    }
  }
}

async function lockCredit(ctx: Context, actor: CreditActor, id: string) {
  const [c] = await ctx.tx.$queryRaw<
    CreditRow[]
  >`SELECT * FROM customer_receipt_credits WHERE id=${id} AND "organizationId"=${actor.organizationId} FOR UPDATE`
  if (!c || (actor.expectedCustomerId && c.customerId !== actor.expectedCustomerId))
    throw new NotFoundError("Customer credit was not found.")
  await ensureSite(ctx.tx, actor, ctx.auth, c.locationId)
  const events = await eventsFor(ctx.tx, c.organizationId, c.id)
  if (events.some((e) => e.operation === "DECLINE"))
    throw new ConflictError("This proposal was declined. Select its replacement or propose a new allocation.")
  if (events.some((e) => e.operation === "REVERSE"))
    throw new ConflictError("This customer receipt was reversed.")
  return { c, events, approval: events.find((e) => e.operation === "APPROVE") }
}
async function requireCurrentCurrency(tx: Tx, c: CreditRow) {
  const tenant = await tx.organization.findUniqueOrThrow({
    where: { id: c.organizationId },
    select: { currency: true },
  })
  if (tenant.currency !== c.currency)
    throw new ConflictError("The retained customer credit currency requires Finance review.")
}
async function verifyAccounts(tx: Tx, c: CreditRow) {
  await requireCurrentCurrency(tx, c)
  const a = await mappedAccounts(tx, c.organizationId, c.currency)
  if (a.arAccountId !== c.arAccountId || a.liabilityAccountId !== c.liabilityAccountId)
    throw new ConflictError("The reviewed account mapping changed.")
}
function appDate(date: string, c: CreditRow, events: CreditEvent[], other: Date[]) {
  return postingDate(date, [c.effectiveAt, ...events.map((e) => e.effectiveAt), ...other])
}
export function proposeCustomerReceiptCredit(actor: CreditActor, raw: z.input<typeof proposeSchema>) {
  const parsed = proposeSchema.parse(raw)
  const input = {
    ...parsed,
    allocations: parsed.allocations
      .map((a) => ({ ...a, amount: asMoney(a.amount).toFixed(2) }))
      .sort((a, b) => a.documentId.localeCompare(b.documentId)),
  }
  if (new Set(input.allocations.map((a) => a.documentId)).size !== input.allocations.length)
    throw new BusinessRuleError("Select each invoice only once.")
  return transact(input, actor, "PROPOSE", async ({ tx, auth }) => {
    const org = actor.organizationId
    if (actor.expectedCustomerId && input.customerId !== actor.expectedCustomerId)
      throw new NotFoundError("Customer credit was not found.")
    const payment = await tx.paymentTransaction.findFirst({
      where: { organizationId: org, id: input.paymentTransactionId },
      select: {
        id: true,
        amount: true,
        currencyCode: true,
        confirmedAt: true,
        sourceId: true,
        sourceType: true,
      },
    })
    const tenant = await tx.organization.findUniqueOrThrow({ where: { id: org }, select: { currency: true } })
    if (
      !payment ||
      !payment.confirmedAt ||
      payment.sourceId ||
      payment.sourceType ||
      payment.currencyCode !== tenant.currency
    )
      throw new BusinessRuleError(
        "Choose an unclaimed confirmed bank receipt in the customer settlement currency.",
      )
    const evidence = await resolveCustomerSettlementPaymentAuthority(tx, {
      organizationId: org,
      paymentMethod: "BANK_TRANSFER",
      paymentTransactionId: payment.id,
      amount: payment.amount,
      currencyCode: tenant.currency,
    })
    if (!evidence) throw new BusinessRuleError("Confirmed bank evidence is required.")
    const [duplicate] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT c.id FROM customer_receipt_credits c WHERE c."receiptId"=${payment.id} AND NOT EXISTS (SELECT FROM customer_receipt_credit_events e WHERE e."creditId"=c.id AND e.operation='DECLINE')`
    if (duplicate)
      throw new ConflictError("This receipt already has a proposal. Open its customer credit history.")
    const accounts = await mappedAccounts(tx, org, tenant.currency)
    const docs: Array<Awaited<ReturnType<typeof invoice>>> = []
    for (const a of input.allocations) docs.push(await invoice(tx, org, input.customerId, a.documentId, true))
    const site = docs[0].locationId
    await ensureSite(tx, actor, auth, site)
    for (const [i, d] of docs.entries())
      requireOpen(d, tenant.currency, site, asMoney(input.allocations[i].amount))
    const effective = postingDate(input.effectiveDate, [
      payment.confirmedAt,
      ...docs.map((d) => d.state.effectiveAt),
    ])
    await getOpenPeriodForDate(org, effective, tx)
    const allocated = input.allocations.reduce((sum, a) => sum.plus(a.amount), new Prisma.Decimal(0))
    const residual = payment.amount.minus(allocated)
    if (!residual.gt(0))
      throw new BusinessRuleError("The approved-credit path requires a positive unapplied remainder.")
    const creditId = randomUUID(),
      allocations = input.allocations.map((a, i) => ({ ...a, documentNumber: docs[i].documentNumber }))
    await tx.$executeRaw`INSERT INTO customer_receipt_credits
      (id,"organizationId","customerId","locationId","receiptId","receiptReference",currency,amount,"allocatedAmount","originalCredit",
      "liabilityAccountId","arAccountId","bankAccountId","providerEventId",allocations,"preparedById",reason,"effectiveAt")
      VALUES(${creditId},${org},${input.customerId},${site},${payment.id},${evidence.providerReference},${tenant.currency},${payment.amount},${allocated},${residual},
      ${accounts.liabilityAccountId},${accounts.arAccountId},${evidence.ledgerAccountId},${evidence.providerEventId},${JSON.stringify(allocations)}::jsonb,${actor.actorId},${input.reason},${effective.toISOString()}::timestamp)`
    return { creditId, amount: residual, effectiveAt: effective, reason: input.reason }
  })
}

const decline = decision.extend({ reason })
export function declineCustomerReceiptCredit(actor: CreditActor, raw: z.input<typeof decline>) {
  const input = decline.parse(raw)
  return transact(input, actor, "DECLINE", async (ctx) => {
    const { c, approval } = await lockCredit(ctx, actor, input.creditId)
    if (approval) throw new ConflictError("Only an unposted proposal can be declined.")
    if (c.preparedById === actor.actorId)
      throw new ForbiddenError("A different Finance reviewer must decline this proposal.")
    return { creditId: c.id, effectiveAt: new Date(), amount: c.originalCredit, reason: input.reason }
  })
}
export function approveCustomerReceiptCredit(actor: CreditActor, raw: z.input<typeof decision>) {
  const input = decision.parse(raw)
  return transact(input, actor, "APPROVE", async (ctx) => {
    const { tx, auth, digest } = ctx,
      { c, approval } = await lockCredit(ctx, actor, input.creditId)
    if (c.preparedById === actor.actorId)
      throw new ForbiddenError("An independent Finance reviewer must approve the receipt.")
    if (approval) throw new ConflictError("This receipt credit is already approved.")
    await verifyAccounts(tx, c)
    const payment = await resolveCustomerSettlementPaymentAuthority(tx, {
      organizationId: c.organizationId,
      paymentMethod: "BANK_TRANSFER",
      paymentTransactionId: c.receiptId,
      amount: c.amount,
      currencyCode: c.currency,
    })
    if (
      !payment ||
      payment.providerEventId !== c.providerEventId ||
      payment.ledgerAccountId !== c.bankAccountId ||
      payment.providerReference !== c.receiptReference
    )
      throw new ConflictError("The original receipt or bank mapping changed.")
    for (const a of c.allocations) {
      const doc = await invoice(tx, c.organizationId, c.customerId, a.documentId, true)
      requireOpen(doc, c.currency, c.locationId, asMoney(a.amount))
      if (doc.state.effectiveAt > c.effectiveAt)
        throw new ConflictError("Invoice evidence changed after the proposed effective date.")
    }
    const posting = await postApprovedReceiptSettlementInTx(
      tx,
      {
        customerId: c.customerId,
        paymentTransactionId: c.receiptId,
        amount: c.amount.toFixed(2),
        method: "BANK_TRANSFER",
        settlementDate: c.effectiveAt,
        externalReference: c.receiptReference,
        idempotencyKey: input.commandId,
        correlationId: input.commandId,
        documentHash: digest,
        evidenceHash: digest,
        notes: c.reason,
        allocations: c.allocations.map((a) => ({
          customerReceivableDocumentId: a.documentId,
          amount: a.amount,
        })),
      },
      {
        organizationId: c.organizationId,
        actorId: actor.actorId,
        actorPermissions: auth.permissions,
        lastAuthAt: auth.session.assuranceVerifiedAt,
      },
      {
        id: c.id,
        amount: c.originalCredit,
        liabilityAccountId: c.liabilityAccountId,
        arAccountId: c.arAccountId,
      },
    )
    return {
      creditId: c.id,
      amount: c.originalCredit,
      effectiveAt: c.effectiveAt,
      reason: c.reason,
      settlementId: posting.settlementId,
      journalEntryId: posting.journalEntryId,
    }
  })
}

export function applyCustomerReceiptCredit(actor: CreditActor, raw: z.input<typeof application>) {
  const parsed = application.parse(raw),
    input = { ...parsed, amount: asMoney(parsed.amount).toFixed(2) },
    amount = asMoney(input.amount)
  return transact(input, actor, "APPLY", async (ctx) => {
    const { tx, digest } = ctx,
      { c, events, approval } = await lockCredit(ctx, actor, input.creditId)
    if (!approval || remaining(events).lt(amount))
      throw new ConflictError("The approved customer credit has insufficient remaining balance.")
    await verifyAccounts(tx, c)
    const doc = await invoice(tx, c.organizationId, c.customerId, input.documentId, true)
    requireOpen(doc, c.currency, c.locationId, amount)
    const at = appDate(input.effectiveDate, c, events, [doc.issuedAt, doc.state.effectiveAt]),
      applicationId = randomUUID()
    await tx.$executeRaw`INSERT INTO customer_receipt_credit_applications (id,"organizationId","creditId","documentId","documentNumber",amount,"effectiveAt","appliedById",reason)
      VALUES(${applicationId},${c.organizationId},${c.id},${doc.id},${doc.documentNumber},${amount},${at.toISOString()}::timestamp,${actor.actorId},${input.reason})`
    const posted = await postCreditApplicationInTx(
      tx,
      actor,
      c,
      doc,
      amount,
      applicationId,
      input.commandId,
      at,
      input.reason,
      digest,
      null,
    )
    return {
      creditId: c.id,
      applicationId,
      documentId: doc.id,
      amount,
      effectiveAt: at,
      reason: input.reason,
      ...posted,
    }
  })
}

export function undoCustomerReceiptCreditApplication(actor: CreditActor, raw: z.input<typeof undo>) {
  const input = undo.parse(raw)
  return transact(input, actor, "UNDO", async (ctx) => {
    const { tx, digest } = ctx,
      { c, events } = await lockCredit(ctx, actor, input.creditId)
    await requireCurrentCurrency(tx, c)
    const original = events.find((e) => e.operation === "APPLY" && e.applicationId === input.applicationId)
    if (
      !original?.journalEntryId ||
      !original.documentId ||
      events.some((e) => e.operation === "UNDO" && e.applicationId === input.applicationId)
    ) {
      throw new ConflictError("Select an outstanding application of this credit.")
    }
    if (original.actorId === actor.actorId)
      throw new ForbiddenError("A different Finance reviewer must undo this application.")
    const doc = await invoice(tx, c.organizationId, c.customerId, original.documentId, true)
    if (
      doc.currency !== c.currency ||
      doc.locationId !== c.locationId ||
      doc.state.paidAmount.lt(original.amount)
    )
      throw new ConflictError("The original applied invoice needs Finance review.")
    const at = appDate(input.effectiveDate, c, events, [doc.state.effectiveAt])
    const posted = await postCreditApplicationInTx(
      tx,
      actor,
      c,
      doc,
      original.amount,
      input.applicationId,
      input.commandId,
      at,
      input.reason,
      digest,
      original.journalEntryId,
    )
    return {
      creditId: c.id,
      applicationId: input.applicationId,
      documentId: doc.id,
      amount: original.amount,
      effectiveAt: at,
      reason: input.reason,
      ...posted,
    }
  })
}

export function reverseCustomerReceiptCredit(actor: CreditActor, raw: z.input<typeof correction>) {
  const input = correction.parse(raw)
  return transact(input, actor, "REVERSE", async (ctx) => {
    const { tx, auth, digest } = ctx,
      { c, events, approval } = await lockCredit(ctx, actor, input.creditId)
    if (!approval?.settlementId || !remaining(events).eq(c.originalCredit))
      throw new ConflictError("Undo all outstanding applications before reversing the original receipt.")
    if (c.preparedById === actor.actorId || approval.actorId === actor.actorId)
      throw new ForbiddenError("A different Finance reviewer must reverse the source receipt.")
    await requireCurrentCurrency(tx, c)
    const originalStates = []
    for (const item of c.allocations)
      originalStates.push(
        (await invoice(tx, c.organizationId, c.customerId, item.documentId, true)).state.effectiveAt,
      )
    const at = appDate(input.effectiveDate, c, events, originalStates)
    const fresh = auth.session.assuranceVerifiedAt!
    const posted = await reverseApprovedReceiptSettlementInTx(
      tx,
      {
        customerSettlementId: approval.settlementId,
        reversalDate: at,
        reason: input.reason,
        idempotencyKey: input.commandId,
        correlationId: input.commandId,
        documentHash: digest,
        evidenceHash: digest,
      },
      {
        organizationId: c.organizationId,
        actorId: actor.actorId,
        actorPermissions: auth.permissions,
        freshAuth: {
          lastAuthAt: fresh,
          claims: {
            userId: actor.actorId,
            tenantId: c.organizationId,
            assuranceOrganizationId: c.organizationId,
            assuranceLevel: auth.session.assuranceLevel,
            lastAuthAt: +fresh,
          },
        },
      },
      { id: c.id, amount: c.originalCredit },
    )
    return {
      creditId: c.id,
      amount: c.originalCredit,
      effectiveAt: at,
      reason: input.reason,
      settlementId: approval.settlementId,
      journalEntryId: posted.reversalJournalEntryId,
    }
  })
}
export {
  readCustomerReceiptCreditWorkbench,
  listPendingCustomerReceiptCredits,
  type CustomerReceiptCreditWorkbench,
} from "./customer-receipt-credit-workbench.service"
