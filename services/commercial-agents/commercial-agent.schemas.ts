import { z } from "zod"

const id = z.string().trim().min(1).max(100)
const reference = z.string().trim().min(1).max(100).transform((value) => value.toUpperCase())
const note = z.string().trim().max(1000).optional().transform((value) => value || undefined)
function canonicalDecimal(value: string) {
  const [whole, fraction = ""] = value.split(".")
  const digits = fraction.replace(/0+$/, "")
  const integer = whole.replace(/^0+(?=\d)/, "")
  return digits ? `${integer}.${digits}` : integer
}

const quantity = z.string().trim().regex(/^\d{1,9}(\.\d{1,3})?$/).transform(canonicalDecimal)
const money = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/).transform(canonicalDecimal)
const businessDate = z.string().date()

export const commercialAgentSchema = z.object({ name: z.string().trim().min(1).max(120), code: reference }).strict()
const reason = z.string().trim().min(1).max(1000)
const changeEvidence = { reason: reason.min(3), evidenceReference: z.string().trim().min(1).max(160) }
const reversalEvidence = { reason: z.string().trim().min(8).max(500), evidenceReference: z.string().trim().min(3).max(160) }
export const reversalFilterSchema = z.object({
  page: z.number().int().min(0).max(100000), search: z.string().trim().max(100).optional(),
  scope: z.enum(["ACTIVE", "PENDING", "ALL"]).default("ACTIVE"),
}).strict()
export const reversalRequestSchema = z.object({
  sourceId: id, operation: z.enum(["RELEASE", "DISPOSE", "RECOVER", "HOLD", "WRITE_OFF", "CHARGE", "REPAY"]),
  reference, version: id, confirmed: z.literal(true), ...reversalEvidence,
}).strict()
export const reversalReviewSchema = z.object({
  reversalId: id, decision: z.enum(["APPROVED", "REJECTED"]), confirmed: z.literal(true).optional(), ...reversalEvidence,
}).strict().refine(value => value.decision === "REJECTED" || value.confirmed, "Confirm the original evidence before approval.")

const shortage = { settlementId: id, version: id, reference, ...changeEvidence }
const missing = { ...shortage, dispatchLineId: id, quantity: quantity.refine(value => value !== "0") }
const recovery = { ...missing, posSessionId: id, inspected: z.literal(true) }
const positiveMoney = money.refine(value => value !== "0")
export const commercialShortageSchema = z.discriminatedUnion("operation", [
  z.object({ ...shortage, operation: z.literal("DISPUTE") }).strict(),
  z.object({ ...shortage, operation: z.literal("RESUME") }).strict(),
  z.object({ ...recovery, operation: z.literal("RECOVER") }).strict(),
  z.object({ ...recovery, operation: z.literal("HOLD") }).strict(),
  z.object({ ...missing, operation: z.literal("SALE"), posSessionId: id, amount: positiveMoney }).strict(),
  z.object({ ...missing, operation: z.literal("WRITE_OFF") }).strict(),
  z.object({ ...missing, operation: z.literal("CHARGE"), receivableAccountId: id, acknowledged: z.literal(true), amount: positiveMoney }).strict(),
  z.object({ ...shortage, operation: z.literal("REPAY"), chargeId: id, receiptLineId: id, amount: positiveMoney }).strict(),
])
export const commercialShortageReviewSchema = z.object({ shortageId: id, decision: z.enum(["APPROVED", "REJECTED"]), ...changeEvidence }).strict()
export const commercialShortageFilterSchema = z.object({
  page: z.number().int().min(0).max(100000), search: z.string().trim().max(100).optional(),
  scope: z.enum(["OPEN", "PENDING", "ALL"]).optional(),
}).strict()
const changeSource = { settlementId: id, dispatchLineId: id, version: id, reference, ...changeEvidence }
const disposition = { ...changeSource, quantity: quantity.refine(value => value !== "0"), condition: z.enum(["DAMAGED", "QUALITY", "EXPIRED"]) }
export const commercialChangeSchema = z.discriminatedUnion("operation", [
  z.object({ ...changeSource, operation: z.literal("CORRECT"), lineAmount: money, declaredCash: money }).strict(),
  z.object({ ...disposition, operation: z.literal("RELEASE") }).strict(),
  z.object({ ...disposition, operation: z.literal("DISPOSE") }).strict(),
])
export const commercialChangeReviewSchema = z.object({ changeId: id, decision: z.enum(["APPROVED", "REJECTED"]), ...changeEvidence }).strict()
export const commercialChangeFilterSchema = z.object({ page: z.number().int().min(0).max(100000), search: z.string().trim().max(100).optional(), pendingOnly: z.boolean().optional() }).strict()
export const commercialAgentAssignmentSchema = z.object({
  agentId: id, previousAssignmentId: id.nullable(), sourceLocationId: id.optional(), locationId: id.optional(),
  supervisorId: id.optional(), contact: z.string().trim().min(1).max(180).optional(),
}).strict()
export const commercialAgentRecallSchema = z.object({
  dispatchLineId: id, reference, reason,
}).strict()

export const commercialAgentActivitySchema = z.object({
  agentId: id, isActive: z.boolean(), reason, previousActivityId: id.nullable(),
}).strict()
export const commercialAgentCarryoverSchema = z.object({
  agentId: id, businessDate, reason,
  lines: z.array(z.object({ dispatchLineId: id, quantity }).strict()).min(1).max(2000),
}).strict()
export const commercialAgentResolutionSchema = z.object({ settlementId: id, reason }).strict()
export const commercialTraceOptionsSchema = z.object({ locationId: id, itemId: id }).strict()
export const commercialRegisterSchema = z.object({ businessDate }).strict()
export const commercialArchiveSchema = z.object({
  agentId: id.optional(), locationId: id.optional(), businessDate: businessDate.optional(),
  dateTo: businessDate.optional(), status: z.enum(["SUBMITTED", "REJECTED", "APPROVED"]).optional(),
  search: z.string().trim().max(100).optional(), page: z.number().int().min(0).max(100000),
}).strict().refine(value => !value.dateTo || !value.businessDate || value.dateTo >= value.businessDate)

export const commercialDispatchSchema = z.object({
  notes: note, acknowledgement: id.optional(),
  agentId: id,
  sourceLocationId: id,
  businessDate,
  reference,
  lines: z.array(z.object({
    itemId: id, quantity, batchNumber: z.string().trim().min(1).max(200).optional(),
    serialNumber: z.string().trim().min(1).max(200).optional(), expiryDate: businessDate.optional(),
  }).strict()).min(1).max(500),
}).strict()

export const commercialSettlementSchema = z.object({
  evidenceReference: id.optional(),
  agentId: id,
  posSessionId: id,
  businessDate,
  reference,
  declaredCash: money,
  countedCash: money,
  cashReceiptReference: reference.refine(value => !value.startsWith("AGENT-SETTLEMENT:"), "Use the original receipt reference. The settlement prefix is reserved.").optional(),
  exceptionNote: note,
  inspected: z.literal(true).optional(),
  replacesId: id.optional(),
  lines: z.array(z.object({
    dispatchLineId: id,
    soldQuantity: quantity,
    saleableQuantity: quantity,
    damagedQuantity: quantity,
    expiredQuantity: quantity.optional(),
    qualityQuantity: quantity.optional(),
    awaitingQuantity: quantity.optional(),
    missingQuantity: quantity,
    lineAmount: money,
  }).strict()).min(1).max(500),
}).strict()

export const commercialReviewSchema = z.object({
  cancel: z.boolean().optional(),
  settlementId: id,
  decision: z.enum(["APPROVED", "REJECTED"]),
  note,
}).strict()
