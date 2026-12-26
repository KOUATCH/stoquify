import "server-only"
import { Prisma } from "@prisma/client"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { transferSiteWhere } from "@/services/inventory/transfer-site-authority"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import { trackedTradeReservationsEnabled } from "./delivery-release-control"
import type { QuoteKey } from "./trade-quote.service"

type Client = Prisma.TransactionClient
type Policy = {
  standardPrice: string
  costPrice: string
  floorPrice: string
  minimumMarginPercent: string
  taxInclusive: boolean
  taxRate: string
}
type Basis = Policy & {
  itemId: string; itemUpdated: string; unitId: string | null; unitSymbol: string | null; unitUpdated: string | null
  taxRateId: string | null; taxType: string | null; taxUpdated: string | null
  revision: number; expiresAt: Date
}
type Terms = QuoteKey & {
  version: number; actorId: string; customerId: string; currency: string; reason: string
  lines: { itemId: string; unitPrice: string; quantity: string }[]
}

const deny = () => new ForbiddenError("Quotation pricing unavailable.")
const stale = () => new ConflictError("Review the current price, tax and authorization before continuing.")
const invalid = () => new BusinessRuleError("The proposed price does not satisfy the current pricing policy.")
const decimal = (n: string) => new Prisma.Decimal(n)
const money = (n: Prisma.Decimal) => n.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)

// Unit price and floor use the same tax basis. Margin is measured on net revenue.
// Compare the exact margin before rounding anything for the reviewer.
export function priceTradeLine(policy: Policy, quantity: string, proposedPrice: string) {
  const price = decimal(proposedPrice)
  const count = decimal(quantity)
  const rate = decimal(policy.taxRate)
  const cost = decimal(policy.costPrice)
  const margin = decimal(policy.minimumMarginPercent)
  const floor = decimal(policy.floorPrice)
  const standard = decimal(policy.standardPrice)
  if (![price, count, rate, cost, margin, floor, standard].every(n => n.isFinite()) ||
      !count.gt(0) || count.dp() > 3 || !standard.gt(0) || !cost.gt(0) || !floor.gt(0) ||
      price.lt(floor) || price.dp() > 2 || price.gte("10000000000") || rate.lt(0) || rate.gt(100) ||
      margin.lt(0) || margin.gt(100) || typeof policy.taxInclusive !== "boolean") throw invalid()
  const amount = money(price.mul(count))
  const tax = money(amount.mul(rate).div(policy.taxInclusive ? rate.plus(100) : 100))
  const net = policy.taxInclusive ? amount.minus(tax) : amount
  const total = net.plus(tax)
  const profit = net.minus(cost.mul(count))
  // Rounding a short line upwards must not let a below-margin unit through.
  if (!net.gt(0) || total.gte("1000000000000") || profit.mul(100).lt(net.mul(margin)) ||
      price.mul(decimal("100").minus(margin)).lt(cost.mul(policy.taxInclusive ? rate.plus(100) : 100))) throw invalid()
  return { net: net.toFixed(2), tax: tax.toFixed(2), total: total.toFixed(2),
    marginPercent: profit.mul(100).div(net).toFixed(3) }
}

export async function quoteAuthorityInTx(tx: Client, key: QuoteKey, userId: string, operation: "PROPOSE" | "APPROVE", version: number) {
  const { organizationId, locationId } = key
  // An expired or revoked last grant must never uncover an older grant.
  const [grant] = await tx.$queryRaw<{ revision: number; expiresAt: Date; revokedAt: Date | null }[]>`
    SELECT revision,"expiresAt","revokedAt" FROM trade_quote_authorities
    WHERE "organizationId"=${organizationId} AND "locationId"=${locationId} AND "userId"=${userId} AND operation=${operation}
    ORDER BY revision DESC LIMIT 1 FOR SHARE`
  if (!grant || grant.revokedAt) throw deny()
  // Approval and buyer use must also reauthorize the original staff identities.
  const [user] = await tx.$queryRaw<{
    isActive: boolean; isVerified: boolean; emailVerified: boolean; isLocked: boolean; lockedUntil: Date | null
  }[]>`SELECT "isActive","isVerified","emailVerified","isLocked","lockedUntil"
    FROM users WHERE "organizationId"=${organizationId} AND id=${userId} FOR SHARE`
  const roles = await tx.$queryRaw<{ code: string; permissions: string[] }[]>`
    SELECT r.code,r.permissions FROM roles r JOIN "_UserRoles" ur ON ur."A"=r.id
    WHERE r."organizationId"=${organizationId} AND ur."B"=${userId} ORDER BY r.id FOR SHARE OF r,ur`
  const permissions = expandPermissions(roles.flatMap(role => role.permissions ?? []))
  const permission = operation === "PROPOSE" && version === 1 ? "sales.orders.create" : "sales.orders.update"
  if (!user || !isUsableAccount(user, new Date()) || !hasRbacPermission(permissions, permission)) throw deny()
  const site = transferSiteWhere({ userId, isSuperUser: hasRbacPermission(permissions, "*"), roles })
  const [ok] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM locations WHERE "organizationId"=${organizationId} AND id=${locationId}
      AND "isActive" AND "deletedAt" IS NULL AND ${grant.expiresAt}>clock_timestamp()
      AND (${site?.managerId ?? null}::text IS NULL OR "managerId"=${site?.managerId ?? null}::text) FOR SHARE`
  if (!ok) throw deny()
  return grant
}

async function catalogInTx(tx: Client, key: QuoteKey, ids: string[], currency: string) {
  const { organizationId, locationId } = key
  // Match native bulk intake's lock order before reading prices and tax rates.
  const items = await tx.$queryRaw<{ unitId: string | null; taxRateId: string | null }[]>`
    SELECT "unitId","taxRateId" FROM items WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(ids)})
      AND "trackInventory" AND "isActive" AND NOT "isDiscontinued" AND "deletedAt" IS NULL
      AND (${trackedTradeReservationsEnabled()} OR NOT ("trackSerialNumbers" OR "trackBatches" OR "trackExpiry"))
    ORDER BY id FOR SHARE`
  if (items.length !== ids.length) throw stale()
  const units = [...new Set(items.flatMap(i => i.unitId ? [i.unitId] : []))]
  const taxes = [...new Set(items.flatMap(i => i.taxRateId ? [i.taxRateId] : []))]
  if (units.length) await tx.$queryRaw`SELECT id FROM units WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(units)}) ORDER BY id FOR SHARE`
  if (taxes.length) await tx.$queryRaw`SELECT id FROM tax_rates WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(taxes)}) ORDER BY id FOR SHARE`
  const rows = await tx.$queryRaw<Basis[]>`
    SELECT i.id AS "itemId",i."updatedAt"::text AS "itemUpdated",i."sellingPrice"::text AS "standardPrice",
      i."costPrice"::text AS "costPrice",i."unitId",u.symbol AS "unitSymbol",u."updatedAt"::text AS "unitUpdated",
      i."taxRateId",t.type::text AS "taxType",t."updatedAt"::text AS "taxUpdated",COALESCE(t.rate,0)::text AS "taxRate",
      p.revision,p."floorPrice"::text,p."minimumMarginPercent"::text,p."taxInclusive",p."expiresAt"
    FROM items i
    LEFT JOIN units u ON u.id=i."unitId" AND u."organizationId"=i."organizationId" AND u."isActive"
    LEFT JOIN tax_rates t ON t.id=i."taxRateId" AND t."organizationId"=i."organizationId" AND t."isActive"
    CROSS JOIN LATERAL (
      SELECT * FROM trade_quote_price_policies WHERE "organizationId"=i."organizationId"
        AND "locationId"=${locationId} AND "itemId"=i.id ORDER BY revision DESC LIMIT 1 FOR SHARE
    ) p
    WHERE i."organizationId"=${organizationId} AND i.id IN (${Prisma.join(ids)})
      AND (i."unitId" IS NULL OR u.id IS NOT NULL) AND (i."taxRateId" IS NULL OR t.id IS NOT NULL)
      AND p."revokedAt" IS NULL AND p."expiresAt">clock_timestamp() AND p.currency=${currency} ORDER BY i.id`
  if (rows.length !== ids.length) throw stale()
  return new Map(rows.map(r => [r.itemId, r]))
}

export async function priceTermsInTx(tx: Client, terms: Terms) {
  const { organizationId, quoteId, locationId, actorId, version, customerId, reason, currency } = terms
  const grant = await quoteAuthorityInTx(tx, terms, actorId, "PROPOSE", version)
  const [customer] = await tx.$queryRaw<{ assignment: string; assignedAt: string; email: string | null; phone: string | null; country: string | null }[]>`
    SELECT a.id AS assignment,a."updatedAt"::text AS "assignedAt",c.email,c.phone,o."countryCode" AS country
    FROM customers c JOIN customer_locations a ON a."organizationId"=c."organizationId" AND a."customerId"=c.id
    JOIN organizations o ON o.id=c."organizationId" AND o.currency=${currency}
    WHERE c."organizationId"=${organizationId} AND c.id=${customerId} AND a."locationId"=${locationId}
      AND c."isActive" AND c."deletedAt" IS NULL FOR SHARE OF c,a`
  if (!customer) throw deny()
  const ids = terms.lines.map(line => line.itemId)
  if (!ids.length || ids.length > 200 || new Set(ids).size !== ids.length) throw invalid()
  const catalog = await catalogInTx(tx, terms, ids, currency)
  let subtotal = decimal("0"), tax = decimal("0")
  let limit = grant.expiresAt
  const lines = terms.lines.map(({ itemId, quantity, unitPrice }) => {
    const basis = catalog.get(itemId)
    if (!basis) throw stale()
    const values = priceTradeLine(basis, quantity, unitPrice)
    if (basis.expiresAt < limit) limit = basis.expiresAt
    subtotal = subtotal.plus(values.net)
    tax = tax.plus(values.tax)
    return { ...basis, expiresAt: basis.expiresAt.toISOString(), quantity, unitPrice, ...values }
  })
  const total = subtotal.plus(tax)
  if (total.gte("1000000000000") || (lines.some(l => !decimal(l.unitPrice).eq(l.standardPrice)) && !reason)) throw invalid()
  const pricingSnapshot = {
    organizationId, locationId, quoteId, version, actorId, customerId, currency, reason, country: customer.country,
    recipientBinding: hashBusinessPayload([customerId, customer.assignment, customer.assignedAt, customer.email, customer.phone]),
    authorityRevision: grant.revision, rounding: "LINE_HALF_UP_2", lines,
    subtotal: subtotal.toFixed(2), tax: tax.toFixed(2), total: total.toFixed(2),
  }
  const [valid] = await tx.$queryRaw<{ valid: boolean }[]>`SELECT clock_timestamp()<${limit} AS valid`
  if (!valid?.valid) throw stale()
  return { pricingSnapshot, pricingHash: hashBusinessPayload(pricingSnapshot), validUntil: limit }
}

export async function recheckTradePricingInTx(tx: Client, key: QuoteKey & { version: number }) {
  const [revision] = await tx.$queryRaw<{
    actorId: string; customerId: string; currency: string; pricingHash: string | null
    pricingSnapshot: Awaited<ReturnType<typeof priceTermsInTx>>["pricingSnapshot"] | null
    lines: Prisma.JsonValue; subtotal: Prisma.Decimal; tax: Prisma.Decimal; total: Prisma.Decimal
  }[]>`SELECT "actorId","customerId",currency,"pricingHash","pricingSnapshot",lines,subtotal,tax,total
    FROM trade_quote_versions WHERE "organizationId"=${key.organizationId} AND "locationId"=${key.locationId}
      AND "quoteId"=${key.quoteId} AND version=${key.version}`
  const stored = revision?.pricingSnapshot
  if (!stored || !revision.pricingHash || hashBusinessPayload(stored) !== revision.pricingHash) throw stale()
  const current = await priceTermsInTx(tx, { ...key, actorId: revision.actorId, customerId: revision.customerId,
    currency: revision.currency, reason: stored.reason, lines: stored.lines })
  const snapshot = current.pricingSnapshot
  if (current.pricingHash !== revision.pricingHash || !revision.total.eq(snapshot.total) ||
      !revision.subtotal.eq(snapshot.subtotal) || !revision.tax.eq(snapshot.tax) ||
      hashBusinessPayload(revision.lines) !== hashBusinessPayload(visibleQuoteLines(snapshot.lines))) throw stale()
  return current
}

export function visibleQuoteLines(lines: { itemId: string; quantity: string; unitPrice: string; net: string; tax: string }[]) {
  return lines.map(({ itemId, quantity, unitPrice, net, tax }) => ({ itemId, quantity, unitPrice, net, tax }))
}
