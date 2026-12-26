import "server-only"
import type { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { quoteAuthorityInTx } from "./trade-quote-pricing.service"
import { measureQuotes, type OfferFact } from "./trade-quote-operations"

type Client = Prisma.TransactionClient
type Visible = { quoteId: string; version: number }

// Read the retained facts instead of emitting a second copy of each buyer event.
// The only drill-down key leaving this service is an index in this same authorized response.
export async function readQuoteOperationsInTx(
  tx: Client, actor: DeliveryActor & { locationId: string }, visible: Visible[],
) {
  const mode = process.env.STOQUIFY_QUOTE_MEASUREMENT_MODE
  if (mode !== "REHEARSAL" && !(mode === "LIVE" && process.env.NODE_ENV === "production")) return
  const { organizationId, locationId, actorId } = actor
  const { permissions, siteScope } = await authorizeDeliveryInTx(tx, actor, "sales.orders.read", locationId, "read")
  if (!hasRbacPermission(permissions, "sales.analytics.read")) return
  const key = { organizationId, locationId }
  if (!await isTransformationEnabledInTx(tx, { ...key, capability: "trade_quotes" }) ||
      !await isTransformationEnabledInTx(tx, { ...key, capability: "buyer_session" })) return
  await quoteAuthorityInTx(tx, { ...key, quoteId: "" }, actorId, "APPROVE", 1)
  const [schema] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('trade_quote_conversions') IS NOT NULL AND
      to_regclass('trade_quote_publications') IS NOT NULL AS ready`
  if (!schema.ready) return

  // A branch is not a merchant. Only expose M01 for a tenant-wide operator when
  // this site covers the entire enrolled buyer cohort. Otherwise leave it unknown.
  const organizationWide = !siteScope?.managerId && hasRbacPermission(permissions, "*")
  const rows = await tx.$queryRaw<(OfferFact & Visible & { asOf: Date; enabledAt: Date | null })[]>`
    WITH enabled AS (
      SELECT "locationId",max(first_open) AS started FROM (
        SELECT "locationId",capability,min("createdAt") AS first_open FROM transformation_policies
        WHERE "organizationId"=${organizationId} AND capability IN ('trade_quotes','buyer_session') AND mode='OPEN'
        GROUP BY "locationId",capability
      ) paired GROUP BY "locationId" HAVING count(*)=2
    ), cohort AS (
      SELECT statement_timestamp() AS "asOf",CASE WHEN ${organizationWide} AND count(*)=1
        THEN min(started) FILTER (WHERE "locationId"=${locationId}) END AS "enabledAt" FROM enabled
    ), issued AS (
      SELECT DISTINCT ON (v."quoteId") v."organizationId",v."quoteId",v.version,v."customerId",v.total,v."pricingHash",
        d."issuedAt",d."documentHash",d."recipientHash",d."pricingHash" AS published,
        (count(*) OVER (PARTITION BY v."quoteId") - 1)::int AS superseded
      FROM trade_quote_versions v JOIN trade_quote_publications d USING ("organizationId","quoteId",version)
      WHERE v."organizationId"=${organizationId} AND v."locationId"=${locationId}
      ORDER BY v."quoteId",v.version DESC
    )
    SELECT cohort.*,i."quoteId",i.version,i."issuedAt",i.superseded,a."expiresAt",
      r.decision,r."createdAt" AS "respondedAt",coalesce(g.verified,false) AS verified,
      (a."revokedAt" IS NOT NULL OR EXISTS (SELECT FROM trade_quote_versions newer
        WHERE newer."organizationId"=i."organizationId" AND newer."quoteId"=i."quoteId" AND newer.version>i.version)) AS withdrawn,
      g.expired AS "linkExpired",c."salesOrderId" IS NOT NULL AS converted,
      o."confirmedAt" AT TIME ZONE 'UTC' AS "confirmedAt",coalesce(o.status='CANCELLED',false) AS cancelled,
      coalesce(e.state='HELD',false) AS held,
      (a."expiresAt" IS NULL OR i.published IS DISTINCT FROM i."pricingHash"
        OR a."pricingHash" IS DISTINCT FROM i."pricingHash" OR g.grants=0
        OR (r."createdAt" IS NOT NULL AND a."revokedAt"<r."createdAt")
        OR (c."salesOrderId" IS NOT NULL AND (o.id IS NULL OR c."inviteHash" IS DISTINCT FROM r."inviteHash"
          OR c."documentHash"<>i."documentHash" OR c."pricingHash"<>i.published
          OR o."priceTaxSnapshotHash" IS DISTINCT FROM c."priceTaxSnapshotHash" OR o.total<>i.total
          OR (o.status NOT IN ('DRAFT','CANCELLED') AND o."confirmedAt" IS NULL)
          OR (o."confirmedAt" IS NOT NULL AND (o."confirmedById" IS NULL OR o."confirmedAt" AT TIME ZONE 'UTC'>=a."expiresAt"
            OR NOT EXISTS (SELECT FROM delivery_reservations dr JOIN business_events ev ON ev.id=dr."commandEventId"
              AND ev."organizationId"=dr."organizationId" AND ev."sourceId"=dr."salesOrderId"
              WHERE dr."organizationId"=i."organizationId" AND dr."salesOrderId"=o.id
                AND ev."eventType"='delivery.order.confirmed' AND ev.status='APPLIED')))
          OR EXISTS (SELECT FROM delivery_billing_outcomes b WHERE b."organizationId"=i."organizationId"
              AND b."salesOrderId"=o.id AND b.status='POSTED' GROUP BY b."salesOrderId"
              HAVING sum(b."totalAmount")>o.total OR sum(b."taxAmount")>o."taxAmount")
        ))) AS broken
    FROM cohort LEFT JOIN issued i ON true
    LEFT JOIN trade_quote_approvals a USING ("organizationId","quoteId",version)
    LEFT JOIN trade_quote_responses r USING ("organizationId","quoteId",version)
    LEFT JOIN trade_quote_conversions c USING ("organizationId","quoteId",version)
    LEFT JOIN sales_orders o ON o.id=c."salesOrderId" AND o."organizationId"=i."organizationId"
      AND o."locationId"=${locationId} AND o."customerId"=i."customerId" AND o.channel='DELIVERY' AND o."deletedAt" IS NULL
    LEFT JOIN delivery_credit_exposures e ON e."salesOrderId"=o.id AND e."organizationId"=i."organizationId"
    LEFT JOIN LATERAL (
      SELECT count(*) AS grants,bool_and(bg."expiresAt"<=cohort."asOf") AS expired,
        bool_or(p."proofHash" IS NOT NULL AND p."verifierId"=a."approvedBy" AND p."verifierRevision"=a."authorityRevision"
          AND p."recipientHash"=i."recipientHash" AND (r.decision IS NULL OR (r."inviteHash"=bg."inviteHash"
            AND p."verifiedAt"<=r."createdAt" AND bg."sessionExpiresAt">r."createdAt"
            AND (bg."revokedAt" IS NULL OR bg."revokedAt">=r."createdAt")
            AND (p."revokedAt" IS NULL OR p."revokedAt">=r."createdAt")))) AS verified
      FROM trade_buyer_grants bg LEFT JOIN trade_recipient_proofs p
        ON p."proofHash"=bg."verifiedProofHash" AND p."inviteHash"=bg."inviteHash"
      WHERE bg."organizationId"=i."organizationId" AND bg."quoteId"=i."quoteId" AND bg.version=i.version
        AND bg."publicationHash"=i."documentHash" AND bg."recipientHash"=i."recipientHash"
    ) g ON true ORDER BY i."issuedAt",i."quoteId"`
  const facts = rows.filter(row => row.quoteId != null)
  const result = measureQuotes(facts, rows[0].asOf, rows[0].enabledAt, mode)
  const positions = new Map(visible.map((q, index) => [q.quoteId, { version: q.version, index }]))
  for (const issue of result.exceptions) {
    const fact = facts[issue.index!]
    const match = positions.get(fact.quoteId)
    issue.index = match?.version === fact.version ? match.index : null
  }
  return result
}
