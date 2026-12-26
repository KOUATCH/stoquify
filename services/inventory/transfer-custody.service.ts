import "server-only"
import { Prisma } from "@prisma/client"
import { assertStockReservationFloor } from "./stock-reservation-floor"
import { z } from "zod"
import { db } from "@/prisma/db"
import type { TransferCustodyList, TransferCustodyReview } from "@/types/transferCustody"
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import { recordInventoryValuationCloseInvalidationInTx } from "./inventory-close-invalidation.service"
import { assertTransferSiteAuthorityInTx } from "./transfer-site-authority"
import { custodyAuthority, type CustodyScope } from "./transfer-custody-authority"
import {
  analyzeTransferCustody,
  candidateStatuses,
  custodyCompleted,
  custodyFinding,
  custodyEventSelect,
  custodyMovementSelect,
  custodyRequested,
  custodyTransferSelect,
  payloadRecord,
  verifiedEvent,
  type CustodyEvent,
  type CustodyMovement,
  type CustodyTransfer,
} from "./transfer-custody-evidence"

type Tx = Prisma.TransactionClient
type Authority = Awaited<ReturnType<typeof custodyAuthority>>
const id = z.string().trim().min(1).max(191)
export const custodyDetailInput = z.object({ organizationId: id, transferId: id }).strict()
export const custodyListInput = z.object({ organizationId: id, after: id.optional() }).strict()
export const custodyRequestInput = custodyDetailInput.extend({
  requestId: z.string().trim().min(8).max(150),
  notes: z.string().trim().min(1).max(2000),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
})
export const custodyCompletionInput = custodyRequestInput.extend({
  locationId: id,
})
type Command = z.infer<typeof custodyRequestInput> & { locationId?: string }
const changed = () => new ConflictError("Transfer custody evidence changed. Refresh the review.")
const unknown = () => new NotFoundError("Transfer custody review is unavailable.")

function requireTenant(input: { organizationId: string }, scope: CustodyScope) {
  if (input.organizationId !== scope.organizationId) throw new ForbiddenError("Organization mismatch.")
}
async function evidenceRows(tx: Tx, organizationId: string, transfers: CustodyTransfer[]) {
  const ids = transfers.map((t) => t.id)
  const [moves, events] = await Promise.all([
    tx.inventoryTransaction.findMany({
      where: {
        organizationId,
        referenceType: "STOCK_TRANSFER",
        referenceId: { in: ids },
      },
      orderBy: { id: "asc" },
      select: custodyMovementSelect,
    }),
    tx.businessEvent.findMany({
      where: {
        organizationId,
        sourceType: "STOCK_TRANSFER",
        sourceId: { in: ids },
        eventType: {
          in: [
            "stock.transfer.dispatched",
            "stock.transfer.received",
            custodyRequested,
            custodyFinding,
            custodyCompleted,
          ],
        },
      },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      select: custodyEventSelect,
    }),
  ])
  return {
    moves,
    events,
    identities: await identityRows(tx, organizationId, moves, transfers),
  }
}

async function identityRows(tx: Tx, organizationId: string, moves: CustodyMovement[], transfers: CustodyTransfer[]) {
  const itemIds = [...new Set(transfers.flatMap((t) => t.lines.map((l) => l.itemId)))]
  const tenantItems = { organizationId, itemId: { in: itemIds } }
  const [registerOrigins, serialOrigins, lotOrigins, expiryOrigins] = await Promise.all([
    tx.serialNumber.groupBy({
      by: ["itemId"],
      where: tenantItems,
      _min: { createdAt: true },
    }),
    tx.inventoryTransaction.groupBy({
      by: ["itemId"],
      where: { ...tenantItems, serialNumbers: { isEmpty: false } },
      _min: { effectiveAt: true },
    }),
    tx.inventoryTransaction.groupBy({
      by: ["itemId"],
      where: { ...tenantItems, batchNumber: { not: null } },
      _min: { effectiveAt: true },
    }),
    tx.inventoryTransaction.groupBy({
      by: ["itemId"],
      where: { ...tenantItems, expiryDate: { not: null } },
      _min: { effectiveAt: true },
    }),
  ])
  const origins = {
    serial: [
      ...registerOrigins.map((x) => ({
        itemId: x.itemId,
        at: x._min.createdAt,
      })),
      ...serialOrigins.map((x) => ({
        itemId: x.itemId,
        at: x._min.effectiveAt,
      })),
    ],
    lot: lotOrigins.map((x) => ({ itemId: x.itemId, at: x._min.effectiveAt })),
    expiry: expiryOrigins.map((x) => ({
      itemId: x.itemId,
      at: x._min.effectiveAt,
    })),
  }
  const lots = moves
    .filter((m) => m.type === "TRANSFER_OUT" && !m.serialNumbers.length && (m.batchNumber || m.expiryDate))
    .map((m) => ({
      itemId: m.itemId,
      locationId: m.locationId,
      batchNumber: m.batchNumber,
      expiryDate: m.expiryDate,
      effectiveAt: { lt: m.effectiveAt },
    }))
  const lotHistory = lots.length
    ? await tx.inventoryTransaction.findMany({
        where: { organizationId, OR: lots },
        select: {
          id: true,
          itemId: true,
          locationId: true,
          batchNumber: true,
          expiryDate: true,
          effectiveAt: true,
          recordedAt: true,
          quantity: true,
          type: true,
        },
        orderBy: { id: "asc" },
      })
    : []

  const serials = [...new Set(moves.flatMap((m) => m.serialNumbers))]
  if (!serials.length) return { records: [], trail: [], origins, lotHistory }
  const [records, trail] = await Promise.all([
    tx.serialNumber.findMany({
      where: { organizationId, serialNumber: { in: serials } },
      select: {
        serialNumber: true,
        itemId: true,
        locationId: true,
        status: true,
        batchNumber: true,
        expiryDate: true,
        updatedAt: true,
      },
      orderBy: { id: "asc" },
    }),
    tx.inventoryTransaction.findMany({
      where: { organizationId, serialNumbers: { hasSome: serials } },
      orderBy: [{ effectiveAt: "desc" }, { recordedAt: "desc" }, { id: "desc" }],
      select: custodyMovementSelect,
    }),
  ])
  return { records, trail, origins, lotHistory }
}
type IdentityRows = Awaited<ReturnType<typeof identityRows>>

function historicalControls(line: CustodyTransfer["lines"][number], at: Date, rows: IdentityRows) {
  // A later removal of an item flag cannot erase custody controls already demonstrated before its shipment.
  const known = (k: keyof IdentityRows["origins"]) =>
    rows.origins[k].some((x) => x.itemId === line.itemId && x.at && x.at <= at)
  return {
    serial: known("serial"),
    lot: known("lot"),
    expiry: known("expiry"),
  }
}

function identitiesAgree(
  transfer: CustodyTransfer,
  proofs: ReturnType<typeof analyzeTransferCustody>["proofs"],
  rows: IdentityRows,
) {
  for (const p of proofs) {
    const out = p.outgoing
    const controls = historicalControls(p.line, out.effectiveAt, rows)
    if (
      (controls.serial && !out.serialNumbers.length) ||
      (controls.lot && !out.batchNumber) ||
      (controls.expiry && !out.expiryDate)
    )
      return false
    if (!out.serialNumbers.length && (out.batchNumber || out.expiryDate)) {
      const heldAtSource = rows.lotHistory
        .filter(
          (r) =>
            r.itemId === out.itemId &&
            r.locationId === out.locationId &&
            r.batchNumber === out.batchNumber &&
            r.expiryDate?.getTime() === out.expiryDate?.getTime() &&
            r.effectiveAt < out.effectiveAt &&
            r.recordedAt <= out.recordedAt &&
            !["RESERVATION", "RESERVATION_RELEASE"].includes(r.type),
        )
        .reduce((total, r) => total.plus(r.quantity), new Prisma.Decimal(0))
      if (heldAtSource.lt(out.quantity.neg())) return false
    }

    const remaining = new Set(p.serials)
    for (const serial of out.serialNumbers) {
      const reg = rows.records.find((r) => r.serialNumber === serial)
      if (!reg || reg.itemId !== out.itemId) return false
      const trail = rows.trail.filter((m) => m.serialNumbers.includes(serial))
      if (remaining.has(serial)) {
        if (
          reg.locationId !== transfer.fromLocationId ||
          reg.status !== "AVAILABLE" ||
          reg.batchNumber !== out.batchNumber ||
          reg.expiryDate?.getTime() !== out.expiryDate?.getTime()
        )
          return false
        const prior = trail.filter((m) => m.id !== out.id)
        const arrival = prior[0]
        if (
          !arrival ||
          prior.some((m) => m.recordedAt > out.recordedAt || m.effectiveAt >= out.effectiveAt) ||
          arrival.itemId !== out.itemId ||
          arrival.quantity.lte(0) ||
          arrival.locationId !== transfer.fromLocationId ||
          !["PURCHASE_RECEIPT", "TRANSFER_IN", "INITIAL_STOCK", "SALES_RETURN", "ADJUSTMENT_IN"].includes(
            arrival.type,
          ) ||
          arrival.reversedByTransaction ||
          arrival.reversalOfTransactionId ||
          arrival.batchNumber !== out.batchNumber ||
          arrival.expiryDate?.getTime() !== out.expiryDate?.getTime()
        )
          return false
      } else {
        const receipt = trail.find((m) => m.referenceId === transfer.id && m.type === "TRANSFER_IN")
        if (!receipt) return false
        const later = trail.some(
          (m) =>
            m.referenceId !== transfer.id &&
            m.effectiveAt > receipt.effectiveAt &&
            !m.reversalOfTransactionId &&
            !m.reversedByTransaction,
        )
        if (
          !later &&
          (reg.locationId !== transfer.toLocationId ||
            reg.batchNumber !== out.batchNumber ||
            reg.expiryDate?.getTime() !== out.expiryDate?.getTime())
        )
          return false
      }
    }
  }
  return true
}

function amountSnapshot(transfer: CustodyTransfer, moves: CustodyMovement[], events: CustodyEvent[]) {
  return hashBusinessPayload({
    id: transfer.id,
    from: transfer.fromLocationId,
    to: transfer.toLocationId,
    status: transfer.status,
    updatedAt: transfer.updatedAt.toISOString(),
    lines: transfer.lines.map((l) => ({
      id: l.id,
      sku: l.itemId,
      shipped: l.shippedQuantity.toString(),
      received: l.receivedQuantity.toString(),
      unitCost: l.unitCost?.toString() ?? null,
      trackSerial: l.item.trackSerialNumbers,
      trackBatch: l.item.trackBatches,
      trackExpiry: l.item.trackExpiry,
    })),
    moves: moves.map((m) => ({
      id: m.id,
      qty: m.quantity.toString(),
      cost: m.totalCost.toString(),
      unitCost: m.unitCost.toString(),
      item: m.itemId,
      site: m.locationId,
      actor: m.createdById,
      notes: m.notes,
      batch: m.batchNumber,
      expiry: m.expiryDate?.toISOString() ?? null,
      serials: m.serialNumbers,
      reversed: m.reversedByTransaction?.id ?? null,
    })),
    events: events
      .filter(
        (e) => e.eventType !== custodyRequested && e.eventType !== custodyFinding && e.eventType !== custodyCompleted,
      )
      .map((e) => [e.id, e.payloadHash, e.status]),
  })
}
function prepareReview(
  transfer: CustodyTransfer,
  moves: CustodyMovement[],
  events: CustodyEvent[],
  actor: Authority,
  identities: IdentityRows,
) {
  const proof = analyzeTransferCustody(transfer, moves, events)
  const complete = transfer.status === "COMPLETED"
  const identityOK = proof.proven && identitiesAgree(transfer, proof.proofs, identities)
  const findingEvent = events.find((e) => e.eventType === custodyFinding && verifiedEvent(e))
  const findingData = payloadRecord(findingEvent)
  const historicalContradiction = complete && (!identityOK || proof.proofs.some((p) => !p.outstanding.isZero()))
  const oldestMove = moves
    .filter((m) => m.type === "TRANSFER_OUT")
    .reduce((a, m) => (m.effectiveAt < a ? m.effectiveAt : a), transfer.updatedAt)
  const historicalTracking = transfer.lines.some((l) =>
    Object.values(historicalControls(l, oldestMove, identities)).some(Boolean),
  )
  if (
    !candidateStatuses.some((status) => status === transfer.status) ||
    (!proof.eligible && !historicalTracking) ||
    (complete && !historicalContradiction && !proof.request && !proof.completion)
  )
    return null
  const request = payloadRecord(proof.request)
  const serials = new Set(moves.flatMap((m) => m.serialNumbers))
  const evidenceHash = hashBusinessPayload({
    movements: amountSnapshot(transfer, moves, events),
    tracking: transfer.lines.map((l) => historicalControls(l, oldestMove, identities)),
    lots: identities.lotHistory
      .filter((m) =>
        moves.some(
          (x) =>
            x.type === "TRANSFER_OUT" &&
            x.itemId === m.itemId &&
            x.locationId === m.locationId &&
            x.batchNumber === m.batchNumber &&
            x.expiryDate?.getTime() === m.expiryDate?.getTime() &&
            m.effectiveAt < x.effectiveAt,
        ),
      )
      .map((m) => [m.id, m.quantity.toString()]),
    register: identities.records
      .filter((r) => serials.has(r.serialNumber))
      .map((r) => [
        r.serialNumber,
        r.itemId,
        r.locationId,
        r.status,
        r.updatedAt.toISOString(),
        r.batchNumber,
        r.expiryDate?.toISOString() ?? null,
      ]),
    trail: identities.trail
      .filter((m) => m.serialNumbers.some((s) => serials.has(s)))
      .map((m) => [m.id, m.reversedByTransaction?.id ?? null]),
  })
  const currentRequest = !!proof.request && request.evidenceHash === evidenceHash
  const requestedBy = proof.request?.actorId
  const manager =
    transfer.toLocation.manager?.organizationId === transfer.organizationId ? transfer.toLocation.manager : null
  const atDestination =
    !actor.site ||
    (transfer.toLocation.managerId === actor.site.managerId &&
      transfer.toLocation.isActive &&
      !transfer.toLocation.deletedAt)
  const verifiable = !complete && identityOK && proof.proofs.some((p) => p.outstanding.gt(0))
  const resolved = !!proof.completion && complete && !historicalContradiction
  const independentReviewer = requestedBy !== actor.actorId && actor.actorId !== proof.dispatch?.actorId &&
    !moves.some((m) => m.type === "TRANSFER_OUT" && m.createdById === actor.actorId)
  const model: TransferCustodyReview = {
    state: resolved ? "RESOLVED" : currentRequest ? "REQUESTED" : "NEEDS_REVIEW",
    canRecordFinding: !!(
      currentRequest &&
      !resolved &&
      !verifiable &&
      actor.canApprove &&
      atDestination &&
      independentReviewer
    ),
    reviewer: typeof findingData.reviewer === "string" ? findingData.reviewer : null,
    finding: typeof findingData.notes === "string" ? findingData.notes : null,
    canRequest: actor.canRequest && atDestination && !currentRequest && !resolved,
    canComplete: !!(
      verifiable &&
      currentRequest &&
      actor.canApprove &&
      independentReviewer &&
      atDestination
    ),
    revision: hashBusinessPayload({
      evidenceHash,
      requestId: proof.request?.id ?? null,
      completed: proof.completion?.id ?? null,
      finding: findingEvent?.id ?? null,
    }),
    verifiable,
    requester: typeof request.requester === "string" ? request.requester : null,
    notes: typeof request.notes === "string" ? request.notes : null,
    owner: manager ? [manager.firstName, manager.lastName].filter(Boolean).join(" ") : null,
    movementIds: moves.map((r) => r.id),
    lines: transfer.lines.map((line) => {
      const p = proof.proofs.find((row) => row.line.id === line.id)
      return {
        lineId: line.id,
        sku: line.item.sku,
        outstanding: line.shippedQuantity.minus(line.receivedQuantity).toString(),
        batchNumber: p?.outgoing.batchNumber ?? null,
        expiryDate: p?.outgoing.expiryDate?.toISOString() ?? null,
        serialNumbers: p?.serials ?? [],
      }
    }),
  }
  return { model, proof, evidenceHash }
}

function custodyTenantBoundary(organizationId: string) {
  return {
    organizationId,
    allocations: { none: {} },
    fromLocation: { organizationId },
    toLocation: { organizationId },
    lines: { every: { item: { organizationId } } },
  }
}

async function loadReview(tx: Tx, scope: CustodyScope, transferId: string, actor: Authority) {
  const transfer = await tx.stockTransfer.findFirst({
    where: {
      id: transferId,
      ...custodyTenantBoundary(scope.organizationId),
      deletedAt: null,
      ...(actor.site ? { OR: [{ fromLocation: actor.site }, { toLocation: actor.site }] } : {}),
    },
    select: custodyTransferSelect,
  })
  if (!transfer) throw unknown()
  const { moves, events, identities } = await evidenceRows(tx, scope.organizationId, [transfer])
  return {
    transfer,
    events,
    review: prepareReview(transfer, moves, events, actor, identities),
  }
}
export async function readTransferCustody(input: z.infer<typeof custodyDetailInput>, scope: CustodyScope) {
  requireTenant(input, scope)
  return db.$transaction(
    async (tx) => {
      const actor = await custodyAuthority(tx, scope, false)
      return (await loadReview(tx, scope, input.transferId, actor)).review?.model ?? null
    },
    { isolationLevel: "RepeatableRead" },
  )
}
export async function listTransferCustody(
  input: z.infer<typeof custodyListInput>,
  scope: CustodyScope,
): Promise<TransferCustodyList> {
  requireTenant(input, scope)
  return db.$transaction(
    async (tx) => {
      const actor = await custodyAuthority(tx, scope, false)
      const transfers = await tx.stockTransfer.findMany({
        where: {
          ...custodyTenantBoundary(scope.organizationId),
          deletedAt: null,
          status: { in: [...candidateStatuses] },
          ...(actor.site ? { OR: [{ fromLocation: actor.site }, { toLocation: actor.site }] } : {}),
          ...(input.after ? { id: { gt: input.after } } : {}),
        },
        select: custodyTransferSelect,
        orderBy: { id: "asc" },
        take: 26,
      })
      const page = transfers.slice(0, 25)
      const { moves, events, identities } = await evidenceRows(tx, scope.organizationId, page)
      const rows = page.flatMap((t) => {
        const view = prepareReview(
          t,
          moves.filter((m) => m.referenceId === t.id),
          events.filter((e) => e.sourceId === t.id),
          actor,
          identities,
        )?.model
        return !view || view.state === "RESOLVED"
          ? []
          : [
              {
                transferId: t.id,
                transferNumber: t.transferNumber,
                status: t.status,
                state: view.state,
                owner: view.owner,
              },
            ]
      })
      return { rows, nextCursor: transfers.length > 25 ? page[24].id : null }
    },
    { isolationLevel: "RepeatableRead" },
  )
}

async function completeReceipt(
  tx: Tx,
  transfer: CustodyTransfer,
  proof: ReturnType<typeof analyzeTransferCustody>,
  scope: CustodyScope,
  eventId: string,
  hash: string,
  now: Date,
) {
  const dateScope = await getOpenPeriodForDate(scope.organizationId, now, tx)
  if (!dateScope) throw new BusinessRuleError("An open accounting period is required for this stock movement.")
  if (
    [transfer.fromLocation, transfer.toLocation].some(
      (l) => l.organizationId !== scope.organizationId || l.deletedAt || !l.isActive,
    )
  )
    throw changed()
  for (const line of proof.proofs) {
    if (line.outstanding.isZero()) continue
    const out = line.outgoing
    const level = await tx.inventoryLevel.findUnique({
      where: {
        itemId_locationId: {
          itemId: line.line.itemId,
          locationId: transfer.toLocationId,
        },
      },
    })
    if (!level || level.quantityInTransit.lt(line.outstanding)) throw changed()
    assertStockReservationFloor(level)
    const quantity = level.quantityOnHand.plus(line.outstanding),
      value = level.totalValue.plus(line.outstandingValue)
    const updated = await tx.inventoryLevel.updateMany({
      where: {
        id: level.id,
        version: level.version,
        quantityInTransit: { gte: line.outstanding },
      },
      data: {
        quantityOnHand: quantity,
        quantityAvailable: Prisma.Decimal.max(quantity.minus(level.quantityReserved), 0),
        quantityInTransit: { decrement: line.outstanding },
        totalValue: value,
        averageCost: value.div(quantity).toDecimalPlaces(2),
        lastTransactionAt: now,
        version: { increment: 1 },
      },
    })
    if (updated.count !== 1) throw changed()
    if (line.serials.length) {
      const moved = await tx.serialNumber.updateMany({
        where: {
          organizationId: scope.organizationId,
          itemId: out.itemId,
          locationId: transfer.fromLocationId,
          status: "AVAILABLE",
          serialNumber: { in: line.serials },
          batchNumber: out.batchNumber,
          expiryDate: out.expiryDate,
        },
        data: { locationId: transfer.toLocationId },
      })
      if (moved.count !== line.serials.length) throw changed()
    }
    await tx.inventoryTransaction.create({
      data: {
        organizationId: scope.organizationId,
        itemId: out.itemId,
        locationId: transfer.toLocationId,
        createdById: scope.actorId,
        type: "TRANSFER_IN",
        quantity: line.outstanding,
        unitCost: out.unitCost,
        totalCost: line.outstandingValue,
        balanceAfter: quantity,
        batchNumber: out.batchNumber,
        expiryDate: out.expiryDate,
        serialNumbers: line.serials,
        referenceType: "STOCK_TRANSFER",
        referenceId: transfer.id,
        referenceNumber: transfer.transferNumber,
        notes: `Transfer receive line:${line.line.id} event:${eventId}`,
        effectiveAt: now,
        recordedAt: now,
        timeProvenance: "EXPLICIT_SOURCE_TIME",
      },
    })
    await tx.stockTransferLine.update({
      where: { id: line.line.id },
      data: { receivedQuantity: line.line.shippedQuantity },
    })
  }
  await tx.stockTransfer.update({
    where: { id: transfer.id },
    data: { status: "COMPLETED", actualDate: now },
  })
  await recordInventoryValuationCloseInvalidationInTx(tx, {
    organizationId: scope.organizationId,
    sourceId: transfer.id,
    periodId: dateScope.id,
    occurredAt: now,
    actorId: scope.actorId,
    documentHash: hash,
    correlationId: eventId,
  })
}
export async function recordTransferCustody(
  operation: "request" | "finding" | "complete",
  command: Command,
  scope: CustodyScope,
) {
  requireTenant(command, scope)
  return db.$transaction(
    async (tx) => {
      const actor = await custodyAuthority(tx, scope, true)
      if (!actor.canRequest || (operation !== "request" && !actor.canApprove))
        throw new ForbiddenError("Current transfer authority is required.")
      const locks = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM stock_transfers WHERE id = ${command.transferId} AND "organizationId" = ${scope.organizationId} AND "deletedAt" IS NULL FOR UPDATE`
      if (locks.length !== 1) throw unknown()
      const { transfer, review, events } = await loadReview(tx, scope, command.transferId, actor)
      if (!review) throw unknown()
      await assertTransferSiteAuthorityInTx(
        tx,
        scope.organizationId,
        actor.actorId,
        transfer.fromLocationId,
        transfer.toLocationId,
        "destination",
      )
      const key = `stock-transfer:${transfer.id}:custody:${command.requestId}`
      const commandHash = hashBusinessPayload({
        operation,
        ...command,
        actorId: actor.actorId,
      })
      const replay = events.find((e) => e.idempotencyKey === key)
      if (replay) {
        if (
          replay.status !== "APPLIED" ||
          payloadRecord(replay).commandHash !== commandHash ||
          replay.payloadHash !== hashBusinessPayload(replay.payload)
        )
          throw changed()
        return review.model
      }
      if (command.expectedRevision !== review.model.revision) throw changed()
      if (operation === "request" && !review.model.canRequest) throw changed()
      if (operation === "finding" && (!review.model.canRecordFinding || command.locationId !== transfer.toLocationId))
        throw new BusinessRuleError("An independent destination supervisor must review this investigation.")
      if (operation === "complete" && (!review.model.canComplete || command.locationId !== transfer.toLocationId)) {
        throw new BusinessRuleError(
          "An independent authorized destination supervisor and verified dispatch evidence are required.",
        )
      }
      const now = new Date()
      const eventType =
        operation === "request" ? custodyRequested : operation === "finding" ? custodyFinding : custodyCompleted
      const event = await recordBusinessEventInTx(tx, {
        organizationId: scope.organizationId,
        sourceType: "STOCK_TRANSFER",
        sourceId: transfer.id,
        eventType,
        eventSource: "INTERNAL",
        actorId: actor.actorId,
        locationId: transfer.toLocationId,
        idempotencyKey: key,
        occurredAt: now,
        documentHash: review.evidenceHash,
        payload: {
          transferId: transfer.id,
          organizationId: scope.organizationId,
          actorId: actor.actorId,
          locationId: transfer.toLocationId,
          lines:
            operation === "complete"
              ? review.proof.proofs
                  .filter((p) => p.outstanding.gt(0))
                  .map((p) => ({
                    lineId: p.line.id,
                    quantity: p.outstanding.toNumber(),
                  }))
              : [],
          ownerRole: "DESTINATION_INVENTORY_SUPERVISOR",
          ownerId:
            transfer.toLocation.manager?.organizationId === scope.organizationId ? transfer.toLocation.managerId : null,
          reviewer: actor.name,
          commandHash,
          evidenceHash: review.evidenceHash,
          operation:
            operation === "request"
              ? "REQUEST_CUSTODY_REVIEW"
              : operation === "finding"
                ? "RECORD_CUSTODY_FINDING"
                : "COMPLETE_VERIFIED_RECEIPT",
          requester: actor.name,
          notes: command.notes,
          requestEventId: review.proof.request?.id ?? null,
          movementIds: review.model.movementIds,
        },
      })
      if (!event.created) throw changed()
      if (operation === "complete")
        await completeReceipt(tx, transfer, review.proof, scope, event.event.id, review.evidenceHash, now)
      await tx.auditLog.create({
        data: {
          organizationId: scope.organizationId,
          userId: actor.actorId,
          entityType: "StockTransfer",
          entityId: transfer.id,
          action:
            operation === "request"
              ? "REQUEST_TRANSFER_CUSTODY_REVIEW"
              : operation === "finding"
                ? "RECORD_TRANSFER_CUSTODY_FINDING"
                : "COMPLETE_VERIFIED_TRANSFER_RECEIPT",
          changes: {
            eventId: event.event.id,
            evidenceHash: review.evidenceHash,
            originalStatus: transfer.status,
            notes: command.notes,
          },
        },
      })
      await markBusinessEventAppliedInTx(tx, scope.organizationId, event.event.id)
      const result = await loadReview(tx, scope, transfer.id, actor)
      if (!result.review) throw changed()
      return result.review.model
    },
    { isolationLevel: "Serializable", timeout: 30000 },
  )
}
