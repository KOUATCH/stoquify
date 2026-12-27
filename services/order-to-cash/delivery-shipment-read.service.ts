import "server-only"
import { Prisma } from "@prisma/client"
import { ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import type { DeliveryShipmentBalance, DeliveryShipmentReadRow } from "./delivery-shipment.schemas"

type Tx = Prisma.TransactionClient
type Scope = { organizationId: string; salesOrderId: string }
const q = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n)
const zero = () => new Prisma.Decimal(0)
const total = (values: Prisma.Decimal.Value[]) =>
  values.reduce<Prisma.Decimal>((sum, value) => sum.plus(value), zero())

export async function readShipmentRowsInTx(tx: Tx, scope: Scope) {
  return tx.$queryRaw<
    (Omit<DeliveryShipmentReadRow, "cost" | "proofAt" | "dispatchedAt" | "canInspect" | "returnDueValue"> & {
      cost: string
      recipientName: string | null
      proofReference: string | null
      dispatchedBy: string
      proofActor: string | null
      proofAt: Date | null
      dispatchedAt: Date
      goodsIssueId: string
      replacementForLineId: string | null
      refusedCost: string
      returnedCost: string
      serialId: string | null
      journalEntryId: string | null
      issueCurrency: string | null
    })[]
  >`SELECT l.id,s.id AS "shipmentId",s."goodsIssueId",l."salesOrderLineId",l."itemId",l."inventoryTransactionId",l."trackedPickId",
    l."replacementForLineId",pick."serialId",pick."serialNumber",pick."batchNumber",to_char(pick."expiryDate",'YYYY-MM-DD') AS "expiryDate",
    l.quantity::text, l.cost::text,gi."journalEntryId",issue_journal.currency AS "issueCurrency",sc."actorId" AS "dispatchedBy",sc."recordedAt" AS "dispatchedAt",
    p.id AS "proofId",p."recipientName",p."proofReference",pc."actorId" AS "proofActor",pc."recordedAt" AS "proofAt",bill.id AS "billingOutcomeId",
    coalesce(pr."acceptedQuantity",0)::text AS accepted,coalesce(pr."refusedQuantity",0)::text AS refused,
    coalesce(pr."refusedCost",0)::text AS "refusedCost",pr."refusalReason",
    rs.qty::text AS returned,rs.cost::text AS "returnedCost",
    (coalesce(pr."refusedQuantity",0)-rs.qty)::text AS "returnDue",
    (coalesce(pr."refusedQuantity",0)-rp.qty-ca.qty)::text AS "replacementDue"
    FROM delivery_shipments s JOIN delivery_shipment_commands sc ON sc.id=s."eventId"
    JOIN delivery_goods_issues gi ON gi.id=s."goodsIssueId" AND gi."organizationId"=s."organizationId"
    LEFT JOIN journal_entries issue_journal ON issue_journal.id=gi."journalEntryId" AND issue_journal."organizationId"=s."organizationId"
      AND issue_journal."sourceType"='DELIVERY_GOODS_ISSUE' AND issue_journal."sourceId"=gi.id AND issue_journal."postingPurpose"='GOODS_ISSUE'
      AND issue_journal."postingBatchId"=gi."ledgerPostingBatchId" AND issue_journal.status='POSTED'
    JOIN delivery_shipment_lines l ON l."shipmentId"=s.id
    LEFT JOIN delivery_tracked_picks pick ON pick.id=l."trackedPickId"
    LEFT JOIN delivery_shipment_proofs p ON p."shipmentId"=s.id
    LEFT JOIN delivery_shipment_commands pc ON pc.id=p."eventId"
    LEFT JOIN delivery_billing_outcomes bill ON bill."organizationId"=s."organizationId" AND bill."salesOrderId"=s."salesOrderId" AND bill."invoiceSourceKey"='delivery-proof:'||p.id AND bill.status='POSTED'
    LEFT JOIN delivery_shipment_proof_lines pr ON pr."shipmentLineId"=l.id
    CROSS JOIN LATERAL (SELECT coalesce(sum(r.quantity),0) qty,coalesce(sum(r.cost),0) cost
      FROM delivery_shipment_returns r WHERE r."shipmentLineId"=l.id) rs
    CROSS JOIN LATERAL (SELECT coalesce(sum(rr.quantity),0) qty FROM delivery_shipment_lines rr WHERE rr."replacementForLineId"=l.id) rp
    CROSS JOIN LATERAL (SELECT coalesce(sum(c.quantity),0) qty FROM delivery_shipment_cancellations c WHERE c."replacementForLineId"=l.id) ca
    WHERE s."organizationId"=${scope.organizationId} AND s."salesOrderId"=${scope.salesOrderId} ORDER BY sc."recordedAt",s.id,l.id`
}

export async function readDeliveryShipmentBalanceInTx(
  tx: Tx,
  scope: Scope,
  issued?: Awaited<ReturnType<typeof readShipmentRowsInTx>>,
) {
  const rows = issued ?? (await readShipmentRowsInTx(tx, scope))
  const lines = await tx.salesOrderLine.findMany({
    where: {
      salesOrderId: scope.salesOrderId,
      salesOrder: { organizationId: scope.organizationId, channel: "DELIVERY" },
    },
    select: { id: true, quantity: true, billedQuantity: true },
    orderBy: { id: "asc" },
  })
  const cancels = await tx.$queryRaw<{ lineId: string; original: Prisma.Decimal; replacement: Prisma.Decimal }[]>`
    SELECT c."salesOrderLineId" AS "lineId",coalesce(sum(c.quantity) FILTER(WHERE c."replacementForLineId" IS NULL),0) AS original,
      coalesce(sum(c.quantity) FILTER(WHERE c."replacementForLineId" IS NOT NULL),0) AS replacement
    FROM delivery_shipment_cancellations c JOIN delivery_shipment_commands e ON e.id=c."eventId"
    WHERE e."organizationId"=${scope.organizationId} AND e."salesOrderId"=${scope.salesOrderId} GROUP BY c."salesOrderLineId"`
  return lines.map((line): DeliveryShipmentBalance => {
    const units = rows.filter((r) => r.salesOrderLineId === line.id)
    const cancelled = cancels.find((c) => c.lineId === line.id)
    const unshipped = line.quantity
      .minus(total(units.filter((r) => !r.replacementForLineId).map((r) => r.quantity)))
      .minus(cancelled?.original ?? 0)
    if (unshipped.lt(0) || units.some((r) => q(r.replacementDue).lt(0) || q(r.returnDue).lt(0)))
      throw new ConflictError("Shipment quantities need reconciliation.")
    return {
      salesOrderLineId: line.id,
      ordered: line.quantity.toFixed(3),
      unshipped: unshipped.toFixed(3),
      awaitingProof: total(units.filter((r) => !r.proofId).map((r) => r.quantity)).toFixed(3),
      accepted: total(units.map((r) => r.accepted)).toFixed(3),
      billed: line.billedQuantity.toFixed(3),
      replacementDue: total(units.map((r) => r.replacementDue)).toFixed(3),
      returnDue: total(units.map((r) => r.returnDue)).toFixed(3),
      cancelledUnshipped: (cancelled?.original ?? zero()).toFixed(3),
      cancelledReplacement: (cancelled?.replacement ?? zero()).toFixed(3),
    }
  })
}

/** Caller must authorize Finance and keep this order lock until the billing and lineage rows commit. */
export async function readAcceptedShipmentForBillingInTx(tx: Tx, scope: Scope & { proofId: string }) {
  const [order] = await tx.$queryRaw<
    { locationId: string }[]
  >`SELECT "locationId" FROM sales_orders WHERE id=${scope.salesOrderId}
    AND "organizationId"=${scope.organizationId} AND channel='DELIVERY' AND "deletedAt" IS NULL FOR UPDATE`
  if (!order) throw new NotFoundError("Delivery order is unavailable.")
  const [proof] = await tx.$queryRaw<{ id: string; shipmentId: string }[]>`
    SELECT p.id,p."shipmentId" FROM delivery_shipments s JOIN delivery_shipment_proofs p ON p."shipmentId"=s.id
    JOIN delivery_goods_issues gi ON gi.id=s."goodsIssueId" AND gi."organizationId"=s."organizationId"
    LEFT JOIN journal_entries j ON j.id=gi."journalEntryId" AND j."organizationId"=s."organizationId" AND j.status='POSTED'
      AND j."postingBatchId"=gi."ledgerPostingBatchId" AND j."sourceType"='DELIVERY_GOODS_ISSUE' AND j."sourceId"=gi.id
    WHERE p.id=${scope.proofId} AND s."salesOrderId"=${scope.salesOrderId} AND s."organizationId"=${scope.organizationId}
    AND (j.id IS NOT NULL OR (gi."totalCost"=0 AND gi."journalEntryId" IS NULL AND gi."ledgerPostingBatchId" IS NULL))
    FOR SHARE OF s,p,gi`
  if (!proof) throw new ConflictError("A proof with its posted goods issue is required.")
  const invoiceSourceKey = "delivery-proof:" + proof.id
  const [existing] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM delivery_billing_outcomes
    WHERE "organizationId"=${scope.organizationId} AND "salesOrderId"=${scope.salesOrderId} AND "invoiceSourceKey"=${invoiceSourceKey}`
  const lines = await tx.$queryRaw<
    {
      shipmentLineId: string
      salesOrderLineId: string
      itemId: string
      acceptedQuantity: Prisma.Decimal
      acceptedCost: Prisma.Decimal
      inventoryTransactionId: string
      trackedPickId: string | null
      serialNumber: string | null
      batchNumber: string | null
      expiryDate: string | null
    }[]
  >`
    SELECT l.id AS "shipmentLineId",l."salesOrderLineId",l."itemId",pr."acceptedQuantity",pr."acceptedCost",
      l."inventoryTransactionId",l."trackedPickId",pk."serialNumber",pk."batchNumber",to_char(pk."expiryDate",'YYYY-MM-DD') AS "expiryDate"
    FROM delivery_shipment_proof_lines pr JOIN delivery_shipment_lines l ON l.id=pr."shipmentLineId" AND l."shipmentId"=pr."shipmentId"
    LEFT JOIN delivery_tracked_picks pk ON pk.id=l."trackedPickId" WHERE pr."proofId"=${scope.proofId} AND pr."acceptedQuantity">0
    ORDER BY l."salesOrderLineId",l.id LIMIT 501`
  if (!lines.length || lines.length > 500)
    throw new ConflictError("The delivery proof has no eligible accepted lines or exceeds its verified size.")
  return {
    ...scope,
    shipmentId: proof.shipmentId,
    locationId: order.locationId,
    invoiceSourceKey,
    lines,
    existingBillingOutcomeId: existing?.id ?? null,
  }
}
