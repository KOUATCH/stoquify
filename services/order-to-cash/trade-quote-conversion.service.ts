import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { assertStockReservationFloor } from "@/services/inventory/stock-reservation-floor"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { lockCustomerCreditInTx } from "./delivery-credit.service"
import { tradeDeliveryReleasesPaused } from "./delivery-release-control"
import { recipientInTx } from "./trade-buyer-session.service"
import { quoteAuthorityInTx } from "./trade-quote-pricing.service"
import { lockTradeQuoteInTx } from "./trade-quote.service"
import type { QuoteTarget } from "./trade-quote-workbench.types"
import type { PublishedQuote } from "./trade-quote-publication.types"

type Tx = Prisma.TransactionClient
export type ConversionInput = DeliveryActor & QuoteTarget
type Line = Pick<PublishedQuote["lines"][number], "quantity" | "unitPrice" | "taxRate" | "taxInclusive" | "net" | "tax" | "total"> & { itemId: string }
type Level = {
  itemId: string
  quantityOnHand: Prisma.Decimal
  quantityReserved: Prisma.Decimal
  quantityAvailable: Prisma.Decimal
  claimed: Prisma.Decimal
}

const changed = () => new ConflictError("Review the accepted quotation and its current terms.")
const deny = () => new ForbiddenError("Quotation conversion unavailable.")

export function quoteConversionEnabled() {
  return process.env.STOQUIFY_TRANSFORMATION_ENABLED === "1" &&
    process.env.STOQUIFY_QUOTE_CONVERSION_ENABLED === "1" && !tradeDeliveryReleasesPaused()
}

// D02 rechecks price policy, tax, authority and line rounding. Keep the agreed display
// price even for inclusive lines. The order subtotal is the sum of the approved nets.
export function quoteDraftLine(line: Line) {
  const quantity = new Prisma.Decimal(line.quantity)
  const unitPrice = new Prisma.Decimal(line.unitPrice)
  const taxAmount = new Prisma.Decimal(line.tax)
  const lineTotal = new Prisma.Decimal(line.total)
  if (!lineTotal.minus(taxAmount).eq(line.net) ||
      !unitPrice.mul(quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).eq(line.taxInclusive ? lineTotal : line.net)) {
    throw changed()
  }
  return { itemId: line.itemId, quantity, unitPrice, discount: new Prisma.Decimal(0),
    taxRate: new Prisma.Decimal(line.taxRate), taxAmount, lineTotal }
}

export function requireAvailableQuoteStock(lines: Line[], levels: Level[]) {
  const index = new Map(levels.map(level => [level.itemId, level]))
  for (const line of lines) {
    const level = index.get(line.itemId)
    if (!level || !level.quantityReserved.eq(level.claimed) ||
        !level.quantityOnHand.eq(level.quantityReserved.plus(level.quantityAvailable)) ||
        level.quantityAvailable.lt(line.quantity)) {
      throw new BusinessRuleError("Review available stock at this branch.")
    }
    assertStockReservationFloor(level)
  }
}

export async function prepareQuoteConversionInTx(tx: Tx, input: ConversionInput) {
  const { organizationId, locationId, quoteId, version, actorId } = input
  if (!await isTransformationEnabledInTx(tx, { ...input, capability: "trade_quotes" })) throw deny()
  await authorizeDeliveryInTx(tx, input, "sales.orders.read", locationId, "read")
  await authorizeDeliveryInTx(tx, input, "sales.orders.create", locationId)
  const head = await lockTradeQuoteInTx(tx, input)
  if (!head || head.locationId !== locationId || head.version !== version) throw changed()
  const own = head.actorId === actorId
  await quoteAuthorityInTx(tx, input, actorId, own ? "PROPOSE" : "APPROVE", version)
  const [source] = await tx.$queryRaw<{
    approvedBy: string; orderId: string | null; orderNumber: string | null
  }[]>`SELECT a."approvedBy",c."salesOrderId" AS "orderId",o."orderNumber"
    FROM trade_quote_approvals a LEFT JOIN trade_quote_conversions c USING ("organizationId","quoteId",version)
    LEFT JOIN sales_orders o ON o.id=c."salesOrderId" AND o."organizationId"=c."organizationId"
      AND o."locationId"=${locationId} AND o."customerId"=${head.customerId} AND o.channel='DELIVERY' AND o."deletedAt" IS NULL
    WHERE a."organizationId"=${organizationId} AND a."quoteId"=${quoteId} AND a.version=${version} FOR SHARE OF a`
  if (!source || (!own && source.approvedBy !== actorId)) throw deny()
  // Authorized staff can recover the original result after a pause or a lost reply.
  if (source.orderId) {
    if (!source.orderNumber) throw changed()
    return { replayed: true as const, orderId: source.orderId, orderNumber: source.orderNumber }
  }
  if (!quoteConversionEnabled() ||
      !await isTransformationEnabledInTx(tx, { ...input, capability: "stock_claims" })) throw deny()

  return revalidateAcceptedQuoteInTx(tx, input, head)
}

export async function revalidateAcceptedQuoteInTx(
  tx: Tx, input: QuoteTarget & { organizationId: string }, head: { customerId: string; actorId: string },
) {
  const { organizationId, locationId, quoteId, version } = input
  // Lock before recipientInTx takes its shared customer lock, avoiding lock upgrades
  // when two quotations for one account are converted simultaneously.
  await lockCustomerCreditInTx(tx, organizationId, head.customerId)
  const recipient = await recipientInTx(tx, input)
  if (!recipient) throw changed()
  const { pricingHash, pricingSnapshot: terms, recipientHash, expiresAt } = recipient
  // The short browser session closes after a response. Check its validity at the
  // recorded acceptance time and recheck the commercial approval at conversion.
  const [accepted] = await tx.$queryRaw<{
    inviteHash: string; receiptId: string; documentHash: string; document: PublishedQuote
  }[]>`SELECT r."inviteHash",r."receiptId",d."documentHash",d.document
    FROM trade_quote_responses r JOIN trade_buyer_grants g USING ("organizationId","quoteId",version,"inviteHash")
    JOIN trade_quote_publications d USING ("organizationId","quoteId",version)
    JOIN trade_recipient_proofs p ON p."proofHash"=g."verifiedProofHash" AND p."inviteHash"=g."inviteHash"
    WHERE r."organizationId"=${organizationId} AND r."quoteId"=${quoteId} AND r.version=${version} AND r.decision='ACCEPT'
      AND d."documentHash"=g."publicationHash" AND d."pricingHash"=${pricingHash} AND d."issuedById"=${head.actorId}
      AND g."recipientHash"=${recipientHash} AND p."recipientHash"=g."recipientHash"
      AND p."verifierId"=${recipient.approvedBy} AND p."verifierRevision"=${recipient.authorityRevision}
      AND p."revokedAt" IS NULL AND p."verifiedAt"<=r."createdAt" AND g."sessionExpiresAt">r."createdAt"
      AND (g."revokedAt" IS NULL OR g."revokedAt">=r."createdAt")
      AND r."createdAt"<${expiresAt} FOR SHARE OF g,p`
  if (!accepted || hashBusinessPayload(accepted.document) !== accepted.documentHash) throw changed()
  const doc = accepted.document
  if (doc.quoteId !== quoteId || doc.version !== version || doc.currency !== terms.currency ||
      doc.expiresAt !== expiresAt.toISOString() || doc.subtotal !== terms.subtotal || doc.tax !== terms.tax ||
      doc.total !== terms.total || doc.lines.length !== terms.lines.length ||
      terms.lines.some((line, i) => (["unitPrice", "quantity", "tax", "taxRate", "taxInclusive", "net", "total", "unitSymbol"] as const)
        .some(field => doc.lines[i][field] !== line[field]))) throw changed()

  const ids = terms.lines.map(line => line.itemId)
  // Lock in the same order as X09, then check the current claim owners in a fresh
  // statement. Available units already exclude reservations and device grants.
  const levels = await tx.$queryRaw<Omit<Level, "claimed">[]>`
    SELECT "itemId","quantityOnHand","quantityReserved","quantityAvailable" FROM inventory_levels
    WHERE "locationId"=${locationId} AND "itemId" IN (${Prisma.join(ids)}) ORDER BY "itemId" FOR UPDATE`
  const claims = await tx.$queryRaw<{ itemId: string; remaining: Prisma.Decimal }[]>`
    SELECT "itemId",sum(remaining) AS remaining FROM inventory_stock_claims
    WHERE "organizationId"=${organizationId} AND "locationId"=${locationId} AND "itemId" IN (${Prisma.join(ids)})
    GROUP BY "itemId"`
  const reserved = new Map(claims.map(row => [row.itemId, row.remaining]))
  requireAvailableQuoteStock(terms.lines, levels.map(level => ({
    ...level, claimed: reserved.get(level.itemId) ?? new Prisma.Decimal(0),
  })))
  const evidence = { quoteId, version, pricingHash, documentHash: accepted.documentHash, receiptId: accepted.receiptId }
  return { replayed: false as const, terms, evidence, inviteHash: accepted.inviteHash, expiresAt, approvedBy: recipient.approvedBy }
}

export type ReadyConversion = Extract<Awaited<ReturnType<typeof prepareQuoteConversionInTx>>, { replayed: false }>

export async function retainConversionInTx(
  tx: Tx, input: ConversionInput, approved: ReadyConversion, order: { id: string; priceTaxSnapshotHash: string | null },
) {
  const { organizationId, quoteId, version, actorId } = input
  const { inviteHash, terms, evidence, expiresAt } = approved
  const recorded = await tx.$executeRaw`INSERT INTO trade_quote_conversions
    ("organizationId","quoteId",version,"inviteHash","customerId","salesOrderId","convertedById",
      "pricingHash","documentHash","priceTaxSnapshotHash")
    SELECT ${organizationId},${quoteId},${version},${inviteHash},${terms.customerId},${order.id},${actorId},
      ${evidence.pricingHash},${evidence.documentHash},${order.priceTaxSnapshotHash}
    WHERE clock_timestamp()<${expiresAt} ON CONFLICT DO NOTHING`
  if (recorded !== 1) throw changed()
}
