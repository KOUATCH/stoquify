import "server-only"
import { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { readDeliveryActorInTx, type DeliveryActor } from "@/services/order-to-cash/delivery-authority"

export type CreditActor = DeliveryActor & { expectedCustomerId?: string }
export type Tx = Prisma.TransactionClient
export type CreditOperation = "PROPOSE" | "APPROVE" | "DECLINE" | "APPLY" | "UNDO" | "REVERSE"
export type Allocation = { documentId: string; documentNumber: string; amount: string }
export type CreditRow = {
  id: string
  organizationId: string
  customerId: string
  locationId: string
  receiptId: string
  receiptReference: string
  currency: string
  amount: Prisma.Decimal
  allocatedAmount: Prisma.Decimal
  originalCredit: Prisma.Decimal
  liabilityAccountId: string
  bankAccountId: string
  arAccountId: string
  providerEventId: string
  allocations: Allocation[]
  preparedById: string
  reason: string
  effectiveAt: Date
  createdAt: Date
}
export type CreditEvent = {
  id: string
  organizationId: string
  creditId: string
  operation: CreditOperation
  actorId: string
  commandId: string
  commandHash: string
  effectiveAt: Date
  createdAt: Date
  amount: Prisma.Decimal
  reason: string
  applicationId: string | null
  documentId: string | null
  journalEntryId: string | null
  customerLedgerEntryId: string | null
  settlementId: string | null
}
export type ApplicationRow = {
  id: string
  documentId: string
  documentNumber: string
  amount: Prisma.Decimal
  effectiveAt: Date
  appliedById: string
  reason: string
}
export const pilotEnabled = () => process.env.CUSTOMER_RECEIPT_CREDIT_ENABLED === "true"
export { receiptCreditSchemaInstalled as installed } from "./customer-receipt-credit-schema"
export function asMoney(value: string) {
  if (
    typeof value !== "string" ||
    !/^\d{1,12}(?:\.\d{1,2})?$/.test(value) ||
    !new Prisma.Decimal(value).gt(0)
  ) {
    throw new BusinessRuleError("Enter a positive amount with at most two decimal places.")
  }
  return new Prisma.Decimal(value)
}
export function postingDate(day: string, laterThan: Date[]) {
  const date = new Date(day + "T00:00:00.000Z"),
    now = new Date()
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(+date) ||
    date.toISOString().slice(0, 10) !== day ||
    +date > +now
  ) {
    throw new BusinessRuleError("Select a valid open posting date through today.")
  }
  const lower = laterThan.reduce((time, d) => Math.max(time, +d), +date)
  if (new Date(lower).toISOString().slice(0, 10) !== day || lower > +now)
    throw new BusinessRuleError("The effective date precedes its original evidence.")
  return new Date(lower)
}
export async function access(tx: Tx, actor: CreditActor, write: boolean) {
  const current = await readDeliveryActorInTx(tx, actor)
  const accounting = await evaluateModuleAccessInTx(tx, {
    organizationId: actor.organizationId,
    userId: actor.actorId,
    actorPermissions: current.permissions,
    moduleSlug: "accounting",
    surfaceType: "action",
    surface: "finance.receivables.customer-credit",
    accessIntent: write ? "write" : "read",
    mode: "enforce",
  })
  if (!accounting.allowed) throw new ForbiddenError("Current accounting access is required.")
  const has = (grant: string) => hasRbacPermission(current.permissions, grant)
  return {
    ...current,
    canCollect: has("finance.receivables.collect"),
    canPost: has("accounting.journal.post"),
    canReverse: has("finance.receivables.reverse"),
    canRead: has("finance.receivables.read"),
  }
}
export type CreditAccess = Awaited<ReturnType<typeof access>>
export function requireOperation(auth: CreditAccess, actor: CreditActor, op: CreditOperation) {
  if (op === "PROPOSE" ? !auth.canCollect : !auth.canPost || (op === "REVERSE" && !auth.canReverse)) {
    throw new ForbiddenError("You do not have authority for this customer credit operation.")
  }
  const session = auth.session,
    now = Date.now()
  if (
    session.assuranceOrganizationId !== actor.organizationId ||
    session.assuranceMethod !== "password" ||
    session.assuranceLevel < 1 ||
    !session.assuranceVerifiedAt ||
    +session.assuranceVerifiedAt > now ||
    now - +session.assuranceVerifiedAt > 300000 ||
    (session.assuranceLockedUntil && +session.assuranceLockedUntil > now)
  ) {
    throw new BusinessRuleError(
      "Verify your password before this receipt credit operation.",
      "FRESH_AUTH_REQUIRED",
    )
  }
}
export async function ensureSite(tx: Tx, actor: CreditActor, auth: CreditAccess, locationId: string) {
  const rows = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM locations WHERE id=${locationId} AND "organizationId"=${actor.organizationId}
    AND "isActive" AND "deletedAt" IS NULL AND (${auth.siteScope?.managerId ?? null}::text IS NULL OR "managerId"=${auth.siteScope?.managerId ?? null}::text) FOR SHARE`
  if (!rows.length) throw new ForbiddenError("The invoice site is outside your current authority.")
}
export async function invoice(tx: Tx, org: string, customerId: string, id: string, lock = false) {
  const rows = await tx.$queryRaw<
    {
      id: string
      documentNumber: string
      currency: string
      locationId: string
      invoiceDate: Date
      issuedAt: Date
    }[]
  >(Prisma.sql`
    SELECT d.id,d."documentNumber",d.currency,o."locationId",d."invoiceDate",d."issuedAt" FROM customer_receivable_documents d
    JOIN sales_orders o ON o.id=d."sourceSalesOrderId" AND o."organizationId"=d."organizationId" AND o."customerId"=d."customerId" AND o."deletedAt" IS NULL
    WHERE d.id=${id} AND d."organizationId"=${org} AND d."customerId"=${customerId} ${lock ? Prisma.sql`FOR UPDATE OF d` : Prisma.empty}`)
  if (!rows[0]?.locationId)
    throw new BusinessRuleError("Select an original invoice belonging to this customer and site.")
  const state = await tx.customerReceivableDocumentState.findFirstOrThrow({
    where: { organizationId: org, documentId: id },
    orderBy: { version: "desc" },
  })
  return { ...rows[0], state }
}
export async function mappedAccounts(tx: Tx, org: string, currency: string) {
  const rows = await tx.$queryRaw<
    { id: string; mappingKey: string }[]
  >`SELECT a.id,a."mappingKey" FROM chart_of_accounts a WHERE a."organizationId"=${org}
    AND a.currency=${currency} AND a."isActive" AND a."deletedAt" IS NULL AND NOT EXISTS(SELECT FROM chart_of_accounts ch WHERE ch."parentId"=a.id)
    AND ((a."mappingKey"='CUSTOMER_UNAPPLIED_CREDIT' AND a.type='LIABILITY' AND a."normalBalance"='CREDIT')
    OR (a."mappingKey"='ACCOUNTS_RECEIVABLE' AND a.type='ASSET' AND a."normalBalance"='DEBIT')) ORDER BY a.id FOR SHARE`
  const liability = rows.filter((r) => r.mappingKey === "CUSTOMER_UNAPPLIED_CREDIT"),
    ar = rows.filter((r) => r.mappingKey === "ACCOUNTS_RECEIVABLE")
  if (liability.length !== 1 || ar.length !== 1)
    throw new BusinessRuleError(
      "Finance must configure a dedicated active customer-credit liability and receivable account in this currency.",
    )
  return { liabilityAccountId: liability[0].id, arAccountId: ar[0].id }
}
export function remaining(events: CreditEvent[]) {
  return events.reduce(
    (balance, e) =>
      e.operation === "APPROVE" || e.operation === "UNDO"
        ? balance.plus(e.amount)
        : e.operation === "APPLY" || e.operation === "REVERSE"
          ? balance.minus(e.amount)
          : balance,
    new Prisma.Decimal(0),
  )
}
export async function eventsFor(tx: Tx, org: string, id: string) {
  return tx.$queryRaw<
    CreditEvent[]
  >`SELECT * FROM customer_receipt_credit_events WHERE "organizationId"=${org} AND "creditId"=${id} ORDER BY "createdAt",id`
}
export function requireOpen(
  doc: Awaited<ReturnType<typeof invoice>>,
  currency: string,
  site: string,
  amount: Prisma.Decimal,
) {
  if (
    doc.currency !== currency ||
    doc.locationId !== site ||
    !["ISSUED", "PARTIALLY_PAID"].includes(doc.state.status) ||
    doc.state.unpaidAmount.lt(amount)
  ) {
    throw new ConflictError("Use an open invoice with enough outstanding balance for this currency and site.")
  }
}
