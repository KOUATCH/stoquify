import "server-only"
import { Prisma } from "@prisma/client"

/** Only an outstanding dispatch to this site can add to its projected stock. */
export function projectedTransferSql(org: string, item: string | Prisma.Sql, site: string, asOf: Date) {
  return Prisma.sql`
    WITH lines AS (
      SELECT l.id AS line_id, l."shippedQuantity" AS shipped, l."receivedQuantity" AS received,
        l."disposedQuantity" AS disposed, t.id AS transfer_id, t."fromLocationId" AS source_id,
        t."transferNumber" AS reference, t.status::text, t."transferDate" AS occurred_at, t."expectedDate" AS due_at,
        i."trackSerialNumbers" OR i."trackBatches" OR i."trackExpiry" AS tracked, org.currency
      FROM stock_transfers t JOIN stock_transfer_lines l ON l."transferId" = t.id
      JOIN items i ON i.id = l."itemId" AND i."organizationId" = t."organizationId"
      JOIN organizations org ON org.id = t."organizationId"
      JOIN locations source ON source.id = t."fromLocationId" AND source."organizationId" = org.id
      WHERE t."organizationId" = ${org} AND t."toLocationId" = ${site} AND l."itemId" = ${item}
        AND t."deletedAt" IS NULL AND t.status IN ('IN_TRANSIT','PARTIALLY_RECEIVED')
    ), allocations AS (
      SELECT l.*, a.id, a."dispatchedQuantity" - a."receivedQuantity" - a."disposedQuantity" AS remaining,
        a."dispatchedQuantity", a."receivedQuantity", a."disposedQuantity",
        CASE WHEN m.id IS NULL THEN 'TRANSFER_UNVERIFIED' WHEN a.currency <> l.currency THEN 'TRANSFER_CURRENCY_CHANGED'
          WHEN a."expiryDate"::date < ${asOf}::timestamp::date THEN 'TRANSFER_EXPIRED' END AS blocked,
        coalesce(s.missing, 0) AS missing
      FROM lines l JOIN stock_transfer_allocations a ON a."transferLineId" = l.line_id
        AND a."organizationId" = ${org} AND a."itemId" = ${item} AND a."transferId" = l.transfer_id
      LEFT JOIN inventory_transactions m ON m.id = a."dispatchMovementId" AND m."organizationId" = ${org}
        AND m."locationId" = l.source_id AND m."itemId" = ${item} AND m."referenceType" = 'STOCK_TRANSFER'
        AND m."referenceId" = l.transfer_id AND m.type = 'TRANSFER_OUT' AND m.quantity < 0
      LEFT JOIN LATERAL (SELECT sum(c.quantity) AS missing FROM stock_transfer_shortages c
        WHERE c."organizationId" = ${org} AND c."itemId" = ${item} AND c."allocationId" = a.id
          AND c.status IN ('REPORTED','CONFIRMED')) s ON TRUE
    ), allocation_totals AS (
      SELECT line_id, sum("dispatchedQuantity") AS shipped, sum("receivedQuantity") AS received,
        sum("disposedQuantity") AS disposed FROM allocations GROUP BY line_id
    ), ordinary AS (
      SELECT l.*, CASE WHEN l.tracked OR l.disposed <> 0 OR signed.out_qty <> l.shipped OR signed.in_qty <> l.received
        OR signed.saw_identity OR EXISTS (
          SELECT 1 FROM serial_numbers sn WHERE sn."organizationId" = ${org} AND sn."itemId" = ${item}
            AND sn."locationId" = l.source_id AND sn.status IN ('AVAILABLE','RESERVED','DAMAGED','EXPIRED')
        ) OR EXISTS (
          SELECT 1 FROM inventory_transactions trace WHERE trace."organizationId" = ${org} AND trace."itemId" = ${item}
            AND trace."locationId" = l.source_id AND (trace."batchNumber" IS NOT NULL OR trace."expiryDate" IS NOT NULL)
          GROUP BY trace."batchNumber", trace."expiryDate" HAVING sum(trace.quantity) > 0
        ) THEN 'TRANSFER_UNVERIFIED' ELSE 'TRANSFER_IN_TRANSIT' END AS reason
      FROM lines l LEFT JOIN LATERAL (
        SELECT coalesce(-sum(m.quantity) FILTER (WHERE m.type = 'TRANSFER_OUT'), 0) AS out_qty,
          coalesce(sum(m.quantity) FILTER (WHERE m.type = 'TRANSFER_IN'), 0) AS in_qty,
          bool_or(m."batchNumber" IS NOT NULL OR m."expiryDate" IS NOT NULL OR cardinality(m."serialNumbers") > 0) AS saw_identity
        FROM inventory_transactions m JOIN business_events e ON e."organizationId" = m."organizationId"
          AND e."sourceType" = 'STOCK_TRANSFER' AND e."sourceId" = l.transfer_id AND e.status = 'APPLIED'
          AND ((m.type = 'TRANSFER_OUT' AND m.quantity < 0 AND m."locationId" = l.source_id
                AND e."eventType" = 'stock.transfer.dispatched' AND m.notes = 'Transfer dispatch line:' || l.line_id || ' event:' || e.id)
            OR (m.type = 'TRANSFER_IN' AND m.quantity > 0 AND m."locationId" = ${site}
                AND e."eventType" = 'stock.transfer.received' AND m.notes = 'Transfer receive line:' || l.line_id || ' event:' || e.id))
        WHERE m."organizationId" = ${org} AND m."referenceType" = 'STOCK_TRANSFER' AND m."referenceId" = l.transfer_id
          AND m."itemId" = ${item}
      ) signed ON TRUE WHERE NOT EXISTS (SELECT 1 FROM allocations a WHERE a.line_id = l.line_id)
    ), breakdown AS (
      SELECT a.id AS part, a.transfer_id, a.reference, a.status, a.due_at, a.occurred_at, b.reason, b.qty
      FROM allocations a JOIN allocation_totals totals ON totals.line_id = a.line_id
      CROSS JOIN LATERAL (VALUES
        (coalesce(a.blocked,'TRANSFER_IN_TRANSIT'), CASE WHEN a.blocked IS NULL THEN greatest(0, a.remaining - a.missing) ELSE a.remaining END),
        ('TRANSFER_SHORTAGE', CASE WHEN a.blocked IS NULL THEN least(a.remaining, a.missing) ELSE 0 END)
      ) b(reason, qty)
      WHERE totals.shipped = a.shipped AND totals.received = a.received AND totals.disposed = a.disposed
      UNION ALL
      SELECT l.line_id, l.transfer_id, l.reference, l.status, l.due_at, l.occurred_at, 'TRANSFER_UNVERIFIED',
        greatest(l.shipped - l.received - l.disposed, a.shipped - a.received - a.disposed)
      FROM lines l JOIN allocation_totals a ON a.line_id = l.line_id
      WHERE (l.shipped,l.received,l.disposed) <> (a.shipped,a.received,a.disposed)
      UNION ALL
      SELECT line_id, transfer_id, reference, status, due_at, occurred_at, reason, shipped - received - disposed FROM ordinary
    )
    SELECT 'tx:' || part || ':' || reason AS id, 'TRANSFER' AS kind, transfer_id AS document_id, reference,
      transfer_id AS link_id, status, reason, qty AS quantity, due_at, occurred_at FROM breakdown WHERE qty > 0
  `
}
