import { Prisma } from "@prisma/client"

import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { canDrainStockClaimsInTx, isTransformationConfiguredInTx, isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"

export type ShipmentReplacement = { eventId: string; replacementForLineId: string }

type ClaimLine = {
  itemId: string
  locationId: string
  referenceId?: string | null
  quantity: Prisma.Decimal.Value
  replacement?: ShipmentReplacement
}

export type StockClaimSource =
  | { kind: "ORDER"; operation: "RESERVE" | "CONSUME" | "RELEASE"; salesOrderId: string; actorId: string; goodsIssueId?: string }
  | { kind: "GRANT"; operation: "RESERVE" | "RELEASE" }

/** Called after the source command and event receipt, inside the stock transaction.
 * The claim is ownership evidence. Only the stock kernel changes the projection. */
export async function prepareStockClaimsInTx(
  tx: Prisma.TransactionClient,
  organizationId: string,
  source: StockClaimSource,
  lines: ClaimLine[],
) {
  const locationId = lines[0].locationId
  const scope = { organizationId, locationId, capability: "stock_claims" as const }
  if (!await isTransformationConfiguredInTx(tx, scope)) {
    if (source.kind === "ORDER") return null // Legacy delivery at an unconfigured branch.
    throw new BusinessRuleError("Stock grants are disabled at this location.")
  }
  const reserve = source.operation === "RESERVE"
  if (reserve && !await isTransformationEnabledInTx(tx, scope)) {
    throw new BusinessRuleError("New stock commitments are paused at this location.")
  }
  if (!reserve && !await canDrainStockClaimsInTx(tx, scope)) {
    throw new BusinessRuleError("Stock claim recovery is paused at this location.")
  }

  // Split tracked picks may share one reservation. Verify their combined demand
  // against the original order before applying any of the individual movements.
  const owners = new Map<string, { itemId: string; quantity: Prisma.Decimal; replacement?: ShipmentReplacement }>()
  for (const line of lines) {
    const quantity = new Prisma.Decimal(line.quantity).abs()
    if (!line.referenceId || line.locationId !== locationId || !quantity.isFinite() || !quantity.gt(0) || quantity.dp() > 3) {
      throw new BusinessRuleError("A stock claim requires an exact quantity and a source line at this location.")
    }
    const prior = owners.get(line.referenceId)
    if (prior && (prior.itemId !== line.itemId || source.operation !== "CONSUME" ||
      prior.replacement?.eventId !== line.replacement?.eventId ||
      prior.replacement?.replacementForLineId !== line.replacement?.replacementForLineId)) {
      throw new ConflictError("A stock claim cannot be assigned twice.")
    }
    owners.set(line.referenceId, { itemId: line.itemId, quantity: quantity.plus(prior?.quantity ?? 0), replacement: line.replacement })
  }
  const items = [...new Set(lines.map(line => line.itemId))]
  const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM items WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(items)})
      AND "trackInventory" AND "isActive" AND NOT "isDiscontinued" AND "deletedAt" IS NULL
      AND (${source.kind !== "GRANT"} OR NOT ("trackSerialNumbers" OR "trackBatches" OR "trackExpiry"))
    ORDER BY id FOR SHARE`)
  if (locked.length !== items.length) throw new BusinessRuleError("A stock claim item is unavailable or requires identity controls.")
  const levels = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT v.id FROM inventory_levels v JOIN locations l ON l.id = v."locationId"
    WHERE l."organizationId" = ${organizationId} AND l.id = ${locationId} AND l."isActive" AND l."deletedAt" IS NULL
      AND v."itemId" IN (${Prisma.join(items)})
      AND v."quantityReserved" >= 0 AND v."quantityAvailable" >= 0
      AND v."quantityOnHand" = v."quantityReserved" + v."quantityAvailable"
    ORDER BY v."itemId", v."locationId" FOR UPDATE OF v`)
  if (levels.length !== items.length) throw new BusinessRuleError("Stock balances are unavailable at this location.")
  if (source.kind === "ORDER") {
    const originals: string[] = []
    for (const [lineId, demand] of owners) {
      if (!demand.replacement) {
        originals.push(lineId)
        continue
      }
      // Replacement stock is held and issued inside the same authorized dispatch.
      // The original reservation may already be consumed. Never reopen it.
      const { eventId, replacementForLineId } = demand.replacement
      if (source.operation === "RELEASE") throw new ConflictError("A replacement cannot release the original reservation.")
      const matches = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM delivery_shipment_commands c
        JOIN delivery_shipments s ON s."eventId"=c.id AND s.id=c."resultId"
          AND s."organizationId"=c."organizationId" AND s."salesOrderId"=c."salesOrderId"
        JOIN business_events b ON b.id=c.id AND b."organizationId"=c."organizationId"
          AND b."locationId"=s."locationId" AND b."sourceId"=s."salesOrderId" AND b."actorId"=c."actorId"
        JOIN delivery_shipment_lines l ON l.id=${replacementForLineId}
        JOIN delivery_shipments old ON old.id=l."shipmentId" AND old."organizationId"=s."organizationId"
          AND old."salesOrderId"=s."salesOrderId" AND old."locationId"=s."locationId"
        JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=l.id
        CROSS JOIN LATERAL jsonb_array_elements(b.payload->'lines') entry
        WHERE c.id=${eventId} AND c.operation='DISPATCH' AND c."actorId"=${source.actorId}
          AND c."organizationId"=${organizationId} AND c."salesOrderId"=${source.salesOrderId} AND s."locationId"=${locationId}
          AND (${reserve} OR s."goodsIssueId"=${source.goodsIssueId ?? null})
          AND b.status='RECORDED' AND b."eventType"='delivery.shipment.dispatch'
          AND l."salesOrderLineId"=${lineId} AND l."itemId"=${demand.itemId} AND p."refusedQuantity">=${demand.quantity}
          AND entry->>'salesOrderLineId'=l."salesOrderLineId" AND entry->>'replacementForLineId'=l.id
          AND (entry->>'quantity')::numeric=${demand.quantity}`
      if (matches.length !== 1) throw new ConflictError("Replacement does not match the reviewed dispatch.")
    }
    const reserved = originals.length ? await tx.deliveryReservationLine.findMany({
      where: {
        organizationId, locationId, salesOrderLineId: { in: originals },
        reservation: { organizationId, locationId, salesOrderId: source.salesOrderId, status: "ACTIVE" },
      },
      select: { salesOrderLineId: true, itemId: true, quantity: true, consumedQuantity: true },
    }) : []
    if (reserved.length !== originals.length || reserved.some(line => {
      const demand = owners.get(line.salesOrderLineId)
      return !demand || demand.itemId !== line.itemId || line.consumedQuantity.lt(0) ||
        (reserve ? !line.consumedQuantity.isZero() || !demand.quantity.eq(line.quantity)
          : line.consumedQuantity.plus(demand.quantity).gt(line.quantity))
    })) throw new ConflictError("Stock does not match the active delivery reservation.")
  }

  const prepared = new Set(lines)
  return async (line: ClaimLine) => {
    if (!prepared.delete(line)) throw new ConflictError("The stock claim line was not prepared or was already applied.")
    const quantity = new Prisma.Decimal(line.quantity).abs()
    const sourceId = line.replacement ? JSON.stringify(["replacement", line.replacement.eventId, line.referenceId]) : line.referenceId
    const changed = reserve
      ? await tx.$executeRaw`
          INSERT INTO inventory_stock_claims ("organizationId", "sourceKind", "sourceId", "itemId", "locationId", quantity, remaining)
          VALUES (${organizationId}, ${source.kind}, ${sourceId}, ${line.itemId}, ${locationId}, ${quantity}, ${quantity})
          ON CONFLICT DO NOTHING`
      : await tx.$executeRaw`
          UPDATE inventory_stock_claims SET remaining = remaining - ${quantity}
          WHERE "organizationId" = ${organizationId} AND "sourceKind" = ${source.kind} AND "sourceId" = ${sourceId}
            AND "itemId" = ${line.itemId} AND "locationId" = ${locationId} AND remaining >= ${quantity}
            AND (${source.kind === "ORDER"} OR remaining = ${quantity})`
    if (changed !== 1) throw new ConflictError("The stock claim is missing, already used, or belongs to another source.")
  }
}
