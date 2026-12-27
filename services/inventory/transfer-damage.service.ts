import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import type { TransferDamageCaseDTO, TransferDamageCommand, TransferDamageDetail, TransferDamageOperation, TransferDamageStatus } from "@/types/transferDamage"
import type { CustodyScope } from "./transfer-custody-authority"
import { loadTransferDispositionScope, requireTransferFinanceSession } from "./transfer-disposition-authority"
import { quarantineTransferDamageInTx, resolveTransferDamageCustodyInTx } from "./transfer-damage-custody.service"
import { postTransferLossJournalInTx } from "./transfer-loss-accounting.service"
import { transferDamageIntakeEnabled } from "./transfer-tracking-feature"

type Tx = Prisma.TransactionClient
type Access = Awaited<ReturnType<typeof loadTransferDispositionScope>>
async function damageStorageReady(tx: Tx) {
  const [table] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('stock_transfer_damages') IS NOT NULL AS ready`
  return table.ready
}
const id = z.string().trim().min(1).max(150)
const base = z.object({
  organizationId: id, transferId: id, allocationId: id, requestId: id,
  expectedUpdatedAt: z.string().datetime(), reason: z.string().trim().min(1).max(2000),
})
const command = z.discriminatedUnion("operation", [
  base.extend({ operation: z.literal("INTAKE"), quantity: z.string().regex(/^\d{1,9}(?:\.\d{1,3})?$/) }).strict(),
  base.extend({ operation: z.literal("RELEASE"), caseId: id }).strict(),
  base.extend({ operation: z.literal("REQUEST_DISCARD"), caseId: id }).strict(),
  base.extend({ operation: z.literal("WRITE_OFF"), caseId: id }).strict(),
])
const newStatus: Record<TransferDamageOperation, TransferDamageStatus> = {
  INTAKE: "QUARANTINED", RELEASE: "RELEASED", REQUEST_DISCARD: "DISCARD_REQUESTED", WRITE_OFF: "WRITTEN_OFF",
}
type CaseRow = {
  id: string; allocationId: string; destinationLocationId: string; status: TransferDamageStatus
  quantity: Prisma.Decimal; carryingValue: Prisma.Decimal; currency: string
  reportedById: string; reviewedById: string | null; serialNumber: string | null
  batchNumber: string | null; expiryDate: Date | null
  adjustmentId: string | null; journalEntryId: string | null; periodId: string | null
}

function hasRole(access: Access, operation: TransferDamageOperation) {
  if (operation === "WRITE_OFF") return hasRbacPermission(access.auth.permissions, "accounting.journal.post")
  return access.dest && (operation === "INTAKE" ? access.auth.canRequest : access.auth.canApprove)
}

function allowedOperations(c: CaseRow, access: Access, today: string): TransferDamageCaseDTO["allowedOperations"] {
  if (c.reportedById === access.auth.actorId) return []
  if (c.status === "QUARANTINED" && hasRole(access, "REQUEST_DISCARD")) {
    if (c.expiryDate && c.expiryDate.toISOString().slice(0, 10) < today) return ["REQUEST_DISCARD"]
    return ["RELEASE", "REQUEST_DISCARD"]
  }
  if (c.status === "DISCARD_REQUESTED" && c.reviewedById !== access.auth.actorId && hasRole(access, "WRITE_OFF"))
    return ["WRITE_OFF"]
  return []
}

function damageCases(tx: Tx, organizationId: string, transferId: string, caseId?: string) {
  return tx.$queryRaw<CaseRow[]>(Prisma.sql`
    SELECT d.id,d."allocationId",d."destinationLocationId",d.status,d.quantity,d."carryingValue",d.currency,
           d."reportedById",d."reviewedById",d."adjustmentId",d."journalEntryId",d."periodId",
           s."serialNumber",a."batchNumber",a."expiryDate"
    FROM stock_transfer_damages d
    JOIN stock_transfer_allocations a ON (a."organizationId",a."itemId",a.id)=(d."organizationId",d."itemId",d."allocationId")
    LEFT JOIN serial_numbers s ON (s."organizationId",s."itemId",s.id)=(a."organizationId",a."itemId",a."serialId")
    WHERE d."organizationId"=${organizationId} AND a."transferId"=${transferId}
      ${caseId ? Prisma.sql`AND d.id=${caseId}` : Prisma.empty}
    ORDER BY d."createdAt",d.id`)
}

export async function readTransferDamage(input: { organizationId: string; transferId: string }, scope: CustodyScope): Promise<TransferDamageDetail> {
  return db.$transaction(async tx => {
    const access = await loadTransferDispositionScope(tx, input.organizationId, input.transferId, scope, false)
    const { t } = access
    const enabled = transferDamageIntakeEnabled()
    // Previous application versions can still serve transfer detail before this additive migration.
    if (!enabled && !(await damageStorageReady(tx)))
      return { enabled, updatedAt: t.updatedAt.toISOString(), canIntake: false, cases: [] }
    const cases = await damageCases(tx, input.organizationId, t.id)
    type HistoryRow = Omit<TransferDamageCaseDTO["events"][number], "occurredAt"> & { caseId: string; at: Date }
    const events = cases.length ? await tx.$queryRaw<HistoryRow[]>(Prisma.sql`
      SELECT e."caseId",e.operation,e.reason,e."actorId",b."occurredAt" AS at,
             COALESCE(NULLIF(concat_ws(' ',NULLIF(u."firstName",''),NULLIF(u."lastName",'')),''),u.name) AS "actorName"
      FROM stock_transfer_damage_events e JOIN users u ON (u."organizationId",u.id)=(e."organizationId",e."actorId")
      JOIN business_events b ON b."organizationId"=e."organizationId" AND b."sourceId"=e."caseId"
        AND b."eventSource"='INTERNAL' AND b."idempotencyKey"='transfer-damage:'||e.id
        AND b."documentHash"=e."requestHash" AND b."actorId"=e."actorId" AND b.status='APPLIED'
      WHERE e."organizationId"=${input.organizationId} AND e."caseId" IN (${Prisma.join(cases.map(c => c.id))})
      ORDER BY b."occurredAt"+(e."transferUpdatedAt"-e."occurredAt"),e.id`) : []
    const history = new Map<string, TransferDamageCaseDTO["events"]>()
    for (const { caseId, at, operation, reason, actorId, actorName } of events) {
      const entries = history.get(caseId) ?? []
      entries.push({ operation, reason, actorId, actorName, occurredAt: at.toISOString() })
      history.set(caseId, entries)
    }
    const today = new Date().toISOString().slice(0, 10)
    return {
      updatedAt: t.updatedAt.toISOString(), enabled,
      canIntake: enabled && ["IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(t.status) && hasRole(access, "INTAKE"),
      cases: cases.map(c => ({
        id: c.id, allocationId: c.allocationId, locationId: c.destinationLocationId, status: c.status,
        quantity: c.quantity.toNumber(), value: c.carryingValue.toFixed(2), currency: c.currency,
        serialNumber: c.serialNumber, batchNumber: c.batchNumber, expiry: c.expiryDate?.toISOString() ?? null,
        adjustmentId: c.adjustmentId, journalEntryId: c.journalEntryId, periodId: c.periodId,
        allowedOperations: allowedOperations(c, access, today), events: history.get(c.id) ?? [],
      })),
    }
  })
}

export async function recordTransferDamage(input: TransferDamageCommand, scope: CustodyScope) {
  const cmd = command.parse(input)
  const { organizationId, operation, requestId, allocationId, reason } = cmd
  if (organizationId !== scope.organizationId) throw new ForbiddenError("Organization mismatch.")
  const requestHash = hashBusinessPayload({ ...cmd, actorId: scope.actorId })
  return db.$transaction(async tx => {
    const key = JSON.stringify(["transfer-damage", organizationId, requestId])
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
    const access = await loadTransferDispositionScope(tx, organizationId, cmd.transferId, scope, true)
    const { t, auth } = access
    if (!hasRole(access, operation)) throw new ForbiddenError("Current authority for this site and decision is required.")
    if (!transferDamageIntakeEnabled() && !(await damageStorageReady(tx)))
      throw new BusinessRuleError("Damaged transfer inspection is unavailable.")
    const lastAuthAt = operation === "WRITE_OFF" ? await requireTransferFinanceSession(tx, scope) : null
    // Earlier fixture events stored the two local timestamps with an identical offset.
    // The business event retains the UTC instant and the pair retains the exact revision increment.
    const [previous] = await tx.$queryRaw<{ caseId: string; requestHash: string; appliedStatus: TransferDamageStatus; transferUpdatedAt: Date | null }[]>`
      SELECT e."caseId",e."requestHash",e."appliedStatus",
             b."occurredAt"+(e."transferUpdatedAt"-e."occurredAt") AS "transferUpdatedAt"
      FROM stock_transfer_damage_events e LEFT JOIN business_events b
        ON b."organizationId"=e."organizationId" AND b."sourceId"=e."caseId" AND b."eventSource"='INTERNAL'
        AND b."idempotencyKey"='transfer-damage:'||e.id AND b."documentHash"=e."requestHash" AND b."actorId"=e."actorId" AND b.status='APPLIED'
      WHERE e."organizationId"=${organizationId} AND e."requestId"=${requestId}`
    if (previous) {
      if (previous.requestHash !== requestHash) throw new IdempotencyConflictError()
      if (!previous.transferUpdatedAt) throw new ConflictError("The retained damage decision requires review.")
      return { caseId: previous.caseId, status: previous.appliedStatus, updatedAt: previous.transferUpdatedAt.toISOString(), replayed: true }
    }
    if (t.updatedAt.toISOString() !== cmd.expectedUpdatedAt) throw new ConflictError("The transfer changed. Refresh before continuing.")
    const now = new Date()
    const updatedAt = new Date(Math.max(now.getTime(), t.updatedAt.getTime() + 1))
    const status = newStatus[operation]
    let caseId: string
    let completed: boolean | undefined
    if (cmd.operation === "INTAKE") {
      if (!transferDamageIntakeEnabled()) throw new BusinessRuleError("New damaged arrivals are paused.")
      if (!["IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(t.status)) throw new BusinessRuleError("Only outstanding transfer units can enter quarantine.")
      const quantity = new Prisma.Decimal(cmd.quantity)
      if (quantity.lte(0)) throw new BusinessRuleError("Enter a positive quantity for quarantine.")
      const result = await quarantineTransferDamageInTx(tx, { organizationId, transferId: t.id, allocationId, actorId: scope.actorId, quantity, now })
      caseId = result.caseId
      completed = result.complete
    } else {
      const [c] = await damageCases(tx, organizationId, t.id, cmd.caseId)
      if (!c || c.allocationId !== allocationId) throw new NotFoundError("Damage inspection unavailable for this shipment.")
      if (c.reportedById === scope.actorId || (operation === "WRITE_OFF" && c.reviewedById === scope.actorId))
        throw new ForbiddenError("A different person must make this decision.")
      if (!allowedOperations(c, access, now.toISOString().slice(0, 10)).includes(cmd.operation))
        throw new BusinessRuleError("This decision is unavailable for the current inspection or expiry date.")
      caseId = c.id
      const result = await resolveTransferDamageCustodyInTx(tx, {
        organizationId, transferId: t.id, caseId, actorId: scope.actorId, operation: cmd.operation, reason, now,
      })
      if (cmd.operation === "WRITE_OFF") {
        if (!result.adjustmentId || !result.reviewedById) throw new ConflictError("The approved damage adjustment is missing.")
        const posting = await postTransferLossJournalInTx(tx, {
          source: "TRANSFER_DAMAGE", organizationId, actorId: scope.actorId, actorPermissions: auth.permissions,
          confirmedById: result.reviewedById, lastAuthAt, caseId, transferId: t.id, allocationId,
          adjustmentId: result.adjustmentId, amount: result.carryingValue, currency: result.currency, dispatchedAt: result.dispatchedAt, now,
        })
        const linked = await tx.$executeRaw`UPDATE stock_transfer_damages SET "periodId"=${posting.periodId},"journalEntryId"=${posting.journalEntryId}
          WHERE "organizationId"=${organizationId} AND id=${caseId} AND "adjustmentId"=${result.adjustmentId} AND "periodId" IS NULL`
        if (linked !== 1) throw new ConflictError("The damage posting could not be linked to its inspection.")
      }
    }
    await tx.stockTransfer.update({ where: { id: t.id }, data: {
      updatedAt, ...(completed === undefined ? {} : completed ? { status: "COMPLETED", actualDate: now } : { status: "PARTIALLY_RECEIVED" }),
    } })
    const [c] = await damageCases(tx, organizationId, t.id, caseId)
    if (!c || c.status !== status) throw new ConflictError("The custody decision is inconsistent with its inspection.")
    const stepId = randomUUID()
    await tx.$executeRaw`INSERT INTO stock_transfer_damage_events
      (id,"organizationId","caseId",operation,reason,"actorId","requestId","requestHash","appliedStatus","transferUpdatedAt","occurredAt")
      VALUES (${stepId},${organizationId},${caseId},${operation}::"TransferDamageOperation",${reason},${scope.actorId},${requestId},${requestHash},
              ${status}::"TransferDamageStatus",${updatedAt}::timestamptz AT TIME ZONE 'UTC',${now}::timestamptz AT TIME ZONE 'UTC')`
    const event = await recordBusinessEventInTx(tx, {
      organizationId, actorId: scope.actorId, occurredAt: now, eventSource: "INTERNAL", sourceEntityType: "STOCK_TRANSFER_DAMAGE",
      sourceId: caseId, locationId: t.toLocationId, eventType: "stock.transfer.damage." + status.toLowerCase(),
      idempotencyKey: "transfer-damage:" + stepId, documentHash: requestHash,
      payload: { stepId, transferId: t.id, allocationId, operation, reason, quantity: c.quantity.toFixed(3),
        carryingValue: c.carryingValue.toFixed(2), currency: c.currency, destinationLocationId: c.destinationLocationId,
        serialNumber: c.serialNumber, batchNumber: c.batchNumber, expiry: c.expiryDate?.toISOString() ?? null,
        reportedById: c.reportedById, reviewedById: c.reviewedById, adjustmentId: c.adjustmentId,
        journalEntryId: c.journalEntryId, periodId: c.periodId },
    })
    if (!event.created) throw new ConflictError("This inspection already has a retained decision.")
    await markBusinessEventAppliedInTx(tx, organizationId, event.event.id)
    if (c.adjustmentId && operation === "WRITE_OFF") {
      await tx.stockAdjustment.update({ where: { id: c.adjustmentId }, data: { postedBusinessEventId: event.event.id } })
      await requireTransferFinanceSession(tx, scope)
    }
    return { caseId, status, updatedAt: updatedAt.toISOString(), replayed: false }
  }, { timeout: 30000 })
}
