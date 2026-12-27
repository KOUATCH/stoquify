import "server-only"
import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { priceTermsInTx, quoteAuthorityInTx, recheckTradePricingInTx, visibleQuoteLines } from "./trade-quote-pricing.service"

export type QuoteKey = { organizationId: string; locationId: string; quoteId: string }
type DraftLine = { itemId: string; quantity: string; unitPrice: string; tax: string }
type Draft = QuoteKey & DeliveryActor & {
  expectedVersion: number
  customerId: string
  currency: string
  commandId: string
  reason?: string
  lines: DraftLine[]
}

const invalid = () => new BusinessRuleError("Invalid draft quotation.")
const denied = () => new ForbiddenError("Quotation unavailable.")
const amount = /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/
const units = /^(0|[1-9]\d{0,8})(\.\d{1,3})?$/

function normalizeDraftLines(input: DraftLine[]) {
  if (!Array.isArray(input) || !input.length || input.length > 200) throw invalid()
  return input.map(line => {
    if (!line || typeof line.itemId !== "string" || !line.itemId.trim() || line.itemId.length > 128 ||
        typeof line.quantity !== "string" || !units.test(line.quantity) ||
        typeof line.unitPrice !== "string" || !amount.test(line.unitPrice) ||
        typeof line.tax !== "string" || !amount.test(line.tax)) throw invalid()
    const quantity = new Prisma.Decimal(line.quantity)
    if (!quantity.gt(0)) throw invalid()
    return { itemId: line.itemId, quantity: quantity.toFixed(3), unitPrice: new Prisma.Decimal(line.unitPrice).toFixed(2),
      tax: new Prisma.Decimal(line.tax).toFixed(2) }
  })
}

// Provisional exclusive-tax estimates only. Pricing policy determines the stored basis.
export function calculateQuoteSnapshot(input: DraftLine[]) {
  let subtotal = new Prisma.Decimal(0)
  let tax = new Prisma.Decimal(0)
  const lines = normalizeDraftLines(input).map(line => {
    const net = new Prisma.Decimal(line.quantity).times(line.unitPrice).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    subtotal = subtotal.plus(net)
    tax = tax.plus(line.tax)
    if (subtotal.plus(tax).gte("1000000000000")) throw invalid()
    return { ...line, net: net.toFixed(2) }
  })
  return { lines, subtotal: subtotal.toFixed(2), tax: tax.toFixed(2), total: subtotal.plus(tax).toFixed(2) }
}

// Both buyer responses and revisions serialize on the aggregate, including version one.
export async function lockTradeQuoteInTx(tx: Prisma.TransactionClient, key: QuoteKey) {
  const lock = JSON.stringify(["trade-quote", key.organizationId, key.quoteId])
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock},0))::text`
  const [head] = await tx.$queryRaw<{ version: number; customerId: string; locationId: string; actorId: string }[]>`
    SELECT version,"customerId","locationId","actorId" FROM trade_quote_versions
    WHERE "organizationId"=${key.organizationId} AND "quoteId"=${key.quoteId} ORDER BY version DESC LIMIT 1`
  return head
}

async function authorizeDraftInTx(tx: Prisma.TransactionClient, input: Draft) {
  if (!await isTransformationEnabledInTx(tx, { ...input, capability: "trade_quotes" })) throw denied()
  const { quoteId, locationId, commandId, expectedVersion, currency } = input
  if (![commandId, quoteId].every(v => typeof v === "string" && /^[\w.-]{1,128}$/.test(v)) ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
      (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 256))) throw invalid()
  const head = await lockTradeQuoteInTx(tx, input)
  await authorizeDeliveryInTx(tx, input, expectedVersion === 0 ? "sales.orders.create" : "sales.orders.update", locationId)
  if (head && (head.locationId !== locationId || head.customerId !== input.customerId)) throw denied()
  return { current: head?.version ?? 0, lines: normalizeDraftLines(input.lines),
    reason: input.reason?.trim() ?? "", version: expectedVersion + 1 }
}

export async function previewTradeQuotePricingInTx(tx: Prisma.TransactionClient, input: Draft) {
  const prepared = await authorizeDraftInTx(tx, input)
  if (prepared.current !== input.expectedVersion) throw new ConflictError("Refresh the current quotation.")
  const { pricingSnapshot, pricingHash } = await priceTermsInTx(tx, { ...input, ...prepared })
  const { subtotal, tax, total } = pricingSnapshot
  return { pricingHash, lines: visibleQuoteLines(pricingSnapshot.lines), subtotal, tax, total }
}

export async function saveTradeQuoteDraftInTx(tx: Prisma.TransactionClient, input: Draft & { pricingHash: string }) {
  const prepared = await authorizeDraftInTx(tx, input)
  const { version, reason, lines, current } = prepared
  const { organizationId, locationId, quoteId, actorId, customerId, commandId, expectedVersion, currency, pricingHash } = input
  if (typeof pricingHash !== "string" || !/^[a-f0-9]{64}$/.test(pricingHash)) throw invalid()
  const requestHash = createHash("sha256")
    .update(JSON.stringify([organizationId, locationId, quoteId, actorId, customerId, expectedVersion, currency, lines, reason, pricingHash])).digest("hex")
  const [prior] = await tx.$queryRaw<{ version: number; requestHash: string }[]>`
    SELECT version,"requestHash" FROM trade_quote_versions WHERE "organizationId"=${organizationId} AND "commandId"=${commandId}`
  if (prior) {
    if (prior.requestHash !== requestHash) throw new ConflictError("Quotation command has changed.")
    await quoteAuthorityInTx(tx, input, actorId, "PROPOSE", version)
    return { quoteId, version: prior.version, pricingHash, replayed: true }
  }
  if (current !== expectedVersion) throw new ConflictError("Refresh the current quotation.")
  const checked = await priceTermsInTx(tx, { ...input, ...prepared })
  const snapshot = checked.pricingSnapshot
  if (checked.pricingHash !== pricingHash || snapshot.lines.some((row, i) => row.tax !== lines[i].tax))
    throw new ConflictError("Prices or taxes changed. Review the quotation again.")
  const inserted = await tx.$executeRaw`
    INSERT INTO trade_quote_versions
      ("organizationId","quoteId",version,"locationId","customerId","actorId","commandId","requestHash",currency,lines,
       subtotal,tax,total,"pricingSnapshot","pricingHash")
    SELECT ${organizationId},${quoteId},${version},${locationId},${customerId},${actorId},${commandId},${requestHash},
      ${currency},${JSON.stringify(visibleQuoteLines(snapshot.lines))}::jsonb,${snapshot.subtotal}::numeric,
      ${snapshot.tax}::numeric,${snapshot.total}::numeric,${JSON.stringify(snapshot)}::jsonb,${pricingHash}
    WHERE clock_timestamp()<${checked.validUntil} ON CONFLICT DO NOTHING`
  if (inserted !== 1) throw new ConflictError("Refresh the current quotation.")
  if (current) {
    await tx.$executeRaw`UPDATE trade_buyer_grants SET "revokedAt"=clock_timestamp()
      WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId} AND version=${current} AND "revokedAt" IS NULL`
  }
  return { quoteId, version, pricingHash, replayed: false }
}

type Approval = DeliveryActor & QuoteKey & { version: number; pricingHash: string; commandId: string; expiresAt: Date }

async function reviewPricingInTx(tx: Prisma.TransactionClient, input: DeliveryActor & QuoteKey & { version: number }) {
  if (!await isTransformationEnabledInTx(tx, { ...input, capability: "trade_quotes" })) throw denied()
  const head = await lockTradeQuoteInTx(tx, input)
  await authorizeDeliveryInTx(tx, input, "sales.orders.update", input.locationId)
  if (!head || head.locationId !== input.locationId || head.version !== input.version || head.actorId === input.actorId) throw denied()
  const grant = await quoteAuthorityInTx(tx, input, input.actorId, "APPROVE", input.version)
  const pricing = await recheckTradePricingInTx(tx, input)
  return { ...pricing, authorityRevision: grant.revision,
    validUntil: grant.expiresAt < pricing.validUntil ? grant.expiresAt : pricing.validUntil }
}

// Only the independent reviewer receives internal costs, floors and margins.
export async function reviewTradeQuotePricingInTx(tx: Prisma.TransactionClient, input: DeliveryActor & QuoteKey & { version: number }) {
  const { pricingHash, pricingSnapshot, validUntil } = await reviewPricingInTx(tx, input)
  const { reason, currency, subtotal, tax, total, lines } = pricingSnapshot
  return { pricingHash, reason, currency, subtotal, tax, total, lines, validUntil }
}

export async function approveTradeQuoteInTx(tx: Prisma.TransactionClient, input: Approval) {
  const { organizationId, quoteId, version, actorId, pricingHash, commandId, expiresAt } = input
  if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) ||
      typeof commandId !== "string" || !/^[\w.-]{1,128}$/.test(commandId)) throw invalid()
  const checked = await reviewPricingInTx(tx, input)
  if (checked.pricingHash !== pricingHash || expiresAt > checked.validUntil)
    throw new ConflictError("The reviewed price or approval validity changed.")
  const [prior] = await tx.$queryRaw<{ commandId: string; approvedBy: string; pricingHash: string; authorityRevision: number; expiresAt: Date; valid: boolean }[]>`
    SELECT "commandId","approvedBy","pricingHash","authorityRevision","expiresAt",("revokedAt" IS NULL AND "expiresAt">clock_timestamp()) AS valid
    FROM trade_quote_approvals WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId} AND version=${version} FOR SHARE`
  if (prior) {
    if (!prior.valid || prior.commandId !== commandId || prior.approvedBy !== actorId || prior.authorityRevision !== checked.authorityRevision ||
        prior.pricingHash !== pricingHash || prior.expiresAt.getTime() !== expiresAt.getTime())
      throw new ConflictError("A decision already exists for this revision.")
    return { quoteId, version, pricingHash, replayed: true }
  }
  const inserted = await tx.$executeRaw`
    INSERT INTO trade_quote_approvals ("organizationId","quoteId",version,"approvedBy","pricingHash","commandId","expiresAt","authorityRevision")
    SELECT ${organizationId},${quoteId},${version},${actorId},${pricingHash},${commandId},${expiresAt},${checked.authorityRevision}
    WHERE clock_timestamp()<${expiresAt} ON CONFLICT DO NOTHING`
  if (inserted !== 1) throw new ConflictError("Approval expired or the command is already in use.")
  return { quoteId, version, pricingHash, replayed: false }
}

// A response only applies to the current head. Historical receipts remain immutable.
export async function readTradeQuoteStatusInTx(tx: Prisma.TransactionClient, input: DeliveryActor & QuoteKey) {
  if (!await isTransformationEnabledInTx(tx, { ...input, capability: "trade_quotes" })) throw denied()
  await authorizeDeliveryInTx(tx, input, "sales.orders.read", input.locationId, "read")
  const [current] = await tx.$queryRaw<{ version: number; currency: string; total: Prisma.Decimal; decision: string | null }[]>`
    SELECT v.version,v.currency,v.total,r.decision FROM trade_quote_versions v
    LEFT JOIN trade_quote_responses r USING ("organizationId","quoteId",version)
    WHERE v."organizationId"=${input.organizationId} AND v."quoteId"=${input.quoteId} AND v."locationId"=${input.locationId}
    ORDER BY v.version DESC LIMIT 1`
  if (!current) throw denied()
  return current
}
