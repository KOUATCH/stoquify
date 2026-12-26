import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { hashBusinessPayload } from "@/services/events/business-event.service"

type Scope = {
  organizationId: string
  currency: string
  locationId?: string
  start?: Date
  end: Date
  recordedThrough: Date
}
type Source = {
  kind: string
  id: string
  allocation: string
  movement: string
  effective: Date
  recorded: Date
  retained: Prisma.Decimal
  quarantined: Prisma.Decimal
}

/** Add company-owned goods outside the saleable stock movement ledger at the declared cutoff. */
export async function readTransferCustodyValuation(client: Prisma.TransactionClient, scope: Scope) {
  const zero = new Prisma.Decimal(0)
  let opening = zero, movement = zero, quarantine = zero, count = 0
  const digest = createHash("sha256")
  const [schema] = await client.$queryRaw<{ installed: boolean }[]>`
    SELECT to_regclass('stock_transfer_allocations') IS NOT NULL AS installed`
  if (!schema.installed) return { opening, movement, quarantine, count, fingerprint: null }

  let cursor: Pick<Source, "kind" | "id"> | undefined
  const batchSize = 250
  for (;;) {
    const rows: Source[] = await client.$queryRaw(Prisma.sql`
      WITH allocations AS NOT MATERIALIZED (
        SELECT a.id,a."dispatchMovementId",a."dispatchedValue",a."transferId",a."itemId",a."organizationId",
               t."fromLocationId",t."toLocationId"
        FROM stock_transfer_allocations a
        JOIN stock_transfers t ON (t."organizationId",t.id)=(a."organizationId",a."transferId")
        WHERE a."organizationId"=${scope.organizationId} AND a.currency=${scope.currency}
          ${scope.locationId ? Prisma.sql`AND t."toLocationId"=${scope.locationId}` : Prisma.empty}
      ), custody AS (
        SELECT 'dispatch' AS kind,a.id,a.id AS allocation,m.id AS movement,
               m."effectiveAt" AS effective,m."recordedAt" AS recorded,
               a."dispatchedValue" AS retained,0::numeric AS quarantined
        FROM allocations a
        JOIN inventory_transactions m ON (m."organizationId",m."itemId",m.id)=(a."organizationId",a."itemId",a."dispatchMovementId")
          AND m.type='TRANSFER_OUT' AND m."referenceType"='STOCK_TRANSFER'
          AND m."referenceId"=a."transferId" AND m."locationId"=a."fromLocationId"
        UNION ALL
        SELECT 'receipt',r.id,a.id,m.id,m."effectiveAt",m."recordedAt",-r.value,0::numeric
        FROM allocations a
        JOIN stock_transfer_allocation_receipts r ON (r."organizationId",r."itemId",r."allocationId")=(a."organizationId",a."itemId",a.id)
        JOIN inventory_transactions m ON (m."organizationId",m."itemId",m.id)=(r."organizationId",r."itemId",r."movementId")
          AND m.type='TRANSFER_IN' AND m."referenceType"='STOCK_TRANSFER'
          AND m."referenceId"=a."transferId" AND m."locationId"=a."toLocationId"
        UNION ALL
        SELECT 'decision',b.id,a.id,b."payloadHash",b."occurredAt",b."recordedAt",
               CASE WHEN b.payload->>'operation'='WRITE_OFF' THEN -(b.payload->>'carryingValue')::numeric ELSE 0 END,
               CASE b."eventType"
                 WHEN 'stock.transfer.damage.quarantined' THEN (b.payload->>'carryingValue')::numeric
                 WHEN 'stock.transfer.damage.released' THEN -(b.payload->>'carryingValue')::numeric
                 WHEN 'stock.transfer.damage.written_off' THEN -(b.payload->>'carryingValue')::numeric
                 ELSE 0 END
        FROM business_events b
        JOIN allocations a ON b."organizationId"=a."organizationId" AND b.payload->>'allocationId'=a.id
          AND b.payload->>'transferId'=a."transferId" AND b."locationId"=a."toLocationId"
        WHERE b."organizationId"=${scope.organizationId} AND b."eventSource"='INTERNAL' AND b.status='APPLIED'
          AND b."eventType" IN ('stock.transfer.damage.quarantined','stock.transfer.damage.discard_requested',
            'stock.transfer.damage.released','stock.transfer.damage.written_off','stock.transfer.shortage.written_off')
          AND b."idempotencyKey"=(CASE WHEN b."eventType"='stock.transfer.shortage.written_off'
            THEN 'transfer-shortage:' ELSE 'transfer-damage:' END)||(b.payload->>'stepId')
      )
      SELECT kind,id,allocation,movement,effective,recorded,retained,quarantined FROM custody
      WHERE effective <= ${scope.end.toISOString()}::timestamp AND recorded <= ${scope.recordedThrough.toISOString()}::timestamp
        ${cursor ? Prisma.sql`AND (kind,id)>(${cursor.kind},${cursor.id})` : Prisma.empty}
      ORDER BY kind,id LIMIT ${batchSize}
    `)
    for (const row of rows) {
      if (scope.start && row.effective < scope.start) opening = opening.plus(row.retained)
      else movement = movement.plus(row.retained)
      quarantine = quarantine.plus(row.quarantined)
      digest.update(hashBusinessPayload({
        kind: row.kind, id: row.id, allocation: row.allocation, movement: row.movement,
        effective: row.effective.toISOString(), recorded: row.recorded.toISOString(),
        retained: row.retained.toFixed(2), quarantined: row.quarantined.toFixed(2),
      })).update("\n")
    }
    count += rows.length
    if (rows.length < batchSize) break
    cursor = rows[rows.length - 1]
  }
  return { opening, movement, quarantine, count, fingerprint: count ? digest.digest("hex") : null }
}
