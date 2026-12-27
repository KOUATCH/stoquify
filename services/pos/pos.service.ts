import { buildPOSCommitResult, POS_SALE_COMMIT_RESULT_SCHEMA_VERSION, type CommitPOSSaleResult } from "./commit-result"
export type { CommitPOSSaleResult } from "./commit-result"
import {
  AccountingSourceType,
  ComplianceAdapterEnvironment,
  FiscalDocumentType,
  LedgerEntryType,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  RefundStatus,
  SalesOrderStatus,
  TransactionReferenceType,
  TransactionType,
} from "@prisma/client"
import { db } from "@/prisma/db"
import { currencyFractionDigits } from "@/lib/i18n/organization-money"
import { ApplicationError, BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"
import { assertPOSShiftOpeningAccessInTx, POSShiftOpeningAccessError, POS_SHIFT_OPEN_ACCESS_POLICY } from "./shift-opening-access"
import { assertPOSCartWriteAccessInTx, POSCartWriteAccessError, POS_CART_WRITE_POLICY_VERSION, type POSCartWriteScope } from "./cart-write-access"
import { posCartRevision } from "./cart-revision"
import { assertCheckoutLeaseInTx, retireShiftDraftsInTx, retainedCheckoutRequest } from "./checkout-state"
import { assertPOSTenderWriteAccessInTx, assertPOSInteractiveAuthorityInTx, auditPOSTenderWriteDenial, type POSTenderWriteScope, type POSInteractiveAuthority } from "./tender-write-access"
import { postRefund } from "@/services/accounting/postings/post-refund"
import { postPayment } from "@/services/accounting/postings/post-payment"
import { postSale } from "@/services/accounting/postings/post-sale"
import { postVoid } from "@/services/accounting/postings/post-void"
import { createCustomerLedgerEntry } from "@/services/accounting/customer-ledger.service"
import {
  CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
  ensurePostedCustomerReceivableDocumentInTx,
} from "@/services/accounting/customer-receivable-document.service"
import {
  voidCustomerReceivableDocumentInTx,
} from "@/services/accounting/customer-receivable-lifecycle.service"
import { createFiscalDocumentFromPostedSource } from "@/services/compliance/fiscal-document.service"
import { resolveEInvoicingMetadata } from "@/services/compliance/country-pack-hooks"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import {
  postPOSStockIssue,
  postPOSStockReturn,
} from "@/services/inventory/inventory-stock-event.service"
import {
  claimPOSElectronicTenderAuthority,
  isPOSElectronicTenderMethod,
  lockElectronicTenderAuthoritiesInTx,
  resolvePOSElectronicTenderAuthority,
  type POSElectronicTenderAuthorityEvidence,
} from "@/services/payments/pos-electronic-tender-authority.service"
import { addMoney, moneyToNumber, moneyToString, subtractMoney, toDecimal } from "./money"
import { getPOSSaleCommitReceipt, type SalesReceiptPayload } from "./receipt.service"
import { requirePOSCustomerAtLocation } from "./pos-customer.service"
import {
  activeCartSchema,
  activePOSSessionSchema,
  addCartLineSchema,
  closeShiftSchema,
  commitSaleSchema,
  openShiftSchema,
  posCatalogSchema,
  type POSTenderInput,
  type POSTenderMethod,
  posTerminalListSchema,
  refundPOSSaleSchema,
  removeCartLineSchema,
  updateCartLineSchema,
  voidPOSSaleSchema,
} from "./pos.schemas"

type OrgScoped<T extends object = Record<string, unknown>> = T & {
  organizationId: string
}

type UserScoped<T extends object = Record<string, unknown>> = OrgScoped<T> & {
  userId: string
}

type CartLineInput = {
  quantity: Prisma.Decimal
  unitPrice: Prisma.Decimal
  discount?: Prisma.Decimal
  taxRate?: Prisma.Decimal
}

type TenderAllocation = {
  tender: POSTenderInput
  paymentMethod: "CASH" | "CARD" | "MOBILE_MONEY" | "BANK_TRANSFER" | "STORE_CREDIT" | "CREDIT"
  amount: Prisma.Decimal
  tenderedAmount: Prisma.Decimal
  changeGiven: Prisma.Decimal
}

const STORE_CREDIT_TENDER_UNAVAILABLE_MESSAGE =
  "Store credit tender is unavailable until an authoritative store-credit instrument ledger is implemented"
const DEVELOPMENT_RECEIPT_ONLY_MESSAGE =
  "This development POS pilot supports an on-screen non-statutory receipt only; delivery channels are disabled"

function assertSupportedSaleTenders(tenders: POSTenderInput[]) {
  if (tenders.some((tender) => tender.method === "STORE_CREDIT")) {
    throw new BusinessRuleError(STORE_CREDIT_TENDER_UNAVAILABLE_MESSAGE)
  }
}

function assertSupportedDevelopmentReceipt(receipt: {
  channel: string
  destination?: string
  whatsAppCustomerOptInConfirmed?: boolean
} | undefined) {
  if (
    receipt?.channel !== undefined && receipt.channel !== "NONE" ||
    Boolean(receipt?.destination?.trim()) ||
    receipt?.whatsAppCustomerOptInConfirmed !== undefined
  ) {
    throw new BusinessRuleError(DEVELOPMENT_RECEIPT_ONLY_MESSAGE)
  }
}

type POSSaleForFiscalDocument = {
  id: string
  orderNumber: string
  subtotal: Prisma.Decimal.Value
  taxAmount: Prisma.Decimal.Value
  discount: Prisma.Decimal.Value
  total: Prisma.Decimal.Value
  organization: {
    country: string | null
    currency: string
  }
  lines: Array<{
    id: string
    itemId: string
    quantity: Prisma.Decimal.Value
    unitPrice: Prisma.Decimal.Value
    discount: Prisma.Decimal.Value
    taxRate: Prisma.Decimal.Value
    taxAmount: Prisma.Decimal.Value
    lineTotal: Prisma.Decimal.Value
    item: {
      id: string
      sku: string
      nameEn?: string | null
      nameFr?: string | null
    }
  }>
}

type POSFiscalDocumentEligibility = {
  countryCode: string
  currency: string
  authorityChannel: string
  adapterKey?: string | null
}

const COUNTRY_CODE_ALIASES: Record<string, string> = {
  CAMEROON: "CM",
  CAMEROUN: "CM",
}

function normalizeCountryCode(country?: string | null) {
  const normalized = country?.trim().toUpperCase()
  if (!normalized) return null
  if (/^[A-Z]{2}$/.test(normalized)) return normalized
  return COUNTRY_CODE_ALIASES[normalized] ?? null
}

function findAuthorityChannelForPOSReceipt(channels: unknown[]) {
  for (const channel of channels) {
    if (!channel || typeof channel !== "object") continue
    const candidate = channel as Record<string, unknown>
    const supportedDocumentTypes = Array.isArray(candidate.supportedDocumentTypes)
      ? candidate.supportedDocumentTypes
      : []

    if (
      typeof candidate.code === "string" &&
      supportedDocumentTypes.includes(FiscalDocumentType.POS_RECEIPT)
    ) {
      return {
        authorityChannel: candidate.code,
        adapterKey:
          typeof candidate.adapterKey === "string" && candidate.adapterKey.trim()
            ? candidate.adapterKey
            : null,
      }
    }
  }

  return null
}

function resolvePOSFiscalDocumentEligibility(
  sale: POSSaleForFiscalDocument,
  issueDate: Date,
): POSFiscalDocumentEligibility | null {
  const countryCode = normalizeCountryCode(sale.organization.country)
  if (!countryCode) return null

  try {
    const metadata = resolveEInvoicingMetadata({ countryCode, date: issueDate })
    const supportedDocumentTypes = Array.isArray(metadata.capability.value.supportedDocumentTypes)
      ? metadata.capability.value.supportedDocumentTypes
      : []
    const authorityChannel = findAuthorityChannelForPOSReceipt(metadata.authorityChannels.value)

    if (!supportedDocumentTypes.includes(FiscalDocumentType.POS_RECEIPT) || !authorityChannel) {
      return null
    }

    return {
      countryCode,
      currency: sale.organization.currency || "XAF",
      authorityChannel: authorityChannel.authorityChannel,
      adapterKey: authorityChannel.adapterKey,
    }
  } catch {
    return null
  }
}

function toFiscalDecimal(value: Prisma.Decimal.Value) {
  return toDecimal(value).toDecimalPlaces(2).toFixed(2)
}

function toFiscalQuantity(value: Prisma.Decimal.Value) {
  return new Prisma.Decimal(value).toDecimalPlaces(3).toFixed(3)
}

function toTaxRateBps(value: Prisma.Decimal.Value) {
  return toDecimal(value).mul(100).toDecimalPlaces(0).toNumber()
}

function buildFiscalDocumentLines(sale: POSSaleForFiscalDocument) {
  return sale.lines.map((line, index) => {
    const quantity = toDecimal(line.quantity)
    const unitPrice = toDecimal(line.unitPrice)
    const discount = toDecimal(line.discount)
    const lineSubtotal = Prisma.Decimal.max(new Prisma.Decimal(0), unitPrice.mul(quantity).minus(discount))
      .toDecimalPlaces(2)
    const taxRateBps = toTaxRateBps(line.taxRate)
    const description = line.item.nameEn || line.item.nameFr || line.item.sku

    return {
      lineNumber: index + 1,
      sourceLineId: line.id,
      itemId: line.itemId,
      description,
      quantity: toFiscalQuantity(quantity),
      unitPrice: toFiscalDecimal(unitPrice),
      discountAmount: toFiscalDecimal(discount),
      taxRateBps,
      taxCode: taxRateBps > 0 ? "VAT" : null,
      taxAmount: toFiscalDecimal(line.taxAmount),
      lineSubtotal: toFiscalDecimal(lineSubtotal),
      lineTotal: toFiscalDecimal(line.lineTotal),
      linePayload: {
        sku: line.item.sku,
        itemId: line.item.id,
      },
    }
  })
}

function buildTaxBreakdown(sale: POSSaleForFiscalDocument) {
  const buckets = new Map<string, { taxRateBps: number; taxableAmount: Prisma.Decimal; taxAmount: Prisma.Decimal }>()

  for (const line of sale.lines) {
    const taxRateBps = toTaxRateBps(line.taxRate)
    const key = String(taxRateBps)
    const quantity = toDecimal(line.quantity)
    const taxableAmount = Prisma.Decimal.max(
      new Prisma.Decimal(0),
      toDecimal(line.unitPrice).mul(quantity).minus(toDecimal(line.discount)),
    ).toDecimalPlaces(2)
    const taxAmount = toDecimal(line.taxAmount).toDecimalPlaces(2)
    const existing =
      buckets.get(key) ?? {
        taxRateBps,
        taxableAmount: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
      }

    existing.taxableAmount = existing.taxableAmount.plus(taxableAmount).toDecimalPlaces(2)
    existing.taxAmount = existing.taxAmount.plus(taxAmount).toDecimalPlaces(2)
    buckets.set(key, existing)
  }

  return {
    buckets: Array.from(buckets.values()).map((bucket) => ({
      taxRateBps: bucket.taxRateBps,
      taxableAmount: toFiscalDecimal(bucket.taxableAmount),
      taxAmount: toFiscalDecimal(bucket.taxAmount),
    })),
    totalTaxAmount: toFiscalDecimal(sale.taxAmount),
  }
}

async function createPOSFiscalDocumentInTx(
  tx: Prisma.TransactionClient,
  input: {
    sale: POSSaleForFiscalDocument
    organizationId: string
    actorId: string
    locationId: string
    terminalId: string
    issueDate: Date
  },
) {
  const eligibility = resolvePOSFiscalDocumentEligibility(input.sale, input.issueDate)
  if (!eligibility) return null

  return createFiscalDocumentFromPostedSource(
    {
      organizationId: input.organizationId,
      createdById: input.actorId,
      documentType: FiscalDocumentType.POS_RECEIPT,
      sourceType: AccountingSourceType.POS_SALE,
      sourceId: input.sale.id,
      sourceNumber: input.sale.orderNumber,
      sourceDate: input.issueDate,
      issueDate: input.issueDate,
      countryCode: eligibility.countryCode,
      currency: eligibility.currency,
      fiscalPeriodKey: "ANNUAL",
      sequenceScopeKey: `POS:${input.locationId}:${input.terminalId}`,
      idempotencyKey: `pos-sale:${input.sale.id}:fiscal-document`,
      subtotal: toFiscalDecimal(input.sale.subtotal),
      taxAmount: toFiscalDecimal(input.sale.taxAmount),
      discountAmount: toFiscalDecimal(input.sale.discount),
      totalAmount: toFiscalDecimal(input.sale.total),
      taxBreakdown: buildTaxBreakdown(input.sale),
      lines: buildFiscalDocumentLines(input.sale),
      enqueueCertification: true,
      authorityChannel: eligibility.authorityChannel,
      adapterKey: eligibility.adapterKey,
      adapterEnvironment: ComplianceAdapterEnvironment.SANDBOX,
      metadata: {
        terminalId: input.terminalId,
        locationId: input.locationId,
        source: "POS_COMPLETION_FLOW",
        statutoryEffect: "SANDBOX_ONLY_NO_PRODUCTION_CERTIFICATION",
      },
    },
    tx,
  )
}

function nextSessionNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "")
  const entropy = Math.random().toString(36).slice(2, 8).toUpperCase()
  return `SES-${date}-${entropy}`
}

function nextCartNumber(terminalNumber: string) {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "")
  const entropy = Math.random().toString(36).slice(2, 7).toUpperCase()
  return `POS-${terminalNumber}-${date}-${entropy}`
}

function nextPaymentNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "")
  const entropy = Math.random().toString(36).slice(2, 9).toUpperCase()
  return `PAY-${date}-${entropy}`
}

function nextRefundNumber() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "")
  const entropy = Math.random().toString(36).slice(2, 9).toUpperCase()
  return `REF-${date}-${entropy}`
}

export function lineMath(input: CartLineInput) {
  const quantity = input.quantity
  const unitPrice = input.unitPrice
  const discount = input.discount ?? new Prisma.Decimal(0)
  const taxable = Prisma.Decimal.max(new Prisma.Decimal(0), unitPrice.times(quantity).minus(discount))
  const taxRate = input.taxRate ?? new Prisma.Decimal(0)
  const taxAmount = taxable.times(taxRate).div(100).toDecimalPlaces(2)
  const lineTotal = taxable.plus(taxAmount).toDecimalPlaces(2)

  return { taxAmount, lineTotal }
}

type POSSaleMathInput = {
  subtotal: Prisma.Decimal.Value
  discount: Prisma.Decimal.Value
  taxAmount: Prisma.Decimal.Value
  total: Prisma.Decimal.Value
  lines: Array<{
    quantity: Prisma.Decimal.Value
    unitPrice: Prisma.Decimal.Value
    discount: Prisma.Decimal.Value
    taxRate: Prisma.Decimal.Value
    taxAmount: Prisma.Decimal.Value
    lineTotal: Prisma.Decimal.Value
  }>
}

function assertPOSSaleMath(sale: POSSaleMathInput) {
  let subtotal = new Prisma.Decimal(0)
  let discount = new Prisma.Decimal(0)
  let taxAmount = new Prisma.Decimal(0)
  let total = new Prisma.Decimal(0)

  for (const line of sale.lines) {
    const quantity = toDecimal(line.quantity)
    const unitPrice = toDecimal(line.unitPrice)
    const lineDiscount = toDecimal(line.discount)
    const taxRate = toDecimal(line.taxRate)
    const gross = unitPrice.times(quantity).toDecimalPlaces(2)

    if (
      quantity.lte(0) ||
      unitPrice.lt(0) ||
      lineDiscount.lt(0) ||
      lineDiscount.gt(gross) ||
      taxRate.lt(0) ||
      taxRate.gt(100)
    ) {
      throw new ConflictError("Cart line values changed; refresh the cart before completing the sale")
    }

    const expected = lineMath({ quantity, unitPrice, discount: lineDiscount, taxRate })
    if (
      !toDecimal(line.taxAmount).eq(expected.taxAmount) ||
      !toDecimal(line.lineTotal).eq(expected.lineTotal)
    ) {
      throw new ConflictError("Cart line totals changed; refresh the cart before completing the sale")
    }

    subtotal = subtotal.plus(gross)
    discount = discount.plus(lineDiscount)
    taxAmount = taxAmount.plus(expected.taxAmount)
    total = total.plus(expected.lineTotal)
  }

  const calculated = {
    subtotal: subtotal.toDecimalPlaces(2),
    discount: discount.toDecimalPlaces(2),
    taxAmount: taxAmount.toDecimalPlaces(2),
    total: total.toDecimalPlaces(2),
  }

  if (
    !toDecimal(sale.subtotal).eq(calculated.subtotal) ||
    !toDecimal(sale.discount).eq(calculated.discount) ||
    !toDecimal(sale.taxAmount).eq(calculated.taxAmount) ||
    !toDecimal(sale.total).eq(calculated.total)
  ) {
    throw new ConflictError("Cart totals changed; refresh the cart before completing the sale")
  }

  return calculated
}

function stockStatus(available: Prisma.Decimal, minimum: Prisma.Decimal, tracked: boolean) {
  if (!tracked) return "not_tracked" as const
  if (available.lte(0)) return "out" as const
  if (available.lte(minimum)) return "low" as const
  return "available" as const
}

function displayName(firstName?: string | null, lastName?: string | null, fallback?: string | null) {
  return [firstName, lastName].filter(Boolean).join(" ") || fallback || "Cashier"
}

function toPrismaPaymentMethod(method: POSTenderMethod): TenderAllocation["paymentMethod"] {
  return method === "ON_ACCOUNT" ? "CREDIT" : method
}

function allocateTenders(tenders: POSTenderInput[], total: Prisma.Decimal) {
  let remaining = total
  let changeDue = new Prisma.Decimal(0)
  const allocations: TenderAllocation[] = []

  for (const tender of tenders) {
    const tenderedAmount = toDecimal(tender.amount)
    if (remaining.lte(0)) {
      throw new BusinessRuleError("Tender exceeds sale balance")
    }

    if (tender.method === "CASH") {
      const amount = tenderedAmount.gte(remaining) ? remaining : tenderedAmount
      const changeGiven = tenderedAmount.minus(amount).toDecimalPlaces(2)
      allocations.push({
        tender,
        paymentMethod: "CASH",
        amount,
        tenderedAmount,
        changeGiven,
      })
      remaining = remaining.minus(amount).toDecimalPlaces(2)
      changeDue = changeDue.plus(changeGiven).toDecimalPlaces(2)
      continue
    }

    if (tenderedAmount.gt(remaining)) {
      throw new BusinessRuleError("Only cash tenders can exceed the balance due")
    }

    allocations.push({
      tender,
      paymentMethod: toPrismaPaymentMethod(tender.method),
      amount: tenderedAmount,
      tenderedAmount,
      changeGiven: new Prisma.Decimal(0),
    })
    remaining = remaining.minus(tenderedAmount).toDecimalPlaces(2)
  }

  if (remaining.gt(0)) {
    throw new BusinessRuleError("Insufficient tender for sale total")
  }

  return { allocations, changeDue }
}

function assertUniquePOSElectronicTenderAuthority(
  evidence: Array<POSElectronicTenderAuthorityEvidence | null>,
) {
  const transactionIds = new Set<string>()
  const providerEventIds = new Set<string>()

  for (const entry of evidence) {
    if (!entry) continue
    if (
      transactionIds.has(entry.paymentTransactionId) ||
      providerEventIds.has(entry.providerEventId)
    ) {
      throw new ConflictError("Provider-authoritative electronic tender evidence cannot be reused")
    }
    transactionIds.add(entry.paymentTransactionId)
    providerEventIds.add(entry.providerEventId)
  }
}

function cleanJson(input: Record<string, unknown>): Prisma.JsonObject {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Prisma.JsonObject
}

function requireLedgerPostingBatchId(value: string | null | undefined, context: string) {
  const postingBatchId = value?.trim()
  if (postingBatchId) return postingBatchId

  throw new BusinessRuleError(`${context} did not produce the required ledger posting batch.`)
}

const POS_SHIFT_CLOSED_EVENT_TYPE = "pos.shift.closed"
const POS_SHIFT_CLOSED_SCHEMA_VERSION = 1

const shiftCloseSessionSelect = Prisma.validator<Prisma.POSSessionSelect>()({
  id: true,
  sessionNumber: true,
  status: true,
  startTime: true,
  endTime: true,
  terminalId: true,
  locationId: true,
  userId: true,
  openingBalance: true,
  closingBalance: true,
  expectedBalance: true,
  variance: true,
  totalSales: true,
  totalTax: true,
  totalDiscount: true,
  transactionCount: true,
  cashTotal: true,
  cardTotal: true,
  mobileMoneyTotal: true,
  bankTransferTotal: true,
  creditTotal: true,
  notes: true,
  terminal: {
    select: {
      organizationId: true,
      locationId: true,
      currentSessionId: true,
    },
  },
})

type ShiftCloseSession = Prisma.POSSessionGetPayload<{ select: typeof shiftCloseSessionSelect }>
type ShiftCloseEvent = Prisma.BusinessEventGetPayload<{ include: { outboxMessages: true } }>

export type ClosePOSShiftResult = {
  sessionId: string
  terminalId: string
  locationId: string
  cashDrawerId: string
  closingTransactionId: string
  eventId: string
  evidenceHash: string
  variance: number
  varianceDirection: "BALANCED" | "SHORTAGE" | "OVERAGE"
  closedAt: string
  replayed: boolean
}

class POSShiftTransitionConflict extends Error {}

class POSShiftReplayConflict extends Error {
  constructor(
    readonly eventId: string,
    readonly existingCommandHash: string | null,
    readonly existingPayloadHash: string,
    readonly attemptedCommandHash: string,
  ) {
    super("POS shift close idempotency conflict")
  }
}

function jsonRecord(value: Prisma.JsonValue | undefined): Record<string, Prisma.JsonValue> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, Prisma.JsonValue>)
    : {}
}

function jsonString(value: Prisma.JsonValue | undefined) {
  return typeof value === "string" ? value : null
}

function closeVarianceDirection(variance: Prisma.Decimal): ClosePOSShiftResult["varianceDirection"] {
  if (variance.eq(0)) return "BALANCED"
  return variance.lt(0) ? "SHORTAGE" : "OVERAGE"
}

function shiftCloseVariance(
  actualBalance: Prisma.Decimal,
  expectedBalance: Prisma.Decimal,
  currency: string,
) {
  const fractionDigits = currencyFractionDigits(currency)
  return actualBalance
    .toDecimalPlaces(fractionDigits)
    .minus(expectedBalance.toDecimalPlaces(fractionDigits))
    .toDecimalPlaces(fractionDigits)
}

function shiftCloseCommandHash(input: {
  organizationId: string
  sessionId: string
  actorId: string
  actualBalance: Prisma.Decimal
  notes: string | null
}) {
  return hashBusinessPayload({
    evidenceVersion: POS_SHIFT_CLOSED_SCHEMA_VERSION,
    organizationId: input.organizationId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    countedBalance: moneyToString(input.actualBalance),
    explanation: input.notes,
  })
}

function prismaErrorCode(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error)) return null
  const code = (error as { code?: unknown }).code
  // Prisma exposes serialization/deadlock failures from explicit authority
  // locks as raw-query errors. Retry the whole transaction as for P2034.
  if (code === "P2010" && "meta" in error) {
    const meta = (error as { meta?: { code?: unknown } }).meta
    if (meta?.code === "40001" || meta?.code === "40P01") return "P2034"
  }
  return typeof code === "string" ? code : null
}

function inconsistentShiftCloseEvidence(): never {
  throw new BusinessRuleError("Stored shift-close evidence is incomplete or inconsistent; contact support")
}

async function readCommittedShiftClose(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    actorId: string
    actualBalance: Prisma.Decimal
    notes: string | null
    session: ShiftCloseSession
    event: ShiftCloseEvent
  },
): Promise<ClosePOSShiftResult> {
  const commandHash = shiftCloseCommandHash({
    organizationId: input.organizationId,
    sessionId: input.session.id,
    actorId: input.actorId,
    actualBalance: input.actualBalance,
    notes: input.notes,
  })
  if (input.event.documentHash !== commandHash) {
    throw new POSShiftReplayConflict(
      input.event.id,
      input.event.documentHash,
      input.event.payloadHash,
      commandHash,
    )
  }

  const payload = jsonRecord(input.event.payload)
  const cashDrawerId = jsonString(payload.cashDrawerId)
  const closingTransactionId = jsonString(payload.closingTransactionId)
  const closedAt = jsonString(payload.closedAt)
  const expectedBalance = input.session.expectedBalance
  const closingBalance = input.session.closingBalance
  const storedVariance = input.session.variance
  if (
    !cashDrawerId ||
    !closingTransactionId ||
    !closedAt ||
    expectedBalance === null ||
    closingBalance === null ||
    storedVariance === null
  ) {
    return inconsistentShiftCloseEvidence()
  }

  const organization = await tx.organization.findUnique({ where: { id: input.organizationId }, select: { currency: true } })
  if (!organization) return inconsistentShiftCloseEvidence()
  const variance = shiftCloseVariance(input.actualBalance, expectedBalance, organization.currency)
  const closingTransaction = await tx.cashDrawerTransaction.findFirst({
    where: { id: closingTransactionId, sessionId: input.session.id, type: "CLOSING_BALANCE" },
    select: { cashDrawerId: true, userId: true, amount: true, balanceBefore: true, balanceAfter: true },
  })
  const outbox = input.event.outboxMessages[0]
  const closeAudits = await tx.auditLog.findMany({
    where: {
      organizationId: input.organizationId,
      entityType: "POSSession",
      entityId: input.session.id,
      action: "POS_SHIFT_CLOSED",
      userId: input.actorId,
    },
    select: { changes: true },
    take: 2,
  })
  const auditAfter = jsonRecord(jsonRecord(closeAudits[0]?.changes ?? undefined).after)
  const storedExplanation = payload.explanation === null ? null : jsonString(payload.explanation)
  const totals = jsonRecord(payload.totals)
  const outboxPayload = jsonRecord(outbox?.payload)
  const expectedOutboxIdempotencyKey = `POS:${input.event.idempotencyKey}:NOTIFICATION:${POS_SHIFT_CLOSED_EVENT_TYPE}`

  if (
    !["CLOSED", "RECONCILED"].includes(input.session.status) ||
    !input.session.endTime ||
    input.session.endTime.getTime() !== input.event.occurredAt.getTime() ||
    input.session.notes !== input.notes ||
    !closingBalance.eq(input.actualBalance) ||
    !storedVariance.eq(variance) ||
    input.event.eventType !== POS_SHIFT_CLOSED_EVENT_TYPE ||
    input.event.eventSource !== "POS" ||
    input.event.schemaVersion !== POS_SHIFT_CLOSED_SCHEMA_VERSION ||
    input.event.status !== "APPLIED" ||
    !input.event.processedAt ||
    input.event.actorId !== input.actorId ||
    input.event.locationId !== input.session.locationId ||
    input.event.registerId !== input.session.terminalId ||
    input.event.sourceType !== AccountingSourceType.CASH_DRAWER_CLOSE ||
    input.event.sourceId !== input.session.id ||
    input.event.payloadHash !== hashBusinessPayload(input.event.payload) ||
    payload.organizationId !== input.organizationId ||
    payload.evidenceVersion !== POS_SHIFT_CLOSED_SCHEMA_VERSION ||
    payload.sessionId !== input.session.id ||
    payload.sessionNumber !== input.session.sessionNumber ||
    payload.terminalId !== input.session.terminalId ||
    payload.locationId !== input.session.locationId ||
    payload.cashDrawerId !== cashDrawerId ||
    payload.closingTransactionId !== closingTransactionId ||
    payload.actorId !== input.actorId ||
    payload.authorityMode !== "SELF" ||
    payload.openedAt !== input.session.startTime.toISOString() ||
    payload.currency !== organization.currency ||
    payload.openingBalance !== moneyToString(input.session.openingBalance) ||
    payload.countedBalance !== moneyToString(input.actualBalance) ||
    payload.expectedBalance !== moneyToString(expectedBalance) ||
    payload.variance !== moneyToString(variance) ||
    payload.varianceDirection !== closeVarianceDirection(variance) ||
    storedExplanation !== input.notes ||
    closedAt !== input.event.occurredAt.toISOString() ||
    totals.sales !== moneyToString(input.session.totalSales) ||
    totals.tax !== moneyToString(input.session.totalTax) ||
    totals.discount !== moneyToString(input.session.totalDiscount) ||
    totals.transactionCount !== input.session.transactionCount ||
    totals.cash !== moneyToString(input.session.cashTotal) ||
    totals.card !== moneyToString(input.session.cardTotal) ||
    totals.mobileMoney !== moneyToString(input.session.mobileMoneyTotal) ||
    totals.bankTransfer !== moneyToString(input.session.bankTransferTotal) ||
    totals.credit !== moneyToString(input.session.creditTotal) ||
    input.event.outboxMessages.length !== 1 ||
    !outbox ||
    outbox.organizationId !== input.organizationId ||
    outbox.businessEventId !== input.event.id ||
    outbox.channel !== "NOTIFICATION" ||
    outbox.eventName !== POS_SHIFT_CLOSED_EVENT_TYPE ||
    outbox.idempotencyKey !== expectedOutboxIdempotencyKey ||
    outbox.payloadHash !== hashBusinessPayload(outbox.payload) ||
    outboxPayload.sessionId !== input.session.id ||
    outboxPayload.terminalId !== input.session.terminalId ||
    outboxPayload.locationId !== input.session.locationId ||
    outboxPayload.varianceDirection !== closeVarianceDirection(variance) ||
    outboxPayload.requiresReview !== !variance.eq(0) ||
    !closingTransaction ||
    closingTransaction.cashDrawerId !== cashDrawerId ||
    closingTransaction.userId !== input.actorId ||
    !closingTransaction.amount.eq(input.actualBalance) ||
    !closingTransaction.balanceBefore.eq(expectedBalance) ||
    !closingTransaction.balanceAfter.eq(input.actualBalance) ||
    closeAudits.length !== 1 ||
    auditAfter.status !== "CLOSED" ||
    auditAfter.countedBalance !== moneyToString(input.actualBalance) ||
    auditAfter.variance !== moneyToString(variance) ||
    auditAfter.varianceDirection !== closeVarianceDirection(variance) ||
    auditAfter.explanation !== input.notes ||
    auditAfter.cashDrawerId !== cashDrawerId ||
    auditAfter.closingTransactionId !== closingTransactionId ||
    auditAfter.businessEventId !== input.event.id ||
    auditAfter.evidenceHash !== input.event.payloadHash
  ) {
    return inconsistentShiftCloseEvidence()
  }

  return {
    sessionId: input.session.id,
    terminalId: input.session.terminalId,
    locationId: input.session.locationId,
    cashDrawerId,
    closingTransactionId,
    eventId: input.event.id,
    evidenceHash: input.event.payloadHash,
    variance: moneyToNumber(variance),
    varianceDirection: closeVarianceDirection(variance),
    closedAt,
    replayed: true,
  }
}

async function auditShiftCloseReplayConflict(
  organizationId: string,
  sessionId: string,
  actorId: string,
  conflict: POSShiftReplayConflict,
) {
  await db.auditLog.create({
    data: {
      entityType: "POSSession",
      entityId: sessionId,
      action: "POS_SHIFT_CLOSE_IDEMPOTENCY_CONFLICT",
      organizationId,
      userId: actorId,
      changes: {
        before: {
          businessEventId: conflict.eventId,
          commandHash: conflict.existingCommandHash,
          payloadHash: conflict.existingPayloadHash,
        },
        after: { attemptedCommandHash: conflict.attemptedCommandHash },
      },
    },
  })
}

async function getWalkInCustomer(tx: Prisma.TransactionClient, organizationId: string) {
  return tx.customer.upsert({
    where: { organizationId_code: { organizationId, code: "WALK_IN" } },
    update: {},
    create: {
      organizationId,
      code: "WALK_IN",
      name: "Walk-In Customer",
    },
  })
}

export async function getOrCreateDraftCart(
  tx: Prisma.TransactionClient,
  input: UserScoped<{
    locationId: string
    terminalId: string
    sessionId?: string
  }>,
) {
  if (!input.sessionId) {
    throw new BusinessRuleError("Open your cashier shift before adding items to a sale")
  }

  const activeSession = await tx.pOSSession.findFirst({
    where: {
      id: input.sessionId,
      organizationId: input.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      userId: input.userId,
      status: "ACTIVE",
      terminal: { is: { currentSessionId: input.sessionId } },
    },
    select: { id: true },
  })
  if (!activeSession) {
    throw new BusinessRuleError("Use a terminal assigned to your own active cashier shift")
  }

  const existing = await tx.salesOrder.findFirst({
    where: {
      organizationId: input.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      createdById: input.userId,
      status: "DRAFT",
      posCartState: "ACTIVE",
      deletedAt: null,
    },
    orderBy: { updatedAt: "desc" },
  })

  if (existing) return existing

  await assertModuleNewWorkInTx(tx, {
    organizationId: input.organizationId,
    moduleSlug: "pos",
    operation: "pos.cart.create",
  })

  const terminal = await tx.pOSStation.findFirst({
    where: {
      id: input.terminalId,
      organizationId: input.organizationId,
      locationId: input.locationId,
      isActive: true,
    },
    select: { terminalNumber: true },
  })

  if (!terminal) throw new NotFoundError("Terminal not found for this location")

  const customer = await getWalkInCustomer(tx, input.organizationId)

  return tx.salesOrder.create({
    data: {
      orderNumber: nextCartNumber(terminal.terminalNumber),
      organizationId: input.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      createdById: input.userId,
      customerId: customer.id,
      status: "DRAFT",
      paymentStatus: "PENDING",
      subtotal: 0,
      taxAmount: 0,
      discount: 0,
      total: 0,
    },
  })
}

export async function recalculateCartTotals(tx: Prisma.TransactionClient, salesOrderId: string) {
  const lines = await tx.salesOrderLine.findMany({
    where: { salesOrderId },
    select: {
      discount: true,
      taxAmount: true,
      lineTotal: true,
      quantity: true,
      unitPrice: true,
    },
  })

  const subtotal = lines.reduce((sum, line) => addMoney(sum, toDecimal(line.unitPrice).times(line.quantity)), new Prisma.Decimal(0))
  const discount = lines.reduce((sum, line) => addMoney(sum, line.discount), new Prisma.Decimal(0))
  const taxAmount = lines.reduce((sum, line) => addMoney(sum, line.taxAmount), new Prisma.Decimal(0))
  const total = lines.reduce((sum, line) => addMoney(sum, line.lineTotal), new Prisma.Decimal(0))

  return tx.salesOrder.update({
    where: { id: salesOrderId },
    data: { subtotal, discount, taxAmount, total },
  })
}

async function mapCart(salesOrderId: string, organizationId: string) {
  const cart = await db.salesOrder.findFirst({
    where: { id: salesOrderId, organizationId, status: "DRAFT", deletedAt: null },
    include: {
      customer: { select: { id: true, name: true, phone: true, email: true, currentBalance: true, creditLimit: true } },
      lines: {
        orderBy: { createdAt: "asc" },
        include: {
          item: {
            select: {
              id: true,
              sku: true,
              barcode: true,
              nameEn: true,
              nameFr: true,
              thumbnail: true,
              imageUrls: true,
              trackInventory: true,
              inventoryLevels: {
                select: {
                  locationId: true,
                  quantityOnHand: true,
                  quantityAvailable: true,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!cart) return null

  return {
    id: cart.id,
    revision: posCartRevision(cart),
    orderNumber: cart.orderNumber,
    status: cart.status,
    locationId: cart.locationId,
    terminalId: cart.terminalId,
    sessionId: cart.sessionId,
    customer: {
      id: cart.customer.id,
      name: cart.customer.name,
      phone: cart.customer.phone,
      email: cart.customer.email,
      currentBalance: moneyToNumber(cart.customer.currentBalance),
      creditLimit: cart.customer.creditLimit ? moneyToNumber(cart.customer.creditLimit) : null,
    },
    subtotal: moneyToNumber(cart.subtotal),
    discount: moneyToNumber(cart.discount),
    taxAmount: moneyToNumber(cart.taxAmount),
    total: moneyToNumber(cart.total),
    lines: cart.lines.map((line) => {
      const inventoryLevel = line.item.inventoryLevels.find((level) => level.locationId === cart.locationId)

      return {
        id: line.id,
        itemId: line.itemId,
        sku: line.item.sku,
        barcode: line.item.barcode,
        nameEn: line.item.nameEn,
        nameFr: line.item.nameFr,
        thumbnail: line.item.thumbnail || line.item.imageUrls[0] || null,
        quantity: moneyToNumber(line.quantity),
        unitPrice: moneyToNumber(line.unitPrice),
        discount: moneyToNumber(line.discount),
        taxRate: moneyToNumber(line.taxRate),
        taxAmount: moneyToNumber(line.taxAmount),
        lineTotal: moneyToNumber(line.lineTotal),
        stock: {
          trackInventory: line.item.trackInventory,
          quantityOnHand: moneyToNumber(inventoryLevel?.quantityOnHand),
          quantityAvailable: moneyToNumber(inventoryLevel?.quantityAvailable),
        },
      }
    }),
  }
}

export async function listPOSLocations(input: OrgScoped) {
  return db.location.findMany({
    where: {
      organizationId: input.organizationId,
      isActive: true,
      deletedAt: null,
    },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    select: {
      id: true,
      name: true,
      code: true,
      type: true,
      isDefault: true,
      organization: {
        select: {
          name: true,
          currency: true,
          defaultLocale: true,
        },
      },
    },
  })
}

export async function listPOSTerminals(rawInput: OrgScoped) {
  const input = posTerminalListSchema.parse(rawInput)
  return db.pOSStation.findMany({
    where: {
      organizationId: rawInput.organizationId,
      isActive: true,
      ...(input.locationId ? { locationId: input.locationId } : {}),
    },
    orderBy: [{ terminalNumber: "asc" }],
    select: {
      id: true,
      terminalNumber: true,
      name: true,
      hasCashDrawer: true,
      locationId: true,
      currentSessionId: true,
      currentSession: {
        select: {
          id: true,
          sessionNumber: true,
          status: true,
          startTime: true,
        },
      },
    },
  })
}

export async function getActivePOSSession(rawInput: UserScoped) {
  const input = activePOSSessionSchema.parse(rawInput)
  const session = await db.pOSSession.findFirst({
    where: {
      organizationId: rawInput.organizationId,
      userId: rawInput.userId,
      ...(input.terminalId ? { terminalId: input.terminalId } : {}),
      status: "ACTIVE",
    },
    orderBy: { startTime: "desc" },
    include: {
      user: { select: { id: true, firstName: true, lastName: true, email: true } },
      terminal: {
        select: {
          id: true,
          name: true,
          terminalNumber: true,
          locationId: true,
          currentSessionId: true,
        },
      },
      location: { select: { id: true, name: true } },
      cashDrawerTransactions: {
        where: { type: "OPENING_BALANCE" },
        include: {
          cashDrawer: {
            select: {
              id: true,
              currentBalance: true,
              expectedBalance: true,
              isOpen: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 2,
      },
    },
  })

  if (!session) return null

  if (
    session.terminal.currentSessionId !== session.id ||
    session.terminal.locationId !== session.locationId
  ) {
    throw new BusinessRuleError("Active cashier shift is not linked to the selected terminal")
  }
  if (session.cashDrawerTransactions.length !== 1) {
    throw new BusinessRuleError("Active cashier shift must have exactly one opening cash drawer record")
  }

  const drawer = session.cashDrawerTransactions[0]?.cashDrawer ?? null
  const expectedBalance = toDecimal(session.expectedBalance).toDecimalPlaces(2)
  if (
    !drawer?.isOpen ||
    !toDecimal(drawer.currentBalance).eq(expectedBalance) ||
    !toDecimal(drawer.expectedBalance).eq(expectedBalance)
  ) {
    throw new BusinessRuleError("Active cashier shift cash drawer evidence is not ready")
  }

  return {
    id: session.id,
    sessionNumber: session.sessionNumber,
    status: session.status,
    startTime: session.startTime.toISOString(),
    terminalId: session.terminalId,
    terminalName: session.terminal.name,
    terminalNumber: session.terminal.terminalNumber,
    locationId: session.locationId,
    locationName: session.location.name,
    cashierName: displayName(session.user.firstName, session.user.lastName, session.user.email),
    openingBalance: moneyToNumber(session.openingBalance),
    expectedBalance: moneyToNumber(session.expectedBalance),
    totalSales: moneyToNumber(session.totalSales),
    totalTax: moneyToNumber(session.totalTax),
    totalDiscount: moneyToNumber(session.totalDiscount),
    transactionCount: session.transactionCount,
    cashTotal: moneyToNumber(session.cashTotal),
    cardTotal: moneyToNumber(session.cardTotal),
    mobileMoneyTotal: moneyToNumber(session.mobileMoneyTotal),
    bankTransferTotal: moneyToNumber(session.bankTransferTotal),
    creditTotal: moneyToNumber(session.creditTotal),
    cashDrawer: drawer
      ? {
          id: drawer.id,
          currentBalance: moneyToNumber(drawer.currentBalance),
          expectedBalance: moneyToNumber(drawer.expectedBalance),
          isOpen: drawer.isOpen,
        }
      : null,
  }
}

export async function openPOSShift(rawInput: UserScoped) {
  const input = openShiftSchema.parse(rawInput)
  const openingBalance = toDecimal(input.openingBalance)

  const terminal = await db.pOSStation.findFirst({
    where: {
      id: input.terminalId,
      organizationId: rawInput.organizationId,
      locationId: input.locationId,
      isActive: true,
    },
    select: { id: true, name: true, terminalNumber: true },
  })

  if (!terminal) throw new NotFoundError("Terminal not found for this location")

  const existing = await db.pOSSession.findFirst({
    where: {
      organizationId: rawInput.organizationId,
      terminalId: input.terminalId,
      status: "ACTIVE",
    },
    select: { id: true },
  })

  if (existing) throw new BusinessRuleError("Terminal already has an open shift")

  const session = await db.$transaction(async (tx) => {
    await assertModuleNewWorkInTx(tx, {
      organizationId: rawInput.organizationId,
      moduleSlug: "pos",
      operation: "pos.shift.open",
    })
    await assertPOSShiftOpeningAccessInTx(tx, { organizationId: rawInput.organizationId, userId: rawInput.userId })
    const created = await tx.pOSSession.create({
      data: {
        sessionNumber: nextSessionNumber(),
        organizationId: rawInput.organizationId,
        terminalId: input.terminalId,
        locationId: input.locationId,
        userId: rawInput.userId,
        openingBalance,
        expectedBalance: openingBalance,
        status: "ACTIVE",
        notes: input.notes,
      },
    })

    const terminalClaim = await tx.pOSStation.updateMany({
      where: {
        id: input.terminalId,
        organizationId: rawInput.organizationId,
        locationId: input.locationId,
        isActive: true,
        currentSessionId: null,
      },
      data: { currentSessionId: created.id },
    })
    if (terminalClaim.count !== 1) {
      throw new BusinessRuleError("Terminal already has an open shift")
    }

    const drawer = await tx.cashDrawer.findFirst({
      where: {
        terminalId: input.terminalId,
        locationId: input.locationId,
      },
      orderBy: { createdAt: "asc" },
    })

    const cashDrawer = drawer
      ? await tx.cashDrawer.update({
          where: { id: drawer.id },
          data: {
            currentBalance: openingBalance,
            expectedBalance: openingBalance,
            isOpen: true,
          },
        })
      : await tx.cashDrawer.create({
          data: {
            name: `Cash Drawer - ${terminal.name}`,
            drawerNumber: `DRAWER-${terminal.terminalNumber}`,
            terminalId: input.terminalId,
            locationId: input.locationId,
            currentBalance: openingBalance,
            expectedBalance: openingBalance,
            isOpen: true,
          },
        })

    await tx.cashDrawerTransaction.create({
      data: {
        cashDrawerId: cashDrawer.id,
        sessionId: created.id,
        userId: rawInput.userId,
        type: "OPENING_BALANCE",
        amount: openingBalance,
        reason: "Shift opening float",
        notes: input.notes,
        balanceBefore: 0,
        balanceAfter: openingBalance,
      },
    })

    return created
  }).catch(async error => {
    if (error instanceof POSShiftOpeningAccessError) {
      // The admission transaction has rolled back. Retain the denial separately.
      await db.auditLog.create({ data: {
        organizationId: rawInput.organizationId, userId: rawInput.userId,
        entityType: "POSStation", entityId: input.terminalId, action: "POS_SHIFT_OPEN_ENTITLEMENT_DENIED",
        changes: { policyId: POS_SHIFT_OPEN_ACCESS_POLICY.id, policyVersion: POS_SHIFT_OPEN_ACCESS_POLICY.version, reason: "POS_SHIFT_ENTITLEMENT_UNAVAILABLE" },
      } })
    }
    throw error
  })

  return getActivePOSSession({
    organizationId: rawInput.organizationId,
    userId: rawInput.userId,
    terminalId: session.terminalId,
  })
}

export async function closePOSShift(rawInput: UserScoped) {
  const input = closeShiftSchema.parse(rawInput)
  const actualBalance = toDecimal(input.actualBalance).toDecimalPlaces(2)
  const notes = input.notes?.trim() || null
  const idempotencyKey = `pos-shift:${input.sessionId}:closed`

  const runClose = async (tx: Prisma.TransactionClient): Promise<ClosePOSShiftResult> => {
    const session = await tx.pOSSession.findFirst({
      where: { id: input.sessionId, organizationId: rawInput.organizationId },
      select: shiftCloseSessionSelect,
    })
    if (!session) throw new NotFoundError("Shift not found")
    if (session.userId !== rawInput.userId) {
      throw new ForbiddenError("Only the cashier who opened this shift can close it")
    }

    const existingEvent = await tx.businessEvent.findUnique({
      where: {
        organizationId_eventSource_idempotencyKey: {
          organizationId: rawInput.organizationId,
          eventSource: "POS",
          idempotencyKey,
        },
      },
      include: { outboxMessages: true },
    })
    if (existingEvent) {
      return readCommittedShiftClose(tx, {
        organizationId: rawInput.organizationId,
        actorId: rawInput.userId,
        actualBalance,
        notes,
        session,
        event: existingEvent,
      })
    }

    if (session.status !== "ACTIVE") {
      throw new BusinessRuleError("This legacy shift close has no certified evidence and cannot be replayed")
    }
    if (
      session.terminal.organizationId !== rawInput.organizationId ||
      session.terminal.locationId !== session.locationId ||
      session.terminal.currentSessionId !== session.id
    ) {
      throw new BusinessRuleError("Terminal and active shift state do not match")
    }
    if (session.expectedBalance === null) throw new BusinessRuleError("Shift expected balance is unavailable")

    const openingTransactions = await tx.cashDrawerTransaction.findMany({
      where: {
        sessionId: session.id,
        type: "OPENING_BALANCE",
        cashDrawer: { is: { terminalId: session.terminalId, locationId: session.locationId } },
      },
      select: {
        cashDrawer: {
          select: { id: true, isOpen: true, currentBalance: true, expectedBalance: true },
        },
      },
      take: 2,
    })
    if (openingTransactions.length !== 1) {
      throw new BusinessRuleError("Shift must be linked to exactly one cash drawer before close")
    }

    const drawer = openingTransactions[0].cashDrawer
    const expectedBalance = toDecimal(session.expectedBalance).toDecimalPlaces(2)
    if (
      !drawer.isOpen ||
      !toDecimal(drawer.currentBalance).eq(expectedBalance) ||
      !toDecimal(drawer.expectedBalance).eq(expectedBalance)
    ) {
      throw new BusinessRuleError("Cash drawer balance evidence does not match the active shift")
    }

    const organization = await tx.organization.findUnique({
      where: { id: rawInput.organizationId },
      select: { currency: true },
    })
    if (!organization) throw new NotFoundError("Organization not found")
    const variance = shiftCloseVariance(actualBalance, expectedBalance, organization.currency)
    const direction = closeVarianceDirection(variance)
    if (!variance.eq(0) && !notes) {
      throw new BusinessRuleError("A variance explanation is required when counted cash differs from expected cash")
    }

    const closedAt = new Date()
    const sessionTransition = await tx.pOSSession.updateMany({
      where: {
        id: session.id,
        organizationId: rawInput.organizationId,
        terminalId: session.terminalId,
        locationId: session.locationId,
        userId: rawInput.userId,
        status: "ACTIVE",
      },
      data: { status: "CLOSED", endTime: closedAt, closingBalance: actualBalance, variance, notes },
    })
    if (sessionTransition.count !== 1) throw new POSShiftTransitionConflict()
    await retireShiftDraftsInTx(tx, { organizationId: rawInput.organizationId, userId: rawInput.userId, sessionId: input.sessionId })

    const drawerTransition = await tx.cashDrawer.updateMany({
      where: {
        id: drawer.id,
        isOpen: true,
        currentBalance: drawer.currentBalance,
        expectedBalance: drawer.expectedBalance,
      },
      data: { currentBalance: actualBalance, isOpen: false },
    })
    if (drawerTransition.count !== 1) throw new POSShiftTransitionConflict()

    const terminalTransition = await tx.pOSStation.updateMany({
      where: {
        id: session.terminalId,
        organizationId: rawInput.organizationId,
        locationId: session.locationId,
        currentSessionId: session.id,
      },
      data: { currentSessionId: null },
    })
    if (terminalTransition.count !== 1) throw new POSShiftTransitionConflict()

    const closingTransaction = await tx.cashDrawerTransaction.create({
      data: {
        cashDrawerId: drawer.id,
        sessionId: session.id,
        userId: rawInput.userId,
        type: "CLOSING_BALANCE",
        amount: actualBalance,
        reason: `Shift closing count - ${direction.toLowerCase()}`,
        notes,
        balanceBefore: expectedBalance,
        balanceAfter: actualBalance,
      },
    })
    const commandHash = shiftCloseCommandHash({
      organizationId: rawInput.organizationId,
      sessionId: session.id,
      actorId: rawInput.userId,
      actualBalance,
      notes,
    })
    const eventPayload = cleanJson({
      evidenceVersion: POS_SHIFT_CLOSED_SCHEMA_VERSION,
      organizationId: rawInput.organizationId,
      sessionId: session.id,
      sessionNumber: session.sessionNumber,
      terminalId: session.terminalId,
      locationId: session.locationId,
      cashDrawerId: drawer.id,
      closingTransactionId: closingTransaction.id,
      actorId: rawInput.userId,
      authorityMode: "SELF",
      openedAt: session.startTime.toISOString(),
      closedAt: closedAt.toISOString(),
      currency: organization.currency,
      openingBalance: moneyToString(session.openingBalance),
      expectedBalance: moneyToString(expectedBalance),
      countedBalance: moneyToString(actualBalance),
      variance: moneyToString(variance),
      varianceDirection: direction,
      explanation: notes,
      totals: {
        sales: moneyToString(session.totalSales),
        tax: moneyToString(session.totalTax),
        discount: moneyToString(session.totalDiscount),
        transactionCount: session.transactionCount,
        cash: moneyToString(session.cashTotal),
        card: moneyToString(session.cardTotal),
        mobileMoney: moneyToString(session.mobileMoneyTotal),
        bankTransfer: moneyToString(session.bankTransferTotal),
        credit: moneyToString(session.creditTotal),
      },
    })
    const recorded = await recordBusinessEventInTx(tx, {
      organizationId: rawInput.organizationId,
      eventType: POS_SHIFT_CLOSED_EVENT_TYPE,
      eventSource: "POS",
      schemaVersion: POS_SHIFT_CLOSED_SCHEMA_VERSION,
      idempotencyKey,
      actorId: rawInput.userId,
      locationId: session.locationId,
      registerId: session.terminalId,
      sourceType: AccountingSourceType.CASH_DRAWER_CLOSE,
      sourceId: session.id,
      documentHash: commandHash,
      occurredAt: closedAt,
      payload: eventPayload,
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: POS_SHIFT_CLOSED_EVENT_TYPE,
          payload: {
            sessionId: session.id,
            terminalId: session.terminalId,
            locationId: session.locationId,
            varianceDirection: direction,
            requiresReview: !variance.eq(0),
          },
        },
      ],
    })

    await markBusinessEventAppliedInTx(tx, rawInput.organizationId, recorded.event.id)

    await tx.auditLog.create({
      data: {
        entityType: "POSSession",
        entityId: session.id,
        action: "POS_SHIFT_CLOSED",
        organizationId: rawInput.organizationId,
        userId: rawInput.userId,
        changes: {
          before: { status: session.status, expectedBalance: moneyToString(expectedBalance) },
          after: {
            status: "CLOSED",
            closedAt: closedAt.toISOString(),
            countedBalance: moneyToString(actualBalance),
            variance: moneyToString(variance),
            varianceDirection: direction,
            explanation: notes,
            cashDrawerId: drawer.id,
            closingTransactionId: closingTransaction.id,
            businessEventId: recorded.event.id,
            evidenceHash: recorded.event.payloadHash,
          },
        },
      },
    })

    return {
      sessionId: session.id,
      terminalId: session.terminalId,
      locationId: session.locationId,
      cashDrawerId: drawer.id,
      closingTransactionId: closingTransaction.id,
      eventId: recorded.event.id,
      evidenceHash: recorded.event.payloadHash,
      variance: moneyToNumber(variance),
      varianceDirection: direction,
      closedAt: closedAt.toISOString(),
      replayed: false,
    }
  }

  try {
    return await db.$transaction(runClose, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
  } catch (error) {
    if (error instanceof POSShiftReplayConflict) {
      await auditShiftCloseReplayConflict(rawInput.organizationId, input.sessionId, rawInput.userId, error)
      throw new ConflictError("Shift close was already recorded with a different count or explanation")
    }
    if (!(error instanceof POSShiftTransitionConflict) && !["P2002", "P2034"].includes(prismaErrorCode(error) ?? "")) {
      if (error instanceof ApplicationError) throw error
      throw new BusinessRuleError("POS shift close could not be completed safely.")
    }

    try {
      return await db.$transaction(runClose, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    } catch (recoveryError) {
      if (recoveryError instanceof POSShiftReplayConflict) {
        await auditShiftCloseReplayConflict(rawInput.organizationId, input.sessionId, rawInput.userId, recoveryError)
        throw new ConflictError("Shift close was already recorded with a different count or explanation")
      }
      if (recoveryError instanceof POSShiftTransitionConflict) {
        throw new ConflictError("Shift state changed; refresh before closing it")
      }
      if (["P2002", "P2034"].includes(prismaErrorCode(recoveryError) ?? "")) {
        throw new ConflictError("Shift state changed; refresh before closing it")
      }
      throw recoveryError
    }
  }
}

export async function listPOSCatalogItems(rawInput: OrgScoped) {
  const input = posCatalogSchema.parse(rawInput)
  const search = input.search?.trim()

  const [categories, items] = await Promise.all([
    db.category.findMany({
      where: {
        organizationId: rawInput.organizationId,
        isActive: true,
        deletedAt: null,
      },
      orderBy: { titleEn: "asc" },
      select: {
        id: true,
        titleEn: true,
        titleFr: true,
        parentId: true,
      },
    }),
    db.item.findMany({
      where: {
        organizationId: rawInput.organizationId,
        isActive: true,
        isDiscontinued: false,
        deletedAt: null,
        ...(input.categoryId ? { categoryId: input.categoryId } : {}),
        ...(search
          ? {
              OR: [
                { nameEn: { contains: search, mode: "insensitive" } },
                { nameFr: { contains: search, mode: "insensitive" } },
                { sku: { contains: search, mode: "insensitive" } },
                { barcode: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: { nameEn: "asc" },
      take: input.take,
      include: {
        category: { select: { id: true, titleEn: true, titleFr: true } },
        brand: { select: { id: true, nameEn: true, nameFr: true } },
        taxRate: { select: { id: true, rate: true, nameEn: true, nameFr: true } },
        inventoryLevels: {
          where: { locationId: input.locationId },
          select: {
            quantityOnHand: true,
            quantityAvailable: true,
            reorderPoint: true,
            averageCost: true,
            totalValue: true,
          },
          take: 1,
        },
      },
    }),
  ])

  return {
    categories,
    items: items.map((item) => {
      const level = item.inventoryLevels[0]
      const available = toDecimal(level?.quantityAvailable)
      const minimum = toDecimal(item.minStockLevel || level?.reorderPoint)
      return {
        id: item.id,
        sku: item.sku,
        barcode: item.barcode,
        nameEn: item.nameEn,
        nameFr: item.nameFr,
        thumbnail: item.thumbnail || item.imageUrls[0] || null,
        sellingPrice: moneyToNumber(item.sellingPrice),
        costPrice: moneyToNumber(item.costPrice),
        taxRate: item.taxRate ? moneyToNumber(item.taxRate.rate) : 0,
        trackInventory: item.trackInventory,
        category: item.category,
        brand: item.brand,
        stock: {
          quantityOnHand: moneyToNumber(level?.quantityOnHand),
          quantityAvailable: moneyToNumber(available),
          reorderPoint: moneyToNumber(minimum),
          status: stockStatus(available, minimum, item.trackInventory),
        },
      }
    }),
  }
}

export async function getActivePOSCart(rawInput: UserScoped) {
  const input = activeCartSchema.parse(rawInput)
  if (!input.sessionId) return null
  const cart = await db.salesOrder.findFirst({
    where: {
      organizationId: rawInput.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      createdById: rawInput.userId,
      status: "DRAFT",
      posCartState: "ACTIVE",
      deletedAt: null,
    },
    orderBy: { updatedAt: "desc" },
    select: { id: true },
  })

  return cart ? mapCart(cart.id, rawInput.organizationId) : null
}

export async function addPOSCartLine(rawInput: UserScoped) {
  const input = addCartLineSchema.parse(rawInput)
  const quantityToAdd = toDecimal(input.quantity)

  const cart = await runCartEdit({ organizationId: rawInput.organizationId, userId: rawInput.userId, resourceId: input.terminalId, operation: "add" }, async (tx) => {
    if (typeof rawInput.checkoutLeaseId === "string" && input.sessionId) await assertCheckoutLeaseInTx(tx, { ...rawInput, sessionId: input.sessionId }, rawInput.checkoutLeaseId, false, true)
    const item = await tx.item.findFirst({
      where: {
        id: input.itemId,
        organizationId: rawInput.organizationId,
        isActive: true,
        isDiscontinued: false,
        deletedAt: null,
      },
      include: {
        taxRate: { select: { rate: true } },
        inventoryLevels: {
          where: { locationId: input.locationId },
          select: { quantityAvailable: true },
          take: 1,
        },
      },
    })

    if (!item) throw new NotFoundError("Item not found")

    const salesOrder = await getOrCreateDraftCart(tx, {
      organizationId: rawInput.organizationId,
      userId: rawInput.userId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
    })

    const existingLine = await tx.salesOrderLine.findFirst({
      where: {
        salesOrderId: salesOrder.id,
        itemId: item.id,
      },
    })

    const nextQuantity = existingLine ? addMoney(existingLine.quantity, quantityToAdd) : quantityToAdd
    const available = toDecimal(item.inventoryLevels[0]?.quantityAvailable)
    if (item.trackInventory && available.lt(nextQuantity)) {
      throw new BusinessRuleError("Insufficient stock at this location")
    }

    const unitPrice = toDecimal(item.sellingPrice)
    const taxRate = toDecimal(item.taxRate?.rate)
    const { taxAmount, lineTotal } = lineMath({
      quantity: nextQuantity,
      unitPrice,
      taxRate,
      discount: existingLine?.discount ?? new Prisma.Decimal(0),
    })

    if (existingLine) {
      await tx.salesOrderLine.update({
        where: { id: existingLine.id },
        data: {
          quantity: nextQuantity,
          unitPrice,
          taxRate,
          taxAmount,
          lineTotal,
        },
      })
    } else {
      await tx.salesOrderLine.create({
        data: {
          salesOrderId: salesOrder.id,
          itemId: item.id,
          quantity: nextQuantity,
          unitPrice,
          taxRate,
          taxAmount,
          lineTotal,
        },
      })
    }

    await recalculateCartTotals(tx, salesOrder.id)
    return salesOrder
  })

  return mapCart(cart.id, rawInput.organizationId)
}

async function runCartEdit<T>(scope: POSCartWriteScope, edit: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  // Retry only serialization failures: PostgreSQL has rolled back every effect.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async tx => {
        await assertPOSCartWriteAccessInTx(tx, scope)
        return edit(tx)
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
    } catch (error) {
      if (error instanceof POSCartWriteAccessError) {
        await db.auditLog.create({ data: {
          organizationId: scope.organizationId, userId: scope.userId,
          entityType: scope.operation === "add" ? "POSStation" : "SalesOrder", entityId: scope.resourceId,
          action: "POS_CART_WRITE_ENTITLEMENT_DENIED",
          changes: { policyId: `pos.cart.${scope.operation}`, policyVersion: POS_CART_WRITE_POLICY_VERSION, reason: "POS_CART_WRITE_UNAVAILABLE" },
        } })
      }
      if (prismaErrorCode(error) !== "P2034") throw error
      if (attempt >= 2) throw new ConflictError("Cart changed concurrently; refresh before trying again")
    }
  }
}

async function requireEditableCart(tx: Prisma.TransactionClient, input: UserScoped<{ salesOrderId: string; checkoutLeaseId?: unknown }>) {
  const cart = await tx.salesOrder.findFirst({
    where: { id: input.salesOrderId, organizationId: input.organizationId, createdById: input.userId, status: "DRAFT", posCartState: "ACTIVE", deletedAt: null },
    select: { sessionId: true, locationId: true, terminalId: true },
  })
  if (!cart) throw new NotFoundError("Draft POS cart not found")
  if (!cart.sessionId) throw new BusinessRuleError("Use your own active cashier shift to edit this cart")
  if (typeof input.checkoutLeaseId === "string") await assertCheckoutLeaseInTx(tx, { ...input, sessionId: cart.sessionId }, input.checkoutLeaseId, false, true)
  const session = await tx.pOSSession.findFirst({
    where: {
      id: cart.sessionId, organizationId: input.organizationId, userId: input.userId,
      locationId: cart.locationId, terminalId: cart.terminalId!, status: "ACTIVE",
      terminal: { is: { currentSessionId: cart.sessionId } },
    },
    select: { id: true },
  })
  if (!session) throw new BusinessRuleError("Use your own active cashier shift to edit this cart")
}

export async function updatePOSCartLine(rawInput: UserScoped) {
  const input = updateCartLineSchema.parse(rawInput)
  const quantity = toDecimal(input.quantity)

  await runCartEdit({ organizationId: rawInput.organizationId, userId: rawInput.userId, resourceId: input.salesOrderId, operation: "update" }, async (tx) => {
    await requireEditableCart(tx, { ...rawInput, salesOrderId: input.salesOrderId })
    const line = await tx.salesOrderLine.findFirst({
      where: {
        id: input.lineId,
        salesOrderId: input.salesOrderId,
        salesOrder: {
          is: {
            organizationId: rawInput.organizationId,
            createdById: rawInput.userId,
            status: "DRAFT",
            deletedAt: null,
          },
        },
      },
      include: {
        item: {
          select: { trackInventory: true },
        },
        salesOrder: { select: { locationId: true } },
      },
    })

    if (!line) throw new NotFoundError("Cart line not found")

    if (quantity.lte(0)) {
      await tx.salesOrderLine.delete({ where: { id: line.id } })
      await recalculateCartTotals(tx, input.salesOrderId)
      return
    }

    const inventoryLevel = await tx.inventoryLevel.findUnique({
      where: { itemId_locationId: { itemId: line.itemId, locationId: line.salesOrder.locationId } },
      select: { quantityAvailable: true },
    })
    if (line.item.trackInventory && toDecimal(inventoryLevel?.quantityAvailable).lt(quantity)) {
      throw new BusinessRuleError("Insufficient stock at this location")
    }

    const { taxAmount, lineTotal } = lineMath({
      quantity,
      unitPrice: toDecimal(line.unitPrice),
      discount: toDecimal(line.discount),
      taxRate: toDecimal(line.taxRate),
    })

    await tx.salesOrderLine.update({
      where: { id: line.id },
      data: { quantity, taxAmount, lineTotal },
    })

    await recalculateCartTotals(tx, input.salesOrderId)
  })

  return mapCart(input.salesOrderId, rawInput.organizationId)
}

export async function removePOSCartLine(rawInput: UserScoped) {
  const input = removeCartLineSchema.parse(rawInput)

  await runCartEdit({ organizationId: rawInput.organizationId, userId: rawInput.userId, resourceId: input.salesOrderId, operation: "remove" }, async (tx) => {
    await requireEditableCart(tx, { ...rawInput, salesOrderId: input.salesOrderId })
    const line = await tx.salesOrderLine.findFirst({
      where: {
        id: input.lineId,
        salesOrderId: input.salesOrderId,
        salesOrder: {
          is: {
            organizationId: rawInput.organizationId,
            createdById: rawInput.userId,
            status: "DRAFT",
            deletedAt: null,
          },
        },
      },
      select: { id: true },
    })

    if (!line) throw new NotFoundError("Cart line not found")

    await tx.salesOrderLine.delete({ where: { id: line.id } })
    await recalculateCartTotals(tx, input.salesOrderId)
  })

  return mapCart(input.salesOrderId, rawInput.organizationId)
}


type POSCommitResultRecord = {
  id: string
  organizationId: string
  locationId: string
  terminalId: string
  sessionId: string
  salesOrderId: string
  actorId: string
  clientCommitId: string
  requestHash: string
  requestSchemaVersion: number
  status: "CLAIMED" | "COMMITTED" | "COMPLETED"
  resultEnvelope: Prisma.JsonValue | null
  resultHash: string | null
}

class POSSaleCommitReplayConflict extends Error {
  constructor(
    readonly existing: POSCommitResultRecord,
    readonly attemptedRequestHash: string,
  ) {
    super("POS sale commit idempotency conflict")
  }
}

function posSaleCommitRequestHash(
  rawInput: UserScoped,
  input: Prisma.JsonObject & {
    salesOrderId: string
    locationId: string
    terminalId: string
    sessionId: string
    customerId?: string
    notes?: string
    tenders: POSTenderInput[]
    receipt?: { channel: string; locale?: string }
    expectedCartRevision?: string
  },
) {
  return hashBusinessPayload({
    requestSchemaVersion: POS_SALE_COMMIT_RESULT_SCHEMA_VERSION,
    ...(input.expectedCartRevision ? { expectedCartRevision: input.expectedCartRevision } : {}),
    organizationId: rawInput.organizationId,
    actorId: rawInput.userId,
    salesOrderId: input.salesOrderId,
    locationId: input.locationId,
    terminalId: input.terminalId,
    sessionId: input.sessionId,
    customerId: input.customerId ?? null,
    notes: input.notes ?? null,
    tenders: input.tenders.map((tender) => ({
      method: tender.method,
      amount: moneyToString(toDecimal(tender.amount)),
      paymentTransactionId: tender.paymentTransactionId ?? null,
      reference: tender.reference ?? null,
      cardLast4: tender.cardLast4 ?? null,
      cardType: tender.cardType ?? null,
      authorizationCode: tender.authorizationCode ?? null,
      mobileMoneyProvider: tender.mobileMoneyProvider ?? null,
      mobileMoneyPhoneNumber: tender.mobileMoneyPhoneNumber ?? null,
      bankName: tender.bankName ?? null,
    })),
    receipt: {
      channel: input.receipt?.channel ?? "NONE",
      locale: input.receipt?.locale ?? null,
    },
  })
}

function commitResultEnvelope(result: CommitPOSSaleResult): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(result)) as Prisma.InputJsonObject
}

function isJsonObject(value: Prisma.JsonValue | null): value is Prisma.JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertPOSCommitRegistryRequest(
  record: POSCommitResultRecord,
  rawInput: UserScoped,
  input: {
    salesOrderId: string
    locationId: string
    terminalId: string
    sessionId: string
    clientCommitId: string
  },
  requestHash: string,
) {
  if (
    record.organizationId !== rawInput.organizationId ||
    record.locationId !== input.locationId ||
    record.terminalId !== input.terminalId ||
    record.sessionId !== input.sessionId ||
    record.salesOrderId !== input.salesOrderId ||
    record.actorId !== rawInput.userId ||
    record.clientCommitId !== input.clientCommitId ||
    record.requestSchemaVersion !== POS_SALE_COMMIT_RESULT_SCHEMA_VERSION ||
    record.requestHash !== requestHash
  ) {
    throw new POSSaleCommitReplayConflict(record, requestHash)
  }
}

function readStoredPOSCommitResult(
  record: POSCommitResultRecord,
  replayed = true,
): CommitPOSSaleResult {
  if (
    record.status === "CLAIMED" ||
    !record.resultHash ||
    !isJsonObject(record.resultEnvelope) ||
    hashBusinessPayload(record.resultEnvelope) !== record.resultHash
  ) {
    throw new ApplicationError(
      "INTERNAL_ERROR",
      "Stored POS commit result evidence is incomplete or inconsistent",
      500,
      false,
    )
  }

  const result = record.resultEnvelope as unknown as CommitPOSSaleResult
  if (
    result.clientCommitId !== record.clientCommitId ||
    result.resultSchemaVersion !== POS_SALE_COMMIT_RESULT_SCHEMA_VERSION ||
    result.replayed !== false ||
    result.saleId !== record.salesOrderId
  ) {
    throw new ApplicationError(
      "INTERNAL_ERROR",
      "Stored POS commit result identity is inconsistent",
      500,
      false,
    )
  }

  return { ...result, replayed }
}

async function auditPOSSaleCommitReplayConflict(
  organizationId: string,
  userId: string,
  conflict: POSSaleCommitReplayConflict,
) {
  await db.auditLog.create({
    data: {
      entityType: "POSCommitResult",
      entityId: conflict.existing.id,
      action: "POS_SALE_COMMIT_IDEMPOTENCY_CONFLICT",
      organizationId,
      userId,
      changes: {
        clientCommitId: conflict.existing.clientCommitId,
        locationId: conflict.existing.locationId,
        terminalId: conflict.existing.terminalId,
        sessionId: conflict.existing.sessionId,
        salesOrderId: conflict.existing.salesOrderId,
        requestSchemaVersion: conflict.existing.requestSchemaVersion,
        existingRequestHash: conflict.existing.requestHash,
        attemptedRequestHash: conflict.attemptedRequestHash,
      },
    },
  })
}

/** Trusted service-only evidence read; caller supplies the original actor and transaction. */
export async function readPOSSaleCommitStatusInTx(tx: Prisma.TransactionClient, rawInput: UserScoped) {
  const input = commitSaleSchema.parse(rawInput)
  const requestHash = posSaleCommitRequestHash(rawInput, input)
    const record = await tx.pOSCommitResult.findFirst({ where: {
      organizationId: rawInput.organizationId, actorId: rawInput.userId,
      locationId: input.locationId, terminalId: input.terminalId, sessionId: input.sessionId,
      salesOrderId: input.salesOrderId, clientCommitId: input.clientCommitId,
    } })
    if (!record) {
      const draft = await tx.salesOrder.findFirst({ where: {
          id: input.salesOrderId, organizationId: rawInput.organizationId, createdById: rawInput.userId,
          locationId: input.locationId, terminalId: input.terminalId, sessionId: input.sessionId,
          status: "DRAFT", deletedAt: null,
      }, include: { lines: true, session: { select: { status: true, endTime: true } } } })
      // A closed shift cannot accept a late commit: sale and shift closing both
      // conditionally claim the ACTIVE session in serializable transactions.
      // Retired drafts are fenced by the closed session; unknown active attempts stay recoverable.
      if (draft && (draft.lines.length === 0 || draft.posCartState === "RETIRED") && draft.session?.status === "CLOSED" && draft.session.endTime) {
        return { kind: "NOT_COMMITTED" as const, reason: draft.lines.length === 0 ? "EMPTY_CART_CLOSED_SHIFT" as const : "RETIRED_CART_CLOSED_SHIFT" as const }
      }
      if (draft && !input.expectedCartRevision) return { kind: "CART_REVIEW_REQUIRED" as const }
      if (draft && posCartRevision(draft) !== input.expectedCartRevision) return { kind: "CART_CHANGED" as const }
      return { kind: "NOT_FOUND" as const }
    }
    try { assertPOSCommitRegistryRequest(record, rawInput, input, requestHash) }
    catch (error) {
      if (error instanceof POSSaleCommitReplayConflict) throw new ApplicationError("DUPLICATE_KEY_CONFLICT", "The recovery request does not match the original sale request", 409)
      throw error
    }
    if (record.status === "CLAIMED") return { kind: "PENDING" as const }
    const result = readStoredPOSCommitResult(record)
    const sale = await tx.salesOrder.findFirst({ where: {
      id: record.salesOrderId, organizationId: rawInput.organizationId, createdById: rawInput.userId,
      locationId: record.locationId, terminalId: record.terminalId, sessionId: record.sessionId,
    }, select: { status: true, paymentStatus: true } })
    if (!sale) throw new ConflictError("Stored POS result source is unavailable")
    return {
      kind: "RECORDED" as const, clientCommitId: record.clientCommitId, saleId: result.saleId,
      orderNumber: result.orderNumber, total: result.total,
      originalStatus: result.status, currentStatus: sale.status, paymentStatus: sale.paymentStatus,
      receiptStatus: record.status === "COMMITTED" ? "RETRY_REQUIRED" as const : result.receiptStatus,
      observedAt: new Date().toISOString(),
    }
}

/** Retained own-result lookup only. Never calls commit or receipt completion. */
export async function getPOSSaleCommitStatus(rawInput: UserScoped) {
  return db.$transaction(tx => readPOSSaleCommitStatusInTx(tx, rawInput), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }).catch((error: unknown) => {
    if (error instanceof POSSaleCommitReplayConflict) {
      // The internal conflict carries stored evidence for mutation auditing.
      // A retained-result read must not pass that record to generic logging.
      throw new ApplicationError(
        "DUPLICATE_KEY_CONFLICT",
        "The recovery request does not match the original sale request",
        409,
      )
    }
    throw error
  })
}

// POS posting currently records the native amount at rate one. Do not let
// missing settings or another currency fall through to a writer's default.
async function requirePOSPostingCurrencyInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  currency: string,
) {
  const settings = await tx.organizationAccountingSettings.findUnique({
    where: { organizationId },
    select: { baseCurrency: true },
  })
  if (currency !== "XAF" || settings?.baseCurrency !== currency) {
    throw new BusinessRuleError("POS posting requires XAF as both the organization currency and the accounting base currency.")
  }
  return currency
}

export async function commitPOSSale(rawInput: UserScoped, authority?: POSInteractiveAuthority) {
  const input = commitSaleSchema.parse(rawInput)
  const writeScope: POSTenderWriteScope = { organizationId: rawInput.organizationId, userId: rawInput.userId, salesOrderId: input.salesOrderId, operation: "commit" }
  assertSupportedSaleTenders(input.tenders)
  assertSupportedDevelopmentReceipt(input.receipt)
  const requestHash = posSaleCommitRequestHash(rawInput, input)

  const runCommit = async (tx: Prisma.TransactionClient) => {
    if (authority) await assertPOSInteractiveAuthorityInTx(tx, writeScope, authority)
    const existingCommit = await tx.pOSCommitResult.findUnique({
      where: {
        organizationId_terminalId_clientCommitId: {
          organizationId: rawInput.organizationId,
          terminalId: input.terminalId,
          clientCommitId: input.clientCommitId,
        },
      },
    })
    if (existingCommit) {
      assertPOSCommitRegistryRequest(existingCommit, rawInput, input, requestHash)
      return {
        registryId: existingCommit.id,
        result: readStoredPOSCommitResult(existingCommit, existingCommit.status === "COMPLETED"),
        needsCompletion: existingCommit.status === "COMMITTED",
        callerReplayed: true,
      }
    }

    if (typeof rawInput.checkoutLeaseId === "string") {
      const workspace = await assertCheckoutLeaseInTx(tx, { ...rawInput, sessionId: input.sessionId }, rawInput.checkoutLeaseId, true)
      const retained = retainedCheckoutRequest(workspace.pendingRequest)
      // The payload hash excludes the operation key; both must match retained intent.
      if (!retained || retained.clientCommitId !== input.clientCommitId || posSaleCommitRequestHash(rawInput, retained) !== requestHash) throw new ConflictError("POS_CHECKOUT_RECOVERY_REQUIRED")
    }
    await assertPOSTenderWriteAccessInTx(tx, writeScope)
    await assertModuleNewWorkInTx(tx, {
      organizationId: rawInput.organizationId,
      moduleSlug: "pos",
      operation: "pos.sale.commit",
    })

    const sale = await tx.salesOrder.findFirst({
      where: {
        id: input.salesOrderId,
        organizationId: rawInput.organizationId,
        locationId: input.locationId,
        terminalId: input.terminalId,
        sessionId: input.sessionId,
        createdById: rawInput.userId,
        status: "DRAFT",
        posCartState: "ACTIVE",
        deletedAt: null,
      },
      include: {
        organization: { select: { country: true, currency: true } },
        customer: { select: { id: true, code: true, currentBalance: true, creditLimit: true } },
        lines: {
          include: {
            item: {
              select: {
                id: true,
                sku: true,
                nameEn: true,
                nameFr: true,
                costPrice: true,
                sellingPrice: true,
                taxRate: { select: { rate: true } },
                trackInventory: true,
                inventoryLevels: {
                  where: { locationId: input.locationId },
                  select: {
                    id: true,
                    quantityOnHand: true,
                    quantityAvailable: true,
                    averageCost: true,
                    version: true,
                  },
                  take: 1,
                },
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    })

    if (!sale) throw new NotFoundError("Draft POS sale not found")
    if (!input.expectedCartRevision || posCartRevision(sale) !== input.expectedCartRevision) {
      throw new ApplicationError("CONFLICT", "Review the current cart before confirming this sale", 409, true, { reason: "POS_CART_REVISION_CHANGED" })
    }
    if (sale.lines.length === 0) throw new BusinessRuleError("Cannot commit an empty cart")
    if (typeof rawInput.checkoutLeaseId === "string" && sale.lines.some(line =>
      !line.unitPrice.equals(line.item.sellingPrice) || !line.taxRate.equals(line.item.taxRate?.rate ?? 0),
    )) throw new ConflictError("POS_CHECKOUT_PRICES_CHANGED")

    const session = await tx.pOSSession.findFirst({
      where: {
        id: input.sessionId,
        organizationId: rawInput.organizationId,
        terminalId: input.terminalId,
        locationId: input.locationId,
        userId: rawInput.userId,
        status: "ACTIVE",
      },
      select: {
        id: true,
        expectedBalance: true,
        terminal: {
          select: {
            id: true,
            organizationId: true,
            locationId: true,
            currentSessionId: true,
            isActive: true,
          },
        },
        cashDrawerTransactions: {
          where: {
            type: "OPENING_BALANCE",
            cashDrawer: { is: { terminalId: input.terminalId, locationId: input.locationId } },
          },
          select: {
            cashDrawer: {
              select: {
                id: true,
                isOpen: true,
                currentBalance: true,
                expectedBalance: true,
              },
            },
          },
          take: 2,
        },
      },
    })

    if (!session) throw new NotFoundError("Active cashier shift not found")
    if (
      !session.terminal.isActive ||
      session.terminal.organizationId !== rawInput.organizationId ||
      session.terminal.locationId !== input.locationId ||
      session.terminal.currentSessionId !== session.id
    ) {
      throw new ConflictError("Terminal and active cashier shift state do not match")
    }
    if (session.expectedBalance === null || session.cashDrawerTransactions.length !== 1) {
      throw new ConflictError("Active cashier shift cash drawer evidence is incomplete")
    }

    const activeDrawer = session.cashDrawerTransactions[0].cashDrawer
    if (
      !activeDrawer.isOpen ||
      !toDecimal(activeDrawer.currentBalance).eq(session.expectedBalance) ||
      !toDecimal(activeDrawer.expectedBalance).eq(session.expectedBalance)
    ) {
      throw new ConflictError("Cash drawer balance evidence does not match the active cashier shift")
    }

    const customerId = input.customerId || sale.customerId
    const customer = await requirePOSCustomerAtLocation(tx, {
      customerId,
      organizationId: rawInput.organizationId,
      locationId: input.locationId,
    })

    const saleMath = assertPOSSaleMath(sale)
    const total = saleMath.total
    if (total.lte(0)) throw new BusinessRuleError("Sale total must be greater than zero")

    const { allocations, changeDue } = allocateTenders(input.tenders, total)
    const onAccountAmount = allocations
      .filter((allocation) => allocation.paymentMethod === "CREDIT")
      .reduce((sum, allocation) => addMoney(sum, allocation.amount), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const amountPaid = total.minus(onAccountAmount).toDecimalPlaces(2)
    const currency = await requirePOSPostingCurrencyInTx(tx, rawInput.organizationId, sale.organization.currency)
    const commitRegistry = await tx.pOSCommitResult.create({
      data: {
        organizationId: rawInput.organizationId,
        locationId: input.locationId,
        terminalId: input.terminalId,
        sessionId: input.sessionId,
        salesOrderId: sale.id,
        actorId: rawInput.userId,
        clientCommitId: input.clientCommitId,
        requestHash,
        requestSchemaVersion: POS_SALE_COMMIT_RESULT_SCHEMA_VERSION,
        status: "CLAIMED",
      },
    })

    const sessionClaim = await tx.pOSSession.updateMany({
      where: {
        id: session.id,
        organizationId: rawInput.organizationId,
        terminalId: input.terminalId,
        locationId: input.locationId,
        userId: rawInput.userId,
        status: "ACTIVE",
        expectedBalance: session.expectedBalance,
        terminal: {
          is: {
            id: input.terminalId,
            organizationId: rawInput.organizationId,
            locationId: input.locationId,
            currentSessionId: input.sessionId,
            isActive: true,
          },
        },
      },
      data: { status: "ACTIVE" },
    })
    if (sessionClaim.count !== 1) {
      throw new ConflictError("Active cashier shift changed; refresh before completing the sale")
    }

    const saleClaim = await tx.salesOrder.updateMany({
      where: {
        id: sale.id,
        organizationId: rawInput.organizationId,
        locationId: input.locationId,
        terminalId: input.terminalId,
        sessionId: input.sessionId,
        createdById: rawInput.userId,
        status: "DRAFT",
        deletedAt: null,
      },
      data: { status: "COMPLETED" },
    })
    if (saleClaim.count !== 1) {
      throw new ConflictError("Sale state changed; refresh before completing it")
    }

    if (onAccountAmount.gt(0) && customer.code === "WALK_IN") {
      throw new BusinessRuleError("On-account tender requires an attached customer")
    }

    await lockElectronicTenderAuthoritiesInTx(tx, {
      organizationId: rawInput.organizationId,
      paymentTransactionIds: allocations.flatMap(allocation =>
        isPOSElectronicTenderMethod(allocation.paymentMethod) && allocation.tender.paymentTransactionId
          ? [allocation.tender.paymentTransactionId]
          : [],
      ),
    })
    const providerAuthorities: Array<POSElectronicTenderAuthorityEvidence | null> = []
    for (const allocation of allocations) {
      providerAuthorities.push(await resolvePOSElectronicTenderAuthority(tx, {
        organizationId: rawInput.organizationId,
        paymentMethod: allocation.paymentMethod,
        paymentTransactionId: allocation.tender.paymentTransactionId,
        amount: allocation.amount,
        currencyCode: currency,
      }))
    }
    assertUniquePOSElectronicTenderAuthority(providerAuthorities)

    const inventoryTransactionIds: string[] = []
    const now = new Date()
    const stockLines = sale.lines.flatMap((line) => {
      const quantity = toDecimal(line.quantity)
      if (quantity.lte(0)) throw new BusinessRuleError(`Invalid quantity for item ${line.item.sku}`)

      if (!line.item.trackInventory) return []

      const level = line.item.inventoryLevels[0]
      const unitCost = level && toDecimal(level.averageCost).gt(0)
        ? toDecimal(level.averageCost)
        : toDecimal(line.item.costPrice)

      return [{
        itemId: line.itemId,
        quantity,
        unitCost,
        notes: `POS sale ${sale.orderNumber}`,
      }]
    })
    const stockResult = await postPOSStockIssue(
      {
        organizationId: rawInput.organizationId,
        saleId: sale.id,
        orderNumber: sale.orderNumber,
        locationId: input.locationId,
        actorId: rawInput.userId,
        lines: stockLines,
      },
      tx,
    )
    inventoryTransactionIds.push(...stockResult.movementTransactionIds)
    const totalCost = stockResult.totalCost

    const cashNet = allocations
      .filter((allocation) => allocation.paymentMethod === "CASH")
      .reduce((sum, allocation) => addMoney(sum, allocation.tenderedAmount.minus(allocation.changeGiven)), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const cashApplied = allocations
      .filter((allocation) => allocation.paymentMethod === "CASH")
      .reduce((sum, allocation) => addMoney(sum, allocation.amount), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const cardApplied = allocations
      .filter((allocation) => allocation.paymentMethod === "CARD")
      .reduce((sum, allocation) => addMoney(sum, allocation.amount), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const mobileMoneyApplied = allocations
      .filter((allocation) => allocation.paymentMethod === "MOBILE_MONEY")
      .reduce((sum, allocation) => addMoney(sum, allocation.amount), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const bankTransferApplied = allocations
      .filter((allocation) => allocation.paymentMethod === "BANK_TRANSFER")
      .reduce((sum, allocation) => addMoney(sum, allocation.amount), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const storeCreditApplied = allocations
      .filter((allocation) => allocation.paymentMethod === "STORE_CREDIT")
      .reduce((sum, allocation) => addMoney(sum, allocation.amount), new Prisma.Decimal(0))
      .toDecimalPlaces(2)

    const sessionTransition = await tx.pOSSession.updateMany({
      where: {
        id: session.id,
        organizationId: rawInput.organizationId,
        terminalId: input.terminalId,
        locationId: input.locationId,
        userId: rawInput.userId,
        status: "ACTIVE",
      },
      data: {
        totalSales: { increment: total },
        totalTax: { increment: saleMath.taxAmount },
        totalDiscount: { increment: saleMath.discount },
        transactionCount: { increment: 1 },
        cashTotal: { increment: cashApplied },
        cardTotal: { increment: cardApplied },
        mobileMoneyTotal: { increment: mobileMoneyApplied },
        bankTransferTotal: { increment: bankTransferApplied },
        creditTotal: { increment: onAccountAmount },
        expectedBalance: { increment: cashNet },
      },
    })
    if (sessionTransition.count !== 1) {
      throw new BusinessRuleError("Active cashier shift changed; refresh before completing the sale")
    }

    let drawerId: string | null = null
    if (cashNet.gt(0)) {
      drawerId = activeDrawer.id
      const balanceAfter = addMoney(activeDrawer.currentBalance, cashNet).toDecimalPlaces(2)
      const drawerTransition = await tx.cashDrawer.updateMany({
        where: {
          id: activeDrawer.id,
          isOpen: true,
          currentBalance: activeDrawer.currentBalance,
          expectedBalance: activeDrawer.expectedBalance,
        },
        data: {
          currentBalance: balanceAfter,
          expectedBalance: addMoney(activeDrawer.expectedBalance, cashNet).toDecimalPlaces(2),
        },
      })
      if (drawerTransition.count !== 1) {
        throw new ConflictError("Cash drawer changed; refresh before completing the sale")
      }

      await tx.cashDrawerTransaction.create({
        data: {
          cashDrawerId: activeDrawer.id,
          sessionId: session.id,
          userId: rawInput.userId,
          type: "SALE",
          amount: cashNet,
          reason: `POS sale ${sale.orderNumber}`,
          balanceBefore: activeDrawer.currentBalance,
          balanceAfter,
        },
      })
    }

    const capturedPaymentIds: string[] = []
    for (const [index, allocation] of allocations.entries()) {
      const providerAuthority = providerAuthorities[index]
      const payment = await tx.payment.create({
        data: {
          paymentNumber: nextPaymentNumber(),
          amount: allocation.amount,
          method: allocation.paymentMethod,
          status: allocation.paymentMethod === "CREDIT" ? "PENDING" : "PAID",
          organizationId: rawInput.organizationId,
          salesOrderId: sale.id,
          cashTendered: allocation.paymentMethod === "CASH" ? allocation.tenderedAmount : undefined,
          changeGiven: allocation.paymentMethod === "CASH" ? allocation.changeGiven : undefined,
          cardLast4: allocation.tender.cardLast4,
          cardType: allocation.tender.cardType,
          authorizationCode:
            allocation.paymentMethod === "CARD"
              ? providerAuthority?.providerReference
              : undefined,
          mobileMoneyProvider: providerAuthority?.mobileMoneyProvider ?? undefined,
          mobileMoneyPhoneNumber: allocation.tender.mobileMoneyPhoneNumber,
          mobileMoneyReference:
            allocation.paymentMethod === "MOBILE_MONEY"
              ? providerAuthority?.providerReference
              : undefined,
          bankReference:
            allocation.paymentMethod === "BANK_TRANSFER"
              ? providerAuthority?.providerReference
              : undefined,
          bankName: allocation.paymentMethod === "BANK_TRANSFER"
            ? providerAuthority?.providerName
            : undefined,
          transactionId: providerAuthority?.providerTransactionId,
          processedAt: allocation.paymentMethod === "CREDIT" ? undefined : now,
          processedById: rawInput.userId,
        },
      })

      if (providerAuthority) {
        await claimPOSElectronicTenderAuthority(tx, {
          organizationId: rawInput.organizationId,
          legacyPaymentId: payment.id,
          evidence: providerAuthority,
        })
      }

      if (allocation.paymentMethod !== "CREDIT") {
        capturedPaymentIds.push(payment.id)
      }
    }

    const paymentStatus = onAccountAmount.gt(0) ? (amountPaid.gt(0) ? "PARTIAL" : "PENDING") : "PAID"
    const updatedSale = await tx.salesOrder.update({
      where: { id: sale.id },
      data: {
        customerId: customer.id,
        status: "COMPLETED",
        paymentStatus,
        orderDate: now,
        notes: input.notes,
      },
    })
    let postedReceivableDocumentId: string | null = null

    if (onAccountAmount.gt(0)) {
      const receivable = await ensurePostedCustomerReceivableDocumentInTx(tx, {
        organizationId: rawInput.organizationId,
        customerId: customer.id,
        salesOrderId: updatedSale.id,
        actorId: rawInput.userId,
        issuedAt: now,
        initialUnpaidAmount: onAccountAmount,
        metadata: {
          source: "POS_COMMIT",
          sessionId: input.sessionId,
          terminalId: input.terminalId,
        },
      })
      postedReceivableDocumentId = receivable.document.id
      await createCustomerLedgerEntry(tx, {
        customerId: customer.id,
        organizationId: rawInput.organizationId,
        type: LedgerEntryType.SALE,
        debit: onAccountAmount,
        enforceCreditLimit: true,
        description: `POS sale ${sale.orderNumber}`,
        referenceType: CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
        referenceId: receivable.document.id,
      })
    }

    const saleJournalEntry = await postSale(
      rawInput.organizationId,
      {
        salesOrderId: sale.id,
        currency,
        actorId: rawInput.userId,
        postingDate: now,
        costAmount: totalCost,
      },
      tx,
    )
    const paymentJournalEntries: Array<{ id: string; entryNumber: string }> = []

    for (const paymentId of capturedPaymentIds) {
      paymentJournalEntries.push(
        await postPayment(
          rawInput.organizationId,
          {
            paymentId,
            currency,
            actorId: rawInput.userId,
            postingDate: now,
          },
          tx,
        ),
      )
    }

    const revenue = total.minus(saleMath.taxAmount).toDecimalPlaces(2)
    const journalEntries = [
      { account: "Cash Drawer", debit: cashApplied, credit: new Prisma.Decimal(0) },
      { account: "Card Clearing", debit: cardApplied, credit: new Prisma.Decimal(0) },
      { account: "Mobile Money Clearing", debit: mobileMoneyApplied, credit: new Prisma.Decimal(0) },
      { account: "Bank Clearing", debit: bankTransferApplied, credit: new Prisma.Decimal(0) },
      { account: "Store Credit Liability", debit: storeCreditApplied, credit: new Prisma.Decimal(0) },
      { account: "Customer Accounts Receivable", debit: onAccountAmount, credit: new Prisma.Decimal(0) },
      { account: "Sales Revenue", debit: new Prisma.Decimal(0), credit: revenue },
      { account: "Tax Payable", debit: new Prisma.Decimal(0), credit: saleMath.taxAmount },
      { account: "Cost of Goods Sold", debit: totalCost, credit: new Prisma.Decimal(0) },
      { account: "Inventory Asset", debit: new Prisma.Decimal(0), credit: totalCost },
    ].filter((entry) => toDecimal(entry.debit).gt(0) || toDecimal(entry.credit).gt(0))

    const totalDebits = journalEntries
      .reduce((sum, entry) => addMoney(sum, entry.debit), new Prisma.Decimal(0))
      .toDecimalPlaces(2)
    const totalCredits = journalEntries
      .reduce((sum, entry) => addMoney(sum, entry.credit), new Prisma.Decimal(0))
      .toDecimalPlaces(2)

    if (!totalDebits.eq(totalCredits)) {
      throw new BusinessRuleError("Finance journal is not balanced")
    }

    const providerAuthorityEvidence = providerAuthorities
      .filter((entry): entry is POSElectronicTenderAuthorityEvidence => entry !== null)
      .map((entry) => ({
        paymentMethod: entry.paymentMethod,
        paymentTransactionId: entry.paymentTransactionId,
        providerEventId: entry.providerEventId,
        providerAccountId: entry.providerAccountId,
        state: entry.state,
      }))

    const postingBatchId = requireLedgerPostingBatchId(
      saleJournalEntry.postingBatchId,
      "POS sale posting",
    )
    const fiscalizationRequestId = `pos-sale:${sale.id}:fiscalization:v1`
    const fiscalizationIssueAt = now.toISOString()
    const fiscalizationSourcePayloadHash = hashBusinessPayload({
      salesOrderId: sale.id,
      orderNumber: sale.orderNumber,
      total: toFiscalDecimal(total),
      postingBatchId,
      issueAt: fiscalizationIssueAt,
    })

    await tx.auditLog.create({
      data: {
        entityType: "FinanceLedger",
        entityId: sale.id,
        action: "POS_SALE_POSTED",
        organizationId: rawInput.organizationId,
        userId: rawInput.userId,
        changes: cleanJson({
          currency,
          orderNumber: sale.orderNumber,
          drawerId,
          saleJournalEntryId: saleJournalEntry.id,
          saleJournalEntryNumber: saleJournalEntry.entryNumber,
          paymentJournalEntryIds: paymentJournalEntries.map((entry) => entry.id),
          paymentJournalEntryNumbers: paymentJournalEntries.map((entry) => entry.entryNumber),
          fiscalizationRequestId,
          fiscalizationStatus: "PENDING",
          entries: journalEntries.map((entry) => ({
            account: entry.account,
            debit: moneyToString(entry.debit),
            credit: moneyToString(entry.credit),
          })),
          totalDebits: moneyToString(totalDebits),
          totalCredits: moneyToString(totalCredits),
        }),
      },
    })

    await tx.auditLog.create({
      data: {
        entityType: "SalesOrder",
        entityId: sale.id,
        action: "POS_SALE_COMMIT",
        organizationId: rawInput.organizationId,
        userId: rawInput.userId,
        changes: cleanJson({
          status: updatedSale.status,
          paymentStatus: updatedSale.paymentStatus,
          amountPaid: moneyToString(amountPaid),
          customerReceivableDocumentId: postedReceivableDocumentId,
          onAccountAmount: moneyToString(onAccountAmount),
          changeDue: moneyToString(changeDue),
          providerAuthorityEvidence,
          fiscalizationRequestId,
          fiscalizationStatus: "PENDING",
        }),
      },
    })

    await recordBusinessEventInTx(tx, {
      organizationId: rawInput.organizationId,
      eventType: "pos.sale.finalized",
      eventSource: "POS",
      idempotencyKey: `pos-sale:${sale.id}:finalized`,
      actorId: rawInput.userId,
      locationId: input.locationId,
      registerId: input.terminalId,
      sourceType: "POS_SALE",
      sourceId: sale.id,
      postingBatchId: saleJournalEntry.postingBatchId ?? undefined,
      payload: cleanJson({
        currency,
        salesOrderId: sale.id,
        customerReceivableDocumentId: postedReceivableDocumentId,
        orderNumber: sale.orderNumber,
        sessionId: input.sessionId,
        terminalId: input.terminalId,
        status: updatedSale.status,
        paymentStatus: updatedSale.paymentStatus,
        amountPaid: moneyToString(amountPaid),
        onAccountAmount: moneyToString(onAccountAmount),
        changeDue: moneyToString(changeDue),
        saleJournalEntryId: saleJournalEntry.id,
        paymentJournalEntryIds: paymentJournalEntries.map((entry) => entry.id),
        capturedPaymentIds,
        providerAuthorityEvidence,
        inventoryTransactionIds,
        fiscalization: {
          requestId: fiscalizationRequestId,
          status: "PENDING",
          authoritative: false,
          watermark: "NOT FOR STATUTORY USE",
        },
      }),
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: "pos.sale.finalized",
          payload: {
            salesOrderId: sale.id,
            orderNumber: sale.orderNumber,
            amountPaid: moneyToString(amountPaid),
            fiscalizationRequestId,
            fiscalizationStatus: "PENDING",
          },
        },
        {
          channel: "FISCALIZATION",
          eventName: "pos.sale.fiscalization.requested",
          idempotencyKey: fiscalizationRequestId,
          maxAttempts: 10,
          payload: {
            organizationId: rawInput.organizationId,
            salesOrderId: sale.id,
            orderNumber: sale.orderNumber,
            actorId: rawInput.userId,
            locationId: input.locationId,
            terminalId: input.terminalId,
            postingBatchId,
            issueAt: fiscalizationIssueAt,
            sourcePayloadHash: fiscalizationSourcePayloadHash,
          },
        },
      ],
    })

    const result = buildPOSCommitResult({
      clientCommitId: input.clientCommitId, sale, updatedSale, total, amountPaid,
      onAccountAmount, changeDue, saleJournalEntry, paymentJournalEntries,
      journalEntries, totalDebits, totalCredits, fiscalizationRequestId,
    })
    const resultEnvelope = commitResultEnvelope(result)
    const resultHash = hashBusinessPayload(resultEnvelope)
    const commitTransition = await tx.pOSCommitResult.updateMany({
      where: {
        id: commitRegistry.id,
        organizationId: rawInput.organizationId,
        status: "CLAIMED",
        requestHash,
      },
      data: {
        status: "COMMITTED",
        resultEnvelope,
        resultHash,
        committedAt: now,
      },
    })
    if (commitTransition.count !== 1) {
      throw new ApplicationError(
        "DATABASE_CONFLICT",
        "POS commit result could not be recorded atomically",
        409,
      )
    }

    return {
      registryId: commitRegistry.id,
      result,
      needsCompletion: true,
      callerReplayed: false,
    }
  }

  let outcome: Awaited<ReturnType<typeof runCommit>> | undefined
  for (let attempt = 0; attempt < 2 && !outcome; attempt += 1) {
    try {
      outcome = await db.$transaction(runCommit, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      })
    } catch (error) {
      await auditPOSTenderWriteDenial(error, writeScope)
      if (error instanceof POSSaleCommitReplayConflict) {
        await auditPOSSaleCommitReplayConflict(rawInput.organizationId, rawInput.userId, error)
        throw new ApplicationError(
          "DUPLICATE_KEY_CONFLICT",
          "This POS commit identifier was already used for a different sale request",
          409,
        )
      }

      const errorCode = prismaErrorCode(error)
      if (["P2002", "P2034"].includes(errorCode ?? "")) {
        const existingCommit = await db.pOSCommitResult.findUnique({
          where: {
            organizationId_terminalId_clientCommitId: {
              organizationId: rawInput.organizationId,
              terminalId: input.terminalId,
              clientCommitId: input.clientCommitId,
            },
          },
        })
        if (existingCommit) {
          try {
            assertPOSCommitRegistryRequest(existingCommit, rawInput, input, requestHash)
          } catch (recoveryError) {
            if (recoveryError instanceof POSSaleCommitReplayConflict) {
              await auditPOSSaleCommitReplayConflict(
                rawInput.organizationId,
                rawInput.userId,
                recoveryError,
              )
              throw new ApplicationError(
                "DUPLICATE_KEY_CONFLICT",
                "This POS commit identifier was already used for a different sale request",
                409,
              )
            }
            throw recoveryError
          }
          outcome = {
            registryId: existingCommit.id,
            result: readStoredPOSCommitResult(existingCommit, existingCommit.status === "COMPLETED"),
            needsCompletion: existingCommit.status === "COMMITTED",
            callerReplayed: true,
          }
          break
        }
        if (errorCode === "P2034") {
          if (attempt === 0) continue
          throw new ApplicationError("DATABASE_CONFLICT", "POS sale could not be serialized safely; retry the retained request", 409)
        }
      }
      if (error instanceof ApplicationError) throw error
      throw new ApplicationError(
        "INTERNAL_ERROR",
        "POS sale could not be completed safely",
        500,
        false,
      )
    }
  }

  if (!outcome) {
    throw new ApplicationError(
      "DATABASE_CONFLICT",
      "POS sale could not be serialized safely",
      409,
    )
  }
  if (!outcome.needsCompletion) return outcome.result

  let receipt: SalesReceiptPayload | null = null
  let receiptStatus: CommitPOSSaleResult["receiptStatus"] = "READY"
  try {
    receipt = await getPOSSaleCommitReceipt({
      salesOrderId: outcome.result.saleId,
      organizationId: rawInput.organizationId,
    })
  } catch {
    receiptStatus = "RETRY_REQUIRED"
  }

  const completedResult = {
    ...outcome.result,
    replayed: false,
    receipt,
    receiptStatus,
    delivery: null,
  } satisfies CommitPOSSaleResult
  const completedEnvelope = commitResultEnvelope(completedResult)
  const completion = await db.pOSCommitResult.updateMany({
    where: {
      id: outcome.registryId,
      organizationId: rawInput.organizationId,
      status: "COMMITTED",
      requestHash,
    },
    data: {
      status: "COMPLETED",
      resultEnvelope: completedEnvelope,
      resultHash: hashBusinessPayload(completedEnvelope),
      completedAt: new Date(),
    },
  }).catch(() => null)
  if (completion?.count === 1) {
    return { ...completedResult, replayed: outcome.callerReplayed }
  }

  const racedCompletion = await db.pOSCommitResult.findFirst({
    where: {
      id: outcome.registryId,
      organizationId: rawInput.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      salesOrderId: input.salesOrderId,
      actorId: rawInput.userId,
      clientCommitId: input.clientCommitId,
      requestHash,
      status: "COMPLETED",
    },
  }).catch(() => null)
  if (!racedCompletion) {
    // The financial transaction and its COMMITTED envelope are already durable.
    // Receipt completion is repairable; losing it must never report a failed sale.
    return { ...outcome.result, replayed: outcome.callerReplayed, receipt: null, receiptStatus: "RETRY_REQUIRED" as const }
  }
  return readStoredPOSCommitResult(racedCompletion, outcome.callerReplayed)
}

const correctionSaleInclude = {
  customer: { select: { id: true, code: true } },
  organization: { select: { currency: true } },
  lines: {
    include: {
      item: {
        select: {
          id: true,
          sku: true,
          costPrice: true,
          trackInventory: true,
          inventoryLevels: {
            select: {
              id: true,
              quantityOnHand: true,
              quantityAvailable: true,
              averageCost: true,
              totalValue: true,
              version: true,
              locationId: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  },
  payments: {
    include: {
      refunds: {
        select: {
          id: true,
          status: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.SalesOrderInclude

type CorrectionSale = Prisma.SalesOrderGetPayload<{
  include: typeof correctionSaleInclude
}>

export type RefundPOSSaleResult = {
  saleId: string
  orderNumber: string
  status: string
  paymentStatus: string
  refundIds: string[]
  refundJournalEntryIds: string[]
  refundPostingBatchIds: string[]
  totalRefunded: number
}

export type VoidPOSSaleResult = {
  saleId: string
  orderNumber: string
  status: string
  paymentStatus: string
  voidJournalEntryId: string
  voidPostingBatchId: string
}

function activeCorrectionPayments(sale: CorrectionSale) {
  return sale.payments.filter((payment) => !payment.deletedAt)
}

function assertSupportedCorrectionPayments(payments: CorrectionSale["payments"]) {
  // This workflow can reverse local cash and receivables only. A captured
  // electronic payment needs provider reversal evidence before changing truth.
  if (payments.some(payment => payment.method !== PaymentMethod.CASH && payment.method !== PaymentMethod.CREDIT)) {
    throw new ApplicationError(
      "BUSINESS_RULE_VIOLATION",
      "This sale uses a payment method that cannot yet be refunded or voided through POS. Its recorded payment remains unchanged; contact finance for the supported reversal process.",
      422,
      true,
      { reason: "POS_CORRECTION_PAYMENT_RAIL_UNSUPPORTED" },
    )
  }
}

function sumPaymentMethod(payments: CorrectionSale["payments"], method: PaymentMethod) {
  return payments
    .filter((payment) => !payment.deletedAt && payment.method === method)
    .reduce((sum, payment) => addMoney(sum, payment.amount), new Prisma.Decimal(0))
    .toDecimalPlaces(2)
}

function paymentMethodTotals(payments: CorrectionSale["payments"]) {
  return {
    cash: sumPaymentMethod(payments, PaymentMethod.CASH),
    card: sumPaymentMethod(payments, PaymentMethod.CARD),
    mobileMoney: sumPaymentMethod(payments, PaymentMethod.MOBILE_MONEY),
    bankTransfer: sumPaymentMethod(payments, PaymentMethod.BANK_TRANSFER),
    storeCredit: sumPaymentMethod(payments, PaymentMethod.STORE_CREDIT),
    credit: sumPaymentMethod(payments, PaymentMethod.CREDIT),
  }
}

async function requireActiveCorrectionSession(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    sessionId: string
    terminalId: string
    locationId: string
    userId: string
  },
) {
  const session = await tx.pOSSession.findFirst({
    where: {
      id: input.sessionId,
      organizationId: input.organizationId,
      terminalId: input.terminalId,
      locationId: input.locationId,
      userId: input.userId,
      status: "ACTIVE",
    },
    select: {
      id: true,
      expectedBalance: true,
      terminal: {
        select: { organizationId: true, locationId: true, currentSessionId: true, isActive: true },
      },
    },
  })

  if (!session) throw new BusinessRuleError("Active cashier shift not found")
  if (
    !session.terminal.isActive ||
    session.terminal.organizationId !== input.organizationId ||
    session.terminal.locationId !== input.locationId ||
    session.terminal.currentSessionId !== session.id
  ) {
    throw new ConflictError("Terminal and active cashier shift state do not match")
  }
  return session
}

async function loadCompletedSaleForCorrection(
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string
    salesOrderId: string
    locationId: string
    terminalId: string
    sessionId: string
  },
) {
  const sale = await tx.salesOrder.findFirst({
    where: {
      id: input.salesOrderId,
      organizationId: input.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      status: SalesOrderStatus.COMPLETED,
      deletedAt: null,
    },
    include: correctionSaleInclude,
  })

  if (!sale) throw new NotFoundError("Completed POS sale not found")
  if (sale.lines.length === 0) throw new BusinessRuleError("Cannot correct a sale without lines")
  return sale
}

async function loadOriginalSaleMovements(
  tx: Prisma.TransactionClient,
  organizationId: string,
  saleId: string,
) {
  const movements = await tx.inventoryTransaction.findMany({
    where: {
      organizationId,
      referenceType: TransactionReferenceType.SALES_ORDER,
      referenceId: saleId,
      type: TransactionType.SALE,
    },
    orderBy: { createdAt: "asc" },
  })

  const byItemId = new Map<string, typeof movements>()
  for (const movement of movements) {
    const itemMovements = byItemId.get(movement.itemId) || []
    itemMovements.push(movement)
    byItemId.set(movement.itemId, itemMovements)
  }

  return byItemId
}

async function restockSaleInventory(
  tx: Prisma.TransactionClient,
  params: {
    sale: CorrectionSale
    organizationId: string
    userId: string
    reason: string
    correctionType: "REFUND" | "VOID"
    now: Date
  },
) {
  const originalMovements = await loadOriginalSaleMovements(tx, params.organizationId, params.sale.id)
  const stockLines = params.sale.lines.flatMap((line) => {
    const quantity = toDecimal(line.quantity)
    if (quantity.lte(0) || !line.item.trackInventory) return []

    const level = line.item.inventoryLevels.find((row) => row.locationId === params.sale.locationId)
    if (!level) {
      throw new BusinessRuleError(`No inventory level found for item ${line.item.sku} at this location`)
    }

    const itemMovements = originalMovements.get(line.itemId) || []
    const originalMovement = itemMovements.shift()
    const movementQuantity = originalMovement ? toDecimal(originalMovement.quantity).abs() : quantity
    const movementCost = originalMovement ? toDecimal(originalMovement.totalCost).abs() : null
    const unitCost = movementCost && movementQuantity.gt(0)
      ? movementCost.div(movementQuantity).toDecimalPlaces(2)
      : toDecimal(level.averageCost).gt(0)
        ? toDecimal(level.averageCost)
        : toDecimal(line.item.costPrice)

    return [{
      itemId: line.itemId,
      quantity,
      unitCost,
      notes: params.reason,
    }]
  })

  const result = await postPOSStockReturn(
    {
      organizationId: params.organizationId,
      saleId: params.sale.id,
      orderNumber: params.sale.orderNumber,
      locationId: params.sale.locationId,
      actorId: params.userId,
      occurredAt: params.now,
      correctionType: params.correctionType,
      reason: params.reason,
      lines: stockLines,
    },
    tx,
  )

  return result.totalCost
}

async function applyCashDrawerOutflow(
  tx: Prisma.TransactionClient,
  params: {
    terminalId: string
    locationId: string
    sessionId: string
    userId: string
    amount: Prisma.Decimal
    expectedBalance: Prisma.Decimal | null
    type: "REFUND" | "RETURN"
    reason: string
  },
) {
  if (params.amount.lte(0)) return null

  const openingTransactions = await tx.cashDrawerTransaction.findMany({
    where: {
      sessionId: params.sessionId,
      type: "OPENING_BALANCE",
      cashDrawer: { is: { terminalId: params.terminalId, locationId: params.locationId } },
    },
    select: {
      cashDrawer: {
        select: { id: true, isOpen: true, currentBalance: true, expectedBalance: true },
      },
    },
    take: 2,
  })

  if (params.expectedBalance === null || openingTransactions.length !== 1) {
    throw new ConflictError("Active cashier shift cash drawer evidence is incomplete")
  }
  const drawer = openingTransactions[0].cashDrawer
  if (
    !drawer.isOpen ||
    !toDecimal(drawer.currentBalance).eq(params.expectedBalance) ||
    !toDecimal(drawer.expectedBalance).eq(params.expectedBalance)
  ) {
    throw new ConflictError("Cash drawer balance evidence does not match the active cashier shift")
  }

  const balanceAfter = subtractMoney(drawer.currentBalance, params.amount).toDecimalPlaces(2)
  if (balanceAfter.lt(0)) throw new BusinessRuleError("Cash drawer has insufficient funds for this correction")
  const drawerTransition = await tx.cashDrawer.updateMany({
    where: {
      id: drawer.id,
      isOpen: true,
      currentBalance: drawer.currentBalance,
      expectedBalance: drawer.expectedBalance,
    },
    data: {
      currentBalance: balanceAfter,
      expectedBalance: subtractMoney(drawer.expectedBalance, params.amount).toDecimalPlaces(2),
    },
  })
  if (drawerTransition.count !== 1) {
    throw new ConflictError("Cash drawer changed; refresh before correcting the sale")
  }

  await tx.cashDrawerTransaction.create({
    data: {
      cashDrawerId: drawer.id,
      sessionId: params.sessionId,
      userId: params.userId,
      type: params.type,
      amount: params.amount,
      reason: params.reason,
      balanceBefore: drawer.currentBalance,
      balanceAfter,
    },
  })

  return drawer.id
}

async function reverseSessionTotals(
  tx: Prisma.TransactionClient,
  params: {
    organizationId: string
    terminalId: string
    locationId: string
    sessionId: string
    userId: string
    sale: CorrectionSale
    payments: CorrectionSale["payments"]
    cashOutflow: Prisma.Decimal
  },
) {
  const totals = paymentMethodTotals(params.payments)

  const sessionTransition = await tx.pOSSession.updateMany({
    where: {
      id: params.sessionId,
      organizationId: params.organizationId,
      terminalId: params.terminalId,
      locationId: params.locationId,
      userId: params.userId,
      status: "ACTIVE",
    },
    data: {
      totalSales: { decrement: params.sale.total },
      totalTax: { decrement: params.sale.taxAmount },
      totalDiscount: { decrement: params.sale.discount },
      transactionCount: { decrement: 1 },
      cashTotal: { decrement: totals.cash },
      cardTotal: { decrement: totals.card },
      mobileMoneyTotal: { decrement: totals.mobileMoney },
      bankTransferTotal: { decrement: totals.bankTransfer },
      creditTotal: { decrement: totals.credit },
      expectedBalance: { decrement: params.cashOutflow },
    },
  })
  if (sessionTransition.count !== 1) {
    throw new BusinessRuleError("Active cashier shift changed; refresh before correcting the sale")
  }
}

type RefundReviewPayment = Pick<CorrectionSale["payments"][number], "id" | "deletedAt" | "method" | "status" | "amount" | "refundedAmount">

function hasPriorRefund(payment: {
  refundedAmount: Prisma.Decimal | null
  refunds: { status: RefundStatus }[]
}) {
  return toDecimal(payment.refundedAmount).gt(0) ||
    payment.refunds.some((refund) => refund.status !== RefundStatus.CANCELLED)
}

function assertNoPriorRefunds(sale: CorrectionSale) {
  const refundedPayment = sale.payments.find(hasPriorRefund)

  if (refundedPayment) {
    throw new BusinessRuleError(`Payment ${refundedPayment.paymentNumber} already has a refund`)
  }
}

function summarizeRefundablePayments<T extends RefundReviewPayment>(payments: T[]) {
  const refundablePayments = payments.filter((payment) => (
    !payment.deletedAt &&
    payment.method === PaymentMethod.CASH &&
    (payment.status === PaymentStatus.PAID || payment.status === PaymentStatus.PARTIAL) &&
    toDecimal(payment.amount).minus(toDecimal(payment.refundedAmount)).gt(0)
  ))
  const totalRefundable = refundablePayments.reduce(
    (total, payment) => total.plus(toDecimal(payment.amount).minus(toDecimal(payment.refundedAmount))),
    new Prisma.Decimal(0),
  ).toDecimalPlaces(2)
  return { refundablePayments, totalRefundable }
}

export async function getPOSSaleReturnPreview(input: {
  organizationId: string
  userId: string
  locationId: string
  terminalId: string
  sessionId: string
  orderNumber: string
}) {
  await requireActiveCorrectionSession(db, input)

  const sale = await db.salesOrder.findFirst({
    where: {
      organizationId: input.organizationId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
      orderNumber: input.orderNumber,
      channel: "POS",
      status: { in: [SalesOrderStatus.COMPLETED, SalesOrderStatus.RETURNED] },
      deletedAt: null,
    },
    select: {
      id: true,
      orderNumber: true,
      total: true,
      status: true,
      paymentStatus: true,
      organization: { select: { currency: true } },
      lines: {
        select: {
          id: true,
          quantity: true,
          item: { select: { nameEn: true, nameFr: true, sku: true } },
        },
      },
      payments: {
        where: { organizationId: input.organizationId, deletedAt: null },
        select: {
          id: true,
          deletedAt: true,
          method: true,
          status: true,
          amount: true,
          refundedAmount: true,
          refunds: {
            where: { organizationId: input.organizationId },
            select: { amount: true, status: true },
          },
        },
      },
    },
  })
  if (!sale) return null

  const total = toDecimal(sale.total)
  const { refundablePayments, totalRefundable } = summarizeRefundablePayments(sale.payments)
  const recordedAmount = sale.payments.flatMap((payment) => payment.refunds)
    .filter((refund) => refund.status === RefundStatus.PROCESSED)
    .reduce((amount, refund) => amount.plus(refund.amount), new Prisma.Decimal(0))

  let status: "ELIGIBLE" | "RECORDED" | "UNSUPPORTED"
  if (
    sale.status === SalesOrderStatus.RETURNED &&
    sale.paymentStatus === PaymentStatus.REFUNDED &&
    sale.payments.every((payment) => payment.method === PaymentMethod.CASH) &&
    recordedAmount.gt(0) && recordedAmount.eq(total)
  ) {
    status = "RECORDED"
  } else if (
    sale.status === SalesOrderStatus.COMPLETED &&
    sale.lines.length > 0 &&
    sale.payments.every((payment) => payment.method === PaymentMethod.CASH && !hasPriorRefund(payment)) &&
    refundablePayments.length > 0 && totalRefundable.eq(total)
  ) {
    status = "ELIGIBLE"
  } else {
    status = "UNSUPPORTED"
  }

  return {
    saleId: sale.id,
    orderNumber: sale.orderNumber,
    status,
    total: { amount: total.toFixed(2), currency: sale.organization.currency },
    lines: sale.lines.map((line) => ({
      id: line.id,
      quantity: line.quantity.toString(),
      ...line.item,
    })),
  }
}

export type POSSaleReturnPreview = NonNullable<Awaited<ReturnType<typeof getPOSSaleReturnPreview>>>

export async function refundPOSSale(rawInput: UserScoped, authority?: POSInteractiveAuthority) {
  const input = refundPOSSaleSchema.parse(rawInput)
  const writeScope: POSTenderWriteScope = { organizationId: rawInput.organizationId, userId: rawInput.userId, salesOrderId: input.salesOrderId, operation: "refund" }

  return db.$transaction(async (tx) => {
    if (authority) await assertPOSInteractiveAuthorityInTx(tx, writeScope, authority)
    await assertPOSTenderWriteAccessInTx(tx, writeScope)
    const now = new Date()
    const sale = await loadCompletedSaleForCorrection(tx, {
      organizationId: rawInput.organizationId,
      salesOrderId: input.salesOrderId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
    })
    const session = await requireActiveCorrectionSession(tx, {
      organizationId: rawInput.organizationId,
      sessionId: input.sessionId,
      terminalId: input.terminalId,
      locationId: input.locationId,
      userId: rawInput.userId,
    })

    assertNoPriorRefunds(sale)

    const payments = activeCorrectionPayments(sale)
    assertSupportedCorrectionPayments(payments)
    if (payments.some((payment) => payment.method === PaymentMethod.CREDIT)) {
      throw new BusinessRuleError("On-account POS sales must be voided or settled before refunding")
    }
    const { refundablePayments, totalRefundable } = summarizeRefundablePayments(payments)

    if (refundablePayments.length === 0 || !totalRefundable.eq(toDecimal(sale.total))) {
      throw new BusinessRuleError("Only fully paid, unrefunded POS sales can be refunded in this workflow")
    }
    if (input.reviewedTotal && (
      !totalRefundable.eq(input.reviewedTotal.amount) ||
      sale.organization.currency !== input.reviewedTotal.currency
    )) {
      throw new ConflictError("Refund total changed; review the sale before refunding it")
    }

    const currency = await requirePOSPostingCurrencyInTx(tx, rawInput.organizationId, sale.organization.currency)
    const cashOutflow = sumPaymentMethod(refundablePayments, PaymentMethod.CASH)
    await reverseSessionTotals(tx, {
      organizationId: rawInput.organizationId,
      terminalId: input.terminalId,
      locationId: input.locationId,
      sessionId: input.sessionId,
      userId: rawInput.userId,
      sale,
      payments: refundablePayments,
      cashOutflow,
    })
    const saleTransition = await tx.salesOrder.updateMany({
      where: {
        id: sale.id,
        organizationId: rawInput.organizationId,
        locationId: input.locationId,
        terminalId: input.terminalId,
        sessionId: input.sessionId,
        status: SalesOrderStatus.COMPLETED,
        deletedAt: null,
      },
      data: {
        status: SalesOrderStatus.RETURNED,
        paymentStatus: PaymentStatus.REFUNDED,
        notes: input.notes || sale.notes,
      },
    })
    if (saleTransition.count !== 1) {
      throw new ConflictError("Sale state changed; refresh before refunding it")
    }

    const restockCost = await restockSaleInventory(tx, {
      sale,
      organizationId: rawInput.organizationId,
      userId: rawInput.userId,
      reason: `POS refund ${sale.orderNumber}: ${input.reason}`,
      correctionType: "REFUND",
      now,
    })
    const drawerId = await applyCashDrawerOutflow(tx, {
      terminalId: input.terminalId,
      locationId: input.locationId,
      sessionId: input.sessionId,
      userId: rawInput.userId,
      amount: cashOutflow,
      expectedBalance: session.expectedBalance,
      type: "REFUND",
      reason: `POS refund ${sale.orderNumber}: ${input.reason}`,
    })

    const refundIds: string[] = []
    for (const payment of refundablePayments) {
      const refundAmount = toDecimal(payment.amount).minus(toDecimal(payment.refundedAmount)).toDecimalPlaces(2)
      const refund = await tx.paymentRefund.create({
        data: {
          refundNumber: nextRefundNumber(),
          amount: refundAmount,
          reason: input.reason,
          status: RefundStatus.PROCESSED,
          organizationId: rawInput.organizationId,
          paymentId: payment.id,
          processedAt: now,
          processedById: rawInput.userId,
          notes: input.notes,
        },
      })
      refundIds.push(refund.id)

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          refundedAmount: { increment: refundAmount },
          status: PaymentStatus.REFUNDED,
        },
      })
    }

    const refundJournalEntries = []
    for (const refundId of refundIds) {
      refundJournalEntries.push(
        await postRefund(
          rawInput.organizationId,
          {
            refundId,
            currency,
            actorId: rawInput.userId,
            postingDate: now,
          },
          tx,
        ),
      )
    }
    const refundPostingBatchIds = refundJournalEntries.map((entry, index) =>
      requireLedgerPostingBatchId(entry.postingBatchId, `POS refund posting ${refundIds[index]}`),
    )

    await tx.auditLog.create({
      data: {
        entityType: "SalesOrder",
        entityId: sale.id,
        action: "POS_SALE_REFUND",
        organizationId: rawInput.organizationId,
        userId: rawInput.userId,
        changes: cleanJson({
          currency,
          orderNumber: sale.orderNumber,
          reason: input.reason,
          drawerId,
          refundIds,
          refundJournalEntryIds: refundJournalEntries.map((entry) => entry.id),
          refundPostingBatchIds,
          restockCost: moneyToString(restockCost),
          totalRefunded: moneyToString(totalRefundable),
        }),
      },
    })

    await recordBusinessEventInTx(tx, {
      organizationId: rawInput.organizationId,
      eventType: "pos.refund.issued",
      eventSource: "POS",
      idempotencyKey: `pos-refund:${sale.id}:${refundIds.join(":")}`,
      actorId: rawInput.userId,
      locationId: input.locationId,
      registerId: input.terminalId,
      sourceType: "POS_REFUND",
      sourceId: sale.id,
      postingBatchId: refundPostingBatchIds[0],
      payload: cleanJson({
        currency,
        salesOrderId: sale.id,
        orderNumber: sale.orderNumber,
        sessionId: input.sessionId,
        terminalId: input.terminalId,
        reason: input.reason,
        drawerId,
        refundIds,
        refundJournalEntryIds: refundJournalEntries.map((entry) => entry.id),
        refundPostingBatchIds,
        restockCost: moneyToString(restockCost),
        totalRefunded: moneyToString(totalRefundable),
      }),
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: "pos.refund.issued",
          payload: {
            salesOrderId: sale.id,
            orderNumber: sale.orderNumber,
            totalRefunded: moneyToString(totalRefundable),
          },
        },
      ],
    })

    return {
      saleId: sale.id,
      orderNumber: sale.orderNumber,
      status: SalesOrderStatus.RETURNED,
      paymentStatus: PaymentStatus.REFUNDED,
      refundIds,
      refundJournalEntryIds: refundJournalEntries.map((entry) => entry.id),
      refundPostingBatchIds,
      totalRefunded: moneyToNumber(totalRefundable),
    } satisfies RefundPOSSaleResult
  }).catch(async (error) => {
    await auditPOSTenderWriteDenial(error, writeScope)
    throw error
  })
}

export async function voidPOSSale(rawInput: UserScoped, authority?: POSInteractiveAuthority) {
  const input = voidPOSSaleSchema.parse(rawInput)
  const writeScope: POSTenderWriteScope = { organizationId: rawInput.organizationId, userId: rawInput.userId, salesOrderId: input.salesOrderId, operation: "void" }

  return db.$transaction(async (tx) => {
    if (authority) await assertPOSInteractiveAuthorityInTx(tx, writeScope, authority)
    await assertPOSTenderWriteAccessInTx(tx, writeScope)
    const now = new Date()
    const sale = await loadCompletedSaleForCorrection(tx, {
      organizationId: rawInput.organizationId,
      salesOrderId: input.salesOrderId,
      locationId: input.locationId,
      terminalId: input.terminalId,
      sessionId: input.sessionId,
    })
    const session = await requireActiveCorrectionSession(tx, {
      organizationId: rawInput.organizationId,
      sessionId: input.sessionId,
      terminalId: input.terminalId,
      locationId: input.locationId,
      userId: rawInput.userId,
    })

    assertNoPriorRefunds(sale)
    const payments = activeCorrectionPayments(sale)
    assertSupportedCorrectionPayments(payments)
    if (payments.length === 0) throw new BusinessRuleError("Cannot void a sale without payment rows")

    const currency = await requirePOSPostingCurrencyInTx(tx, rawInput.organizationId, sale.organization.currency)
    const cashOutflow = sumPaymentMethod(payments, PaymentMethod.CASH)
    await reverseSessionTotals(tx, {
      organizationId: rawInput.organizationId,
      terminalId: input.terminalId,
      locationId: input.locationId,
      sessionId: input.sessionId,
      userId: rawInput.userId,
      sale,
      payments,
      cashOutflow,
    })
    const saleTransition = await tx.salesOrder.updateMany({
      where: {
        id: sale.id,
        organizationId: rawInput.organizationId,
        locationId: input.locationId,
        terminalId: input.terminalId,
        sessionId: input.sessionId,
        status: SalesOrderStatus.COMPLETED,
        deletedAt: null,
      },
      data: {
        status: SalesOrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.CANCELLED,
        notes: input.notes || sale.notes,
      },
    })
    if (saleTransition.count !== 1) {
      throw new ConflictError("Sale state changed; refresh before voiding it")
    }

    const restockCost = await restockSaleInventory(tx, {
      sale,
      organizationId: rawInput.organizationId,
      userId: rawInput.userId,
      reason: `POS void ${sale.orderNumber}: ${input.reason}`,
      correctionType: "VOID",
      now,
    })
    const drawerId = await applyCashDrawerOutflow(tx, {
      terminalId: input.terminalId,
      locationId: input.locationId,
      sessionId: input.sessionId,
      userId: rawInput.userId,
      amount: cashOutflow,
      expectedBalance: session.expectedBalance,
      type: "RETURN",
      reason: `POS void ${sale.orderNumber}: ${input.reason}`,
    })
    const creditAmount = sumPaymentMethod(payments, PaymentMethod.CREDIT)
    let voidReceivableDocumentId: string | null = null

    if (creditAmount.gt(0)) {
      const receivable = await ensurePostedCustomerReceivableDocumentInTx(tx, {
        organizationId: rawInput.organizationId,
        customerId: sale.customer.id,
        salesOrderId: sale.id,
        actorId: rawInput.userId,
        initialUnpaidAmount: creditAmount,
        metadata: {
          source: "POS_VOID_BACKFILL",
          sessionId: input.sessionId,
          terminalId: input.terminalId,
        },
      })
      const ledgerEntry = await createCustomerLedgerEntry(tx, {
        customerId: sale.customer.id,
        organizationId: rawInput.organizationId,
        type: LedgerEntryType.CREDIT_NOTE,
        credit: creditAmount,
        description: `POS void ${sale.orderNumber}`,
        referenceType: CUSTOMER_RECEIVABLE_REFERENCE_TYPE,
        referenceId: receivable.document.id,
      })
      voidReceivableDocumentId = receivable.document.id
      await voidCustomerReceivableDocumentInTx(tx, {
        organizationId: rawInput.organizationId,
        documentId: receivable.document.id,
        actorId: rawInput.userId,
        salesOrderId: sale.id,
        effectiveAt: now,
        reason: input.reason,
        evidenceHash: hashBusinessPayload({
          customerLedgerEntryId: ledgerEntry.id,
          creditAmount: moneyToString(creditAmount),
          reason: input.reason,
        }),
      })
    }

    for (const payment of payments) {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.CANCELLED },
      })
    }

    const voidJournalEntry = await postVoid(
      rawInput.organizationId,
      {
        salesOrderId: sale.id,
        currency,
        actorId: rawInput.userId,
        postingDate: now,
      },
      tx,
    )
    const voidPostingBatchId = requireLedgerPostingBatchId(
      voidJournalEntry.postingBatchId,
      "POS void posting",
    )

    await tx.auditLog.create({
      data: {
        entityType: "SalesOrder",
        entityId: sale.id,
        action: "POS_SALE_VOID",
        organizationId: rawInput.organizationId,
        userId: rawInput.userId,
        changes: cleanJson({
          currency,
          orderNumber: sale.orderNumber,
          reason: input.reason,
          drawerId,
          voidJournalEntryId: voidJournalEntry.id,
          voidPostingBatchId,
          restockCost: moneyToString(restockCost),
        }),
      },
    })

    await recordBusinessEventInTx(tx, {
      organizationId: rawInput.organizationId,
      eventType: "pos.sale.voided",
      eventSource: "POS",
      idempotencyKey: `pos-void:${sale.id}:${voidJournalEntry.id}`,
      actorId: rawInput.userId,
      locationId: input.locationId,
      registerId: input.terminalId,
      sourceType: "POS_VOID",
      sourceId: sale.id,
      postingBatchId: voidPostingBatchId,
      payload: cleanJson({
        currency,
        salesOrderId: sale.id,
        customerReceivableDocumentId: voidReceivableDocumentId,
        orderNumber: sale.orderNumber,
        sessionId: input.sessionId,
        terminalId: input.terminalId,
        reason: input.reason,
        drawerId,
        voidJournalEntryId: voidJournalEntry.id,
        voidPostingBatchId,
        restockCost: moneyToString(restockCost),
      }),
      outboxMessages: [
        {
          channel: "NOTIFICATION",
          eventName: "pos.sale.voided",
          payload: {
            salesOrderId: sale.id,
            orderNumber: sale.orderNumber,
            voidJournalEntryId: voidJournalEntry.id,
          },
        },
      ],
    })

    return {
      saleId: sale.id,
      orderNumber: sale.orderNumber,
      status: SalesOrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.CANCELLED,
      voidJournalEntryId: voidJournalEntry.id,
      voidPostingBatchId,
    } satisfies VoidPOSSaleResult
  }).catch(async (error) => {
    await auditPOSTenderWriteDenial(error, writeScope)
    throw error
  })
}
