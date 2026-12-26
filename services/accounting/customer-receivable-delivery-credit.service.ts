import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { appendCustomerReceivableLifecycleStateInTx } from "./customer-receivable-lifecycle.service"
import { DELIVERY_CREDIT_STATE_SOURCE, receivableCreditedAmount } from "./customer-receivable-credit-balance"
import {
  loadCustomerReceivableWithLatestState,
  receivableMoney,
} from "./customer-receivable-document.service"

type CreditInput = {
  organizationId: string
  documentId: string
  creditId: string
  amount: Prisma.Decimal.Value
  effectiveAt: Date | string
  actorId: string
  businessEventId: string
  evidenceHash: string
}

/** Called in the same transaction that posted the return's customer ledger and balanced journal. */
export async function recordDeliveryCreditAppliedToReceivableInTx(
  tx: Prisma.TransactionClient,
  input: CreditInput,
) {
  const amount = receivableMoney(input.amount, "Delivery credit amount")
  const effectiveAt = new Date(input.effectiveAt)
  if (
    amount.lte(0) ||
    !amount.eq(input.amount) ||
    !Number.isFinite(effectiveAt.getTime()) ||
    !/^[0-9a-f]{64}$/.test(input.evidenceHash)
  )
    throw new BusinessRuleError("A valid positive delivery credit, date and SHA-256 digest are required.")
  const [retained] = await tx.$queryRaw<{ creditId: string }[]>`
    SELECT d.id AS "creditId" FROM delivery_receivable_credit_evidence_v1 d
    JOIN customer_receivable_documents doc ON doc.id=d."receivableDocumentId" AND doc."organizationId"=d."organizationId"
    WHERE d.id=${input.creditId} AND d."organizationId"=${input.organizationId} AND d."receivableDocumentId"=${input.documentId}
    AND d.amount=${amount} AND d."approvedById"=${input.actorId} AND d."businessEventId"=${input.businessEventId}
    AND d."effectiveAt"=(${effectiveAt}::timestamptz AT TIME ZONE 'UTC') AND d."evidenceHash"=${input.evidenceHash} FOR UPDATE OF doc`
  if (!retained)
    throw new NotFoundError(
      "The posted delivery credit does not match this invoice, customer and economic evidence.",
    )
  const source = {
    organizationId: input.organizationId,
    documentId: input.documentId,
    sourceType: DELIVERY_CREDIT_STATE_SOURCE,
    sourceId: input.creditId,
  }
  const prior = await tx.customerReceivableDocumentState.findFirst({ where: source })
  if (prior) {
    if (
      prior.actorId !== input.actorId ||
      prior.evidenceHash !== input.evidenceHash ||
      prior.effectiveAt.getTime() !== effectiveAt.getTime() ||
      !receivableCreditedAmount(prior.metadata).gte(amount)
    )
      throw new ConflictError("The existing credit application requires reconciliation.")
    return { state: prior, replayed: true }
  }
  const { document, latestState } = await loadCustomerReceivableWithLatestState(
    tx,
    input.organizationId,
    input.documentId,
  )
  if (!["ISSUED", "PARTIALLY_PAID"].includes(latestState.status) || latestState.unpaidAmount.lt(amount))
    throw new BusinessRuleError("The delivery credit exceeds the amount still open on this invoice.")
  const credited = receivableCreditedAmount(latestState.metadata)
  if (!latestState.paidAmount.plus(latestState.unpaidAmount).plus(credited).eq(document.totalAmount))
    throw new ConflictError("The invoice's cash, credit and open balances require reconciliation.")
  const open = latestState.unpaidAmount.minus(amount),
    nextCredit = credited.plus(amount)
  return appendCustomerReceivableLifecycleStateInTx(tx, {
    ...source,
    actorId: input.actorId,
    effectiveAt,
    evidenceHash: input.evidenceHash,
    status: open.isZero() ? "PAID" : latestState.paidAmount.isZero() ? "ISSUED" : "PARTIALLY_PAID",
    paidAmount: latestState.paidAmount,
    unpaidAmount: open,
    deliveryCredit: { creditedAmount: nextCredit.toFixed(2), postingEventId: input.businessEventId },
  })
}
