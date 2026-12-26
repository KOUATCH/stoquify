import "server-only"

import { Prisma } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"

type DonorLine = { itemId: string; quantity: Prisma.Decimal }
type TransferLine = { id: string; itemId: string; requestedQuantity: Prisma.Decimal }
type NativeTransfer = {
  id: string
  organizationId: string
  transferNumber: string
  createdById: string | null
  fromLocationId: string
  toLocationId: string
  expectedDate: Date | null
  lines: readonly TransferLine[]
}

export async function lockReplenishmentDonorSitesInTx(
  tx: Prisma.TransactionClient, organizationId: string, donorLocationId: string, itemIds: readonly string[],
) {
  const keys = [...new Set(itemIds)].map(itemId => JSON.stringify(["site-shortage-draft", organizationId, itemId, donorLocationId])).sort()
  for (const key of keys) {
    await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`)
  }
}

export async function assertReplenishmentDonorCapacityInTx(tx: Prisma.TransactionClient, input: {
  organizationId: string
  donorLocationId: string
  lines: readonly DonorLine[]
  excludeTransferId?: string
}) {
  const { organizationId, donorLocationId, lines } = input
  const itemIds = lines.map(line => line.itemId).sort()
  if (!itemIds.length || new Set(itemIds).size !== itemIds.length || lines.some(line => !line.quantity.isFinite() || line.quantity.lte(0))) {
    throw new BusinessRuleError("Review the replenishment transfer items and quantities.")
  }
  await lockReplenishmentDonorSitesInTx(tx, organizationId, donorLocationId, itemIds)
  // Match native custody's item-before-stock lock order and keep the inherited threshold stable.
  const items = await tx.$queryRaw<{ id: string; reorderLevel: string }[]>(Prisma.sql`
    SELECT id, "reorderLevel"::text AS "reorderLevel" FROM items
    WHERE "organizationId" = ${organizationId} AND id IN (${Prisma.join(itemIds)})
      AND "isActive" AND "trackInventory" AND NOT "isDiscontinued" AND "deletedAt" IS NULL
    ORDER BY id FOR SHARE`)
  const levels = await tx.$queryRaw<{ itemId: string; available: string; reorderPoint: string; mode: "INHERIT" | "OVERRIDE" | null }[]>(Prisma.sql`
    SELECT v."itemId", v."quantityAvailable"::text AS available, v."reorderPoint"::text AS "reorderPoint",
      v."reorderPointMode"::text AS mode FROM inventory_levels v JOIN locations s ON s.id = v."locationId"
    WHERE s."organizationId" = ${organizationId} AND s.id = ${donorLocationId} AND s."isActive" AND s."deletedAt" IS NULL
      AND v."itemId" IN (${Prisma.join(itemIds)}) ORDER BY v."itemId" FOR UPDATE OF v`)
  const claims = await tx.$queryRaw<{ itemId: string; quantity: string; allPositive: boolean }[]>(Prisma.sql`
    SELECT l."itemId", SUM(l."requestedQuantity")::text AS quantity, bool_and(l."requestedQuantity" > 0) AS "allPositive"
    FROM stock_transfer_lines l JOIN stock_transfers t ON t.id = l."transferId"
    WHERE t."organizationId" = ${organizationId} AND t."fromLocationId" = ${donorLocationId}
      AND t."deletedAt" IS NULL AND t.status IN ('DRAFT', 'SUBMITTED', 'APPROVED')
      AND t.id IS DISTINCT FROM ${input.excludeTransferId ?? null}::text AND l."itemId" IN (${Prisma.join(itemIds)})
    GROUP BY l."itemId"`)

  const itemDefaults = new Map(items.map(item => [item.id, new Prisma.Decimal(item.reorderLevel)]))
  const stockLevels = new Map(levels.map(level => [level.itemId, level]))
  const openClaims = new Map(claims.map(claim => [claim.itemId, claim]))
  for (const line of lines) {
    const level = stockLevels.get(line.itemId), itemDefault = itemDefaults.get(line.itemId)
    if (!level || !itemDefault) throw new BusinessRuleError("The replenishment donor stock is unavailable. Review the transfer again.")
    const sitePoint = new Prisma.Decimal(level.reorderPoint)
    const floor = level.mode === "INHERIT" ? itemDefault : level.mode === "OVERRIDE" || (level.mode === null && sitePoint.gt(0)) ? sitePoint : null
    if (!floor || !floor.isFinite() || floor.lt(0)) throw new BusinessRuleError("Confirm the replenishment donor reorder point before continuing.")
    const available = new Prisma.Decimal(level.available)
    const claim = openClaims.get(line.itemId)
    const claimed = new Prisma.Decimal(claim?.quantity ?? 0)
    if (!available.isFinite() || !claimed.isFinite() || (claim && !claim.allPositive)) throw new BusinessRuleError("Review the donor stock and open transfer claims before continuing.")
    if (available.minus(claimed).minus(line.quantity).lt(floor)) {
      throw new ConflictError("The transfer would leave its donor below the reorder point after open claims. Review the quantities or donor site.")
    }
  }
}

type GroupedRequest = {
  id: string; locationId: string; actorId: string; documentNumber: string; lineCount: number; requestHash: string; reviewedInput: unknown
}

const reviewedTransfer = z.object({
  fromLocationId: z.string(), locationId: z.string(), expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  lines: z.array(z.object({ itemId: z.string(), quantity: z.string().regex(/^\d{1,9}(?:\.\d{1,3})?$/) })).min(1).max(100),
})
const lineTerms = z.object({ nativeLineId: z.string(), fromLocationId: z.string(), expectedDate: z.string() })

async function groupedTransferRequest(tx: Prisma.TransactionClient, organizationId: string, transferId: string) {
  const [schema] = await tx.$queryRaw<{ ready: boolean }[]>(Prisma.sql`SELECT to_regclass('site_shortage_draft_requests') IS NOT NULL AS ready`)
  if (!schema?.ready) return null
  const [owner] = await tx.$queryRaw<GroupedRequest[]>(Prisma.sql`
    SELECT id, "locationId", "actorId", "documentNumber", "lineCount", "requestHash", "reviewedInput"
    FROM site_shortage_draft_requests WHERE "organizationId" = ${organizationId} AND "documentId" = ${transferId}
      AND kind = 'TRANSFER' AND grouped`)
  return owner ?? null
}

export async function denyLegacyGroupedReplenishmentPostingInTx(tx: Prisma.TransactionClient, organizationId: string, transferId: string) {
  if (await groupedTransferRequest(tx, organizationId, transferId)) {
    throw new BusinessRuleError("Use the reviewed transfer workflow to approve and dispatch this grouped replenishment.")
  }
}

export async function assertGroupedTransferDonorInTx(tx: Prisma.TransactionClient, transfer: NativeTransfer) {
  const owner = await groupedTransferRequest(tx, transfer.organizationId, transfer.id)
  if (!owner) return
  const source = reviewedTransfer.safeParse(owner.reviewedInput)
  const invalid = () => new ConflictError("The grouped transfer no longer matches its reviewed draft. Review or replace it before continuing.")
  if (!source.success || owner.locationId !== transfer.toLocationId || owner.documentNumber !== transfer.transferNumber ||
      owner.actorId !== transfer.createdById || source.data.locationId !== transfer.toLocationId ||
      source.data.fromLocationId !== transfer.fromLocationId ||
      new Date(`${source.data.expectedDate}T00:00:00Z`).getTime() !== transfer.expectedDate?.getTime() ||
      owner.lineCount !== transfer.lines.length || owner.lineCount !== source.data.lines.length) throw invalid()

  const decisions = await tx.$queryRaw<{ itemId: string; locationId: string; actorId: string; stockTransferId: string | null;
    nativeLineId: string | null; quantity: string; requestHash: string; terms: unknown }[]>(Prisma.sql`
    SELECT "itemId", "locationId", "actorId", "stockTransferId", "nativeLineId", quantity::text AS quantity,
      "requestHash", review->'groupTerms' AS terms FROM site_shortage_decisions
    WHERE "organizationId" = ${transfer.organizationId} AND "draftRequestId" = ${owner.id}`)
  const lockedLines = await tx.$queryRaw<TransferLine[]>(Prisma.sql`
    SELECT id, "itemId", "requestedQuantity" FROM stock_transfer_lines
    WHERE "transferId" = ${transfer.id} ORDER BY id FOR SHARE`)
  if (decisions.length !== owner.lineCount || lockedLines.length !== owner.lineCount) throw invalid()

  const originalByItem = new Map(source.data.lines.map(line => [line.itemId, line.quantity]))
  const decisionsByItem = new Map(decisions.map(decision => [decision.itemId, decision]))
  const lockedById = new Map(lockedLines.map(line => [line.id, line]))
  if (originalByItem.size !== owner.lineCount || decisionsByItem.size !== owner.lineCount) throw invalid()
  for (const line of transfer.lines) {
    const decision = decisionsByItem.get(line.itemId), original = originalByItem.get(line.itemId), locked = lockedById.get(line.id)
    const terms = lineTerms.safeParse(decision?.terms)
    if (!original || !locked || locked.itemId !== line.itemId || !locked.requestedQuantity.eq(line.requestedQuantity) || !decision ||
        decision.stockTransferId !== transfer.id || decision.nativeLineId !== line.id || decision.locationId !== transfer.toLocationId ||
        decision.actorId !== transfer.createdById || decision.requestHash !== owner.requestHash ||
        !line.requestedQuantity.eq(original) || !line.requestedQuantity.eq(decision.quantity) || !terms.success ||
        terms.data.nativeLineId !== line.id || terms.data.fromLocationId !== transfer.fromLocationId ||
        terms.data.expectedDate !== source.data.expectedDate) throw invalid()
  }
  await assertReplenishmentDonorCapacityInTx(tx, { organizationId: transfer.organizationId, donorLocationId: transfer.fromLocationId,
    lines: transfer.lines.map(line => ({ itemId: line.itemId, quantity: line.requestedQuantity })), excludeTransferId: transfer.id })
}
