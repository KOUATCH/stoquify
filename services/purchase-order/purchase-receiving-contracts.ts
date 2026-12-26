import { z } from "zod"
import { GoodsReceiptItemSchema, ReceiveItemsSchema, ResolveGoodsReceiptInspectionSchema } from "./purchase-order.schemas"
import type { AppliedReceiptCorrection } from "./posted-receipt-correction.contracts"
import { supplierDeliveryReferenceSchema } from "./supplier-delivery-reference"

const id = z.string().min(1).max(191)
const receivingDraft = ReceiveItemsSchema.innerType().omit({ purchaseOrderId: true, organizationId: true, receivedById: true, idempotencyKey: true }).extend({ kind: z.literal("receive"), orderId: id }).strict()
export const purchaseInspectionDispositionSchema = z.enum(["ACCEPT", "HOLD", "REJECT"])
const allocation = GoodsReceiptItemSchema.omit({ unitPrice: true, notes: true }).extend({
  disposition: purchaseInspectionDispositionSchema,
  reason: z.string().trim().min(3).max(500).optional(),
}).strict()
const mixedReceivingDraft = z.object({
  kind: z.literal("receiveMixed"), orderId: id, locationId: id.optional(),
  supplierDeliveryReference: supplierDeliveryReferenceSchema.optional(),
  allocations: z.array(allocation).min(1).max(600),
}).strict()
const resolutionDraft = ResolveGoodsReceiptInspectionSchema.omit({ organizationId: true, resolvedById: true, idempotencyKey: true }).extend({ kind: z.literal("resolve"), orderId: id }).strict()
export const purchaseReceivingDraftSchema = z.discriminatedUnion("kind", [receivingDraft, mixedReceivingDraft, resolutionDraft]).superRefine((draft, context) => {
  if (draft.kind === "receiveMixed") {
    const seen = new Set<string>()
    draft.allocations.forEach((entry, index) => {
      const key = JSON.stringify([entry.lineId, entry.disposition])
      if (seen.has(key)) context.addIssue({ code: "custom", path: ["allocations", index], message: "Record each decision once per order line." })
      seen.add(key)
      if (entry.disposition !== "ACCEPT" && !entry.reason) context.addIssue({ code: "custom", path: ["allocations", index, "reason"], message: "A reason is required for held and rejected quantities." })
    })
    if (new Set(draft.allocations.map(entry => entry.lineId)).size > 200) context.addIssue({ code: "custom", path: ["allocations"], message: "Receive at most 200 order lines in one delivery." })
    return
  }
  if (draft.kind !== "receive") return
  const { kind: _kind, orderId, ...selection } = draft
  const parsed = ReceiveItemsSchema.safeParse({ ...selection, purchaseOrderId: orderId, organizationId: "validation", receivedById: "validation", idempotencyKey: "validation-preview" })
  if (!parsed.success) for (const issue of parsed.error.issues) context.addIssue(issue)
})
export type PurchaseReceivingDraft = z.infer<typeof purchaseReceivingDraftSchema>
export const purchaseReceivingCommandSchema = z.object({ draft: purchaseReceivingDraftSchema, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), idempotencyKey: z.string().min(8).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/) }).strict()
export type PurchaseReceivingCommand = z.infer<typeof purchaseReceivingCommandSchema>
const receiptDisposition = z.enum(["HELD", "RECEIVED", "REJECTED"])
const receiptResult = z.object({ goodsReceiptId: id, receiptNumber: z.string().min(1).max(191), disposition: receiptDisposition, quantity: z.string(), value: z.string(), stockStatus: z.enum(["unavailable", "recorded", "unverified"]), accountingStatus: z.enum(["not_started", "not_required", "review_required", "posted", "unverified"]) }).strict()
const decision = receiptResult.extend({ orderId: id, requestReference: z.string().min(8).max(128), reviewedRevision: z.string().regex(/^[a-f0-9]{64}$/), actorId: id, recordedAt: z.string().datetime(), currency: z.string().min(3).max(3), supplierDeliveryReference: supplierDeliveryReferenceSchema.optional() })
export const purchaseReceivingDecisionSchema = z.union([
  decision.extend({ kind: z.enum(["receive", "resolve"]) }),
  decision.extend({ kind: z.literal("receiveMixed"), disposition: z.literal("MIXED"), deliveryId: id, components: z.array(receiptResult).min(1).max(3) }),
])
export type PurchaseReceivingDecision = z.infer<typeof purchaseReceivingDecisionSchema>

export type PurchaseReceivingLine = { id: string; itemId: string; nameEn: string; nameFr: string; ordered: string; received: string; held: string; available: string; unitCost: string; trackBatches: boolean; trackSerialNumbers: boolean; trackExpiry: boolean; active: boolean }
export type PurchaseReceiptHistoryRow = { id: string; number: string; supplierDeliveryReference: string | null; recordedAt: string; status: string; location: string; receiver: string; quantity: string; value: string; currency: string | null; inspection: { outcome: string; reason: string | null; evidenceNotes: string | null; inspector: string; inspectedById: string; at: string } | null; resolution: { decision: string; reason: string; resolver: string; at: string } | null; stockStatus: PurchaseReceivingDecision["stockStatus"]; accountingStatus: PurchaseReceivingDecision["accountingStatus"]; decision: PurchaseReceivingDecision | null; delivery?: { id: string; number: string; supplierDeliveryReference: string | null }; inspectionLines?: { id: string; nameEn: string; nameFr: string; quantity: string; reason: string | null }[]; correction?: AppliedReceiptCorrection; canAccept: boolean; canReject: boolean }
export type PurchaseReceivingWorkbench = { organizationId: string; actorId: string; orderId: string; orderNumber: string; orderStatus: string; supplier: string; currency: string; checkedAt: string; revision: string; locationId: string; location: string; destinations: Array<{ id: string; name: string; code: string }>; canReceive: boolean; canReviewAccounting: boolean; canReturn?: boolean; lines: PurchaseReceivingLine[]; receipts: PurchaseReceiptHistoryRow[]; olderReceipts: boolean }
export type PurchaseReceivingPreview = { organizationId: string; actorId: string; orderId: string; orderNumber: string; currency: string; location: string; revision: string; draft: PurchaseReceivingDraft; quantity: string; value: string; disposition: "HELD" | "RECEIVED" | "REJECTED" | "MIXED"; requiresFreshAuth: boolean; lines: Array<{ id: string; nameEn: string; nameFr: string; quantity: string; unitCost: string; value: string; disposition?: z.infer<typeof purchaseInspectionDispositionSchema> }>; checkedAt: string }
