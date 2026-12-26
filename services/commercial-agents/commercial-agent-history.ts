import { Prisma } from "@prisma/client"
import type { z } from "zod"
import { corrections, effectiveSettlement } from "./commercial-agent-revisions"
import { db } from "@/prisma/db"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { CommercialAgentArchive } from "./commercial-agent.contracts"
import type { commercialArchiveSchema } from "./commercial-agent.schemas"
import { assertCommercialAgentSite, commercialAgentSettlementScope } from "./commercial-agent-access"
import { dispositionTotal, heldSettlementFilter } from "./commercial-agent.service"

type Access = { siteIds: string[] | null; organizationId: string; userId: string; readAllSettlements: boolean; readSettlements: boolean; review: boolean }
type Filters = z.output<typeof commercialArchiveSchema>
const limit = 40
const dateOnly = (value: Date) => value.toISOString().slice(0, 10)
const linkedSettlement = { select: {
  reference: true, submittedById: true, locationId: true,
  lines: { select: { dispatchLine: { select: { dispatch: { select: { sourceLocationId: true } } } } } },
} } as const
export const settlementInclude = {
  changes: corrections,
  shortageSource: { select: { reversals: { where: { status: { in: ["PENDING", "APPROVED"] } }, select: { status: true, reference: true } } } },
  replaces: linkedSettlement, replacement: linkedSettlement,
  lines: { include: { dispatchLine: { include: { dispatch: { select: { reference: true, sourceLocationId: true } } } } }, orderBy: { dispatchLineId: "asc" } },
} satisfies Prisma.CommercialAgentSettlementInclude

// The work queue includes every open dispatch, submission and unresolved exception.
// Archive filters apply to complete documents. Totals cover every matching approval, independent of pagination.
export async function readAgentHistory(access: Access, filters?: Filters, client = db): Promise<CommercialAgentArchive> {
  const { organizationId, readAllSettlements, readSettlements, userId } = access
  if (filters?.locationId) assertCommercialAgentSite(access.siteIds, filters.locationId)
  const sites = filters?.locationId ?? (access.siteIds ? { in: access.siteIds } : undefined)
  const authorized = commercialAgentSettlementScope(access.siteIds)
  const scope = { organizationId, ...(filters?.agentId ? { agentId: filters.agentId } : {}),
    ...(filters?.dateTo ? { businessDate: { ...(filters.businessDate && { gte: new Date(filters.businessDate) }), lte: new Date(filters.dateTo) } }
      : filters?.businessDate ? { businessDate: new Date(filters.businessDate) } : {}) }
  const search = filters?.search && { contains: filters.search, mode: "insensitive" as const }
  const trace = search ? [{ sku: search }, { itemName: search }, { batchNumber: search }, { serialNumber: search }] : []
  const dispatchScope: Prisma.CommercialAgentDispatchWhereInput = {
    ...scope, sourceLocationId: sites,
    ...(filters?.status ? { lines: { some: { settlementLines: { some: { settlement: { ...authorized, status: filters.status,
      ...(readAllSettlements ? {} : { submittedById: userId }) } } } } } } : {}),
    ...(!filters ? { OR: [{ lines: { some: { remainingQuantity: { gt: 0 } } } }, { businessDate: { gte: new Date(Date.now() - 14 * 86400000) } }] }
      : search ? { OR: [{ reference: search }, { lines: { some: { OR: trace } } }] } : {}),
  }
  const settlementScope: Prisma.CommercialAgentSettlementWhereInput = {
    ...scope, ...authorized, locationId: sites, status: filters?.status, ...(readAllSettlements ? {} : { submittedById: userId }),
    ...(search ? { OR: [{ reference: search }, { cashReceiptReference: search },
      { lines: { some: { dispatchLine: { OR: [...trace, { dispatch: { reference: search } }] } } } }] } : {}),
  }
  const page: { skip?: number; take?: number } = filters ? { skip: filters.page * limit, take: limit + 1 } : {}
  const orderBy = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.CommercialAgentDispatchOrderByWithRelationInput[]
  return client.$transaction(async tx => {
    const dispatches = filters?.status && !readSettlements ? [] : await tx.commercialAgentDispatch.findMany({
      where: dispatchScope, orderBy, ...page, include: { lines: { orderBy: [{ sku: "asc" }, { id: "asc" }] } },
    })
    const settlements = readSettlements ? await tx.commercialAgentSettlement.findMany({
      where: { ...settlementScope, ...(filters ? {} : { status: { not: "SUBMITTED" as const } }) },
      orderBy, take: limit, ...page, include: settlementInclude,
    }) : []
    const open = readSettlements && !filters ? await tx.commercialAgentSettlement.findMany({
      where: { ...settlementScope, OR: [...heldSettlementFilter.OR, { status: "APPROVED", exceptionNote: { not: null }, resolvedAt: null }] },
      orderBy, include: settlementInclude,
    }) : []
    const totals = readSettlements && filters && (!filters.status || filters.status === "APPROVED") ? await tx.commercialAgentSettlement.groupBy({
      by: ["currency"], where: { ...settlementScope, status: "APPROVED" },
      _sum: { salesTotal: true, referenceTotal: true, declaredCash: true, countedCash: true }, _count: true,
    }) : []
    const deltas = totals.length ? await tx.commercialAgentChange.groupBy({
      by: ["settlementId"], where: { organizationId, ...corrections.where, settlement: { ...settlementScope, status: "APPROVED" } },
      _sum: { salesDelta: true, declaredDelta: true },
    }) : []
    const currencies = deltas.length ? await tx.commercialAgentSettlement.findMany({
      where: { organizationId, id: { in: deltas.map(d => d.settlementId) } }, select: { id: true, currency: true },
    }) : []
    const currency = new Map(currencies.map(row => [row.id, row.currency]))
    for (const delta of deltas) {
      const total = totals.find(t => t.currency === currency.get(delta.settlementId))
      if (total) {
        total._sum.salesTotal = total._sum.salesTotal!.plus(delta._sum.salesDelta ?? 0)
        total._sum.declaredCash = total._sum.declaredCash!.plus(delta._sum.declaredDelta ?? 0)
      }
    }
    const visible = filters ? dispatches.slice(0, limit) : dispatches
    const pending = await tx.commercialAgentSettlementLine.findMany({ where: {
      organizationId, settlement: { ...heldSettlementFilter, organizationId },
      dispatchLine: { dispatchId: { in: visible.map(d => d.id) } },
    } })
    const recalled = await tx.commercialAgentRecall.findMany({ where: { organizationId,
      itemId: { in: visible.flatMap(d => d.lines.map(line => line.itemId)) },
    }, select: { itemId: true, batchNumber: true } })
    const held = new Map<string, Prisma.Decimal>()
    for (const line of pending) held.set(line.dispatchLineId, (held.get(line.dispatchLineId) ?? new Prisma.Decimal(0)).plus(dispositionTotal(line)))
    const selected = new Map([...open, ...settlements.slice(0, limit)].map(s => [s.id, s]))
    return {
      historyScope: hashBusinessPayload(access),
      hasMore: Boolean(filters && (settlements.length > limit || dispatches.length > limit)),
      totals: totals.map(({ currency, _sum, _count }) => ({ currency, count: _count,
        salesTotal: String(_sum.salesTotal ?? 0), referenceTotal: String(_sum.referenceTotal ?? 0),
        declaredCash: String(_sum.declaredCash ?? 0), countedCash: String(_sum.countedCash ?? 0),
      })),
      dispatches: visible.map(({ id, agentId, actorId, sourceLocationId, businessDate, reference, lines, createdAt, stockEventId, notes, acknowledgement, currency }) => ({
        id, agentId, actorId, sourceLocationId, notes, acknowledgement, currency, businessDate: dateOnly(businessDate), reference, createdAt: createdAt.toISOString(), stockEventId,
        lines: lines.map(({ id, itemId, itemName, sku, unitLabel, quantity, remainingQuantity, unitPrice, batchNumber, serialNumber, expiryDate, baseUnit, conversionRate }) => ({
          baseUnit, conversionRate: conversionRate?.toString() ?? null,
          id, itemId, itemName, sku, unitLabel, quantity: quantity.toString(), remainingQuantity: remainingQuantity.toString(), unitPrice: unitPrice.toString(),
          recalled: recalled.some(r => r.batchNumber === batchNumber && r.itemId === itemId),
          batchNumber, serialNumber, expiryDate: expiryDate && dateOnly(expiryDate),
          availableQuantity: Prisma.Decimal.max(0, remainingQuantity.minus(held.get(id) ?? 0)).toString(),
        })),
      })),
      settlements: [...selected.values()].map(s => settlementView(s, access)),
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}


export function settlementView(original: Prisma.CommercialAgentSettlementGetPayload<{ include: typeof settlementInclude }>,
  { readAllSettlements, userId, siteIds }: Pick<Access, "readAllSettlements" | "userId" | "siteIds">) {
  const s = effectiveSettlement(original)
  // A correction can omit a dispatch that had no physical return on the rejected slip.
  const visibleReference = (link: typeof original.replaces) => link && (readAllSettlements || link.submittedById === userId)
    && (!siteIds || (siteIds.includes(link.locationId) && link.lines.every(line => siteIds.includes(line.dispatchLine.dispatch.sourceLocationId))))
    ? link.reference : undefined
  return {
    approvedCorrections: s.changes.length,
    reversalReference: s.shortageSource?.reversals.find(r => r.status === "APPROVED")?.reference,
    id: s.id, agentId: s.agentId, locationId: s.locationId, businessDate: dateOnly(s.businessDate), reference: s.reference,
    declaredCash: String(s.declaredCash), countedCash: String(s.countedCash), cashReceiptReference: s.cashReceiptReference,
    salesTotal: String(s.salesTotal), referenceTotal: String(s.referenceTotal), currency: s.currency, status: s.status,
    exceptionNote: s.exceptionNote, reviewNote: s.reviewNote, submittedById: s.submittedById,
    reviewedById: s.reviewedById, reviewedAt: s.reviewedAt?.toISOString() ?? null, createdAt: s.createdAt.toISOString(),
    evidenceReference: s.evidenceReference, isCancelled: s.isCancelled,
    awaitingCorrection: s.status === "REJECTED" && !s.isCancelled && !s.replacement,
    returnsInspected: s.returnsInspected, stockEventId: s.stockEventId, resolutionNote: s.resolutionNote,
    resolvedAt: s.resolvedAt?.toISOString() ?? null, resolvedById: s.resolvedById,
    replacesReference: visibleReference(s.replaces),
    replacementReference: visibleReference(s.replacement) ?? (s.replacement ? "—" : undefined),
    lines: s.lines.map(({ id, dispatchLineId, dispatchLine: d, soldQuantity, saleableQuantity, damagedQuantity, expiredQuantity, qualityQuantity, awaitingQuantity, missingQuantity, lineAmount }) => ({
      id, dispatchLineId, itemName: d.itemName, sku: d.sku, unitLabel: d.unitLabel, unitPrice: String(d.unitPrice), dispatchReference: d.dispatch.reference,
      batchNumber: d.batchNumber, serialNumber: d.serialNumber, expiryDate: d.expiryDate && dateOnly(d.expiryDate),
      soldQuantity: String(soldQuantity), saleableQuantity: String(saleableQuantity), damagedQuantity: String(damagedQuantity),
      qualityQuantity: String(qualityQuantity), awaitingQuantity: String(awaitingQuantity), expiredQuantity: String(expiredQuantity), missingQuantity: String(missingQuantity), lineAmount: String(lineAmount),
    })),
  }
}
