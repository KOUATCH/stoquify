import "server-only"
import { Prisma, type CommercialAgentShortage } from "@prisma/client"
import { db } from "@/prisma/db"
import { expandPermissions, hasAllRbacPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { commercialShortageSchema, commercialShortageReviewSchema } from "./commercial-agent.schemas"
import { assertCommercialAgentAuthorityInTx, assertCommercialAgentSite, type CommercialAgentActor } from "./commercial-agent-access"
import { organizationBusinessDate } from "./commercial-agent.service"
import { canDecide, canReadCharge, shortageInclude, shortageSnapshot, type ShortageSource } from "./commercial-agent-shortage-read"
import { findMissingReceivableAccounts, findMissingRepaymentReceipts, postMissingLossFinance, verifyMissingRepayment } from "./commercial-agent-shortage-finance"
import { assertMissingStockInTx, postMissingStockLoss } from "./commercial-agent-shortage-stock"
import { postCommercialAgentSettlementStock } from "./commercial-agent-stock"
export { listAgentShortages } from "./commercial-agent-shortage-read"

type Tx = Prisma.TransactionClient
type Actor = CommercialAgentActor
const D = Prisma.Decimal
const stale = () => new ConflictError("The shortage changed. Reload the settlement and check the remaining balance.")
const unavailable = () => new NotFoundError("Approved handover unavailable.")
const restricted = () => new ForbiddenError("Additional shortage authority is required.")

async function lockSource(tx: Tx, actor: Actor, id: string, review: boolean) {
  const { orgId: organizationId, userId } = actor
  const scope = await tx.commercialAgentSettlement.findFirst({ where: { id, organizationId, status: "APPROVED" },
    select: { agentId: true, locationId: true } })
  if (!scope) throw unavailable()
  const sites = await assertCommercialAgentAuthorityInTx(tx, actor, review ? "review" : "requestChange", scope.locationId)
  // Match the lock order of sale, deposit and correction commands.
  await tx.$queryRaw`SELECT id FROM commercial_agents WHERE "organizationId"=${organizationId} AND id=${scope.agentId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM commercial_agent_settlements WHERE "organizationId"=${organizationId} AND id=${id} FOR UPDATE`
  const s = await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id, ...scope, status: "APPROVED", isCancelled: false }, include: shortageInclude })
  if (!s?.reviewedById) throw unavailable()
  for (const line of s.lines) assertCommercialAgentSite(sites, line.dispatchLine.dispatch.sourceLocationId)
  const roles = await tx.role.findMany({ where: { organizationId, users: { some: { id: userId } } }, select: { permissions: true } })
  const permissions = expandPermissions(roles.flatMap(r => r.permissions))
  if (!review && s.submittedById !== userId && !hasRbacPermission(permissions, "AGENT_TRANSACTIONS_RECONCILE")) throw unavailable()
  return { s, permissions }
}

async function requireModule(tx: Tx, actor: Actor, permissions: readonly string[], moduleSlug: "inventory" | "accounting" | "pos") {
  const grant = await evaluateModuleAccessInTx(tx, { organizationId: actor.orgId, userId: actor.userId, actorPermissions: [...permissions],
    moduleSlug, surface: "commercial-agents.shortages", surfaceType: "action", mode: "enforce", accessIntent: "write" })
  if (!grant.allowed) throw restricted()
}

async function activeShift(tx: Tx, s: ShortageSource, userId: string, sessionId: string) {
  const active = await tx.$queryRaw<{ id: string }[]>`
    SELECT p.id FROM pos_sessions p JOIN pos_terminals t ON t.id=p."terminalId" AND t."currentSessionId"=p.id
    JOIN locations l ON l.id=t."locationId" AND l.id=p."locationId"
    WHERE p.id=${sessionId} AND p."userId"=${userId} AND p.status='ACTIVE' AND l.id=${s.locationId}
      AND p."organizationId"=${s.organizationId} AND t."organizationId"=p."organizationId" AND l."organizationId"=p."organizationId"
      AND t."isActive" AND l."isActive" AND l."deletedAt" IS NULL FOR SHARE OF p,t,l`
  if (!active.length) throw new ConflictError("Use an active cashier shift at the original sales point.")
}

export async function requestAgentShortage(actor: Actor, raw: unknown, client = db) {
  const input = commercialShortageSchema.parse(raw)
  const { orgId: organizationId, userId: requestedById } = actor
  const { reference, version, settlementId, operation, reason, evidenceReference } = input
  const payloadHash = hashBusinessPayload({ ...input, requestedById })
  return client.$transaction(async tx => {
    const { s, permissions } = await lockSource(tx, actor, settlementId, false)
    if (operation === "CHARGE" || operation === "REPAY") {
      if (!canReadCharge(permissions)) throw restricted()
      await requireModule(tx, actor, permissions, "accounting")
    }
    if ("posSessionId" in input && !hasAllRbacPermissions(permissions, ["AGENT_SETTLEMENTS_CREATE", "pos.use"])) throw restricted()
    const existing = await tx.commercialAgentShortage.findUnique({ where: { organizationId_reference: { organizationId, reference } } })
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new IdempotencyConflictError("This shortage reference is already in use.")
      return { id: existing.id }
    }
    const current = shortageSnapshot(s)
    if (current.version !== version || s.reversals.some(r => r.status === "PENDING") || s.shortages.some(c => c.status === "PENDING")) throw stale()
    if (current.disputed !== (operation === "RESUME") || (!current.disputed && !current.active)) throw stale()
    if ("dispatchLineId" in input) {
      const entry = current.open.find(l => l.line.dispatchLineId === input.dispatchLineId)
      if (!entry || entry.remaining.lt(input.quantity)) throw new ConflictError("Quantity exceeds the remaining missing balance.")
      const trace = entry.line.dispatchLine
      if (trace.serialNumber && !new D(input.quantity).eq(1)) throw new BusinessRuleError("Process one whole serial.")
      if ("posSessionId" in input) {
        await requireModule(tx, actor, permissions, "pos")
        await activeShift(tx, s, requestedById, input.posSessionId)
        if (operation !== "HOLD") {
          const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
          if ((trace.expiryDate && trace.expiryDate.toISOString().slice(0, 10) < organizationBusinessDate(org.timezone)) ||
              (trace.batchNumber && await tx.commercialAgentRecall.findFirst({ where: { organizationId, itemId: trace.itemId, batchNumber: trace.batchNumber } }))) {
            throw new BusinessRuleError("Expired or recalled units must remain on hold.")
          }
        }
      }
      if (input.operation === "CHARGE" && !(await findMissingReceivableAccounts(tx, organizationId, s.currency)).some(a => a.id === input.receivableAccountId)) throw restricted()
    }
    if (input.operation === "REPAY") {
      if (!current.charges.some(c => c.id === input.chargeId)) throw stale()
      const receipts = await findMissingRepaymentReceipts(tx, { organizationId, chargeId: input.chargeId })
      if (!receipts.some(r => r.id === input.receiptLineId && new D(input.amount).eq(r.amount))) throw new ConflictError("Select an unused posted receipt for the outstanding charge.")
    }
    return tx.commercialAgentShortage.create({ data: {
      organizationId, settlementId, reference, version, payloadHash, operation, requestedById, reason, evidenceReference,
      ...("dispatchLineId" in input && { dispatchLineId: input.dispatchLineId, quantity: input.quantity }),
      ...("posSessionId" in input && { posSessionId: input.posSessionId, inspected: "inspected" in input }),
      ...("amount" in input && { amount: input.amount }),
      ...(input.operation === "CHARGE" && { receivableAccountId: input.receivableAccountId, acknowledged: true }),
      ...(input.operation === "REPAY" && { chargeId: input.chargeId, proposedReceiptLineId: input.receiptLineId }),
    }, select: { id: true } })
  }, { timeout: 30000 }).catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw stale()
    throw error
  })
}

// A second slip accounts for the previously missing units. The original approval
// already consumed the dispatch allocation. Only the retained inventory now moves.
async function supplement(tx: Tx, original: ShortageSource, request: CommercialAgentShortage, actorId: string,
  operation: "RECOVER" | "SALE" | "HOLD", now: Date, note: string) {
  const { organizationId, agentId, locationId, currency } = original
  const { id: shortageId, settlementId, requestedById: submittedById, evidenceReference } = request
  const posSessionId = request.posSessionId!, dispatchLineId = request.dispatchLineId!, quantity = request.quantity!
  await activeShift(tx, original, submittedById, posSessionId)
  const { trace, sourceTransactionId, settlement } = await assertMissingStockInTx(tx, {
    organizationId, actorId, shortageId, settlementId, dispatchLineId, operation, quantity, now,
  })
  const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } })
  const today = organizationBusinessDate(org.timezone, now)
  const businessDate = new Date(today)
  const expired = trace.expiryDate && trace.expiryDate.toISOString().slice(0, 10) < today
  const zero = new D(0)
  const line = { dispatchLineId, lineAmount: request.amount ?? zero,
    soldQuantity: operation === "SALE" ? quantity : zero, saleableQuantity: operation === "RECOVER" ? quantity : zero,
    damagedQuantity: operation === "HOLD" ? quantity : zero, missingQuantity: zero,
    expiredQuantity: expired ? quantity : zero, qualityQuantity: operation === "HOLD" && !expired ? quantity : zero }
  const reference = "SHORT-" + shortageId.toUpperCase()
  const receipt = await tx.commercialAgentSettlement.create({ data: {
    organizationId, agentId, locationId, currency, posSessionId, businessDate, reference, evidenceReference,
    payloadHash: hashBusinessPayload({ request: request.payloadHash, shortageId, reference, today }),
    submittedById, exceptionNote: request.reference + " / " + original.reference + " — " + request.reason,
    declaredCash: 0, countedCash: 0, salesTotal: line.lineAmount, returnsInspected: operation !== "SALE",
    referenceTotal: line.soldQuantity.times(trace.unitPrice).toDecimalPlaces(2), lines: { createMany: { data: [line] } },
  }, select: { id: true } })
  const stock = await postCommercialAgentSettlementStock(tx, {
    organizationId, actorId, documentId: receipt.id, custodyLocationId: settlement.agent.custodyLocationId,
    quarantineLocationId: settlement.agent.quarantineLocationId, returnLocationId: locationId,
    lines: [{ ...line, itemId: trace.itemId, dispatchLine: trace }], occurredAt: now, businessDate, currentBusinessDate: today,
  })
  if (!stock.eventId) throw stale()
  await tx.commercialAgentSettlement.update({ where: { id: receipt.id }, data: { status: "APPROVED", stockEventId: stock.eventId,
    reviewedById: actorId, reviewedAt: now, reviewNote: note } })
  return { supplementaryId: receipt.id, stockEventId: stock.eventId, sourceTransactionId }
}

export async function reviewAgentShortage(actor: Actor, raw: unknown, client = db) {
  const input = commercialShortageReviewSchema.parse(raw)
  const { orgId: organizationId, userId: actorId } = actor
  const { shortageId, decision: status, evidenceReference: reviewEvidence, reason: reviewNote } = input
  return client.$transaction(async tx => {
    const scope = await tx.commercialAgentShortage.findFirst({ where: { organizationId, id: shortageId }, select: { settlementId: true } })
    if (!scope) throw unavailable()
    const { s, permissions } = await lockSource(tx, actor, scope.settlementId, true)
    const c = s.shortages.find(row => row.id === shortageId)
    if (!c) throw unavailable()
    const { operation, settlementId } = c
    if (c.requestedById === actorId || s.submittedById === actorId) throw new ForbiddenError("An independent reviewer is required.")
    if (!canDecide(permissions, operation)) throw restricted()
    const session = await tx.session.findFirst({ where: { id: actor.sessionId, userId: actorId, token: actor.sessionToken }, select: { assuranceVerifiedAt: true } })
    const now = new Date(), lastAuthAt = session?.assuranceVerifiedAt
    if (!lastAuthAt || lastAuthAt > now || now.getTime() - lastAuthAt.getTime() > 300000) throw new ForbiddenError("Confirm your identity before reviewing a shortage.")
    if (c.status !== "PENDING") {
      if (c.reviewedById === actorId && c.status === status && c.reviewEvidence === reviewEvidence && c.reviewNote === reviewNote) return { id: c.id }
      throw new IdempotencyConflictError("A decision already exists for this shortage.")
    }
    const data: Prisma.CommercialAgentShortageUncheckedUpdateInput = { status, reviewedById: actorId, reviewedAt: now, reviewEvidence, reviewNote }
    if (status === "APPROVED") {
      const current = shortageSnapshot(s)
      if (current.version !== c.version || current.disputed !== (operation === "RESUME")) throw stale()
      const context = { organizationId, actorId, actorPermissions: [...permissions], lastAuthAt, now, shortageId }
      if (c.quantity) await requireModule(tx, actor, permissions, "inventory")
      if (operation === "RECOVER" || operation === "HOLD" || operation === "SALE") {
        await requireModule(tx, actor, permissions, "pos")
        Object.assign(data, await supplement(tx, s, c, actorId, operation, now, reviewNote))
      } else if (operation === "WRITE_OFF" || operation === "CHARGE") {
        const stock = await postMissingStockLoss(tx, { ...context, operation, settlementId, dispatchLineId: c.dispatchLineId!, quantity: c.quantity! })
        if (operation === "CHARGE" && !stock.carryingValue.eq(c.amount!)) {
          throw new ConflictError("The signed charge differs from the current inventory carrying value. Recheck the evidence.")
        }
        const journal = await postMissingLossFinance(tx, { ...context, ...stock, operation, receivableAccountId: c.receivableAccountId })
        Object.assign(data, stock, { journalEntryId: journal.journalEntryId })
      } else if (operation === "REPAY") {
        await verifyMissingRepayment(tx, { ...context, chargeId: c.chargeId!, receiptLineId: c.proposedReceiptLineId!, amount: c.amount! })
        data.receiptLineId = c.proposedReceiptLineId
      }
    }
    return tx.commercialAgentShortage.update({ where: { id: shortageId, organizationId, status: "PENDING" }, data, select: { id: true } })
  }, { timeout: 30000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
