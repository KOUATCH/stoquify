import "server-only"
import { Prisma } from "@prisma/client"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { linkAccountingSource } from "@/services/accounting/posting.service"
import { requireActivePostingRule } from "@/services/accounting/posting-rules.service"
import { lockJournalPostingCatalogInTx } from "@/services/accounting/journal-posting-order.service"
import { lockCloseAssessmentPeriodsInTx } from "@/services/accounting/close-assessment-order.service"
import { recordPostedJournalCloseInvalidationInTx } from "@/services/accounting/journal-close-invalidation.service"
import { enforceSensitiveAction } from "@/services/controls/sensitive-action.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { recordInventoryValuationCloseInvalidationInTx } from "./inventory-close-invalidation.service"

import { remainingTransferShare } from "./transfer-tracking-posting"

type Tx = Prisma.TransactionClient
export type TransferLossPosting = {
  source?: "TRANSFER_SHORTAGE" | "TRANSFER_DAMAGE"
  organizationId: string
  actorId: string
  confirmedById: string
  actorPermissions: readonly string[]
  lastAuthAt: Date | null
  caseId: string
  allocationId: string
  transferId: string
  adjustmentId: string
  amount: Prisma.Decimal
  currency: string
  now: Date
  dispatchedAt: Date
}
type DisposalPosting = Pick<TransferLossPosting, "organizationId" | "actorId" | "actorPermissions" | "lastAuthAt" | "adjustmentId" | "now"> & {
  changeId: string
  sourceTransactionId: string
}
type ShortagePosting = Omit<DisposalPosting, "changeId" | "sourceTransactionId"> & {
  shortageId: string
  operation: "WRITE_OFF" | "CHARGE"
  stockEventId: string
  carryingValue: Prisma.Decimal
  receivableAccountId: string | null
}
type AgentAdjustment = (DisposalPosting & { source: "COMMERCIAL_AGENT_DISPOSAL" })
  | (ShortagePosting & { source: "COMMERCIAL_AGENT_SHORTAGE" })
type InventoryLoss = TransferLossPosting | (AgentAdjustment & {
  sourceTransactionId: string
  agentId: string
  caseId: string
  dispatchedAt: Date
  amount: Prisma.Decimal
  currency: string
  settlementId: string
  dispatchLineId: string
  stockEventId: string
})
type LossEvidence = {
  itemId: string
  locationId: string
  transferNumber: string
  adjustmentNumber: string
  reportedById: string
  confirmedById: string
  dispatchedAt: Date
  quantity: Prisma.Decimal
  dispatchedQuantity: Prisma.Decimal
  dispatchedValue: Prisma.Decimal
  receivedQuantity: Prisma.Decimal
  receivedValue: Prisma.Decimal
  disposedQuantity: Prisma.Decimal
  disposedValue: Prisma.Decimal
  adjustedQuantity: Prisma.Decimal
  adjustmentValue: Prisma.Decimal | null
}
type PostingResult = {
  periodId: string
  sourcePeriodId: string
  journalEntryId: string | null
  postingBatchId: string | null
}
const purpose = { sourceType: "STOCK_ADJUSTMENT", postingPurpose: "INVENTORY_ADJUSTMENT" } as const

async function readLossEvidence(tx: Tx, input: TransferLossPosting) {
  const rows = await tx.$queryRaw<LossEvidence[]>`
    SELECT s."itemId", a."locationId", t."transferNumber", a."adjustmentNumber", s."reportedById", s."confirmedById",
           m."effectiveAt" AS "dispatchedAt", s.quantity, c."dispatchedQuantity", c."dispatchedValue",
           c."receivedQuantity", c."receivedValue", c."disposedQuantity", c."disposedValue",
           line."adjustedQuantity", line."totalCost" AS "adjustmentValue"
    FROM stock_transfer_shortages s
    JOIN stock_transfer_allocations c ON c.id = s."allocationId" AND c."itemId" = s."itemId" AND c."organizationId" = s."organizationId"
    JOIN stock_transfers t ON t.id = c."transferId" AND t."organizationId" = c."organizationId"
    JOIN inventory_transactions m ON m.id = c."dispatchMovementId" AND m."organizationId" = s."organizationId"
      AND m."itemId" = s."itemId" AND m."referenceId" = t.id AND m."referenceType" = 'STOCK_TRANSFER'
      AND m.type = 'TRANSFER_OUT' AND m."locationId" = t."fromLocationId"
    JOIN organizations o ON o.id = s."organizationId" AND o.currency = c.currency
    JOIN stock_adjustments a ON a.id = ${input.adjustmentId} AND a."organizationId" = o.id
      AND a.type = 'WRITE_OFF' AND a.status = 'COMPLETED' AND a."deletedAt" IS NULL
      AND a."locationId" = t."toLocationId" AND a."createdById" = s."reportedById" AND a."approvedById" = s."confirmedById"
      AND a.metadata->>'source' = 'TRANSFER_SHORTAGE' AND a.metadata->>'caseId' = s.id
      AND a.metadata->>'allocationId' = c.id AND a.metadata->>'transferId' = t.id
    JOIN stock_adjustment_lines line ON line."adjustmentId" = a.id AND line."itemId" = s."itemId"
    WHERE s.id = ${input.caseId} AND s."organizationId" = ${input.organizationId}
      AND c.id = ${input.allocationId} AND t.id = ${input.transferId} AND c.currency = ${input.currency}
      AND s.status = 'CONFIRMED' AND s."confirmedReceived" = c."receivedQuantity" AND s."confirmedDisposed" = c."disposedQuantity"
      AND m."reversalOfTransactionId" IS NULL AND NOT EXISTS (
        SELECT 1 FROM inventory_transactions r WHERE r."reversalOfTransactionId" = m.id
      )
    FOR SHARE OF o, s, c, t, m, a, line
  `
  const row = rows[0]
  if (
    rows.length !== 1 ||
    row.confirmedById !== input.confirmedById ||
    row.dispatchedAt.getTime() !== input.dispatchedAt.getTime() ||
    !row.adjustedQuantity.eq(row.quantity.neg()) ||
    !row.adjustmentValue?.abs().eq(input.amount)
  ) {
    throw new ConflictError(
      "The confirmed transfer loss and its write-off adjustment could not be reconciled.",
    )
  }
  if (input.actorId === row.reportedById || input.actorId === row.confirmedById)
    throw new ForbiddenError("An independent finance approver must post the transfer loss.")
  if (!remainingTransferShare(row, row.quantity).eq(input.amount))
    throw new ConflictError("The loss value differs from the original dispatch allocation.")
  return row
}

async function readDamageLossEvidence(tx: Tx, input: TransferLossPosting) {
  const rows = await tx.$queryRaw<{
    itemId: string; locationId: string; transferNumber: string; adjustmentNumber: string;
    reportedById: string; confirmedById: string; dispatchedAt: Date; quantity: Prisma.Decimal;
    carryingValue: Prisma.Decimal; adjustedQuantity: Prisma.Decimal; adjustmentValue: Prisma.Decimal | null
  }[]>`
    SELECT d."itemId", d."destinationLocationId" AS "locationId", t."transferNumber", a."adjustmentNumber",
           d."reportedById", d."reviewedById" AS "confirmedById", m."effectiveAt" AS "dispatchedAt",
           d.quantity, d."carryingValue", l."adjustedQuantity", l."totalCost" AS "adjustmentValue"
    FROM stock_transfer_damages d
    JOIN stock_transfer_allocations c ON (c."organizationId",c."itemId",c.id)=(d."organizationId",d."itemId",d."allocationId")
    JOIN stock_transfers t ON (t."organizationId",t.id,t."toLocationId")=(c."organizationId",c."transferId",d."destinationLocationId")
    JOIN organizations o ON o.id=d."organizationId" AND o.currency=d.currency AND c.currency=d.currency
    JOIN inventory_transactions m ON (m."organizationId",m."itemId",m.id)=(c."organizationId",c."itemId",c."dispatchMovementId")
      AND m."referenceId"=t.id AND m."referenceType"='STOCK_TRANSFER' AND m.type='TRANSFER_OUT' AND m."locationId"=t."fromLocationId"
    JOIN stock_transfer_damage_events i ON i."caseId"=d.id AND i."organizationId"=d."organizationId"
      AND i.operation='INTAKE' AND i."actorId"=d."reportedById" AND i."appliedStatus"='QUARANTINED'
    JOIN stock_transfer_damage_events r ON r."caseId"=d.id AND r."organizationId"=d."organizationId"
      AND r.operation='REQUEST_DISCARD' AND r."actorId"=d."reviewedById" AND r."appliedStatus"='DISCARD_REQUESTED'
      AND r."transferUpdatedAt">i."transferUpdatedAt"
    JOIN business_events b ON b."organizationId"=d."organizationId" AND b."sourceId"=d.id AND b."actorId"=i."actorId"
      AND b."eventSource"='INTERNAL' AND b."idempotencyKey"='transfer-damage:'||i.id AND b.status='APPLIED'
      AND b.payload->>'carryingValue'=d."carryingValue"::text AND b.payload->>'quantity'=d.quantity::text
    JOIN stock_adjustments a ON a.id=d."adjustmentId" AND a."organizationId"=d."organizationId" AND a.type='WRITE_OFF'
      AND a.status='COMPLETED' AND a."deletedAt" IS NULL AND a."locationId"=d."destinationLocationId"
      AND a."createdById"=d."reportedById" AND a."approvedById"=d."reviewedById"
      AND a.metadata->>'source'='TRANSFER_DAMAGE' AND a.metadata->>'caseId'=d.id
      AND a.metadata->>'allocationId'=c.id AND a.metadata->>'transferId'=t.id
    JOIN stock_adjustment_lines l ON l."adjustmentId"=a.id AND l."itemId"=d."itemId"
    WHERE d."organizationId"=${input.organizationId} AND d.id=${input.caseId} AND d."allocationId"=${input.allocationId}
      AND t.id=${input.transferId} AND a.id=${input.adjustmentId} AND d.currency=${input.currency}
      AND d.status='WRITTEN_OFF' AND d."periodId" IS NULL AND d."journalEntryId" IS NULL
      AND d."reportedById"<>d."reviewedById" AND m."reversalOfTransactionId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM inventory_transactions undo WHERE undo."reversalOfTransactionId"=m.id)
    FOR SHARE OF d,c,t,o,m,i,r,b,a,l
  `
  const row = rows[0]
  if (rows.length !== 1 || row.confirmedById !== input.confirmedById ||
      row.dispatchedAt.getTime() !== input.dispatchedAt.getTime() || !row.carryingValue.eq(input.amount) ||
      !row.adjustedQuantity.eq(row.quantity.neg()) || !row.adjustmentValue?.eq(input.amount)) {
    throw new ConflictError("The damage inspection, retained carrying value and disposal adjustment must reconcile.")
  }
  if (input.actorId === row.reportedById || input.actorId === row.confirmedById)
    throw new ForbiddenError("A separate Finance approver must post the damaged inventory loss.")
  return row
}

async function accountingPeriods(tx: Tx, input: InventoryLoss) {
  await lockJournalPostingCatalogInTx(tx, input.organizationId)
  const periods = await tx.accountingPeriod.findMany({
    where: { organizationId: input.organizationId, endDate: { gte: input.dispatchedAt } },
    select: { id: true, startDate: true, endDate: true },
    orderBy: { id: "asc" },
  })
  const covers = (at: Date) => periods.filter((p) => p.startDate <= at && p.endDate >= at)
  const original = covers(input.dispatchedAt)
  const current = covers(input.now)
  if (original.length !== 1 || current.length !== 1 || input.now < input.dispatchedAt)
    throw new BusinessRuleError(
      "Finance must resolve the dispatch and posting periods before approving this loss.",
    )
  const postingPeriod = await getOpenPeriodForDate(input.organizationId, input.now, tx)
  if (current[0].id !== postingPeriod.id)
    throw new ConflictError("The accounting period changed. Review the transfer loss again.")
  const affected = periods.map((p) => p.id)
  await lockCloseAssessmentPeriodsInTx(tx, input.organizationId, affected)
  return { periodId: postingPeriod.id, sourcePeriodId: original[0].id, affected }
}

function appliesToLoss(condition: Prisma.JsonValue | null) {
  if (condition === null) return true
  if (typeof condition !== "object" || Array.isArray(condition))
    throw new BusinessRuleError("Review the inventory loss posting rule condition.")
  const keys = Object.keys(condition)
  if (!keys.length) return true
  if (keys.length !== 1 || !["DECREASE", "INCREASE"].includes(String(condition.adjustmentDirection)))
    throw new BusinessRuleError("Review the inventory loss posting rule condition.")
  return condition.adjustmentDirection === "DECREASE"
}

async function lossPostingAccounts(tx: Tx, input: InventoryLoss) {
  const { organizationId } = input
  const first = await requireActivePostingRule(organizationId, { ...purpose, effectiveAt: input.now }, tx)
  await tx.$queryRaw`SELECT id FROM posting_rules WHERE id = ${first.id} AND "organizationId" = ${organizationId} FOR UPDATE`
  await tx.$queryRaw`SELECT id FROM posting_rule_lines WHERE "postingRuleId" = ${first.id} ORDER BY id FOR SHARE`
  const rule = await requireActivePostingRule(organizationId, { ...purpose, effectiveAt: input.now }, tx)
  if (rule.id !== first.id)
    throw new ConflictError("The inventory loss rule changed. Review the transfer loss again.")
  const lines = rule.lines.filter((line) => appliesToLoss(line.condition))
  if (
    lines.length !== 2 ||
    lines.some((line) => line.amountSource !== "SOURCE_AMOUNT" || !line.multiplier.eq(1)) ||
    new Set(lines.map((line) => line.side)).size !== 2
  )
    throw new BusinessRuleError(
      "Configure a loss debit and inventory credit for the full original carrying value.",
    )
  const accounts = await tx.$queryRaw<
    { id: string; mappingKey: string; type: string; normalBalance: string; currency: string | null }[]
  >`
    SELECT a.id, a."mappingKey", a.type, a."normalBalance", a.currency FROM chart_of_accounts a
    WHERE a."organizationId" = ${organizationId} AND a."mappingKey" IN ('INVENTORY','INVENTORY_VARIANCE')
      AND a."deletedAt" IS NULL AND a."isActive"
      AND NOT EXISTS (SELECT 1 FROM chart_of_accounts c WHERE c."parentId" = a.id)
    ORDER BY a.id FOR UPDATE OF a
  `
  const mapped = lines.map((line) => {
    const debit = line.side === "DEBIT"
    const key = debit ? "INVENTORY_VARIANCE" : "INVENTORY"
    const matching = accounts.filter(
      (a) =>
        a.mappingKey === key &&
        a.type === (debit ? "EXPENSE" : "ASSET") &&
        a.normalBalance === "DEBIT" &&
        (a.currency === null || a.currency === input.currency) &&
        (line.accountId ? a.id === line.accountId : line.mappingKey === key),
    )
    if (matching.length !== 1)
      throw new BusinessRuleError(
        "Finance must configure unique, active inventory and loss expense accounts in the dispatch currency.",
      )
    return {
      lineNumber: line.lineNumber,
      accountId: matching[0].id,
      debit: debit ? input.amount : new Prisma.Decimal(0),
      credit: debit ? new Prisma.Decimal(0) : input.amount,
      dimensions: line.dimensions ?? undefined,
    }
  })
  // A confirmed agent charge replaces only the variance debit. The decrease
  // rule still establishes the stock credit and full carrying value.
  if (input.source === "COMMERCIAL_AGENT_SHORTAGE" && input.operation === "CHARGE") {
    const [receivable] = await tx.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM chart_of_accounts a
      JOIN organization_accounting_settings s ON s."organizationId"=a."organizationId"
        AND s."accountingEnabled" AND s."setupStatus"='READY' AND s."baseCurrency"=${input.currency}
        AND s."roundingScale"=2 AND s."roundingMode"='HALF_UP'
      WHERE a."organizationId"=${organizationId} AND a.id=${input.receivableAccountId}
        AND a.type='ASSET' AND a."normalBalance"='DEBIT' AND a."mappingKey"='ACCOUNTS_RECEIVABLE'
        AND a."deletedAt" IS NULL AND a."isActive" AND a."allowManualPost" AND COALESCE(a."syscohadaClass",'') NOT LIKE '5%'
        AND (a.currency IS NULL OR a.currency=${input.currency})
        AND NOT EXISTS (SELECT 1 FROM chart_of_accounts c WHERE c."parentId"=a.id)
      FOR SHARE OF a,s`
    if (!receivable) throw new BusinessRuleError("Configure a postable receivable and native accounting before assigning this loss.")
    const debit = mapped.find(line => line.debit.gt(0))!
    debit.accountId = receivable.id
    debit.dimensions = { commercialAgentId: input.agentId }
  }
  const journals = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM journals WHERE "organizationId" = ${organizationId} AND type = 'INVENTORY' AND "isDefault" AND "isActive"
    ORDER BY id LIMIT 2 FOR SHARE
  `
  if (journals.length !== 1)
    throw new BusinessRuleError(
      "Finance must designate one active default inventory journal for inventory losses.",
    )
  return { mapped, journalId: journals[0].id, ruleId: rule.id }
}

async function assertAccountingAccess(tx: Tx, input: Pick<TransferLossPosting, "organizationId" | "actorId" | "actorPermissions">, surface: string) {
  const access = await evaluateModuleAccessInTx(tx, {
    organizationId: input.organizationId,
    userId: input.actorId,
    actorPermissions: input.actorPermissions,
    moduleSlug: "accounting",
    surfaceType: "action",
    surface,
    accessIntent: "write",
    mode: "enforce",
  })
  if (!access.allowed) throw new ForbiddenError("The accounting module is unavailable for posting.")
}

/** Called after locking a confirmed case and creating its adjustment, before case settlement. */
export async function postTransferLossJournalInTx(
  tx: Tx,
  input: TransferLossPosting,
): Promise<PostingResult> {
  if (input.source !== undefined && input.source !== "TRANSFER_DAMAGE" && input.source !== "TRANSFER_SHORTAGE")
    throw new BusinessRuleError("Invalid transfer loss source.")
  await assertAccountingAccess(tx, input, "inventory.transfer.loss")
  const source = input.source === "TRANSFER_DAMAGE" ? await readDamageLossEvidence(tx, input) : await readLossEvidence(tx, input)
  return postInventoryLossInTx(tx, input, { ...source, reference: source.transferNumber })
}

/** The quarantined receipt, physical outflow and loss adjustment must agree before
 * the pending decision can be finalized. Never treat the sale as a transfer or reverse it. */
export async function postCommercialAgentDisposalJournalInTx(tx: Tx, input: DisposalPosting): Promise<PostingResult> {
  return postAgentAdjustment(tx, { ...input, source: "COMMERCIAL_AGENT_DISPOSAL" })
}

export async function postCommercialAgentShortageJournalInTx(tx: Tx, input: ShortagePosting): Promise<PostingResult> {
  return postAgentAdjustment(tx, { ...input, source: "COMMERCIAL_AGENT_SHORTAGE" })
}

async function postAgentAdjustment(tx: Tx, input: AgentAdjustment): Promise<PostingResult> {
  const shortage = input.source === "COMMERCIAL_AGENT_SHORTAGE"
  await assertAccountingAccess(tx, input, shortage ? "commercial-agents.shortage" : "commercial-agents.disposal")
  // A missing unit never left custody. Its inbound evidence belongs to the
  // dispatch. A quarantined unit arrived with the original settlement.
  const caseId = shortage ? input.shortageId : input.changeId
  const operation = shortage ? input.operation : "DISPOSE"
  const kind = shortage ? "shortage" : "dispose"
  const rows = await tx.$queryRaw<{
    settlementId: string; dispatchLineId: string; stockEventId: string; reference: string; adjustmentNumber: string
    agentId: string; sourceTransactionId: string
    itemId: string; locationId: string; submittedById: string; confirmedById: string; dispatchedAt: Date
    currency: string; amount: Prisma.Decimal; payload: Prisma.JsonValue; payloadHash: string
  }[]>`
    SELECT c."settlementId", c."dispatchLineId", e.id AS "stockEventId", c.reference, a."adjustmentNumber",
      g.id AS "agentId", m.id AS "sourceTransactionId",
      d."itemId", s."locationId", s."submittedById", c."requestedById" AS "confirmedById",
      m."effectiveAt" AS "dispatchedAt", s.currency, x."totalCost" AS amount, e.payload, e."payloadHash"
    FROM ${shortage ? Prisma.sql`commercial_agent_shortages` : Prisma.sql`commercial_agent_changes`} c
    JOIN commercial_agent_settlements s ON s.id=c."settlementId" AND s."organizationId"=c."organizationId"
      AND s.status='APPROVED'
    JOIN commercial_agent_settlement_lines sl ON sl."organizationId"=c."organizationId" AND sl."settlementId"=s.id
      AND sl."dispatchLineId"=c."dispatchLineId"
      AND ${shortage ? Prisma.sql`sl."missingQuantity"` : Prisma.sql`sl."damagedQuantity"`}>=c.quantity
    JOIN commercial_agent_dispatch_lines d ON d.id=c."dispatchLineId" AND d."organizationId"=c."organizationId"
    JOIN commercial_agents g ON g.id=s."agentId" AND g."organizationId"=c."organizationId"
    JOIN organizations o ON o.id=c."organizationId" AND o.currency=s.currency
    JOIN inventory_transactions m ON m."organizationId"=o.id AND m.type='TRANSFER_IN' AND m."itemId"=d."itemId"
      AND ${shortage ? Prisma.sql`m."referenceId"=d."dispatchId" AND m."referenceNumber"='commercial-agent-dispatch-stock:'||d."dispatchId"
        AND m."locationId"=g."custodyLocationId" AND m.quantity=d.quantity`
        : Prisma.sql`m.id=${input.sourceTransactionId} AND m."referenceId"=s.id
        AND m."referenceNumber"='commercial-agent-settlement-stock:'||s.id AND m."locationId"=g."quarantineLocationId"`}
      AND m."batchNumber" IS NOT DISTINCT FROM d."batchNumber" AND m."expiryDate" IS NOT DISTINCT FROM d."expiryDate"
      AND m."serialNumbers"=CASE WHEN d."serialNumber" IS NULL THEN '{}'::text[] ELSE ARRAY[d."serialNumber"] END
    JOIN stock_adjustments a ON a.id=${input.adjustmentId} AND a."organizationId"=o.id AND a."locationId"=m."locationId"
      AND a.type='WRITE_OFF' AND a.status='COMPLETED' AND a."deletedAt" IS NULL AND a."ledgerPostingBatchId" IS NULL
      AND a."createdById"=c."requestedById" AND a."approvedById"=${input.actorId} AND a."evidenceHash" IS NOT NULL
      AND a.metadata->>'source'=${input.source}
      AND ${shortage ? Prisma.sql`a.metadata->>'shortageId'=c.id AND a.metadata->>'operation'=c.operation`
        : Prisma.sql`a.metadata->>'changeId'=c.id`}
      AND a.metadata->>'sourceTransactionId'=m.id AND a.metadata->>'settlementId'=s.id AND a.metadata->>'dispatchLineId'=d.id
    JOIN stock_adjustment_lines l ON l."adjustmentId"=a.id AND l."itemId"=d."itemId" AND l."adjustedQuantity"=-c.quantity
      AND l."systemQuantity"-l."actualQuantity"=c.quantity AND l."actualQuantity">=0
      AND l."evidenceHash"=a."evidenceHash" AND l.metadata=a.metadata
    JOIN business_events e ON e.id=a."postedBusinessEventId" AND e."organizationId"=o.id AND e.status='APPLIED'
      AND e."eventSource"='INTERNAL' AND e."eventType"=${"stock.commercial_agent." + kind} AND e."actorId"=a."approvedById"
      AND e."sourceType"='STOCK_ADJUSTMENT' AND e."sourceId"=a.id AND e."postingBatchId" IS NULL
      AND e."idempotencyKey"=${"commercial-agent-" + kind + "-stock:" + caseId}
      AND e.payload->'metadata'=a.metadata AND e."documentHash"=a."documentHash" AND a."documentHash"=a."evidenceHash"
    JOIN inventory_transactions x ON x."organizationId"=o.id AND x."itemId"=m."itemId" AND x."locationId"=m."locationId"
      AND x."referenceType"='STOCK_ADJUSTMENT' AND x."referenceId"=a.id AND x."referenceNumber"=e."idempotencyKey"
      AND x.type='ADJUSTMENT_OUT' AND x."createdById"=a."approvedById" AND x.quantity=-c.quantity AND x."totalCost"=l."totalCost"
      AND x."batchNumber" IS NOT DISTINCT FROM m."batchNumber" AND x."expiryDate" IS NOT DISTINCT FROM m."expiryDate"
      AND x."serialNumbers"=m."serialNumbers" AND x."reversalOfTransactionId" IS NULL
      AND jsonb_array_length(e.payload->'lines')=1 AND e.payload->'lines'->0->>'referenceId'=a.id
      AND e.payload->'lines'->0->>'quantity'=x.quantity::text AND (e.payload->'lines'->0->>'acquisitionValue')::numeric=-x."totalCost"
    WHERE c.id=${caseId} AND c."organizationId"=${input.organizationId} AND c.status='PENDING' AND c.operation=${operation}
      AND c.quantity>0 AND c.quantity<=m.quantity
      AND ${shortage ? Prisma.sql`e.id=${input.stockEventId} AND x."totalCost"=${input.carryingValue}
        AND c."receivableAccountId" IS NOT DISTINCT FROM ${input.receivableAccountId}::text
        AND ((c.operation='WRITE_OFF' AND c."receivableAccountId" IS NULL)
          OR (c.operation='CHARGE' AND c."acknowledged" AND btrim(c."evidenceReference")<>''
            AND c."receivableAccountId" IS NOT NULL AND x."totalCost">0 AND c.amount=x."totalCost"))`
        : Prisma.sql`x."totalCost"<=m."totalCost"`}
      AND m."reversalOfTransactionId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM inventory_transactions r WHERE r."reversalOfTransactionId" IN (m.id,x.id))
      AND NOT EXISTS (SELECT 1 FROM stock_adjustment_lines other WHERE other."adjustmentId"=a.id AND other.id<>l.id)
    FOR SHARE OF c,s,sl,d,g,o,m,a,l,e,x
  `
  const row = rows[0]
  if (rows.length !== 1 || hashBusinessPayload(row.payload) !== row.payloadHash)
    throw new ConflictError("The custody receipt, stock movement and write-off evidence do not reconcile.")
  if (input.actorId === row.submittedById || input.actorId === row.confirmedById)
    throw new ForbiddenError("An independent finance approver is required for this stock adjustment.")
  return postInventoryLossInTx(tx, {
    ...input, caseId, sourceTransactionId: row.sourceTransactionId, agentId: row.agentId,
    amount: row.amount, currency: row.currency, dispatchedAt: row.dispatchedAt,
    settlementId: row.settlementId, dispatchLineId: row.dispatchLineId, stockEventId: row.stockEventId,
  }, row)
}

async function postInventoryLossInTx(
  tx: Tx,
  input: InventoryLoss,
  source: Pick<LossEvidence, "itemId" | "locationId" | "adjustmentNumber" | "confirmedById"> & { reference: string },
): Promise<PostingResult> {
  const { organizationId, actorId, caseId, adjustmentId, amount, currency } = input
  if (!amount.isFinite() || amount.lt(0) || amount.decimalPlaces() > 2)
    throw new BusinessRuleError("Invalid inventory loss amount.")
  const disposal = input.source === "COMMERCIAL_AGENT_DISPOSAL"
  const shortage = input.source === "COMMERCIAL_AGENT_SHORTAGE"
  const agentStock = shortage || disposal
  const charged = shortage && input.operation === "CHARGE"
  const damage = input.source === "TRANSFER_DAMAGE"
  const resourceType = shortage ? "CommercialAgentShortage" : disposal ? "CommercialAgentChange" : damage ? "StockTransferDamage" : "StockTransferShortage"
  const { periodId, sourcePeriodId, affected } = await accountingPeriods(tx, input)
  const posting = amount.gt(0) ? await lossPostingAccounts(tx, input) : null
  await assertAccountingAccess(tx, input, shortage ? "commercial-agents.shortage" : disposal ? "commercial-agents.disposal" : "inventory.transfer.loss")
  const origin = agentStock ? {
    source: input.source, settlementId: input.settlementId, dispatchLineId: input.dispatchLineId,
    sourceTransactionId: input.sourceTransactionId, stockEventId: input.stockEventId, custody: shortage ? "AGENT_CUSTODY" : "AGENT_QUARANTINE",
    ...(shortage ? { commercialAgentId: input.agentId, operation: input.operation, receivableAccountId: input.receivableAccountId } : {}),
  } : { transferId: input.transferId, allocationId: input.allocationId }
  await enforceSensitiveAction(tx, {
    action: "accounting.journal.post",
    actorId,
    organizationId,
    actorPermissions: input.actorPermissions,
    lastAuthAt: input.lastAuthAt,
    subjectActorId: source.confirmedById,
    resourceType,
    resourceId: caseId,
    amount,
    currency,
    metadata: { adjustmentId, ...origin, periodId, sourcePeriodId },
  })
  const metadata = {
    caseId,
    ...origin,
    adjustmentId,
    currency,
    originalValue: amount.toFixed(2),
    periodId,
    sourcePeriodId,
    dispatchedAt: input.dispatchedAt.toISOString(),
    ...(damage ? { custody: "DESTINATION_QUARANTINE" } : {}),
    disposition: posting ? "JOURNAL_POSTED" : "ZERO_CARRYING_VALUE",
  }
  let journalEntryId: string | null = null
  let postingBatchId: string | null = null
  // Committed retries are resolved by the case owner before financial posting.
  // An existing batch on a still-confirmed case requires reconciliation.
  const prefix = shortage ? "commercial-agent-shortage" : disposal ? "commercial-agent-disposal" : "transfer-loss"
  const idempotencyKey = `${damage ? "transfer-damage-loss" : prefix}:${caseId}`
  const existing = await tx.ledgerPostingBatch.findFirst({
    where: { organizationId, OR: [{ idempotencyKey }, { ...purpose, sourceId: adjustmentId }] },
    select: { id: true },
  })
  if (existing)
    throw new ConflictError("The inventory loss already has accounting evidence. Review the original case.")
  if (posting) {
    const batch = await tx.ledgerPostingBatch.create({
      data: {
        organizationId,
        ...purpose,
        sourceId: adjustmentId,
        sourceVersion: 1,
        periodId,
        idempotencyKey,
        metadata: { ...metadata, postingRuleId: posting.ruleId },
      },
      select: { id: true },
    })
    const journal = await tx.journalEntry.create({
      data: {
        organizationId,
        journalId: posting.journalId,
        periodId,
        postingBatchId: batch.id,
        entryNumber: `${shortage ? "AS" : disposal ? "AD" : damage ? "TD" : "TL"}-${caseId}`,
        reference: source.adjustmentNumber,
        entryDate: input.now,
        status: "POSTED",
        currency,
        memo: `${charged ? "Agent stock receivable" : shortage ? "Agent custody loss" : disposal ? "Agent quarantine disposal" : "Transfer loss"} ${source.reference}`,
        ...purpose,
        sourceId: adjustmentId,
        postedAt: input.now,
        postedById: actorId,
        createdById: actorId,
        lines: {
          create: posting.mapped.map((line) => ({
            ...line,
            organizationId,
            currency,
            exchangeRate: 1,
            baseDebit: line.debit,
            baseCredit: line.credit,
            locationId: source.locationId,
            itemId: source.itemId,
            metadata,
          })),
        },
      },
      select: { id: true },
    })
    postingBatchId = batch.id
    journalEntryId = journal.id
    await tx.ledgerPostingBatch.update({
      where: { id: batch.id },
      data: { status: "POSTED", postedAt: input.now },
    })
    await tx.stockAdjustment.update({ where: { id: adjustmentId }, data: { ledgerPostingBatchId: batch.id } })
    if (agentStock) {
      // Preserve the original stock payload and hash. Only bind its posting receipt.
      const linked = await tx.$executeRaw`UPDATE business_events
        SET "postingBatchId"=${batch.id}, metadata=metadata || '{"ledgerStatus":"POSTED"}'::jsonb, "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
        WHERE id=${input.stockEventId} AND "organizationId"=${organizationId} AND "sourceId"=${adjustmentId}
          AND "postingBatchId" IS NULL AND status='APPLIED'`
      if (linked !== 1) throw new ConflictError("The stock event could not be linked to the adjustment posting.")
    }
    const link = { organizationId, postingBatchId: batch.id, journalEntryId: journal.id, metadata }
    await linkAccountingSource(
      {
        ...link,
        sourceType: "STOCK_ADJUSTMENT",
        sourceId: adjustmentId,
        sourceNumber: source.adjustmentNumber,
        sourceDate: input.now,
      },
      tx,
    )
    // The agent settlement remains the source of its sale alone. Its loss belongs to the adjustment.
    if (!agentStock) await linkAccountingSource(
      {
        ...link,
        sourceType: "STOCK_TRANSFER",
        sourceId: input.transferId,
        sourceNumber: source.reference,
        sourceDate: input.dispatchedAt,
      },
      tx,
    )
    await recordPostedJournalCloseInvalidationInTx(
      tx,
      organizationId,
      {
        journalEntryId,
        periodId,
        affectedPeriodIds: affected,
        entryDate: input.now,
        correlationId: caseId,
        staleReason: shortage ? "An approved agent shortage changed inventory value." :
          disposal ? "A disposal from agent quarantine changed inventory value." :
          "A confirmed transfer loss changed the carrying value evidenced in this close.",
      },
      { actorId },
    )
  }
  await recordInventoryValuationCloseInvalidationInTx(tx, {
    organizationId,
    sourceId: adjustmentId,
    periodId,
    affectedPeriodIds: affected,
    occurredAt: input.now,
    actorId,
    correlationId: caseId,
    documentHash: `${prefix}:${caseId}:${amount.toFixed(2)}:${currency}`,
  })
  await tx.ledgerAuditEvent.create({
    data: {
      organizationId,
      actorId,
      journalEntryId,
      postingBatchId,
      resourceType,
      resourceId: caseId,
      action: charged ? "AGENT_SHORTAGE_CHARGED" : shortage ? "AGENT_SHORTAGE_WRITTEN_OFF" :
        disposal ? "AGENT_QUARANTINE_DISPOSED" : damage ? "TRANSFER_DAMAGE_LOSS_APPROVED" : "TRANSFER_LOSS_APPROVED",
      metadata,
    },
  })
  return { periodId, sourcePeriodId, journalEntryId, postingBatchId }
}
