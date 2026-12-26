import "server-only"

import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { lockTransferItemPoliciesInTx } from "@/services/inventory/transfer-item-custody-policy"
import {
  validateTransferSourceGroups,
  type SelectionLine,
} from "@/services/inventory/transfer-tracking-selection"
import { trackedTradeReservationsEnabled } from "./delivery-release-control"

type Tx = Prisma.TransactionClient
type Order = {
  id: string
  organizationId: string
  locationId: string
  lines: { id: string; itemId: string; quantity: Prisma.Decimal }[]
}
type Identity = {
  salesOrderLineId: string
  itemId: string
  serialId: string | null
  serialNumber: string | null
  batchNumber: string | null
  expiry: string | null
  quantity: string
}
type Pick = Identity & {
  id: string
  state: string
  issueMovementId: string | null
  issuedValue: Prisma.Decimal | null
  issuedCurrency: string | null
  billingLineId: string | null
}

function key(row: Identity) {
  return JSON.stringify([
    row.salesOrderLineId,
    row.itemId,
    row.serialId,
    row.serialNumber,
    row.batchNumber,
    row.expiry,
    row.quantity,
  ])
}

/** Historic untracked orders can finish before or after the additive migration. */
export async function readDeliveryPicks(tx: Tx, order: { id: string; organizationId: string }) {
  const [schema] = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('delivery_tracked_picks') IS NOT NULL AS installed`
  if (!schema.installed) return []
  return tx.$queryRaw<Pick[]>`
    SELECT p.id, p."salesOrderLineId", p."itemId", p."serialId", p."serialNumber", p."batchNumber",
      to_char(p."expiryDate",'YYYY-MM-DD') AS expiry, p.quantity::text, p.state,
      p."issueMovementId",p."issuedValue",j.currency AS "issuedCurrency",p."billingLineId"
    FROM delivery_tracked_picks p JOIN delivery_reservation_lines l ON l.id = p."reservationLineId"
      JOIN delivery_reservations r ON r.id = l."reservationId"
      LEFT JOIN inventory_transactions m ON m.id=p."issueMovementId" AND m."organizationId"=p."organizationId"
        AND m."itemId"=p."itemId" AND m."locationId"=p."locationId" AND m.type='SALE'
        AND m."referenceType"='SALES_ORDER' AND m."referenceId"=p."salesOrderLineId"
      LEFT JOIN delivery_goods_issues gi ON gi."organizationId"=m."organizationId" AND gi."issueNumber"=m."referenceNumber"
        AND gi."salesOrderId"=r."salesOrderId" AND gi."locationId"=p."locationId" AND gi.kind='ISSUE' AND gi."reversalOfGoodsIssueId" IS NULL
        AND EXISTS (SELECT 1 FROM delivery_goods_issue_lines gl WHERE gl."goodsIssueId"=gi.id AND gl."organizationId"=gi."organizationId"
          AND gl."salesOrderLineId"=p."salesOrderLineId" AND gl."itemId"=p."itemId" AND gl."locationId"=p."locationId")
      LEFT JOIN journal_entries j ON j.id=gi."journalEntryId" AND j."organizationId"=gi."organizationId"
        AND j."postingBatchId"=gi."ledgerPostingBatchId" AND j."sourceType"='DELIVERY_GOODS_ISSUE' AND j."sourceId"=gi.id
        AND j."postingPurpose"='GOODS_ISSUE' AND j."reversalOfEntryId" IS NULL AND j.status IN ('POSTED','REVERSED')
    WHERE p."organizationId" = ${order.organizationId} AND r."organizationId" = ${order.organizationId}
      AND r."salesOrderId" = ${order.id}
    ORDER BY p."salesOrderLineId",p."serialNumber" NULLS LAST,p."batchNumber" NULLS LAST,p."expiryDate" NULLS LAST,p.id
  `
}

export async function resolveTradeSelections(
  tx: Tx,
  order: Order,
  scans: SelectionLine[] | undefined,
  ownReservation?: string,
  occurredAt = new Date(),
) {
  const scope = { ...order, fromLocationId: order.locationId, toLocationId: order.locationId }
  const { policies, traced } = await lockTransferItemPoliciesInTx(tx, scope, order.lines)
  const selected = new Map(scans?.map((s) => [s.lineId, s]))
  if (selected.size !== (scans?.length ?? 0))
    throw new BusinessRuleError("Select each trade order line once.")
  const reserved = { lots: new Map<string, Prisma.Decimal>(), serials: new Set<string>() }
  const result: Identity[] = []
  for (const line of order.lines) {
    const policy = policies.find((row) => row.id === line.itemId)!
    if (!policy.trackInventory)
      throw new BusinessRuleError("The item must still track inventory before reserving or issuing it.")
    const tracked =
      traced.has(line.itemId) || policy.trackSerialNumbers || policy.trackBatches || policy.trackExpiry
    const scan = selected.get(line.id)
    if (!tracked && !scan) continue
    if (!tracked || !scan || !line.quantity.eq(scan.quantity))
      throw new BusinessRuleError(
        "Scan the full reserved quantity for each serial-, lot- or expiry-controlled line.",
      )
    if (!ownReservation && !trackedTradeReservationsEnabled())
      throw new BusinessRuleError("New reservations for tracked trade deliveries are paused.")
    selected.delete(line.id)
    const now = new Date(Math.max(Date.now(), occurredAt.getTime()))
    const groups = await validateTransferSourceGroups(tx, scope, scan, policy, now, reserved, ownReservation)
    for (const { selection, serials } of groups) {
      const common = {
        salesOrderLineId: line.id,
        itemId: line.itemId,
        batchNumber: selection.batchNumber ?? null,
        expiry: selection.expiryDate ?? null,
      }
      if (serials.length) {
        for (const s of serials)
          result.push({ ...common, serialId: s.id, serialNumber: s.serialNumber, quantity: "1.000" })
      } else
        result.push({
          ...common,
          serialId: null,
          serialNumber: null,
          quantity: new Prisma.Decimal(selection.quantity).toFixed(3),
        })
    }
  }
  if (selected.size) throw new BusinessRuleError("A scanned line does not belong to this delivery.")
  return result.sort((a, b) => key(a).localeCompare(key(b)))
}

export async function reserveTradePicks(tx: Tx, order: Order, reservationId: string, identities: Identity[]) {
  if (!identities.length) return
  const [schema] = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('delivery_tracked_picks') IS NOT NULL AS installed`
  if (!schema.installed)
    throw new BusinessRuleError("The tracked delivery migration is required before reserving these items.")
  const lines = await tx.deliveryReservationLine.findMany({
    where: { organizationId: order.organizationId, reservationId },
  })
  const reservationLines = new Map(lines.map((line) => [line.salesOrderLineId, line.id]))
  const retained = identities.map((row) => ({
    ...row,
    id: randomUUID(),
    reservationLineId: reservationLines.get(row.salesOrderLineId),
  }))
  const serialIds = identities.flatMap((row) => (row.serialId ? [row.serialId] : []))
  if (serialIds.length) {
    const moved = await tx.serialNumber.updateMany({
      where: {
        id: { in: serialIds },
        organizationId: order.organizationId,
        locationId: order.locationId,
        status: "AVAILABLE",
        inTransitTransferLineId: null,
      },
      data: { status: "RESERVED" },
    })
    if (moved.count !== serialIds.length)
      throw new ConflictError("A selected serial is no longer available at this site.")
  }
  await tx.$executeRaw`INSERT INTO delivery_tracked_picks
    (id,"organizationId","itemId","locationId","salesOrderLineId","reservationLineId","serialId","serialNumber","batchNumber","expiryDate",quantity)
    SELECT r.id,${order.organizationId},r."itemId",${order.locationId},r."salesOrderLineId",r."reservationLineId",
      r."serialId",r."serialNumber",r."batchNumber",r.expiry,r.quantity
    FROM jsonb_to_recordset(${JSON.stringify(retained)}::jsonb) AS r(id text,"itemId" text,"salesOrderLineId" text,
      "reservationLineId" text,"serialId" text,"serialNumber" text,"batchNumber" text,expiry date,quantity numeric)`
}

export async function prepareTradeIssue(
  tx: Tx,
  order: Order,
  reservationId: string,
  scans: SelectionLine[] | undefined,
  occurredAt: Date,
) {
  const observed = await resolveTradeSelections(tx, order, scans, reservationId, occurredAt)
  const picks = await readDeliveryPicks(tx, order)
  if (
    picks.some((p) => p.state !== "RESERVED") ||
    JSON.stringify(picks.map(key).sort()) !== JSON.stringify(observed.map(key).sort())
  )
    throw new ConflictError("Warehouse scans must match the identities reserved for this order.")
  if (picks.length) {
    const latest = await tx.inventoryTransaction.findFirst({
      where: {
        organizationId: order.organizationId,
        locationId: order.locationId,
        itemId: { in: [...new Set(picks.map((p) => p.itemId))] },
        quantity: { not: 0 },
        effectiveAt: { gt: occurredAt },
      },
      select: { id: true },
    })
    if (latest)
      throw new BusinessRuleError("Goods issue cannot precede the site's subsequent custody movements.")
  }
  const valued = new Map<string, (Pick & { value: Prisma.Decimal })[]>()
  for (const line of order.lines) {
    const selected = picks.filter((p) => p.salesOrderLineId === line.id)
    if (!selected.length) continue
    const level = await tx.inventoryLevel.findUniqueOrThrow({
      where: { itemId_locationId: { itemId: line.itemId, locationId: order.locationId } },
    })
    if (
      level.quantityOnHand.lt(line.quantity) ||
      level.quantityReserved.lt(line.quantity) ||
      level.totalValue.lt(0)
    )
      throw new ConflictError("The site stock and reserved trade quantities require review.")
    const total = level.totalValue.times(line.quantity).div(level.quantityOnHand).toDecimalPlaces(2)
    let cumulativeQty = new Prisma.Decimal(0)
    let cumulativeValue = new Prisma.Decimal(0)
    valued.set(
      line.id,
      selected.map((pick) => {
        cumulativeQty = cumulativeQty.plus(pick.quantity)
        const allocated = total.times(cumulativeQty).div(line.quantity).toDecimalPlaces(2)
        const value = allocated.minus(cumulativeValue)
        cumulativeValue = allocated
        return { ...pick, value }
      }),
    )
  }
  return valued
}

async function transitionHeldSerial(tx: Tx, order: Order, pick: Pick, status: "AVAILABLE" | "SOLD") {
  if (!pick.serialId) return
  const updated = await tx.serialNumber.updateMany({
    where: {
      id: pick.serialId,
      organizationId: order.organizationId,
      locationId: order.locationId,
      itemId: pick.itemId,
      status: "RESERVED",
      inTransitTransferLineId: null,
    },
    data: { status },
  })
  if (updated.count !== 1) throw new ConflictError("The reserved serial is no longer in this site's custody.")
}

export async function consumeTradePick(
  tx: Tx,
  order: Order,
  pick: Pick & { value: Prisma.Decimal },
  movementId: string,
) {
  await transitionHeldSerial(tx, order, pick, "SOLD")
  const updated =
    await tx.$executeRaw`UPDATE delivery_tracked_picks SET state='ISSUED',"issueMovementId"=${movementId},"issuedValue"=${pick.value}
    WHERE id=${pick.id} AND "organizationId"=${order.organizationId} AND state='RESERVED'`
  if (updated !== 1) throw new ConflictError("The trade pick was already consumed or released.")
}

export async function releaseTradePicks(tx: Tx, order: Order) {
  await lockTransferItemPoliciesInTx(
    tx,
    { ...order, fromLocationId: order.locationId, toLocationId: order.locationId },
    order.lines,
  )
  for (const pick of await readDeliveryPicks(tx, order)) {
    await transitionHeldSerial(tx, order, pick, "AVAILABLE")
    if (
      (await tx.$executeRaw`UPDATE delivery_tracked_picks SET state='RELEASED' WHERE id=${pick.id} AND "organizationId"=${order.organizationId} AND state='RESERVED'`) !==
      1
    )
      throw new ConflictError("Only an active trade pick can be released.")
  }
}

export async function linkTradePicksToInvoice(
  tx: Tx,
  order: Order,
  billingOutcomeId: string,
  issued: Pick[],
) {
  if (issued.some((p) => p.state !== "ISSUED" || p.billingLineId))
    throw new ConflictError("The trade issue history already changed.")
  if (!issued.length) return
  const changed = await tx.$executeRaw(Prisma.sql`UPDATE delivery_tracked_picks p SET "billingLineId" = b.id
    FROM delivery_billing_lines b WHERE p.id IN (${Prisma.join(issued.map((p) => p.id))}) AND p.state='ISSUED'
      AND p."billingLineId" IS NULL AND p."organizationId"=${order.organizationId} AND b."organizationId"=p."organizationId"
      AND b."billingOutcomeId"=${billingOutcomeId} AND b."salesOrderLineId"=p."salesOrderLineId" AND b."itemId"=p."itemId"`)
  if (changed !== issued.length)
    throw new ConflictError("Every issued trade pick must reconcile to its own invoice line.")
}
