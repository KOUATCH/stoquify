import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"

type Tx = Prisma.TransactionClient
type Account = {
  id: string
  currentBalance: Prisma.Decimal
  creditLimit: Prisma.Decimal | null
  isActive: boolean
  currency: string
}
type Order = {
  id: string
  organizationId: string
  customerId: string
  total: Prisma.Decimal
  organization: { currency: string }
}
type State = "HELD" | "RESERVED" | "ISSUED" | "CONVERTED" | "RELEASED"
export type DeliveryCreditHold = {
  reason: "CREDIT_LIMIT" | "CUSTOMER_INACTIVE" | "CURRENCY_CHANGED" | "NO_CHARGE_ORDER"
  amount: string
  currency: string
  creditLimit: string | null
  currentBalance: string
  otherExposure: string
}
export type DeliveryCreditSnapshot = {
  amount: string
  currency: string
  state: State
  origin: "NATIVE" | "LEGACY"
  lastDecisionEventId: string | null
}

export async function lockCustomerCreditInTx(tx: Tx, organizationId: string, customerId: string) {
  const [account] = await tx.$queryRaw<Account[]>`
    SELECT c.id,c."currentBalance",c."creditLimit",c."isActive",o.currency
    FROM customers c JOIN organizations o ON o.id=c."organizationId"
    WHERE c."organizationId"=${organizationId} AND c.id=${customerId} AND c."deletedAt" IS NULL
    FOR UPDATE OF c FOR SHARE OF o`
  if (!account) throw new NotFoundError("Customer not found.")
  return account
}

export async function activeDeliveryCreditInTx(
  tx: Tx,
  organizationId: string,
  customerId: string,
  exceptOrder?: string,
) {
  const [schema] = await tx.$queryRaw<{ installed: boolean }[]>`SELECT to_regclass('delivery_active_shipment_credit') IS NOT NULL AS installed`
  if (schema?.installed) {
    const [result] = await tx.$queryRaw<{ exposure: Prisma.Decimal; mixedCurrency: boolean; invalid: boolean }[]>`
      SELECT coalesce(sum(e.amount),0) AS exposure,coalesce(bool_or(e.currency<>o.currency),false) AS "mixedCurrency",
        coalesce(bool_or(e.amount<0),false) AS invalid
      FROM delivery_active_shipment_credit e JOIN organizations o ON o.id=e."organizationId"
      WHERE e."organizationId"=${organizationId} AND e."customerId"=${customerId}
        AND (${exceptOrder ?? null}::text IS NULL OR e."salesOrderId"<>${exceptOrder ?? null}::text)`
    if (result.invalid) throw new ConflictError("The customer's outstanding shipment credit requires reconciliation.")
    return result
  }
  const [result] = await tx.$queryRaw<{ exposure: Prisma.Decimal; mixedCurrency: boolean }[]>`
    SELECT COALESCE(SUM(e.amount),0) AS exposure,COALESCE(BOOL_OR(e.currency<>o.currency),false) AS "mixedCurrency"
    FROM delivery_credit_exposures e JOIN organizations o ON o.id=e."organizationId"
    WHERE e."organizationId"=${organizationId} AND e."customerId"=${customerId} AND e.state IN ('RESERVED','ISSUED')
      AND (${exceptOrder ?? null}::text IS NULL OR e."salesOrderId"<>${exceptOrder ?? null}::text)`
  return result
}

export async function getDeliveryCreditSnapshotInTx(tx: Tx, organizationId: string, orderId: string) {
  const [row] = await tx.$queryRaw<DeliveryCreditSnapshot[]>`
    SELECT amount::text,currency,state,origin,"lastDecisionEventId" FROM delivery_credit_exposures
    WHERE "organizationId"=${organizationId} AND "salesOrderId"=${orderId}`
  return row ?? null
}

export async function reviewDeliveryCreditInTx(tx: Tx, order: Order, stage: "confirm" | "issue") {
  const account = await lockCustomerCreditInTx(tx, order.organizationId, order.customerId)
  const current = await getDeliveryCreditSnapshotInTx(tx, order.organizationId, order.id)
  if (stage === "issue" && (!current || current.state !== "RESERVED" || !order.total.eq(current.amount)))
    throw new ConflictError("The confirmed credit reservation does not match this delivery order.")
  if (stage === "confirm" && current && (current.state !== "HELD" || !order.total.eq(current.amount)))
    throw new ConflictError("The draft no longer matches its original credit decision.")
  const { exposure, mixedCurrency } = await activeDeliveryCreditInTx(
    tx,
    order.organizationId,
    order.customerId,
    order.id,
  )
  const currency = current?.currency ?? order.organization.currency
  let reason: DeliveryCreditHold["reason"] | null = null
  if (order.total.isZero()) {
    reason = "NO_CHARGE_ORDER"
  } else if (!account.isActive) {
    reason = "CUSTOMER_INACTIVE"
  } else if (mixedCurrency || account.currency !== currency) {
    reason = "CURRENCY_CHANGED"
  } else if (account.creditLimit !== null && account.currentBalance.plus(exposure).plus(order.total).gt(account.creditLimit)) {
    reason = "CREDIT_LIMIT"
  }
  const evidence = {
    amount: order.total.toFixed(2),
    currency,
    creditLimit: account.creditLimit?.toFixed(2) ?? null,
    currentBalance: account.currentBalance.toFixed(2),
    otherExposure: exposure.toFixed(2),
  }
  return { evidence, hold: reason ? { ...evidence, reason } : null }
}

export async function persistDeliveryCreditInTx(tx: Tx, order: Order, state: State, eventId: string) {
  const now = new Date()
  if (state === "HELD" || state === "RESERVED") {
    await tx.$executeRaw`INSERT INTO delivery_credit_exposures("salesOrderId","organizationId","customerId",amount,currency,state,origin,"lastDecisionEventId","updatedAt")
      VALUES(${order.id},${order.organizationId},${order.customerId},${order.total},${order.organization.currency},${state},'NATIVE',${eventId},${now})
      ON CONFLICT ("salesOrderId") DO UPDATE SET state=EXCLUDED.state,"lastDecisionEventId"=EXCLUDED."lastDecisionEventId","updatedAt"=EXCLUDED."updatedAt"`
    return
  }
  const expected = state === "ISSUED" ? ["RESERVED"] : state === "CONVERTED" ? ["ISSUED"] : ["HELD", "RESERVED"]
  const changed =
    await tx.$executeRaw(Prisma.sql`UPDATE delivery_credit_exposures SET state=${state},"lastDecisionEventId"=${eventId},"updatedAt"=${now}
    WHERE "organizationId"=${order.organizationId} AND "customerId"=${order.customerId} AND "salesOrderId"=${order.id} AND state IN (${Prisma.join(expected)})`)
  if (changed !== 1)
    throw new ConflictError("The delivery credit reservation is no longer eligible for this transition.")
}

export async function requireIssuedCreditInTx(tx: Tx, order: Order) {
  await lockCustomerCreditInTx(tx, order.organizationId, order.customerId)
  const exposure = await getDeliveryCreditSnapshotInTx(tx, order.organizationId, order.id)
  if (!exposure || exposure.state !== "ISSUED" || !order.total.eq(exposure.amount))
    throw new ConflictError("An issued credit reservation matching the original delivery is required before invoicing.")
  if (exposure.currency !== order.organization.currency)
    throw new BusinessRuleError(
      "The delivery currency changed. Finance must review the original exposure before billing.",
    )
}
