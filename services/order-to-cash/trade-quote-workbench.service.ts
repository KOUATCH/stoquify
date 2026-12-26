import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { authorizeDeliveryInTx, readDeliveryActorInTx, type DeliveryActor } from "./delivery-authority"
import { trackedTradeReservationsEnabled } from "./delivery-release-control"
import { quoteResponseOrigin } from "./trade-quote-policy"
import { quoteConversionEnabled } from "./trade-quote-conversion.service"
import { readQuoteOperationsInTx } from "./trade-quote-operations.service"
import { quoteAuthorityInTx } from "./trade-quote-pricing.service"
import {
  approveTradeQuoteInTx, lockTradeQuoteInTx, previewTradeQuotePricingInTx,
  reviewTradeQuotePricingInTx, saveTradeQuoteDraftInTx,
} from "./trade-quote.service"
import type {
  QuoteDraft, QuoteLossReason, QuoteReview, QuoteRevision, QuoteStage, QuoteTarget, QuoteWorkbench, WorkbenchQuote,
} from "./trade-quote-workbench.types"

type Client = Prisma.TransactionClient
type Actor = DeliveryActor & { locationId?: string }
type Target = DeliveryActor & QuoteTarget
type Site = { id: string; name: string; propose: boolean; approve: boolean; currency: string; timezone: string }
type Status = {
  priced: boolean; revoked: boolean; expiresAt: Date | null
  decision: string | null; lossReason: QuoteLossReason | null
}
type Row = Status & Omit<QuoteRevision, "createdAt"> & {
  quoteId: string; createdAt: Date; authorName: string; actorId: string
  customerId: string; customerName: string; currency: string
}
const deny = () => new ForbiddenError("Quotation unavailable.")
const changed = () => new ConflictError("Refresh the current quotation.")

export function quoteState(row: Status, now: Date): { stage: QuoteStage; expiringSoon: boolean } {
  const remaining = (row.expiresAt?.getTime() ?? 0) - now.getTime()
  const stage = row.lossReason ? "LOST" : row.decision === "ACCEPT" ? "ACCEPTED" :
    row.decision === "REQUEST_CHANGE" ? "CHANGES_REQUESTED" :
    row.decision === "DECLINE" ? "DECLINED" : !row.priced ? "REPRICE" : row.revoked ? "REVOKED" :
    !row.expiresAt ? "PENDING" : remaining <= 0 ? "EXPIRED" : "APPROVED"
  return { stage, expiringSoon: stage === "APPROVED" && remaining <= 48 * 60 * 60 * 1000 }
}

// The site picker intersects native assignments, latest quote grants and OPEN policy.
// A newly revoked grant never uncovers its predecessor, even for wildcard staff.
async function access(tx: Client, actor: Actor) {
  if (process.env.STOQUIFY_TRANSFORMATION_ENABLED !== "1") throw deny()
  const { organizationId, actorId } = actor
  const { permissions, siteScope } = await readDeliveryActorInTx(tx, actor)
  if (!hasRbacPermission(permissions, "sales.orders.read")) throw deny()
  const create = hasRbacPermission(permissions, "sales.orders.create")
  const update = hasRbacPermission(permissions, "sales.orders.update")
  const sites = await tx.$queryRaw<Site[]>`
    SELECT l.id,l.name,o.currency,o.timezone,g.propose,g.approve
    FROM locations l JOIN organizations o ON o.id=l."organizationId"
    JOIN LATERAL (
      SELECT mode FROM transformation_policies WHERE "organizationId"=o.id AND "locationId"=l.id
        AND capability='trade_quotes' AND "moduleSlug"='sales' ORDER BY revision DESC LIMIT 1
    ) p ON p.mode='OPEN'
    JOIN LATERAL (
      SELECT bool_or(operation='PROPOSE') AS propose,bool_or(operation='APPROVE') AS approve FROM (
        SELECT DISTINCT ON (operation) operation,"expiresAt","revokedAt" FROM trade_quote_authorities
        WHERE "organizationId"=o.id AND "locationId"=l.id AND "userId"=${actorId}
        ORDER BY operation,revision DESC
      ) current_grants WHERE "revokedAt" IS NULL AND "expiresAt">clock_timestamp()
    ) g ON ((g.propose AND ${create || update}) OR (g.approve AND ${update}))
    WHERE o.id=${organizationId} AND l."isActive" AND l."deletedAt" IS NULL
      AND (${siteScope?.managerId ?? null}::text IS NULL OR l."managerId"=${siteScope?.managerId ?? null}::text)
      AND to_regclass('trade_quote_losses') IS NOT NULL
    ORDER BY l.name,l.id`
  const site = actor.locationId === undefined ? sites[0] : sites.find(s => s.id === actor.locationId)
  if (!site || !await isTransformationEnabledInTx(tx, { organizationId, locationId: site.id, capability: "trade_quotes" })) throw deny()
  await authorizeDeliveryInTx(tx, actor, "sales.orders.read", site.id, "read")
  return { locations: sites.map(({ id, name }) => ({ id, name })), site,
    canCreate: site.propose && create, canCreateOrder: create, canUpdate: site.propose && update, approver: site.approve && update }
}

export function withQuoteTransaction<T>(fn: (tx: Client) => Promise<T>) {
  return db.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function canAccessTradeQuotes(actor: DeliveryActor) {
  if (process.env.STOQUIFY_TRANSFORMATION_ENABLED !== "1") return false
  try {
    await withQuoteTransaction(tx => access(tx, actor))
    return true
  } catch {
    return false
  }
}

// Never return an entire historical JSON object, even for an older unpriced revision.
function visibleRevision(row: Row): QuoteRevision {
  const lines = row.lines.flatMap(line => {
    if (!line || ![line.itemId, line.unitPrice, line.quantity, line.tax, line.net].every(v => typeof v === "string")) return []
    const { itemId, unitPrice, quantity, tax, net } = line
    return [{ itemId, unitPrice, quantity, tax, net }]
  })
  return { version: row.version, createdAt: row.createdAt.toISOString(), reason: row.reason,
    subtotal: row.subtotal, tax: row.tax, total: row.total, lines }
}

export async function getTradeQuoteWorkbenchInTx(tx: Client, actor: Actor): Promise<QuoteWorkbench> {
  const { locations, site, canCreate, canCreateOrder, canUpdate, approver } = await access(tx, actor)
  const { organizationId, actorId } = actor
  const { id: locationId, currency, timezone } = site
  const key = { organizationId, locationId, quoteId: "" }
  // Lock and revalidate each current authority used to construct this view.
  if (canCreate || canUpdate) await quoteAuthorityInTx(tx, key, actorId, "PROPOSE", canCreate ? 1 : 2)
  if (approver) await quoteAuthorityInTx(tx, key, actorId, "APPROVE", 1)
  const customers = canCreate || canUpdate ? await tx.$queryRaw<QuoteWorkbench["customers"]>`
    SELECT c.id,c.name FROM customers c
    JOIN customer_locations a ON a."organizationId"=c."organizationId" AND a."customerId"=c.id
    WHERE c."organizationId"=${organizationId} AND a."locationId"=${locationId}
      AND c."isActive" AND c."deletedAt" IS NULL ORDER BY c.name,c.id` : []
  const items = await tx.$queryRaw<QuoteWorkbench["items"]>`
    SELECT i.id,i.sku,i."nameEn",i."nameFr",i."sellingPrice"::text AS "unitPrice" FROM items i
    JOIN LATERAL (
      SELECT currency,"revokedAt","expiresAt" FROM trade_quote_price_policies
      WHERE "organizationId"=i."organizationId" AND "locationId"=${locationId} AND "itemId"=i.id
      ORDER BY revision DESC LIMIT 1
    ) p ON p.currency=${currency} AND p."revokedAt" IS NULL AND p."expiresAt">clock_timestamp()
    WHERE i."organizationId"=${organizationId} AND i."isActive" AND i."deletedAt" IS NULL AND NOT i."isDiscontinued"
      AND i."trackInventory" AND i."sellingPrice">0 AND i."costPrice">0
      AND (${trackedTradeReservationsEnabled()} OR NOT (i."trackSerialNumbers" OR i."trackBatches" OR i."trackExpiry"))
    ORDER BY i.sku,i.id`
  const rows = await tx.$queryRaw<Row[]>`
    WITH heads AS (
      SELECT DISTINCT ON ("quoteId") "organizationId","locationId","quoteId","actorId","customerId","createdAt"
      FROM trade_quote_versions WHERE "organizationId"=${organizationId} AND "locationId"=${locationId}
      ORDER BY "quoteId",version DESC
    )
    SELECT v."quoteId",v.version,v."createdAt",v."customerId",c.name AS "customerName",
      v."actorId",COALESCE(u.name,'') AS "authorName",v.currency,v.lines,
      v.subtotal::text,v.tax::text,v.total::text,COALESCE(v."pricingSnapshot"->>'reason','') AS reason,
      (v."pricingHash" IS NOT NULL) AS priced,a."expiresAt",(a."revokedAt" IS NOT NULL) AS revoked,
      r.decision,l.reason AS "lossReason"
    FROM heads h JOIN trade_quote_versions v USING ("organizationId","locationId","quoteId","customerId")
    JOIN customers c ON c."organizationId"=v."organizationId" AND c.id=v."customerId" AND c."isActive" AND c."deletedAt" IS NULL
    JOIN customer_locations ca ON ca."organizationId"=v."organizationId" AND ca."customerId"=c.id AND ca."locationId"=v."locationId"
    LEFT JOIN users u ON u."organizationId"=v."organizationId" AND u.id=v."actorId"
    LEFT JOIN trade_quote_approvals a ON a."organizationId"=v."organizationId" AND a."quoteId"=v."quoteId" AND a.version=v.version
    LEFT JOIN trade_quote_responses r ON r."organizationId"=v."organizationId" AND r."quoteId"=v."quoteId" AND r.version=v.version
    LEFT JOIN trade_quote_losses l ON l."organizationId"=v."organizationId" AND l."quoteId"=v."quoteId" AND l.version=v.version
    WHERE (${approver} OR h."actorId"=${actorId})
    ORDER BY h."createdAt" DESC,v."quoteId",v.version DESC`
  const byId = new Map<string, WorkbenchQuote>()
  const now = new Date()
  for (const row of rows) {
    const existing = byId.get(row.quoteId)
    if (existing) {
      existing.revisions.push(visibleRevision(row))
      continue
    }
    const own = row.actorId === actorId
    const state = quoteState(row, now)
    const editable = own && canUpdate && state.stage !== "LOST" && state.stage !== "ACCEPTED"
    byId.set(row.quoteId, { quoteId: row.quoteId, locationId, version: row.version, currency: row.currency,
      customerId: row.customerId, customerName: row.customerName, authorName: row.authorName, ...state,
      expiresAt: row.expiresAt?.toISOString() ?? null, lossReason: row.lossReason,
      canReview: approver && !own && state.stage === "PENDING", canRevise: editable, canLose: editable,
      revisions: [visibleRevision(row)] })
  }
  if (quoteResponseOrigin() && await isTransformationEnabledInTx(tx, { organizationId, locationId, capability: "buyer_session" })) {
    const [ready] = await tx.$queryRaw<{ enabled: boolean }[]>`SELECT to_regclass('trade_quote_publications') IS NOT NULL AS enabled`
    if (ready.enabled) {
      const issued = await tx.$queryRaw<{ quoteId: string; version: number; verify: boolean }[]>`
        SELECT p."quoteId",p.version,(a."approvedBy"=${actorId} AND EXISTS (
          SELECT 1 FROM trade_buyer_grants g WHERE g."organizationId"=p."organizationId"
            AND g."quoteId"=p."quoteId" AND g.version=p.version AND g."publicationHash"=p."documentHash"
            AND g."revokedAt" IS NULL AND g."sessionHash" IS NULL AND g."expiresAt">clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM trade_recipient_proofs pr WHERE pr."inviteHash"=g."inviteHash")
        )) AS verify FROM trade_quote_publications p JOIN trade_quote_approvals a USING ("organizationId","quoteId",version)
        JOIN trade_quote_versions v USING ("organizationId","quoteId",version)
        WHERE p."organizationId"=${organizationId} AND v."locationId"=${locationId}
          AND (p."issuedById"=${actorId} OR a."approvedBy"=${actorId})`
      const published = new Map(issued.map(row => [row.quoteId + ":" + row.version, row]))
      for (const q of byId.values()) {
        if (q.stage !== "APPROVED") continue
        const entry = published.get(q.quoteId + ":" + q.version)
        if (q.canRevise) q.publication = "ISSUER"
        else if (approver && entry?.verify) q.publication = "VERIFIER"
        if (q.publication) q.publicationIssued = !!entry
      }
    }
  }
  const accepted = [...byId.values()].filter(q => q.stage === "ACCEPTED")
  if (accepted.length) {
    const [schema] = await tx.$queryRaw<{ installed: boolean }[]>`SELECT to_regclass('trade_quote_conversions') IS NOT NULL AS installed`
    if (schema?.installed) {
      const canStart = canCreateOrder && quoteConversionEnabled() &&
        await isTransformationEnabledInTx(tx, { organizationId, locationId, capability: "buyer_session" }) &&
        await isTransformationEnabledInTx(tx, { organizationId, locationId, capability: "stock_claims" })
      const records = await tx.$queryRaw<{
        quoteId: string; version: number; eligible: boolean; orderId: string | null; orderNumber: string | null
      }[]>`SELECT v."quoteId",v.version,(
          (v."actorId"=${actorId} AND ${canCreate}) OR (a."approvedBy"=${actorId} AND ${approver})
        ) AND a."revokedAt" IS NULL AND a."expiresAt">clock_timestamp() AND g."publicationHash" IS NOT NULL AS eligible,
        c."salesOrderId" AS "orderId",o."orderNumber"
        FROM trade_quote_versions v JOIN trade_quote_approvals a USING ("organizationId","quoteId",version)
        JOIN trade_quote_responses r USING ("organizationId","quoteId",version)
        JOIN trade_buyer_grants g ON g."inviteHash"=r."inviteHash"
        LEFT JOIN trade_quote_conversions c ON c."organizationId"=v."organizationId" AND c."quoteId"=v."quoteId" AND c.version=v.version
        LEFT JOIN sales_orders o ON o."organizationId"=v."organizationId" AND o.id=c."salesOrderId"
          AND o."locationId"=v."locationId" AND o."customerId"=v."customerId" AND o.channel='DELIVERY' AND o."deletedAt" IS NULL
        WHERE v."organizationId"=${organizationId} AND v."locationId"=${locationId}
          AND v."quoteId" IN (${Prisma.join(accepted.map(q => q.quoteId))}) AND r.decision='ACCEPT'`
      for (const row of records) {
        const q = byId.get(row.quoteId)
        if (!q || row.version !== q.version) continue
        if (row.orderId) {
          q.stage = "CONVERTED"
          if (row.orderNumber) q.convertedOrder = { id: row.orderId, orderNumber: row.orderNumber }
        } else if (row.eligible && canStart) q.canConvert = true
      }
    }
  }
  const quotes = [...byId.values()]
  const operations = approver ? await readQuoteOperationsInTx(tx, { ...actor, locationId }, quotes) : undefined
  return { locationId, locations, currency, timezone, canCreate, customers, items, quotes, ...(operations && { operations }) }
}

async function current(tx: Client, input: DeliveryActor & { quoteId: string; locationId: string }) {
  if (!await isTransformationEnabledInTx(tx, { ...input, capability: "trade_quotes" })) throw deny()
  await authorizeDeliveryInTx(tx, input, "sales.orders.read", input.locationId, "read")
  const head = await lockTradeQuoteInTx(tx, input)
  if (head && head.locationId !== input.locationId) throw deny()
  return head
}

async function disposition(tx: Client, input: Target) {
  const [state] = await tx.$queryRaw<{
    decision: string | null; reason: QuoteLossReason | null; commandId: string | null; approved: boolean
  }[]>`
    SELECT r.decision,l.reason,l."commandId",(a.version IS NOT NULL) AS approved
    FROM trade_quote_versions v
    LEFT JOIN trade_quote_responses r USING ("organizationId","quoteId",version)
    LEFT JOIN trade_quote_losses l USING ("organizationId","quoteId",version)
    LEFT JOIN trade_quote_approvals a USING ("organizationId","quoteId",version)
    WHERE v."organizationId"=${input.organizationId} AND v."locationId"=${input.locationId}
      AND v."quoteId"=${input.quoteId} AND v.version=${input.version}`
  if (!state) throw changed()
  return state
}

async function requireSeller(tx: Client, input: DeliveryActor & QuoteDraft) {
  const head = await current(tx, input)
  if (!head) return
  if (head.actorId !== input.actorId) throw deny()
  const state = await disposition(tx, { ...input, version: head.version })
  if (state.reason || state.decision === "ACCEPT") throw changed()
}

export async function previewWorkbenchQuoteInTx(tx: Client, input: DeliveryActor & QuoteDraft) {
  await requireSeller(tx, input)
  return previewTradeQuotePricingInTx(tx, input)
}

export async function saveWorkbenchQuoteInTx(tx: Client, input: DeliveryActor & QuoteDraft & { pricingHash: string }) {
  await requireSeller(tx, input)
  const { quoteId, version, replayed } = await saveTradeQuoteDraftInTx(tx, input)
  return { quoteId, version, replayed }
}

async function requireReviewer(tx: Client, input: Target, replay: boolean) {
  const head = await current(tx, input)
  if (!head || head.actorId === input.actorId) throw deny()
  if (head.version !== input.version) throw changed()
  const state = await disposition(tx, input)
  if (state.reason || state.decision || (!replay && state.approved)) throw changed()
}

export async function reviewWorkbenchQuoteInTx(tx: Client, input: Target): Promise<QuoteReview> {
  await requireReviewer(tx, input, false)
  const { pricingHash, reason, currency, subtotal, tax, total, validUntil, lines } = await reviewTradeQuotePricingInTx(tx, input)
  return { pricingHash, reason, currency, subtotal, tax, total, validUntil: validUntil.toISOString(),
    lines: lines.map(({ itemId, quantity, unitPrice, tax, net, costPrice, marginPercent, standardPrice, floorPrice }) =>
      ({ itemId, quantity, unitPrice, tax, net, costPrice, marginPercent, standardPrice, floorPrice })) }
}

export async function approveWorkbenchQuoteInTx(
  tx: Client, input: Target & { pricingHash: string; commandId: string; expiresAt: Date },
) {
  await requireReviewer(tx, input, true)
  const { quoteId, version, replayed } = await approveTradeQuoteInTx(tx, input)
  return { quoteId, version, replayed }
}

export async function loseTradeQuoteInTx(
  tx: Client, input: Target & { commandId: string; reason: QuoteLossReason },
) {
  const { organizationId, locationId, actorId, quoteId, version, commandId, reason } = input
  const head = await current(tx, input)
  if (!head || head.actorId !== actorId) throw deny()
  if (head.version !== version) throw changed()
  await authorizeDeliveryInTx(tx, input, "sales.orders.update", locationId)
  await quoteAuthorityInTx(tx, input, actorId, "PROPOSE", 2)
  const state = await disposition(tx, input)
  if (state.decision === "ACCEPT") throw changed()
  if (state.reason) {
    if (state.commandId !== commandId || state.reason !== reason) throw changed()
    return { quoteId, version, replayed: true }
  }
  // Buyer response and revision use the same quote lock. A collision on the
  // unique command throws and rolls back both revocations with the insert.
  await tx.$executeRaw`UPDATE trade_quote_approvals SET "revokedAt"=clock_timestamp()
    WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId} AND version=${version} AND "revokedAt" IS NULL`
  await tx.$executeRaw`UPDATE trade_buyer_grants SET "revokedAt"=clock_timestamp()
    WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId} AND version=${version} AND "revokedAt" IS NULL`
  const inserted = await tx.$executeRaw`INSERT INTO trade_quote_losses
    ("organizationId","quoteId",version,"actorId","commandId",reason)
    VALUES (${organizationId},${quoteId},${version},${actorId},${commandId},${reason}) ON CONFLICT DO NOTHING`
  if (inserted !== 1) throw changed()
  return { quoteId, version, replayed: false }
}
