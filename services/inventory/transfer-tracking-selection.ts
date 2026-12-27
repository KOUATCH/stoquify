import { Prisma } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { TransferItemPolicy } from "./transfer-item-custody-policy"

const quantity = z.number().finite().positive().refine(
  value => new Prisma.Decimal(value).decimalPlaces() <= 3, "Use at most three decimal places",
)
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(value + "T00:00:00Z")
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}, "Invalid expiry date")

export const transferSelectionLine = z.object({
  lineId: z.string().min(1),
  quantity,
  allocations: z.array(z.object({
    quantity,
    serialNumbers: z.array(z.string().trim().min(1).max(250)).min(1).max(500).optional(),
    batchNumber: z.string().trim().min(1).max(250).optional(),
    expiryDate: date.optional(),
  }).strict()).min(1).max(500).optional(),
}).strict()
type Tx = Prisma.TransactionClient
export type SelectionLine = z.infer<typeof transferSelectionLine>
export type SelectionGroup = NonNullable<SelectionLine["allocations"]>[number]
export type TrackingScope = { id: string; organizationId: string; fromLocationId: string; toLocationId: string }
type SubmissionScope = TrackingScope & { lines: { id: string; itemId: string; requestedQuantity: Prisma.Decimal }[] }
export type SourceGroup = { selection: SelectionGroup; serials: { id: string; serialNumber: string }[] }

export function validateSelectionLine(line: SelectionLine) {
  if (!line.allocations) throw new BusinessRuleError("Enter the identities for this transfer line.")
  const groups = new Set<string>()
  const serials = new Set<string>()
  let total = new Prisma.Decimal(0)
  for (const group of line.allocations) {
    if (!group.serialNumbers?.length && !group.batchNumber && !group.expiryDate)
      throw new BusinessRuleError("A custody allocation needs a serial, lot or expiry.")
    if (group.serialNumbers && group.serialNumbers.length !== group.quantity)
      throw new BusinessRuleError("Select one distinct serial for each unit.")
    // A lot-only quantity has one unambiguous receipt allocation per line.
    if (!group.serialNumbers) {
      const key = JSON.stringify([group.batchNumber, group.expiryDate])
      if (groups.has(key)) throw new BusinessRuleError("Combine repeated lot and expiry quantities on this line.")
      groups.add(key)
    }
    for (const serial of group.serialNumbers ?? []) {
      if (serials.has(serial)) throw new BusinessRuleError("A serial cannot be selected twice.")
      serials.add(serial)
    }
    total = total.plus(group.quantity)
  }
  if (!total.eq(line.quantity)) throw new BusinessRuleError("The selected identities must equal the line quantity.")
  return line.allocations
}

export function custodySelectionScopeHash(transfer: SubmissionScope) {
  return hashBusinessPayload({
    organizationId: transfer.organizationId, transferId: transfer.id,
    fromLocationId: transfer.fromLocationId, toLocationId: transfer.toLocationId,
    lines: transfer.lines.map(line => ({ lineId: line.id, itemId: line.itemId, quantity: line.requestedQuantity.toString() }))
      .sort((a, b) => a.lineId.localeCompare(b.lineId)),
  })
}

export async function readCustodySubmission(tx: Tx, transfer: SubmissionScope) {
  const event = await tx.businessEvent.findFirst({
    where: { organizationId: transfer.organizationId, sourceType: "STOCK_TRANSFER", sourceId: transfer.id,
      eventType: "stock.transfer.submitted", status: "APPLIED" },
    orderBy: [{ recordedAt: "desc" }, { id: "desc" }],
    select: { id: true, actorId: true, payload: true, payloadHash: true, metadata: true },
  })
  const parsed = z.object({ lines: z.array(transferSelectionLine) }).safeParse(event?.payload)
  const stamp = z.object({ custodyScopeHash: z.string() }).safeParse(event?.metadata)
  if (!stamp.success && (!parsed.success || !parsed.data.lines.some(line => line.allocations))) return null
  if (!parsed.success || !event?.actorId || hashBusinessPayload(event.payload) !== event.payloadHash ||
      !stamp.success || custodySelectionScopeHash(transfer) !== stamp.data.custodyScopeHash)
    throw new ConflictError("The submitted custody evidence cannot be verified.")
  return { lines: parsed.data.lines, actorId: event.actorId,
    binding: { custodySubmissionId: event.id, custodySubmissionHash: event.payloadHash } }
}

export async function requireApprovedCustodySubmission(
  tx: Tx, transfer: TrackingScope & { approvedById: string | null }, submission: NonNullable<Awaited<ReturnType<typeof readCustodySubmission>>>,
) {
  const approval = await tx.businessEvent.findFirst({
    where: { organizationId: transfer.organizationId, sourceType: "STOCK_TRANSFER", sourceId: transfer.id,
      eventType: "stock.transfer.approved", status: "APPLIED" },
    orderBy: [{ recordedAt: "desc" }, { id: "desc" }], select: { actorId: true, metadata: true },
  })
  const meta = z.object({ custodySubmissionId: z.string(), custodySubmissionHash: z.string() }).safeParse(approval?.metadata)
  if (!meta.success || meta.data.custodySubmissionId !== submission.binding.custodySubmissionId ||
      meta.data.custodySubmissionHash !== submission.binding.custodySubmissionHash ||
      approval?.actorId !== transfer.approvedById || approval?.actorId === submission.actorId)
    throw new BusinessRuleError("The selected identities require independent approval before dispatch.")
}

export async function validateTransferSourceGroups(
  tx: Tx, transfer: TrackingScope, line: SelectionLine, policy: TransferItemPolicy, now: Date,
  reserved: { lots: Map<string, Prisma.Decimal>; serials: Set<string> },
  ownTradeReservationId?: string,
): Promise<SourceGroup[]> {
  const groups = validateSelectionLine(line)
  const where = { organizationId: transfer.organizationId, itemId: policy.id, locationId: transfer.fromLocationId }
  const serials = groups.flatMap(group => group.serialNumbers ?? [])
  for (const serial of serials) {
    if (reserved.serials.has(serial)) throw new BusinessRuleError("A serial cannot be assigned to two transfer lines.")
    reserved.serials.add(serial)
  }
  const records = await tx.serialNumber.findMany({
    where: { ...where, status: ownTradeReservationId ? "RESERVED" : "AVAILABLE", serialNumber: { in: serials } },
    select: { id: true, serialNumber: true, batchNumber: true, expiryDate: true },
  })
  const available = new Map(records.map(row => [row.serialNumber, row]))
  if (records.length !== serials.length) throw new ConflictError("A selected serial is unavailable at the source site.")
  if (serials.length) {
    const latest = await tx.$queryRaw<{ serial: string; locationId: string; itemId: string; quantity: Prisma.Decimal; ambiguous: boolean }[]>(Prisma.sql`
      WITH latest AS (
        SELECT DISTINCT ON (s.serial) s.serial, m.*
        FROM inventory_transactions m CROSS JOIN LATERAL unnest(m."serialNumbers") s(serial)
        WHERE m."organizationId" = ${transfer.organizationId}
          AND m."serialNumbers" && ARRAY[${Prisma.join(serials)}]::text[] AND s.serial IN (${Prisma.join(serials)})
        ORDER BY s.serial, m."effectiveAt" DESC, m."recordedAt" DESC, m.id DESC
      )
      SELECT p.serial, p."locationId", p."itemId", p.quantity, EXISTS (
        SELECT 1 FROM inventory_transactions m WHERE m."organizationId" = p."organizationId"
          AND m."itemId" = p."itemId" AND m."locationId" = p."locationId"
          AND m.quantity < 0 AND COALESCE(cardinality(m."serialNumbers"), 0) < -m.quantity
          AND (m."batchNumber" IS NULL OR m."batchNumber" IS NOT DISTINCT FROM p."batchNumber")
          AND (m."expiryDate" IS NULL OR m."expiryDate" IS NOT DISTINCT FROM p."expiryDate")
          AND (m."effectiveAt", m."recordedAt", m.id) > (p."effectiveAt", p."recordedAt", p.id)
      ) AS ambiguous FROM latest p
    `)
    if (latest.length !== serials.length || latest.some(m => m.ambiguous || m.locationId !== where.locationId || m.itemId !== where.itemId || m.quantity.lte(0)))
      throw new BusinessRuleError("The serial movement history does not confirm source custody.")
  }
  // A disabled policy cannot discard identities that are still registered at this source.
  const liveSerials = await tx.serialNumber.count({ where: { ...where, status: { in: ["AVAILABLE", "RESERVED", "DAMAGED", "EXPIRED"] } } })
  const hasSerials = policy.trackSerialNumbers || liveSerials > 0
  const source = await tx.inventoryLevel.findUnique({ where: { itemId_locationId: { itemId: policy.id, locationId: transfer.fromLocationId } },
    select: { quantityOnHand: true } })
  let separateQuarantine = 0
  if (source && source.quantityOnHand.lt(liveSerials)) {
    const [schema] = await tx.$queryRaw<{ installed: boolean }[]>`SELECT to_regclass('stock_transfer_damages') IS NOT NULL AS installed`
    if (schema.installed) {
      const [quarantine] = await tx.$queryRaw<{ count: number }[]>`
        SELECT COUNT(DISTINCT s.id)::int AS count FROM stock_transfer_damages d
        JOIN stock_transfer_allocations a ON (a."organizationId",a."itemId",a.id)=(d."organizationId",d."itemId",d."allocationId")
        JOIN serial_numbers s ON (s."organizationId",s."itemId",s.id)=(a."organizationId",a."itemId",a."serialId")
        WHERE d."organizationId"=${where.organizationId} AND d."itemId"=${where.itemId}
          AND d."destinationLocationId"=${where.locationId} AND s."locationId"=${where.locationId}
          AND s.status='DAMAGED' AND d.status IN ('QUARANTINED','DISCARD_REQUESTED')
      `
      separateQuarantine = quarantine.count
    }
  }
  if (!source || source.quantityOnHand.lt(liveSerials - separateQuarantine))
    throw new BusinessRuleError("Reconcile the source serial register and on-hand stock before dispatch.")
  if (groups.some(group => group.batchNumber || group.expiryDate)) {
    const [balance] = await tx.$queryRaw<{ quantity: Prisma.Decimal }[]>`
      SELECT COALESCE(SUM(open.quantity), 0)::numeric AS quantity FROM (
        SELECT SUM(quantity) AS quantity FROM inventory_transactions
        WHERE "organizationId" = ${transfer.organizationId} AND "itemId" = ${policy.id}
          AND "locationId" = ${transfer.fromLocationId} AND ("batchNumber" IS NOT NULL OR "expiryDate" IS NOT NULL)
        GROUP BY "batchNumber", "expiryDate" HAVING SUM(quantity) > 0
      ) AS open
    `
    if (balance.quantity.gt(source.quantityOnHand)) throw new BusinessRuleError("Reconcile the source lot balances with on-hand stock before dispatch.")
  }
  const result: SourceGroup[] = []
  for (const selection of groups) {
    if ((hasSerials && !selection.serialNumbers) || (policy.trackBatches && !selection.batchNumber) ||
        (policy.trackExpiry && !selection.expiryDate)) throw new BusinessRuleError("Enter all required serial, lot and expiry identities.")
    if (selection.expiryDate && selection.expiryDate < now.toISOString().slice(0, 10)) throw new BusinessRuleError("Expired stock cannot be dispatched.")
    const batchNumber = selection.batchNumber ?? null
    const expiryDate = selection.expiryDate ? new Date(selection.expiryDate + "T00:00:00Z") : null
    const picked = (selection.serialNumbers ?? []).map(sn => available.get(sn)!)
    if (picked.some(row => row.batchNumber !== batchNumber || (row.expiryDate?.getTime() ?? null) !== (expiryDate?.getTime() ?? null)))
      throw new BusinessRuleError("The selected lot or expiry does not match the serial register.")
    if (batchNumber || expiryDate) {
      const key = JSON.stringify([policy.id, batchNumber, selection.expiryDate])
      const required = (reserved.lots.get(key) ?? new Prisma.Decimal(0)).plus(selection.quantity)
      reserved.lots.set(key, required)
      const sum = await tx.inventoryTransaction.aggregate({ where: { ...where, batchNumber, expiryDate }, _sum: { quantity: true } })
      const [schema] = await tx.$queryRaw<{ installed: boolean }[]>`SELECT to_regclass('delivery_tracked_picks') IS NOT NULL AS installed`
      let committed = new Prisma.Decimal(0)
      if (schema.installed) {
        const [held] = await tx.$queryRaw<{ quantity: Prisma.Decimal }[]>`
          SELECT COALESCE(SUM(p.quantity),0) AS quantity FROM delivery_tracked_picks p
          JOIN delivery_reservation_lines r ON r.id = p."reservationLineId"
          WHERE p."organizationId" = ${where.organizationId} AND p."itemId" = ${where.itemId}
            AND p."locationId" = ${where.locationId} AND p.state = 'RESERVED'
            AND p."batchNumber" IS NOT DISTINCT FROM ${batchNumber}::text
            AND p."expiryDate" IS NOT DISTINCT FROM ${selection.expiryDate ?? null}::date
            AND r."reservationId" IS DISTINCT FROM ${ownTradeReservationId ?? null}::text
        `
        committed = held.quantity
      }
      if (!sum._sum.quantity || sum._sum.quantity.minus(committed).lt(required)) throw new BusinessRuleError("The source has insufficient unreserved posted quantity for this lot and expiry.")
      if (!selection.serialNumbers) {
        // An anonymous issue can consume this lot even if an unrelated receipt later restores the SKU total.
        // Only inspect this lot's currently open cycle; an exhausted earlier cycle has no remaining units.
        const [check] = await tx.$queryRaw<{ ambiguous: boolean }[]>`
          WITH scoped AS (
            SELECT * FROM inventory_transactions WHERE "organizationId" = ${where.organizationId}
              AND "itemId" = ${where.itemId} AND "locationId" = ${where.locationId}
          ), lots AS (
            SELECT m.*, SUM(quantity) OVER (ORDER BY "effectiveAt", "recordedAt", id) AS running
            FROM scoped m WHERE "batchNumber" IS NOT DISTINCT FROM ${batchNumber}::text
              AND "expiryDate" IS NOT DISTINCT FROM ${selection.expiryDate ?? null}::date::timestamp
          ), origin AS (
            SELECT * FROM lots WHERE quantity > 0 AND running = quantity
            ORDER BY "effectiveAt" DESC, "recordedAt" DESC, id DESC LIMIT 1
          )
          SELECT NOT EXISTS(SELECT 1 FROM origin) OR EXISTS (
            SELECT 1 FROM scoped m CROSS JOIN origin p WHERE m.quantity < 0
              AND (m."batchNumber" IS NULL OR m."batchNumber" IS NOT DISTINCT FROM p."batchNumber")
              AND (m."expiryDate" IS NULL OR m."expiryDate" IS NOT DISTINCT FROM p."expiryDate")
              AND (m."batchNumber" IS DISTINCT FROM p."batchNumber" OR m."expiryDate" IS DISTINCT FROM p."expiryDate")
              AND (m."effectiveAt", m."recordedAt", m.id) > (p."effectiveAt", p."recordedAt", p.id)
          ) AS ambiguous
        `
        if (check.ambiguous) throw new BusinessRuleError("An unidentified issue may have consumed this lot. Reconcile custody before dispatch.")
      }
    }
    result.push({ selection, serials: picked })
  }
  return result
}
