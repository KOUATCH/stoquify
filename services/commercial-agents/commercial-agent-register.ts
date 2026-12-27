import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { commercialAgentSettlementScope } from "./commercial-agent-access"
import type { AgentDay } from "./commercial-agent.contracts"
import { dispositionTotal, heldSettlementFilter } from "./commercial-agent.service"
import { countRegisterIssues } from "./commercial-agent-exceptions"
import { corrections, effectiveTotals } from "./commercial-agent-revisions"

const D = Prisma.Decimal
type Access = { organizationId: string; userId: string; review: boolean; siteIds: string[] | null }

// Derive an as-of balance from retained documents, including agents who never visited the sales point.
// A pending disposition remains part of closing custody until the review transaction commits.
export async function readAgentRegister(access: Access, date: string, today: string, client = db) {
  if (date > today) throw new BusinessRuleError("Select a business date up to today.")
  const businessDate = new Date(date)
  const yesterday = new Date(businessDate.getTime() - 86400000)
  const { organizationId, userId, review, siteIds } = access
  return client.$transaction(async tx => {
    const records = await tx.commercialAgentDispatchLine.findMany({
      where: { organizationId, dispatch: { organizationId, sourceLocationId: siteIds ? { in: siteIds } : undefined, businessDate: { lte: businessDate } },
        OR: [{ remainingQuantity: { gt: 0 } }, { dispatch: { businessDate } },
          { settlementLines: { some: { settlement: { businessDate: { gte: businessDate }, status: "APPROVED" } } } }],
      },
      include: {
        dispatch: { select: { agentId: true, actorId: true, businessDate: true, reference: true, sourceLocationId: true, currency: true } },
        settlementLines: { where: { settlement: { organizationId, OR: [{ status: "APPROVED" }, ...heldSettlementFilter.OR] } },
          include: { settlement: { select: { businessDate: true, status: true, submittedById: true,
            shortageSource: { select: { id: true, reversals: { where: { status: "APPROVED" }, select: { id: true } } } } } } } },
      },
      orderBy: [{ sku: "asc" }, { id: "asc" }],
    })
    const ids = [...new Set(records.map(r => r.dispatch.agentId))]
    const scope = { organizationId, agentId: { in: ids } }
    // A carryover is agent-wide. A site can reconcile its own quantities without seeing another site's approval notes.
    const visibleLines = siteIds ? new Set(records.map(row => row.id)) : null
    const carry = (await tx.commercialAgentCarryover.findMany({ where: { ...scope, businessDate: { in: [yesterday, businessDate] } },
      include: { lines: { select: { dispatchLineId: true, quantity: true } } } }))
      .filter(c => !visibleLines || c.lines.some(line => visibleLines.has(line.dispatchLineId)))
    const authorized = new Map(carry.filter(c => c.businessDate < businessDate).flatMap(c => c.lines.map(l => [l.dispatchLineId, l.quantity] as const)))
    const recalls = await tx.commercialAgentRecall.findMany({ where: { organizationId, itemId: { in: [...new Set(records.map(r => r.itemId))] } } })
    const assignments = await tx.commercialAgentAssignment.findMany({ where: { ...scope, effectiveAt: { lte: new Date() } }, distinct: ["agentId"],
      orderBy: [{ effectiveAt: "desc" }, { id: "desc" }], select: { agentId: true, sourceLocationId: true,
        locationId: true, supervisor: { select: { name: true, id: true } } } })
    const supervisors = new Map(assignments.filter(a => !siteIds || ((a.sourceLocationId || a.locationId) &&
      (!a.sourceLocationId || siteIds.includes(a.sourceLocationId)) && (!a.locationId || siteIds.includes(a.locationId))))
      .map(a => [a.agentId, a.supervisor?.name ?? a.supervisor?.id]))
    const summaries = await tx.commercialAgentSettlement.findMany({ where: { ...scope, ...commercialAgentSettlementScope(siteIds),
      NOT: { shortageSource: { is: { reversals: { some: { status: "APPROVED" } } } } },
      OR: [{ status: "APPROVED", businessDate }, { AND: [heldSettlementFilter, { businessDate: { lte: businessDate } }] }] },
      select: { agentId: true, status: true, currency: true, businessDate: true, salesTotal: true, countedCash: true, declaredCash: true, changes: corrections },
    })
    const incidents = await countRegisterIssues(tx, organizationId, businessDate, siteIds, ids)
    const prior = new Set(carry.filter(c => c.businessDate < businessDate).map(c => c.agentId))
    const current = new Map(carry.filter(c => c.businessDate >= businessDate).map(c => [c.agentId, c]))
    const byAgent = new Map<string, AgentDay>()
    for (const record of records) {
      const { dispatch, id, sku, unitLabel, quantity, batchNumber, serialNumber, expiryDate } = record
      const { agentId, sourceLocationId, reference } = dispatch
      const sameDay = dispatch.businessDate.getTime() === businessDate.getTime()
      let opening = sameDay ? new D(0) : quantity
      let quality = new D(0), received = new D(0)
      const issued = sameDay ? quantity : new D(0)
      let sold = new D(0), restocked = new D(0), damaged = new D(0), expired = new D(0), missing = new D(0), pending = new D(0)
      let fromMissing = new D(0)
      let prepared = false
      for (const line of record.settlementLines) {
        const { status, businessDate: settled, submittedById } = line.settlement
        if (settled > businessDate || line.settlement.shortageSource?.reversals.length) continue
        if (settled.getTime() === businessDate.getTime() && submittedById === userId) prepared = true
        if (status !== "APPROVED") {
          pending = pending.plus(dispositionTotal(line))
          received = received.plus(line.saleableQuantity).plus(line.damagedQuantity)
        }
        // The first slip consumed the allocation. A supplemental slip uses the
        // missing pool, never the opening balance or today's dispatch again.
        else if (settled < businessDate) {
          if (!line.settlement.shortageSource) opening = opening.minus(dispositionTotal(line))
        }
        else {
          if (line.settlement.shortageSource) fromMissing = fromMissing.plus(dispositionTotal(line))
          sold = sold.plus(line.soldQuantity)
          restocked = restocked.plus(line.saleableQuantity)
          damaged = damaged.plus(line.damagedQuantity.minus(line.expiredQuantity).minus(line.qualityQuantity))
          quality = quality.plus(line.qualityQuantity)
          expired = expired.plus(line.expiredQuantity)
          missing = missing.plus(line.missingQuantity)
        }
      }
      if (opening.isZero() && issued.isZero() && fromMissing.isZero()) continue
      const closing = opening.plus(issued).plus(fromMissing).minus(sold).minus(restocked).minus(damaged).minus(quality).minus(expired).minus(missing)
      const recalled = recalls.some(r => r.itemId === record.itemId && r.batchNumber === batchNumber)
      const decision = current.get(agentId)
      const day: AgentDay = byAgent.get(agentId) ?? {
        agentId, businessDate: date, lines: [], canCarry: review && date === today && !decision, status: "ACCOUNTED",
        ...(decision && (!visibleLines || decision.lines.every(line => visibleLines.has(line.dispatchLineId)))
          ? { carryover: { reason: decision.reason, approvedById: decision.approvedById, approvedAt: decision.approvedAt.toISOString() } } : {}),
      }
      if (prepared || (closing.gt(0) && (recalled || dispatch.actorId === userId || (expiryDate && expiryDate.getTime() < businessDate.getTime() + 86400000)))) day.canCarry = false
      if (pending.gt(0)) day.status = "PENDING"
      else if (day.status !== "PENDING" && closing.gt(0)) {
        if (decision) day.status = "CARRIED"
        else if (date < today || (opening.gt(0) && !prior.has(agentId))) day.status = "OVERDUE"
        else if (day.status !== "OVERDUE") day.status = "OPEN"
      }
      day.lines.push({
        itemName: record.itemName, itemId: record.itemId, unitPrice: String(record.unitPrice), currency: dispatch.currency, recalled,
        issuedOn: dispatch.businessDate.toISOString().slice(0, 10), age: (businessDate.getTime() - dispatch.businessDate.getTime()) / 86400000,
        authorized: String(authorized.get(id) ?? 0), entrusted: String(opening.plus(issued)), quality: String(quality),
        received: String(received), unreported: String(closing.minus(pending)),
        dispatchLineId: id, reference, sourceLocationId, sku, unitLabel, serialNumber, batchNumber, expiryDate: expiryDate?.toISOString().slice(0, 10),
        opening: String(opening), issued: String(issued), fromMissing: String(fromMissing), sold: String(sold), restocked: String(restocked),
        damaged: String(damaged), expired: String(expired), missing: String(missing), pending: String(pending), closing: String(closing),
      })
      byAgent.set(agentId, day)
    }
    for (const day of byAgent.values()) {
      const docs = summaries.filter(row => row.agentId === day.agentId).map(effectiveTotals)
      day.priorCarry = prior.has(day.agentId)
      day.supervisor = supervisors.get(day.agentId)
      day.returned = docs.some(row => row.businessDate.getTime() === businessDate.getTime())
      day.pendingCount = docs.filter(row => row.status === "SUBMITTED").length
      day.corrections = docs.filter(row => row.status === "REJECTED").length
      day.unresolved = incidents.get(day.agentId) ?? 0
      const totals = new Map<string, { reported: Prisma.Decimal; declared: Prisma.Decimal; counted: Prisma.Decimal }>()
      for (const row of docs) {
        if (row.status !== "APPROVED") continue
        const sum = totals.get(row.currency) ?? { reported: new D(0), declared: new D(0), counted: new D(0) }
        totals.set(row.currency, { reported: sum.reported.plus(row.salesTotal), declared: sum.declared.plus(row.declaredCash), counted: sum.counted.plus(row.countedCash) })
      }
      day.cash = [...totals].map(([currency, sum]) => ({ currency, reported: String(sum.reported), declared: String(sum.declared), counted: String(sum.counted) }))
    }
    const rank = { OVERDUE: 0, PENDING: 1, OPEN: 2, CARRIED: 3, ACCOUNTED: 4 }
    return [...byAgent.values()].map(day => ({ ...day, canCarry: day.canCarry && (day.status === "OPEN" || day.status === "OVERDUE") }))
      .sort((a, b) => rank[a.status] - rank[b.status])
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}
