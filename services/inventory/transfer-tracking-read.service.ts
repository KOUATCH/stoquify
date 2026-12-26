import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import type { LocationTransferDTO } from "@/types/inventoryMovementTypes"
import { requiresTransferCustody, type TransferTrackingRow } from "@/types/transferLifecycle"
import { readRetainedTransferItemIds } from "./transfer-item-custody-policy"

/** Removing an item's tracking policy cannot erase earlier custody evidence. */
export function readRetainedTransferCustody(
  transfer: { id: string; organizationId: string; fromLocationId: string },
  lines: LocationTransferDTO["lines"],
) {
  const untracked = lines.filter(line => !requiresTransferCustody(line.item)).map(line => line.itemId)
  return readRetainedTransferItemIds(db, transfer, untracked)
}

type StoredTrackingRow = {
  allocationId: string
  lineId: string
  itemId: string
  serialNumber: string | null
  batchNumber: string | null
  expiryDate: Date | null
  currency: string
  siteCurrency: string
  dispatchedQuantity: Prisma.Decimal
  dispatchedValue: Prisma.Decimal
  receivedQuantity: Prisma.Decimal
  receivedValue: Prisma.Decimal
  disposedQuantity: Prisma.Decimal
  disposedValue: Prisma.Decimal
  quarantinedQuantity: Prisma.Decimal
  quarantinedValue: Prisma.Decimal
  damageWrittenOffQuantity: Prisma.Decimal
  damageWrittenOffValue: Prisma.Decimal
  sourceQuantity: Prisma.Decimal
  sourceValue: Prisma.Decimal
  destinationQuantity: Prisma.Decimal
  destinationValue: Prisma.Decimal
  dispatchMovementId: string
  dispatchTime: Date
  receiptMovements: TransferTrackingRow["movements"]
}

/** The caller authorizes the transfer. One SQL snapshot keeps balances and custody consistent. */
export async function readTransferTracking(
  organizationId: string, transferId: string, sites: { source: boolean; destination: boolean },
): Promise<TransferTrackingRow[]> {
  if (!sites.source && !sites.destination) return []
  const [schema] = await db.$queryRaw<{installed: boolean}[]>`SELECT to_regclass('stock_transfer_damages') IS NOT NULL AS installed`
  const damageBalances = schema.installed ? Prisma.sql`
    LEFT JOIN LATERAL (
      SELECT SUM(d.quantity) FILTER(WHERE d.status IN ('QUARANTINED','DISCARD_REQUESTED')) AS held,
        SUM(d."carryingValue") FILTER(WHERE d.status IN ('QUARANTINED','DISCARD_REQUESTED')) AS held_value,
        SUM(d.quantity) FILTER(WHERE d.status='WRITTEN_OFF') AS written_off,
        SUM(d."carryingValue") FILTER(WHERE d.status='WRITTEN_OFF') AS written_off_value
      FROM stock_transfer_damages d
      WHERE d."organizationId"=a."organizationId" AND d."allocationId"=a.id AND d."destinationLocationId"=destination.id
    ) damage ON TRUE` : Prisma.sql`LEFT JOIN (SELECT 0::numeric AS held,0::numeric AS held_value,
      0::numeric AS written_off,0::numeric AS written_off_value) damage ON TRUE`
  const rows = await db.$queryRaw<StoredTrackingRow[]>`
    SELECT a.id AS "allocationId", a."transferLineId" AS "lineId", a."itemId",
           sn."serialNumber", a."batchNumber", a."expiryDate", a.currency, org.currency AS "siteCurrency",
           a."dispatchedQuantity", a."dispatchedValue", a."receivedQuantity", a."receivedValue", a."disposedQuantity", a."disposedValue",
           COALESCE(src."quantityOnHand", 0) AS "sourceQuantity", COALESCE(src."totalValue", 0) AS "sourceValue",
           COALESCE(dst."quantityOnHand", 0) AS "destinationQuantity", COALESCE(dst."totalValue", 0) AS "destinationValue",
           COALESCE(damage.held,0) AS "quarantinedQuantity",COALESCE(damage.held_value,0) AS "quarantinedValue",
           COALESCE(damage.written_off,0) AS "damageWrittenOffQuantity",COALESCE(damage.written_off_value,0) AS "damageWrittenOffValue",
           dispatch.id AS "dispatchMovementId", dispatch."effectiveAt" AS "dispatchTime",
           COALESCE(receipts.movements, '[]'::jsonb) AS "receiptMovements"
    FROM stock_transfer_allocations a
    JOIN organizations org ON org.id = a."organizationId"
    JOIN stock_transfers t ON t.id = a."transferId" AND t."organizationId" = a."organizationId"
    JOIN locations origin ON origin.id = t."fromLocationId" AND origin."organizationId" = a."organizationId"
    JOIN locations destination ON destination.id = t."toLocationId" AND destination."organizationId" = a."organizationId"
    JOIN items i ON i.id = a."itemId" AND i."organizationId" = a."organizationId"
    JOIN inventory_transactions dispatch ON dispatch.id = a."dispatchMovementId" AND dispatch."organizationId" = a."organizationId"
    LEFT JOIN serial_numbers sn ON sn.id = a."serialId" AND sn."organizationId" = a."organizationId"
    LEFT JOIN inventory_levels src ON ${sites.source} AND src."itemId" = a."itemId" AND src."locationId" = origin.id
    LEFT JOIN inventory_levels dst ON ${sites.destination} AND dst."itemId" = a."itemId" AND dst."locationId" = destination.id
    ${damageBalances}
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'id', m.id, 'kind', 'RECEIVE',
        'occurredAt', to_char(m."effectiveAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'quantity', r.quantity, 'value', r.value::text
      ) ORDER BY m."effectiveAt", m."recordedAt", m.id) AS movements
      FROM stock_transfer_allocation_receipts r
      JOIN inventory_transactions m ON m.id = r."movementId" AND m."organizationId" = r."organizationId"
      WHERE r."allocationId" = a.id AND r."organizationId" = a."organizationId" AND r."itemId" = a."itemId"
    ) receipts ON TRUE
    WHERE a."organizationId" = ${organizationId} AND a."transferId" = ${transferId} AND t."deletedAt" IS NULL
    ORDER BY a."transferLineId", a."batchNumber" NULLS LAST, a."expiryDate" NULLS LAST, sn."serialNumber" NULLS LAST, a.id
  `
  const today = new Date().toISOString().slice(0, 10)
  return rows.map(row => {
    const expiryDate = row.expiryDate?.toISOString().slice(0, 10) ?? null
    const inTransit = row.dispatchedQuantity.minus(row.receivedQuantity).minus(row.disposedQuantity)
    let receiptHold: TransferTrackingRow["receiptHold"]
    if (inTransit.gt(0)) {
      if (row.currency !== row.siteCurrency) receiptHold = "CURRENCY_CHANGED"
      else if (expiryDate && expiryDate < today) receiptHold = "EXPIRED"
    }
    return {
      allocationId: row.allocationId, lineId: row.lineId, itemId: row.itemId,
      serialNumber: row.serialNumber, batchNumber: row.batchNumber, expiryDate,
      ...(receiptHold ? { receiptHold } : {}),
      currency: row.currency, siteCurrency: row.siteCurrency,
      dispatchedQuantity: row.dispatchedQuantity.toNumber(), dispatchedValue: row.dispatchedValue.toFixed(2),
      receivedQuantity: row.receivedQuantity.toNumber(), receivedValue: row.receivedValue.toFixed(2),
      inTransitQuantity: inTransit.toNumber(),
      inTransitValue: row.dispatchedValue.minus(row.receivedValue).minus(row.disposedValue).toFixed(2),
      disposedQuantity: row.disposedQuantity.toNumber(), disposedValue: row.disposedValue.toFixed(2),
      quarantinedQuantity: row.quarantinedQuantity.toNumber(), quarantinedValue: row.quarantinedValue.toFixed(2),
      damageWrittenOffQuantity: row.damageWrittenOffQuantity.toNumber(), damageWrittenOffValue: row.damageWrittenOffValue.toFixed(2),
      sourceQuantity: sites.source ? row.sourceQuantity.toNumber() : null,
      sourceValue: sites.source ? row.sourceValue.toFixed(2) : null,
      destinationQuantity: sites.destination ? row.destinationQuantity.toNumber() : null,
      destinationValue: sites.destination ? row.destinationValue.toFixed(2) : null,
      movements: [{
        id: row.dispatchMovementId, kind: "DISPATCH", occurredAt: row.dispatchTime.toISOString(),
        quantity: row.dispatchedQuantity.toNumber(), value: row.dispatchedValue.toFixed(2),
      }, ...row.receiptMovements],
    }
  })
}
