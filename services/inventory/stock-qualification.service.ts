import "server-only"
import { Prisma } from "@prisma/client"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "@/services/order-to-cash/delivery-authority"
import { assertModuleNewWorkInTx } from "@/services/modules/module-admission.service"

type Client = Prisma.TransactionClient
type Quantity = Prisma.Decimal
type Level = {
  itemId: string; version: number; hand: Quantity; reserved: Quantity; available: Quantity
  counted: Quantity | null; stale: boolean; eligible: boolean
}
type Owner = { sourceId: string; itemId: string; quantity: Quantity; remaining: Quantity; valid: boolean }
type Claim = Omit<Owner, "valid"> & { sourceKind: string }
type Scope = DeliveryActor & { locationId: string; countSessionId: string }
type Adoption = { sourceId: string; quantity: string; remaining: string }

// Never infer ownership from an aggregate. A missing named claim can be attached
// only to a confirmed, reconciled reservation, without changing quantity or value.
export function reconcileStockLevel(level: Level, owners: Owner[], claims: Claim[]) {
  const issues = new Set<string>()
  const adopt: Adoption[] = []
  const orders = new Map<string, Claim>()
  let expected = new Prisma.Decimal(0)
  for (const claim of claims) {
    if (claim.itemId !== level.itemId || claim.remaining.lt(0) || claim.remaining.gt(claim.quantity))
      issues.add("CLAIM_MISMATCH")
    if (claim.sourceKind === "GRANT") {
      expected = expected.plus(claim.remaining)
      if (claim.remaining.gt(0)) issues.add("UNRESOLVED_GRANT")
    } else if (claim.sourceKind === "ORDER" && !orders.has(claim.sourceId)) orders.set(claim.sourceId, claim)
    else issues.add("UNMATCHED_CLAIM")
  }
  const seen = new Set<string>()
  for (const owner of owners) {
    if (!owner.valid || owner.itemId !== level.itemId || seen.has(owner.sourceId) ||
        owner.remaining.lt(0) || owner.remaining.gt(owner.quantity)) issues.add("INVALID_RESERVATION")
    seen.add(owner.sourceId)
    expected = expected.plus(owner.remaining)
    const current = orders.get(owner.sourceId)
    if (current) {
      if (!current.quantity.eq(owner.quantity) || !current.remaining.eq(owner.remaining)) issues.add("CLAIM_MISMATCH")
      orders.delete(owner.sourceId)
    } else if (owner.remaining.gt(0)) {
      adopt.push({ sourceId: owner.sourceId, quantity: owner.quantity.toFixed(3), remaining: owner.remaining.toFixed(3) })
    }
  }
  if ([...orders.values()].some(row => !row.remaining.isZero())) issues.add("UNMATCHED_CLAIM")
  if (!level.eligible) issues.add("INELIGIBLE_ITEM")
  if (!expected.eq(level.reserved)) issues.add("UNEXPLAINED_RESERVED")
  if (!level.hand.minus(level.reserved).eq(level.available)) issues.add("PROJECTION_DRIFT")
  if (level.hand.lt(expected) || level.reserved.lt(0) || level.available.lt(0)) issues.add("OVERCOMMITTED")
  if (level.stale) issues.add("STALE_COUNT")
  if (level.counted == null) issues.add("MISSING_PHYSICAL_COUNT")
  else if (level.counted.lt(level.hand) || level.counted.lt(expected)) issues.add("PHYSICAL_SHORTAGE")
  else if (!level.counted.eq(level.hand)) issues.add("PHYSICAL_MISMATCH")
  return {
    itemId: level.itemId, version: level.version, onHand: level.hand.toFixed(3), counted: level.counted?.toFixed(3) ?? null,
    reserved: level.reserved.toFixed(3), available: level.available.toFixed(3), expectedReserved: expected.toFixed(3),
    issues: [...issues].sort(), adopt: issues.size ? [] : adopt,
  }
}

function groupByItem<T extends { itemId: string }>(rows: T[]) {
  const grouped = new Map<string, T[]>()
  for (const row of rows) {
    if (!grouped.has(row.itemId)) grouped.set(row.itemId, [])
    grouped.get(row.itemId)!.push(row)
  }
  return grouped
}

const denied = () => new ForbiddenError("Stock qualification unavailable.")

// Read-only preview. The policy writer repeats this against the locked branch.
// Use an interactive READ COMMITTED transaction, as in the native stock kernel.
export async function reviewStockQualificationInTx(tx: Client, input: Scope) {
  if (process.env.STOQUIFY_TRANSFORMATION_ENABLED !== "1" || !input.countSessionId) throw denied()
  const { organizationId: org, locationId: site, countSessionId: count } = input
  await authorizeDeliveryInTx(tx, input, "inventory.levels.adjust", site)
  await assertModuleNewWorkInTx(tx, { organizationId: org, moduleSlug: "inventory", operation: "inventory.qualify" })
  const [location] = await tx.$queryRaw<{ allowNegativeStock: boolean }[]>`
    SELECT "allowNegativeStock" FROM locations WHERE id=${site} AND "organizationId"=${org}
      AND type IN ('STORE','WAREHOUSE','DISTRIBUTION_CENTER','MANUFACTURING') FOR SHARE`
  if (!location) throw denied()
  const [posted] = await tx.$queryRaw<{
    countSheetHash: string; payloadHash: string; payload: Prisma.JsonValue; submittedAt: Date; approvedById: string
  }[]>`
    SELECT s."countSheetHash",b."payloadHash",b.payload,s."submittedAt",s."approvedById"
    FROM stock_count_sessions s JOIN business_events b ON b.id=s."postedBusinessEventId"
      AND b."organizationId"=s."organizationId" AND b."locationId"=s."locationId"
    WHERE s.id=${count} AND s."organizationId"=${org} AND s."locationId"=${site}
      AND s.status='POSTED' AND s."submittedAt"<=s."postedAt" AND s."postedAt"<=clock_timestamp() AT TIME ZONE 'UTC'
      AND s."submittedById"<>s."approvedById" AND s."createdById"<>s."approvedById"
      AND s."postedById"=s."approvedById" AND b."actorId"=s."approvedById" AND b."sourceId"=s.id
      AND b."eventType"='inventory.physical_count.validated' AND b."sourceType"='STOCK_COUNT' AND b.status='APPLIED'
      AND b."documentHash"=s."countSheetHash" AND b.payload->>'countSessionId'=s.id
      AND b.payload->>'countSheetHash'=s."countSheetHash" AND b.payload->>'snapshotHash'=s."snapshotHash"
      AND NOT EXISTS (SELECT 1 FROM stock_count_sessions newer
        WHERE newer."organizationId"=${org} AND newer."locationId"=${site} AND newer.id<>s.id
          AND (newer.status IN ('FROZEN','SUBMITTED','APPROVED') OR
            (newer.status='POSTED' AND newer."postedAt">=s."postedAt")))
    FOR SHARE OF s,b`
  if (!posted || hashBusinessPayload(posted.payload) !== posted.payloadHash) throw denied()
  const issues: string[] = []
  if (location.allowNegativeStock) issues.push("NEGATIVE_STOCK_ENABLED")
  const [grant] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM tenant_module_grants WHERE "organizationId"=${org} AND "moduleSlug"='inventory'
      AND status='active' AND NOT "readOnly" AND NOT trial
      AND ("startsAt" IS NULL OR "startsAt"<=clock_timestamp() AT TIME ZONE 'UTC')
      AND ("endsAt" IS NULL OR "endsAt">clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`
  if (!grant) throw denied()
  const [policy] = await tx.$queryRaw<{ revision: number }[]>`
    SELECT revision FROM transformation_policies WHERE "organizationId"=${org} AND "locationId"=${site}
      AND capability='stock_claims' ORDER BY revision DESC LIMIT 1 FOR SHARE`

  // Lock items then levels in the same order as claim creation. A changed or
  // missing count line cannot be substituted with an on-screen quantity.
  await tx.$queryRaw`SELECT i.id FROM items i JOIN inventory_levels v ON v."itemId"=i.id
    WHERE v."locationId"=${site} AND i."organizationId"=${org} ORDER BY i.id FOR SHARE OF i`
  const levels = await tx.$queryRaw<Level[]>`
    SELECT v."itemId",v.version,v."quantityOnHand" AS hand,v."quantityReserved" AS reserved,
      v."quantityAvailable" AS available,c."countedQuantity" AS counted,
      COALESCE(v."lastTransactionAt">${posted.submittedAt}::timestamptz AT TIME ZONE 'UTC',false) AS stale,
      (i."trackInventory" AND i."isActive" AND NOT i."isDiscontinued" AND i."deletedAt" IS NULL) AS eligible
    FROM inventory_levels v JOIN items i ON v."itemId"=i.id AND i."organizationId"=${org}
    LEFT JOIN stock_count_lines c ON c."stockCountSessionId"=${count} AND c."itemId"=v."itemId" AND c."locationId"=v."locationId"
    WHERE v."locationId"=${site} ORDER BY v."itemId" FOR SHARE OF v`
  if (!levels.length) issues.push("EMPTY_BRANCH")
  const [scopeErrors] = await tx.$queryRaw<{ bad: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM inventory_levels v JOIN items i ON i.id=v."itemId"
        WHERE v."locationId"=${site} AND i."organizationId"<>${org}
      UNION ALL SELECT 1 FROM stock_count_lines c WHERE c."stockCountSessionId"=${count}
        AND (c."locationId"<>${site} OR NOT EXISTS (SELECT 1 FROM inventory_levels v WHERE v."locationId"=${site} AND v."itemId"=c."itemId"))
      UNION ALL SELECT 1 FROM sales_order_lines l JOIN sales_orders o ON o.id=l."salesOrderId"
        WHERE o."organizationId"=${org} AND o."locationId"=${site} AND l."reservedQuantity"<>0 AND NOT EXISTS (
          SELECT 1 FROM delivery_reservations r JOIN delivery_reservation_lines d ON d."reservationId"=r.id
          WHERE r."salesOrderId"=o.id AND r.status='ACTIVE' AND d."salesOrderLineId"=l.id)
      UNION ALL SELECT 1 FROM delivery_reservations r JOIN sales_orders o ON o.id=r."salesOrderId"
        WHERE r.status='ACTIVE' AND (r."locationId"=${site} OR o."locationId"=${site})
          AND (r."organizationId"<>${org} OR o."organizationId"<>${org} OR o."locationId"<>r."locationId"
               OR NOT EXISTS (SELECT 1 FROM delivery_reservation_lines d WHERE d."reservationId"=r.id))
    ) AS bad`
  if (scopeErrors.bad) issues.push("SOURCE_SCOPE_MISMATCH")
  const proof = posted.payload as { lines?: { itemId: string; countedQuantity: string }[] }
  const counts = new Map(proof.lines?.map(row => [row.itemId, row.countedQuantity]))
  if (counts.size !== levels.length || levels.some(row => counts.get(row.itemId) !== row.counted?.toFixed(3)))
    issues.push("COUNT_EVIDENCE_MISMATCH")

  const owners = await tx.$queryRaw<Owner[]>`
    SELECT l.id AS "sourceId",l."itemId",d.quantity,l."reservedQuantity" AS remaining,
      (d."locationId"=${site} AND d."organizationId"=${org} AND l."salesOrderId"=o.id
       AND d."itemId"=l."itemId" AND i."organizationId"=${org}
       AND o.status IN ('CONFIRMED','PROCESSING') AND o.channel='DELIVERY' AND o."deletedAt" IS NULL
       AND d.quantity=l.quantity AND d.quantity>0 AND d."consumedQuantity">=0
       AND d.quantity=d."consumedQuantity"+l."reservedQuantity"+COALESCE((
         SELECT SUM(c.quantity) FROM delivery_shipment_cancellations c
         JOIN delivery_shipment_commands sc ON sc.id=c."eventId" AND sc."salesOrderId"=o.id
         WHERE c."salesOrderLineId"=l.id AND c."replacementForLineId" IS NULL
           AND sc.operation='CANCEL' AND sc."organizationId"=${org}),0)
       AND EXISTS (SELECT 1 FROM business_events b WHERE b.id=r."commandEventId" AND b."organizationId"=${org}
         AND b."locationId"=${site} AND b."sourceId"=o.id AND b."sourceType"='DELIVERY_ORDER'
         AND b."actorId"=r."createdById" AND b."eventType"='delivery.order.confirmed' AND b.status='APPLIED'
         AND b.payload->>'commandType'='CONFIRM_DELIVERY_ORDER' AND b.payload->>'salesOrderId'=o.id
         AND b.payload->>'commandId'=b."idempotencyKey")
       AND (NOT (i."trackBatches" OR i."trackSerialNumbers" OR i."trackExpiry") OR
         l."reservedQuantity"=COALESCE((SELECT SUM(p.quantity) FROM delivery_tracked_picks p
           WHERE p."reservationLineId"=d.id AND p.state='RESERVED'),0))) AS valid
    FROM delivery_reservations r JOIN delivery_reservation_lines d ON d."reservationId"=r.id
    JOIN sales_orders o ON o.id=r."salesOrderId" JOIN sales_order_lines l ON l.id=d."salesOrderLineId"
    JOIN items i ON i.id=l."itemId"
    WHERE r."organizationId"=${org} AND o."organizationId"=${org} AND r."locationId"=${site}
      AND o."locationId"=${site} AND r.status='ACTIVE'
    ORDER BY l.id FOR SHARE OF o,l,r,d`
  const claims = await tx.$queryRaw<Claim[]>`
    SELECT "sourceKind","sourceId","itemId",quantity,remaining FROM inventory_stock_claims
      WHERE "organizationId"=${org} AND "locationId"=${site}
      ORDER BY "sourceKind","sourceId" FOR SHARE`
  const itemIds = new Set(levels.map(row => row.itemId))
  if (owners.some(row => !itemIds.has(row.itemId)) || claims.some(row => !itemIds.has(row.itemId)))
    issues.push("MISSING_LEVEL")
  const ownerMap = groupByItem(owners), claimMap = groupByItem(claims)
  const rows = levels.map(level =>
    reconcileStockLevel(level, ownerMap.get(level.itemId) ?? [], claimMap.get(level.itemId) ?? []))
  const adopted = rows.flatMap(row => row.adopt.map(entry => ({ ...entry, itemId: row.itemId })))
  if (policy && adopted.length) issues.push("MISSING_ENROLLED_CLAIM")
  const ready = !issues.length && rows.every(row => !row.issues.length)
  const revision = policy?.revision ?? 0
  const qualificationHash = hashBusinessPayload({
    org, site, count, revision, evidence: posted.payloadHash, issues, rows,
    sources: owners.map(row => [row.itemId, row.sourceId, row.quantity.toFixed(3), row.remaining.toFixed(3)]),
  })
  return { ready, revision, issues, rows, countSessionId: count, qualificationHash, proposals: ready ? adopted : [] }
}
