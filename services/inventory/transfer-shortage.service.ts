import "server-only"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  IdempotencyConflictError,
  NotFoundError,
} from "@/services/_shared/action-errors"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import { loadTransferDispositionScope, requireTransferFinanceSession, type TransferSite } from "./transfer-disposition-authority"
import type { custodyAuthority, CustodyScope } from "./transfer-custody-authority"
import { transferShortagesEnabled } from "./transfer-tracking-feature"
import { remainingTransferShare } from "./transfer-tracking-posting"
import { postTransferLossJournalInTx } from "./transfer-loss-accounting.service"
import type {
  TransferShortageCommand,
  TransferShortageDetail,
  TransferShortageOperation,
  TransferShortageStatus,
} from "@/types/transferShortage"

type Tx = Prisma.TransactionClient
const id = z.string().trim().min(1).max(150)
const commandBase = z.object({
  organizationId: id,
  transferId: id,
  allocationId: id,
  requestId: id,
  expectedUpdatedAt: z.string().datetime(),
  reason: z.string().trim().min(1).max(2000),
})
const schema = z.discriminatedUnion("operation", [
  commandBase
    .extend({ operation: z.literal("REPORT"), quantity: z.string().regex(/^\d{1,9}(?:\.\d{1,3})?$/) })
    .strict(),
  commandBase.extend({ operation: z.literal("CONFIRM"), caseId: id }).strict(),
  commandBase.extend({ operation: z.literal("DISMISS"), caseId: id }).strict(),
  commandBase.extend({ operation: z.literal("WRITE_OFF"), caseId: id }).strict(),
])
const caseInclude = {
  allocation: { include: { dispatchMovement: { select: { effectiveAt: true } } } },
  events: { orderBy: [{ transferUpdatedAt: "asc" }, { id: "asc" }], include: { actor: { select: { firstName: true, lastName: true, name: true } } } },
} satisfies Prisma.StockTransferShortageInclude
type Shortage = Prisma.StockTransferShortageGetPayload<{ include: typeof caseInclude }>
type Access = Awaited<ReturnType<typeof custodyAuthority>>
function hasRole(auth: Access, dest: boolean, operation: TransferShortageOperation) {
  if (operation === "WRITE_OFF") return hasRbacPermission(auth.permissions, "accounting.journal.post")
  return dest && (operation === "REPORT" ? auth.canRequest : auth.canApprove)
}

function reviewedCustody(
  a: Omit<Shortage["allocation"], "dispatchMovement">,
  quantity: Prisma.Decimal,
  value: Prisma.Decimal | null,
) {
  return {
    allocationId: a.id,
    dispatchMovementId: a.dispatchMovementId,
    serialId: a.serialId,
    batchNumber: a.batchNumber,
    expiry: a.expiryDate?.toISOString() ?? null,
    currency: a.currency,
    dispatchedQuantity: a.dispatchedQuantity.toFixed(3),
    dispatchedValue: a.dispatchedValue.toFixed(2),
    receivedQuantity: a.receivedQuantity.toFixed(3),
    receivedValue: a.receivedValue.toFixed(2),
    disposedQuantity: a.disposedQuantity.toFixed(3),
    disposedValue: a.disposedValue.toFixed(2),
    missingQuantity: quantity.toFixed(3),
    carryingValue: value?.toFixed(2) ?? null,
  }
}

function currentShare(c: Shortage) {
  const a = c.allocation
  return c.quantity.lte(a.dispatchedQuantity.minus(a.receivedQuantity).minus(a.disposedQuantity))
    ? remainingTransferShare(a, c.quantity)
    : null
}

function approvalCurrent(c: Shortage) {
  return (
    c.status === "CONFIRMED" &&
    c.confirmedReceived?.eq(c.allocation.receivedQuantity) &&
    c.confirmedDisposed?.eq(c.allocation.disposedQuantity)
  )
}

function participatedInInventoryReview(c: Shortage, actorId: string) {
  return c.confirmedById === actorId || c.events.some(e => e.operation === "CONFIRM" && e.actorId === actorId)
}

function availableDecisions(c: Shortage, auth: Access, dest: boolean, value: Prisma.Decimal | null) {
  const ops: Exclude<TransferShortageOperation, "REPORT">[] = []
  if (c.status === "DISMISSED" || c.status === "WRITTEN_OFF" || c.reportedById === auth.actorId) return ops
  if (hasRole(auth, dest, "CONFIRM")) {
    if (value !== null && !approvalCurrent(c)) ops.push("CONFIRM")
    ops.push("DISMISS")
  }
  if (
    value !== null &&
    approvalCurrent(c) &&
    !participatedInInventoryReview(c, auth.actorId) &&
    hasRole(auth, dest, "WRITE_OFF")
  )
    ops.push("WRITE_OFF")
  return ops
}

export async function readTransferShortages(
  input: { organizationId: string; transferId: string },
  scope: CustodyScope,
): Promise<TransferShortageDetail> {
  return db.$transaction(async (tx) => {
    const { t, auth, dest } = await loadTransferDispositionScope(tx, input.organizationId, input.transferId, scope, false)
    const enabled = transferShortagesEnabled()
    const cases = await tx.stockTransferShortage.findMany({
      where: { organizationId: input.organizationId, allocation: { transferId: t.id } },
      include: caseInclude,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
    const retained = cases.length ? await tx.$queryRaw<{ id: string; reviewedQuantity: string; carryingValue: string | null }[]>`
      SELECT e.id, b.payload->>'missingQuantity' AS "reviewedQuantity", b.payload->>'carryingValue' AS "carryingValue"
      FROM stock_transfer_shortage_events e
      JOIN stock_transfer_shortages c ON c.id = e."caseId" AND c."organizationId" = e."organizationId"
      JOIN stock_transfer_allocations a ON a.id = c."allocationId" AND a."organizationId" = c."organizationId"
      JOIN business_events b ON b."organizationId" = e."organizationId" AND b."sourceId" = c.id
        AND b."eventSource" = 'INTERNAL' AND b."idempotencyKey" = 'transfer-shortage:' || e.id AND b.status = 'APPLIED'
      WHERE e."organizationId" = ${input.organizationId} AND a."transferId" = ${t.id}
    ` : []
    const snapshots = new Map(retained.map(row => [row.id, row]))
    return {
      updatedAt: t.updatedAt.toISOString(),
      enabled,
      canReport:
        enabled && ["IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(t.status) && hasRole(auth, dest, "REPORT"),
      cases: cases.map((c) => {
        const value = c.status === "WRITTEN_OFF" ? c.postedValue : currentShare(c)
        return {
          id: c.id,
          allocationId: c.allocationId,
          status: c.status,
          quantity: c.quantity.toNumber(),
          value: c.status === "DISMISSED" ? snapshots.get(c.events[c.events.length - 1]?.id)?.carryingValue ?? null : value?.toFixed(2) ?? null,
          currency: c.allocation.currency,
          adjustmentId: c.adjustmentId,
          journalEntryId: c.journalEntryId,
          periodId: c.periodId,
          events: c.events.map((e) => ({
            operation: e.operation,
            actorId: e.actorId,
            actorName: [e.actor.firstName, e.actor.lastName].filter(Boolean).join(" ") || e.actor.name || null,
            reason: e.reason,
            occurredAt: e.occurredAt.toISOString(),
            reviewedQuantity: snapshots.get(e.id)?.reviewedQuantity,
            carryingValue: snapshots.get(e.id)?.carryingValue,
          })),
          allowedOperations: enabled ? availableDecisions(c, auth, dest, value) : [],
        }
      }),
    }
  })
}

async function settleLoss(
  tx: Tx,
  c: Shortage,
  t: TransferSite,
  scope: CustodyScope,
  auth: Access,
  reason: string,
  now: Date,
) {
  if (!c.confirmedById || !approvalCurrent(c))
    throw new ConflictError("The receipt or confirmation changed. Request a fresh inventory review.")
  const confirmation = c.events[c.events.length - 1]
  if (c.events[0]?.operation !== "REPORT" || c.events[0].actorId !== c.reportedById ||
      confirmation?.operation !== "CONFIRM" || confirmation.actorId !== c.confirmedById) {
    throw new ConflictError("The independent inventory confirmation is missing from the retained history.")
  }
  const a = c.allocation
  const amount = remainingTransferShare(a, c.quantity)
  const lastAuthAt = await requireTransferFinanceSession(tx, scope)
  const metadata = {
    source: "TRANSFER_SHORTAGE",
    caseId: c.id,
    allocationId: a.id,
    transferId: t.id,
    custody: "IN_TRANSIT",
  }
  const evidenceHash = hashBusinessPayload({ ...metadata, ...reviewedCustody(a, c.quantity, amount), confirmedById: c.confirmedById })
  const outstanding = a.dispatchedQuantity.minus(a.receivedQuantity).minus(a.disposedQuantity)
  const adjustment = await tx.stockAdjustment.create({
    data: {
      organizationId: scope.organizationId,
      locationId: t.toLocationId,
      adjustmentNumber: `TL-${c.id}`,
      type: "WRITE_OFF",
      status: "COMPLETED",
      createdById: c.reportedById,
      approvedById: c.confirmedById,
      approvedAt: confirmation.occurredAt,
      adjustmentDate: now,
      reason,
      notes: "Transfer custody write-off",
      evidenceHash,
      documentHash: evidenceHash,
      metadata,
      lines: {
        create: {
          itemId: c.itemId,
          systemQuantity: outstanding,
          actualQuantity: outstanding.minus(c.quantity),
          adjustedQuantity: c.quantity.negated(),
          unitCost: amount.div(c.quantity).toDecimalPlaces(2),
          totalCost: amount,
          evidenceHash,
          metadata,
        },
      },
    },
    select: { id: true },
  })
  const journal = await postTransferLossJournalInTx(tx, {
    organizationId: scope.organizationId,
    actorId: scope.actorId,
    confirmedById: c.confirmedById,
    actorPermissions: auth.permissions,
    lastAuthAt,
    caseId: c.id,
    allocationId: a.id,
    transferId: t.id,
    adjustmentId: adjustment.id,
    amount,
    currency: a.currency,
    now,
    dispatchedAt: a.dispatchMovement.effectiveAt,
  })
  const atDestination = await tx.inventoryLevel.updateMany({
    where: { itemId: c.itemId, locationId: t.toLocationId, quantityInTransit: { gte: c.quantity } },
    data: { quantityInTransit: { decrement: c.quantity }, version: { increment: 1 }, lastTransactionAt: now },
  })
  if (atDestination.count !== 1)
    throw new ConflictError("The destination transit control no longer covers this loss.")
  if (a.serialId) {
    const serial = await tx.serialNumber.updateMany({
      where: {
        id: a.serialId,
        organizationId: scope.organizationId,
        itemId: a.itemId,
        status: "IN_TRANSIT",
        locationId: null,
        inTransitTransferLineId: a.transferLineId,
        batchNumber: a.batchNumber,
        expiryDate: a.expiryDate,
      },
      data: { status: "WRITTEN_OFF", inTransitTransferLineId: null },
    })
    if (serial.count !== 1 || !c.quantity.eq(1))
      throw new ConflictError("The serial is no longer in this shipment.")
  }
  await tx.stockTransferAllocation.update({
    where: { id: a.id },
    data: { disposedQuantity: { increment: c.quantity }, disposedValue: { increment: amount } },
  })
  await tx.stockTransferLine.update({
    where: { id: a.transferLineId },
    data: { disposedQuantity: { increment: c.quantity } },
  })
  await tx.stockTransferShortage.update({
    where: { id: c.id },
    data: {
      status: "WRITTEN_OFF",
      adjustmentId: adjustment.id,
      periodId: journal.periodId,
      journalEntryId: journal.journalEntryId,
      postedValue: amount,
    },
  })
  const lines = await tx.stockTransferLine.findMany({
    where: { transferId: t.id },
    select: { shippedQuantity: true, receivedQuantity: true, disposedQuantity: true },
  })
  return (
    lines.length > 0 && lines.every((l) => l.shippedQuantity.eq(l.receivedQuantity.plus(l.disposedQuantity)))
  )
}

export async function recordTransferShortage(input: TransferShortageCommand, scope: CustodyScope) {
  const cmd = schema.parse(input)
  if (cmd.organizationId !== scope.organizationId) throw new ForbiddenError("Organization mismatch.")
  return db.$transaction(
    async (tx) => {
      const { organizationId, allocationId, requestId, expectedUpdatedAt, reason, operation } = cmd
      const key = JSON.stringify(["transfer-shortage", organizationId, requestId])
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
      const { t, auth, dest } = await loadTransferDispositionScope(tx, organizationId, cmd.transferId, scope, true)
      if (!hasRole(auth, dest, operation))
        throw new ForbiddenError("Current site and operation authority is required.")
      if (operation === "WRITE_OFF") await requireTransferFinanceSession(tx, scope)
      const requestHash = hashBusinessPayload({ ...cmd, actorId: scope.actorId })
      const previous = await tx.stockTransferShortageEvent.findUnique({
        where: { organizationId_requestId: { organizationId, requestId } },
      })
      if (previous) {
        if (previous.requestHash !== requestHash) throw new IdempotencyConflictError()
        return {
          caseId: previous.caseId,
          status: previous.appliedStatus,
          updatedAt: previous.transferUpdatedAt.toISOString(),
          replayed: true,
        }
      }
      if (!transferShortagesEnabled())
        throw new BusinessRuleError("New transfer shortage decisions are paused.")
      if (t.updatedAt.toISOString() !== expectedUpdatedAt)
        throw new ConflictError("The transfer changed. Refresh it before continuing.")
      const now = new Date()
      const updatedAt = new Date(Math.max(now.getTime(), t.updatedAt.getTime() + 1))
      let caseId: string
      let status: TransferShortageStatus
      let complete = false
      let reviewed: ReturnType<typeof reviewedCustody>
      if (cmd.operation === "REPORT") {
        if (!["IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(t.status))
          throw new BusinessRuleError("Only outstanding shipments can be reported missing.")
        const allocation = await tx.stockTransferAllocation.findFirst({
          where: { organizationId, transferId: t.id, id: allocationId },
        })
        if (!allocation) throw new NotFoundError("Dispatched allocation unavailable.")
        const quantity = new Prisma.Decimal(cmd.quantity)
        reviewed = reviewedCustody(allocation, quantity, remainingTransferShare(allocation, quantity))
        if (allocation.serialId && !quantity.eq(1))
          throw new BusinessRuleError("A missing serial must be reported as one unit.")
        const active = await tx.stockTransferShortage.findFirst({
          where: { organizationId, allocationId, status: { in: ["REPORTED", "CONFIRMED"] } },
          select: { id: true },
        })
        if (active) throw new ConflictError("This allocation already has an open investigation.")
        const opened = await tx.stockTransferShortage.create({
          data: {
            organizationId,
            allocationId,
            itemId: allocation.itemId,
            quantity,
            reportedById: scope.actorId,
          },
          select: { id: true },
        })
        caseId = opened.id
        status = "REPORTED"
      } else {
        const c = await tx.stockTransferShortage.findFirst({
          where: { id: cmd.caseId, organizationId, allocationId, allocation: { transferId: t.id } },
          include: caseInclude,
        })
        if (!c) throw new NotFoundError("Transfer shortage investigation unavailable.")
        caseId = c.id
        if (
          scope.actorId === c.reportedById ||
          (operation === "WRITE_OFF" && participatedInInventoryReview(c, scope.actorId))
        )
          throw new ForbiddenError("An independent user must make this decision.")
        const value = currentShare(c)
        reviewed = reviewedCustody(c.allocation, c.quantity, value)
        if (!availableDecisions(c, auth, dest, value).includes(cmd.operation))
          throw new ConflictError(
            "The shortage or its remaining quantity changed. Review the current investigation.",
          )
        if (cmd.operation === "DISMISS") {
          status = "DISMISSED"
          await tx.stockTransferShortage.update({ where: { id: c.id }, data: { status } })
        } else if (cmd.operation === "CONFIRM") {
          status = "CONFIRMED"
          await tx.stockTransferShortage.update({
            where: { id: c.id },
            data: {
              status,
              confirmedById: scope.actorId,
              confirmedReceived: c.allocation.receivedQuantity,
              confirmedDisposed: c.allocation.disposedQuantity,
            },
          })
        } else {
          status = "WRITTEN_OFF"
          complete = await settleLoss(tx, c, t, scope, auth, reason, now)
        }
      }
      await tx.stockTransfer.update({
        where: { id: t.id },
        data: { updatedAt, ...(complete ? { status: "COMPLETED", actualDate: now } : {}) },
      })
      const step = await tx.stockTransferShortageEvent.create({
        data: {
          organizationId,
          caseId,
          operation,
          reason,
          actorId: scope.actorId,
          requestId,
          requestHash,
          appliedStatus: status,
          transferUpdatedAt: updatedAt,
          occurredAt: now,
        },
      })
      const result = await tx.stockTransferShortage.findUniqueOrThrow({
        where: { id: caseId },
        select: {
          reportedById: true,
          confirmedById: true,
          adjustmentId: true,
          journalEntryId: true,
          periodId: true,
        },
      })
      const retained = await recordBusinessEventInTx(tx, {
        organizationId,
        actorId: scope.actorId,
        occurredAt: now,
        eventSource: "INTERNAL",
        sourceEntityType: "STOCK_TRANSFER_SHORTAGE",
        sourceId: caseId,
        locationId: t.toLocationId,
        eventType: "stock.transfer.shortage." + status.toLowerCase(),
        idempotencyKey: "transfer-shortage:" + step.id,
        documentHash: requestHash,
        payload: { transferId: t.id, stepId: step.id, operation, reason, ...reviewed, ...result },
      })
      if (!retained.created)
        throw new ConflictError("The shortage evidence already exists. Refresh the investigation.")
      await markBusinessEventAppliedInTx(tx, organizationId, retained.event.id)
      if (result.adjustmentId) {
        await tx.stockAdjustment.update({
          where: { id: result.adjustmentId },
          data: { postedBusinessEventId: retained.event.id },
        })
        // Recheck the locked session after accounting, stock and evidence waits.
        await requireTransferFinanceSession(tx, scope)
      }
      return { caseId, status, updatedAt: updatedAt.toISOString(), replayed: false }
    },
    { timeout: 30000 },
  )
}
