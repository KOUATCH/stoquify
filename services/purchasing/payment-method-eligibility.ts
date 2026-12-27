import "server-only"
import { PaymentMethod, Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { getActivePostingRule } from "@/services/accounting/posting-rules.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { conditionMatches } from "./posting-rule-condition"

const blocks = {
  BANK_ROUTE_APPROVAL_REQUIRED: [
    "The original approval does not identify its bank settlement route.",
    "REVIEW_BANK_ROUTE",
    "Request an independent bank-route review on this same payment.",
  ],
  UNSUPPORTED_METHOD: [
    "This payment method has no supported reconciliation evidence.",
    "TREASURY_REVIEW",
    "Ask Treasury to review the original method and evidence.",
  ],
  CURRENCY_UNSUPPORTED: [
    "This payment requires a supported currency-conversion path.",
    "REVIEW_CURRENCY",
    "Review the invoice and organization currencies.",
  ],
  EVIDENCE_MODULE_UNAVAILABLE: [
    "Payment reconciliation is unavailable for this organization.",
    "ENABLE_EVIDENCE_WORKFLOW",
    "Restore the reconciliation workflow before recording payment.",
  ],
  BANK_POSTING_RULE_UNAVAILABLE: [
    "The active supplier-payment posting rule is missing or invalid.",
    "CONFIGURE_BANK_POSTING",
    "Finance must configure the supplier-payment posting rule.",
  ],
  BANK_CREDIT_UNAVAILABLE: [
    "The bank posting rule does not identify a single full-amount settlement credit.",
    "CONFIGURE_BANK_POSTING",
    "Finance must review the credit account and the bank posting rule.",
  ],
  BANK_SETTLEMENT_UNAVAILABLE: [
    "An active bank provider with an approved settlement account is required.",
    "APPROVE_SETTLEMENT",
    "Treasury must approve an effective settlement account matching the payment ledger.",
  ],
  BANK_SETTLEMENT_AMBIGUOUS: [
    "More than one approved bank settlement route matches the payment.",
    "RESOLVE_DUPLICATE_SETTLEMENT",
    "Treasury must resolve the competing settlement routes.",
  ],
} as const

export type TreasuryReasonCode = keyof typeof blocks
type Proof = "CASH_VOUCHER" | "BANK_STATEMENT"
export type SupplierBankRoute = {
  providerAccountId: string
  settlementAccountId: string
  ledgerAccountId: string
  railId: string
}
export type PaymentMethodEligibility = {
  method: PaymentMethod
  eligible: boolean
  proof: Proof | null
  reasonCode: TreasuryReasonCode | null
  reason: string | null
  nextActionCode: (typeof blocks)[TreasuryReasonCode][1] | null
  nextAction: string | null
}
export function blockedPaymentMethod(
  method: PaymentMethod,
  reasonCode: TreasuryReasonCode,
): PaymentMethodEligibility {
  const [reason, nextActionCode, nextAction] = blocks[reasonCode]
  return { method, eligible: false, proof: null, reasonCode, reason, nextActionCode, nextAction }
}
const allowed = (method: PaymentMethod, proof: Proof): PaymentMethodEligibility => ({
  method,
  eligible: true,
  proof,
  reason: null,
  reasonCode: null,
  nextAction: null,
  nextActionCode: null,
})
export const supportedSupplierPaymentMethods = [PaymentMethod.CASH, PaymentMethod.BANK_TRANSFER] as const
export const unsupportedSupplierPaymentMethods = Object.values(PaymentMethod).filter(
  (m) => m !== "CASH" && m !== "BANK_TRANSFER",
)
type Tx = Prisma.TransactionClient
type Scope = { organizationId: string; currency: string; paymentDate: Date }
async function baseEligibility(tx: Tx, scope: Scope): Promise<TreasuryReasonCode | null> {
  const access = await evaluateModuleAccessInTx(tx, {
    organizationId: scope.organizationId,
    moduleSlug: "payment_reconciliation",
    surfaceType: "action",
    surface: "purchasing.supplier-payment.evidence-eligibility",
    accessIntent: "write",
    mode: "enforce",
  })
  if (!access.allowed) return "EVIDENCE_MODULE_UNAVAILABLE"
  const org = await tx.organization.findUniqueOrThrow({
    where: { id: scope.organizationId },
    select: { currency: true },
  })
  return org.currency === scope.currency ? null : "CURRENCY_UNSUPPORTED"
}

async function bankRoute(
  tx: Tx,
  scope: Scope,
  lock: boolean,
): Promise<SupplierBankRoute | TreasuryReasonCode> {
  const { organizationId, currency, paymentDate } = scope
  let rule
  try {
    rule = await getActivePostingRule(
      organizationId,
      { sourceType: "SUPPLIER_PAYMENT", postingPurpose: "SUPPLIER_PAYMENT", effectiveAt: paymentDate },
      tx,
    )
  } catch (e) {
    if (e instanceof BusinessRuleError || e instanceof NotFoundError) return "BANK_POSTING_RULE_UNAVAILABLE"
    throw e
  }
  if (
    !rule ||
    !(await tx.journal.findFirst({
      where: { organizationId, type: "BANK", isDefault: true, isActive: true },
      select: { id: true },
    }))
  )
    return "BANK_POSTING_RULE_UNAVAILABLE"
  const credits = rule.lines.filter(
    (line) => line.side === "CREDIT" && conditionMatches(line.condition, { paymentMethod: "BANK_TRANSFER" }),
  )
  const credit = credits[0]
  if (
    credits.length !== 1 ||
    !["SOURCE_AMOUNT", "NET_AMOUNT", "GROSS_AMOUNT"].includes(credit.amountSource) ||
    !credit.multiplier.eq(1)
  )
    return "BANK_CREDIT_UNAVAILABLE"
  const accounts = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT a.id FROM chart_of_accounts a WHERE a."organizationId" = ${organizationId}
      AND ${credit.accountId ? Prisma.sql`a.id = ${credit.accountId}` : Prisma.sql`a."mappingKey" = ${credit.mappingKey?.trim().toUpperCase() ?? ""}`}
      AND a."isActive" AND a."deletedAt" IS NULL AND (a.currency IS NULL OR a.currency = ${currency})
      AND NOT EXISTS (SELECT 1 FROM chart_of_accounts child WHERE child."parentId" = a.id)
    ORDER BY a.id LIMIT 2 ${lock ? Prisma.sql`FOR UPDATE OF a` : Prisma.empty}`)
  if (accounts.length !== 1) return "BANK_CREDIT_UNAVAILABLE"
  const now = new Date(),
    validThrough = new Date(Math.max(now.getTime(), paymentDate.getTime()))
  const rows = await tx.$queryRaw<SupplierBankRoute[]>(Prisma.sql`
    SELECT p.id AS "providerAccountId", s.id AS "settlementAccountId", s."ledgerAccountId", r.id AS "railId"
    FROM settlement_accounts s JOIN provider_accounts p ON p.id = s."providerAccountId" AND p."organizationId" = s."organizationId"
    JOIN payment_rails r ON r.id = p."paymentRailId" AND r."organizationId" = p."organizationId"
    JOIN chart_of_accounts suspense ON suspense.id = p."suspenseLedgerAccountId" AND suspense."organizationId" = p."organizationId"
    WHERE s."organizationId" = ${organizationId} AND s."ledgerAccountId" = ${accounts[0].id} AND p."settlementLedgerAccountId" = s."ledgerAccountId"
      AND p.status = 'ACTIVE' AND p."archivedAt" IS NULL AND p."currencyCode" = ${currency}
      AND r.type = 'BANK_TRANSFER' AND r."isActive" AND r."currencyCode" = ${currency} AND suspense."deletedAt" IS NULL AND suspense."isActive"
      AND s."approvalStatus" = 'APPROVED' AND s."effectiveFrom" <= (${now}::timestamptz AT TIME ZONE 'UTC')
      AND (s."effectiveTo" IS NULL OR s."effectiveTo" > (${validThrough}::timestamptz AT TIME ZONE 'UTC'))
    ORDER BY s.id LIMIT 2 ${lock ? Prisma.sql`FOR SHARE OF s,p,r,suspense` : Prisma.empty}`)
  if (!rows.length) return "BANK_SETTLEMENT_UNAVAILABLE"
  return rows.length === 1 ? rows[0] : "BANK_SETTLEMENT_AMBIGUOUS"
}

export async function listSupplierPaymentEligibilityInTx(
  tx: Tx,
  scope: Scope,
): Promise<PaymentMethodEligibility[]> {
  const base = await baseEligibility(tx, scope)
  const bank = base ?? (await bankRoute(tx, scope, false))
  return Object.values(PaymentMethod).map((method) => {
    if (method === "CASH") return base ? blockedPaymentMethod(method, base) : allowed(method, "CASH_VOUCHER")
    if (method === "BANK_TRANSFER")
      return typeof bank === "string" ? blockedPaymentMethod(method, bank) : allowed(method, "BANK_STATEMENT")
    return blockedPaymentMethod(method, "UNSUPPORTED_METHOD")
  })
}

export async function requireSupplierPaymentRouteInTx(
  tx: Tx,
  scope: Scope & { method: PaymentMethod },
  options: { retained?: unknown; lock?: boolean } = {},
) {
  const { method } = scope
  const reject = (code: TreasuryReasonCode): never => {
    const failure = blockedPaymentMethod(method, code)
    throw new BusinessRuleError(failure.reason + " " + failure.nextAction, code)
  }
  if (method !== "CASH" && method !== "BANK_TRANSFER") return reject("UNSUPPORTED_METHOD")
  const base = await baseEligibility(tx, scope)
  if (base) return reject(base)
  const route = method === "BANK_TRANSFER" ? await bankRoute(tx, scope, !!options.lock) : null
  if (typeof route === "string") return reject(route)
  const retained = options.retained
  if (
    retained !== undefined &&
    (route === null
      ? retained !== null
      : !retained ||
        typeof retained !== "object" ||
        Array.isArray(retained) ||
        Object.entries(route).some(([k, v]) => (retained as Record<string, unknown>)[k] !== v))
  )
    throw new ConflictError(
      "The approved settlement route changed. Treasury must review the original request before recording payment.",
    )
  return route
}
