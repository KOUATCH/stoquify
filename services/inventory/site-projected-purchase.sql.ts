import "server-only"
import { Prisma } from "@prisma/client"

/** Receipts are attributed to the physical site. All dispositions against the PO line affect its planned remainder. */
export function projectedPurchaseSql(org: string, item: string | Prisma.Sql, site: string, managerId: string | null, businessDay: string) {
  return Prisma.sql`
    WITH orders AS (
      SELECT l.id AS line_id, l."orderedQuantity" AS ordered, l."receivedQuantity" AS credited,
        p.id AS po_id, p."orderNumber" AS reference, p.status::text, p."orderDate" AS occurred_at,
        p."expectedDeliveryDate" AS due_at, p."locationId" = ${site} AS planned_here,
        (planned.id IS NULL OR NOT planned."isActive" OR planned."deletedAt" IS NOT NULL) AS unassigned,
        (planned.id IS NOT NULL AND (${managerId}::text IS NULL OR planned."isActive" AND planned."deletedAt" IS NULL AND planned."managerId" = ${managerId})) AS can_open_parent
      FROM purchase_order_lines l JOIN purchase_orders p ON p.id = l."purchaseOrderId"
      LEFT JOIN locations planned ON planned.id = p."locationId" AND planned."organizationId" = p."organizationId"
      WHERE p."organizationId" = ${org} AND l."itemId" = ${item} AND p."deletedAt" IS NULL
        AND p.status IN ('APPROVED','PARTIALLY_RECEIVED','RECEIVED','COMPLETED','CANCELLED')
        AND (p."locationId" = ${site} OR (${managerId}::text IS NULL AND (planned.id IS NULL OR NOT planned."isActive" OR planned."deletedAt" IS NOT NULL))
          OR EXISTS (SELECT 1 FROM goods_receipts r WHERE r."purchaseOrderId" = p.id
             AND r."organizationId" = p."organizationId" AND r."locationId" = ${site} AND r."deletedAt" IS NULL))
    ), receipts AS (
      SELECT o.line_id, r.id, r."receiptNumber" AS reference, r.status::text,
        r."locationId" = ${site} AS here, r."receiptDate" AS occurred_at,
        sum(rl."receivedQuantity") AS qty, min(rl.id) AS receipt_line_id
      FROM orders o JOIN goods_receipt_lines rl ON rl."purchaseOrderLineId" = o.line_id AND rl."itemId" = ${item}
      JOIN goods_receipts r ON r.id = rl."goodsReceiptId" AND r."purchaseOrderId" = o.po_id AND r."organizationId" = ${org}
      WHERE r."deletedAt" IS NULL AND r.status IN ('RECEIVED','COMPLETED','HELD','REJECTED','CANCELLED')
      GROUP BY o.line_id, r.id
    ), receipt_proof AS (
      SELECT r.id, sum(r.qty) AS receipt_quantity, (SELECT sum(m.quantity) FROM inventory_transactions m
        WHERE m."organizationId" = ${org} AND m."itemId" = ${item} AND m."locationId" = ${site}
          AND m."referenceType" = 'GOODS_RECEIPT' AND m."referenceId" = r.id AND m.type = 'PURCHASE_RECEIPT'
        ) AS posted_quantity
      FROM receipts r WHERE r.here AND r.status IN ('RECEIVED','COMPLETED') GROUP BY r.id
    ), balances AS (
      SELECT o.*, greatest(0, o.ordered - greatest(o.credited,
        coalesce(sum(r.qty) FILTER (WHERE r.status IN ('RECEIVED','COMPLETED')), 0))
        - coalesce(sum(r.qty) FILTER (WHERE r.status IN ('HELD','REJECTED')), 0)) AS due
      FROM orders o LEFT JOIN receipts r ON r.line_id = o.line_id
      GROUP BY o.line_id, o.ordered, o.credited, o.po_id, o.reference, o.status,
        o.occurred_at, o.due_at, o.planned_here, o.unassigned, o.can_open_parent
    )
    SELECT 'po:' || b.line_id AS id, 'PURCHASE_ORDER' AS kind, b.po_id AS document_id, b.reference,
      CASE WHEN b.can_open_parent THEN b.po_id END AS link_id, b.status, CASE WHEN b.status = 'CANCELLED' THEN 'PURCHASE_CANCELLED'
        WHEN b.unassigned THEN 'DESTINATION_UNCERTAIN'
        WHEN b.due_at::date < ${businessDay}::date THEN 'PURCHASE_OVERDUE' ELSE 'PURCHASE_DUE' END AS reason,
      b.due AS quantity, b.due_at, b.occurred_at
    FROM balances b WHERE (b.planned_here OR b.unassigned AND ${managerId}::text IS NULL)
      AND b.status IN ('APPROVED','PARTIALLY_RECEIVED','CANCELLED') AND b.due > 0
    UNION ALL
    SELECT 'gr:' || r.receipt_line_id, 'GOODS_RECEIPT', r.id, r.reference,
      CASE WHEN o.can_open_parent THEN o.po_id END, r.status, CASE r.status WHEN 'HELD' THEN 'HELD'
        WHEN 'REJECTED' THEN 'REJECTED' WHEN 'CANCELLED' THEN 'RECEIPT_CANCELLED'
        ELSE CASE WHEN proof.receipt_quantity = proof.posted_quantity THEN 'ACCEPTED' ELSE 'RECEIPT_UNVERIFIED' END END,
      r.qty, NULL::timestamp, r.occurred_at
    FROM receipts r JOIN orders o ON o.line_id = r.line_id LEFT JOIN receipt_proof proof ON proof.id = r.id
    WHERE r.here AND r.qty > 0
  `
}
