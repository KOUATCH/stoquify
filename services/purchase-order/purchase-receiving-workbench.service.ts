import "server-only"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload, markBusinessEventAppliedInTx, recordBusinessEventInTx } from "@/services/events/business-event.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { purchaseOrderEditSnapshot } from "./purchase-order-edit-record"
import { purchaseReceivingAuthority, purchaseReceivingScopeSchema, type PurchaseReceivingScope } from "./purchase-receiving-authority"
import { purchaseReceivingCommandSchema, purchaseReceivingDecisionSchema, purchaseReceivingDraftSchema, type PurchaseReceivingCommand, type PurchaseReceivingDecision, type PurchaseReceivingDraft, type PurchaseReceivingPreview, type PurchaseReceivingWorkbench } from "./purchase-receiving-contracts"
import { receiveItems, resolveGoodsReceiptInspection } from "./purchase-order.service"
import { hasVerifiedReceiptPosting, receiptPostingEvidenceSelect } from "./purchase-receipt-accounting-evidence"
import { readReceiptRecognitionEvidence, readReceiptRecognitionSource } from "./receipt-recognition-source"
import { assertLegacyPurchaseReceiptPricing, loadPurchaseReceiptCommercialBasis } from "./purchase-commercial-basis"
import { readAppliedReceiptCorrectionsInTx } from "./posted-receipt-correction.service"
import { supplierDeliveryReferenceKey } from "./supplier-delivery-reference"
import { assertSupplierDeliveryReferenceAvailable } from "./supplier-delivery-reference.server"
import { purchaseReceivingDestinationWhere, requirePurchaseReceivingDestination } from "./purchase-receiving-destination"

const orderIdSchema = z.string().min(1).max(191)
const eventKey = (request: string) => `purchase-receiving-decision:${request}`
const eventType = (kind: PurchaseReceivingDraft["kind"]) =>
  kind === "receiveMixed" ? "purchase.delivery.inspected" : kind === "receive" ? "purchase.receipt.recorded" : "purchase.receipt.inspection_resolved"
const partitionOrder = ["REJECT", "HOLD", "ACCEPT"] as const
const inspectionOutcomes = { REJECT: "FAILED", HOLD: "INCOMPLETE", ACCEPT: "PASSED" } as const
type MixedDraft = Extract<PurchaseReceivingDraft, { kind: "receiveMixed" }>
type MixedDecision = Extract<PurchaseReceivingDecision, { kind: "receiveMixed" }>
type ReceiptDecision = Exclude<PurchaseReceivingDecision, MixedDecision>
const deliverySelect = { id: true, number: true, supplierDeliveryReference: true } as const
const actorName = (person: { name: string | null; firstName: string | null; lastName: string | null } | null) => person?.name || [person?.firstName, person?.lastName].filter(Boolean).join(" ") || "—"
const personSelect = { name: true, firstName: true, lastName: true } as const
const receiptInclude = { purchaseDelivery: { select: deliverySelect }, location: { select: { name: true } }, receivedBy: { select: personSelect }, lines: { include: { item: { select: { nameEn: true, nameFr: true } } }, orderBy: { id: "asc" as const } }, inspection: { include: { inspectedBy: { select: personSelect } } }, inspectionResolution: { include: { resolvedBy: { select: personSelect } } } } satisfies Prisma.GoodsReceiptInclude
type Receipt = Prisma.GoodsReceiptGetPayload<{ include: typeof receiptInclude }>

async function context(tx: Prisma.TransactionClient, scope: PurchaseReceivingScope, orderId: string, operation: "receive" | "resolve" | "read") {
  const authority = await purchaseReceivingAuthority(tx, scope, operation)
  await tx.$queryRaw`SELECT s.id FROM suppliers s JOIN purchase_orders p ON p."supplierId" = s.id WHERE p.id = ${orderId} AND p."organizationId" = ${scope.organizationId} AND s."organizationId" = ${scope.organizationId} FOR UPDATE OF s`
  await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${orderId} AND "organizationId" = ${scope.organizationId} FOR UPDATE`
  const order = await tx.purchaseOrder.findFirst({ where: { id: orderId, organizationId: scope.organizationId }, include: { supplier: true, location: true, organization: true, lines: { include: { item: true }, orderBy: { id: "asc" } } } })
  if (!order) throw new NotFoundError("Purchase order not found")
  const held = await tx.goodsReceiptLine.groupBy({ by: ["purchaseOrderLineId"], where: { goodsReceipt: { organizationId: scope.organizationId, purchaseOrderId: orderId, status: "HELD", deletedAt: null } }, _sum: { receivedQuantity: true }, orderBy: { purchaseOrderLineId: "asc" } })
  const heldByLine = new Map(held.map(line => [line.purchaseOrderLineId, line._sum.receivedQuantity ?? new Prisma.Decimal(0)]))
  const revision = hashBusinessPayload({ version: 1, order: purchaseOrderEditSnapshot(order), currency: order.organization.currency, location: { id: order.location.id, active: order.location.isActive, deleted: order.location.deletedAt }, items: order.lines.map(l => ({ id: l.itemId, active: l.item.isActive, deleted: l.item.deletedAt, trackInventory: l.item.trackInventory, trackBatches: l.item.trackBatches, trackSerialNumbers: l.item.trackSerialNumbers, trackExpiry: l.item.trackExpiry })), held: held.map(l => ({ id: l.purchaseOrderLineId, quantity: l._sum.receivedQuantity?.toString() ?? "0" })) })
  return { order, authority, heldByLine, revision }
}

const stockLineSchema = z.object({ itemId: z.string(), locationId: z.string(), quantity: z.string(), unitCost: z.string(), movementType: z.literal("PURCHASE_RECEIPT"), referenceType: z.literal("GOODS_RECEIPT"), referenceId: z.string(), batchNumber: z.string().nullable(), serialNumbers: z.array(z.string()), expiryDate: z.string().nullable() })
type StockLine = z.infer<typeof stockLineSchema>
function stockSignatures(lines: StockLine[]) {
  return lines.map(line => hashBusinessPayload({ ...line, quantity: new Prisma.Decimal(line.quantity).toString(), unitCost: new Prisma.Decimal(line.unitCost).toString(), serialNumbers: [...line.serialNumbers].sort() })).sort()
}
async function loadOutcomes(tx: Prisma.TransactionClient, organizationId: string, receipts: Receipt[], currency: string) {
  const ids = receipts.map(receipt => receipt.id)
  const events = await tx.businessEvent.findMany({ where: { organizationId, sourceId: { in: ids }, sourceType: "GOODS_RECEIPT", eventType: "purchase.goods_receipt.stock_posted", status: "APPLIED" }, select: { sourceId: true, payload: true, payloadHash: true, processedAt: true, documentHash: true } })
  const movements = await tx.inventoryTransaction.findMany({ where: { organizationId, referenceType: "GOODS_RECEIPT", referenceId: { in: ids } }, select: { itemId: true, locationId: true, quantity: true, unitCost: true, type: true, referenceId: true, batchNumber: true, serialNumbers: true, expiryDate: true } })
  const batches = await tx.ledgerPostingBatch.findMany({ where: { organizationId, sourceType: "GOODS_RECEIPT", sourceId: { in: ids }, postingPurpose: "GOODS_RECEIPT" }, select: receiptPostingEvidenceSelect })
  return new Map(await Promise.all(receipts.map(async (receipt): Promise<[string, Pick<PurchaseReceivingDecision, "stockStatus" | "accountingStatus"> & { currency: string | null }]> => {
    if (receipt.status !== "RECEIVED" && receipt.status !== "COMPLETED") return [receipt.id, { stockStatus: "unavailable" as const, accountingStatus: "not_started" as const, currency: null }]
    try {
      const source = await readReceiptRecognitionSource(tx, organizationId, receipt.id)
      if (source) {
        const evidence = await readReceiptRecognitionEvidence(tx, source)
        return [receipt.id, { stockStatus: !evidence.stockVerified ? "unverified" : source.manifest.lines.some(line => line.stockTracked) ? "recorded" : "unavailable", accountingStatus: evidence.accountingStatus === "POSTED" ? "posted" : evidence.accountingStatus === "NOT_REQUIRED" ? "not_required" : evidence.accountingStatus === "BLOCKED" ? "review_required" : "unverified", currency: source.manifest.currency }]
      }
      if (receipt.lines.some(line => line.commercialBasis != null)) return [receipt.id, { stockStatus: "unverified", accountingStatus: "unverified", currency: null }]
    } catch (error) {
      if (error instanceof BusinessRuleError && error.code === "RECEIPT_EVIDENCE_REQUIRED") return [receipt.id, { stockStatus: "unverified", accountingStatus: "unverified", currency: null }]
      throw error
    }
    const stockEvents = events.filter(event => event.sourceId === receipt.id), stock = movements.filter(m => m.referenceId === receipt.id), ledger = batches.filter(batch => batch.sourceId === receipt.id)
    let verified = false
    try {
      const expected = stockSignatures(receipt.lines.map(line => ({ itemId: line.itemId, locationId: receipt.locationId, quantity: line.receivedQuantity.toString(), unitCost: line.unitCost.toString(), movementType: "PURCHASE_RECEIPT", referenceType: "GOODS_RECEIPT", referenceId: receipt.id, batchNumber: line.batchNumber, serialNumbers: line.serialNumbers, expiryDate: line.expiryDate?.toISOString() ?? null })))
      const actual = stockSignatures(stock.map(m => stockLineSchema.parse({ itemId: m.itemId, locationId: m.locationId, quantity: m.quantity.toString(), unitCost: m.unitCost.toString(), movementType: m.type, referenceType: "GOODS_RECEIPT", referenceId: m.referenceId, batchNumber: m.batchNumber, serialNumbers: m.serialNumbers, expiryDate: m.expiryDate?.toISOString() ?? null })))
      const recorded = stockSignatures(stockEvents.flatMap(event => {
        const payload = event.payload as Record<string, unknown> | null
        if (!event.processedAt || event.payloadHash !== hashBusinessPayload(event.payload) || payload?.sourceId !== receipt.id || payload.sourceType !== "GOODS_RECEIPT" || payload.eventType !== "purchase.goods_receipt.stock_posted" || !event.documentHash || payload.documentHash !== event.documentHash) throw new Error("Unverified stock event")
        return z.array(stockLineSchema).parse(payload.lines)
      }))
      verified = !!receipt.inventoryPostedAt && expected.length > 0 && hashBusinessPayload(expected) === hashBusinessPayload(actual) && hashBusinessPayload(expected) === hashBusinessPayload(recorded)
    } catch { /* Missing or inconsistent evidence is unverified, never healthy. */ }
    const postingVerified = verified && hasVerifiedReceiptPosting({
      organizationId, receiptId: receipt.id, receiptNumber: receipt.receiptNumber, receiptDate: receipt.receiptDate,
      documentHashes: stockEvents.flatMap(event => event.documentHash ? [event.documentHash] : []), currency,
      value: receipt.lines.reduce((sum, line) => sum.plus(line.receivedQuantity.times(line.unitCost).toDecimalPlaces(2)), new Prisma.Decimal(0)),
      batches: ledger,
    })
    const accountingStatus = postingVerified ? "posted" as const : ledger.some(batch => batch.status === "FAILED") ? "review_required" as const : "unverified" as const
    return [receipt.id, { stockStatus: verified ? "recorded" as const : "unverified" as const, accountingStatus, currency: null }]
  })))
}
async function outcomes(tx: Prisma.TransactionClient, organizationId: string, receipt: Receipt, currency: string) {
  const { stockStatus, accountingStatus } = (await loadOutcomes(tx, organizationId, [receipt], currency)).get(receipt.id)!
  return { stockStatus, accountingStatus }
}

async function decision(tx: Prisma.TransactionClient, scope: PurchaseReceivingScope, command: PurchaseReceivingCommand, commandHash: string) {
  const event = await tx.businessEvent.findUnique({ where: { organizationId_eventSource_idempotencyKey: { organizationId: scope.organizationId, eventSource: "INTERNAL", idempotencyKey: eventKey(command.idempotencyKey) } } })
  if (!event) return null
  const payload = event.payload as Record<string, unknown> | null
  if (event.eventType !== eventType(command.draft.kind) || event.schemaVersion !== 1 || event.sourceId !== command.draft.orderId || event.sourceType !== null || event.actorId !== scope.actorId || payload?.entityType !== (command.draft.kind === "receiveMixed" ? "PurchaseDelivery" : "GoodsReceipt") || payload.commandHash !== commandHash) throw new IdempotencyConflictError("This receiving reference belongs to another request.")
  const parsed = purchaseReceivingDecisionSchema.safeParse(payload.result)
  if (event.status !== "APPLIED" || !event.processedAt || event.payloadHash !== hashBusinessPayload(event.payload) || !parsed.success || parsed.data.kind !== command.draft.kind || parsed.data.actorId !== scope.actorId || parsed.data.orderId !== command.draft.orderId || parsed.data.reviewedRevision !== command.expectedRevision || parsed.data.requestReference !== command.idempotencyKey || parsed.data.recordedAt !== event.occurredAt.toISOString()) throw new BusinessRuleError("The receiving decision could not be verified.", "RECEIPT_EVIDENCE_REQUIRED")
  if (parsed.data.kind === "receiveMixed") {
    const result = parsed.data
    const delivery = await tx.purchaseDelivery.findFirst({
      where: { id: result.deliveryId, organizationId: scope.organizationId, purchaseOrderId: result.orderId },
      include: { goodsReceipts: { select: { id: true, receiptNumber: true, payloadHash: true } } },
    })
    if (!delivery || delivery.number !== result.receiptNumber || delivery.receivedAt.toISOString() !== result.recordedAt
      || delivery.supplierDeliveryReference !== (result.supplierDeliveryReference ?? null)
      || hashBusinessPayload(delivery.allocationManifest) !== payload.deliveryManifestHash
      || delivery.goodsReceipts.length !== result.components.length
      || result.components.some(component => !delivery.goodsReceipts.some(receipt =>
        receipt.id === component.goodsReceiptId && receipt.receiptNumber === component.receiptNumber
        && receipt.payloadHash === (payload.componentPayloadHashes as Record<string, string> | undefined)?.[receipt.id]))) {
      throw new BusinessRuleError("The inspection delivery could not be verified.", "RECEIPT_EVIDENCE_REQUIRED")
    }
  }
  return { ...parsed.data, replayed: true }
}

export async function getPurchaseReceivingWorkbench(orderIdInput: string, scopeInput: PurchaseReceivingScope, focusedReceiptIdInput?: string): Promise<PurchaseReceivingWorkbench> {
  const orderId = orderIdSchema.parse(orderIdInput), scope = purchaseReceivingScopeSchema.parse(scopeInput)
  const focusedReceiptId = orderIdSchema.optional().parse(focusedReceiptIdInput)
  return db.$transaction(async tx => {
    const c = await context(tx, scope, orderId, "read")
    const write = await evaluateModuleAccessInTx(tx, { organizationId: scope.organizationId, userId: scope.actorId, moduleSlug: "purchasing", surfaceType: "action", surface: "actions/purchaseOrderWorkflow/purchaseOrderSystemAction.ts:receiveItems", accessIntent: "write", mode: "enforce" })
    const canWrite = c.authority.canReceive && write.allowed && !c.order.deletedAt
    const rows = await tx.goodsReceipt.findMany({ where: { organizationId: scope.organizationId, purchaseOrderId: orderId, deletedAt: null }, include: receiptInclude, orderBy: [{ receiptDate: "desc" }, { id: "desc" }], take: 101 })
    const receipts: PurchaseReceivingWorkbench["receipts"] = []
    const visible = rows.slice(0, 100)
    if (focusedReceiptId && !visible.some(receipt => receipt.id === focusedReceiptId)) {
      const focused = await tx.goodsReceipt.findFirst({
        where: { id: focusedReceiptId, organizationId: scope.organizationId, purchaseOrderId: orderId, deletedAt: null },
        include: receiptInclude,
      })
      if (focused) visible.push(focused)
    }
    const deliveryIds = [...new Set(visible.flatMap(receipt => receipt.purchaseDeliveryId ? [receipt.purchaseDeliveryId] : []))]
    if (deliveryIds.length && rows.length > 100) {
      visible.push(...await tx.goodsReceipt.findMany({
        where: { organizationId: scope.organizationId, purchaseOrderId: orderId, deletedAt: null, purchaseDeliveryId: { in: deliveryIds }, id: { notIn: visible.map(receipt => receipt.id) } },
        include: receiptInclude, orderBy: [{ receiptDate: "desc" }, { id: "desc" }],
      }))
    }
    const currentOutcomes = await loadOutcomes(tx, scope.organizationId, visible, c.order.organization.currency)
    const corrections = await readAppliedReceiptCorrectionsInTx(tx, scope.organizationId, visible.filter(r => r.status === "CANCELLED").map(r => r.id))
    const historyEvents = visible.length ? await tx.businessEvent.findMany({ where: { organizationId: scope.organizationId, sourceId: orderId, eventType: { in: [eventType("receive"), eventType("resolve")] }, OR: visible.map(r => ({ payload: { path: ["result", "goodsReceiptId"], equals: r.id } })) }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }] }) : []
    for (const r of visible) {
      const outcome = currentOutcomes.get(r.id)!
      const correction = corrections.get(r.id)
      if (correction && (correction.orderId !== orderId || correction.receiptNumber !== r.receiptNumber)) throw new BusinessRuleError("The receipt correction history requires review.", "RECEIPT_EVIDENCE_REQUIRED")
      const events = historyEvents.filter(e => (e.payload as { result?: { goodsReceiptId?: string } } | null)?.result?.goodsReceiptId === r.id).slice(0,1)
      let saved: PurchaseReceivingDecision | null = null
      if (events.length) { const e = events[0], payload = e.payload as Record<string, unknown> | null, parsed = purchaseReceivingDecisionSchema.safeParse(payload?.result); if (!parsed.success || e.status !== "APPLIED" || !e.processedAt || e.eventSource !== "INTERNAL" || e.schemaVersion !== 1 || e.sourceType !== null || payload?.entityType !== "GoodsReceipt" || !parsed.success || e.eventType !== eventType(parsed.data.kind) || e.payloadHash !== hashBusinessPayload(e.payload) || payload?.receiptPayloadHash !== r.payloadHash || parsed.data.disposition !== (correction ? "RECEIVED" : r.status) || parsed.data.receiptNumber !== r.receiptNumber || parsed.data.goodsReceiptId !== r.id || parsed.data.orderId !== orderId || parsed.data.actorId !== e.actorId || parsed.data.recordedAt !== e.occurredAt.toISOString() || e.idempotencyKey !== eventKey(parsed.data.requestReference)) throw new BusinessRuleError("A receiving history record could not be verified.", "RECEIPT_EVIDENCE_REQUIRED"); saved = parsed.data }
      const canResolve = !!canWrite && r.status === "HELD" && !!r.inspection && !r.inspectionResolution && ["APPROVED", "PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED"].includes(c.order.status)
      if (saved && saved.supplierDeliveryReference !== (r.supplierDeliveryReference ?? undefined)) throw new BusinessRuleError("The supplier delivery reference could not be verified.", "RECEIPT_EVIDENCE_REQUIRED")
      receipts.push({ id: r.id, number: r.receiptNumber, supplierDeliveryReference: r.supplierDeliveryReference, recordedAt: r.receiptDate.toISOString(), status: r.status, location: r.location.name, receiver: actorName(r.receivedBy), quantity: r.lines.reduce((sum,l) => sum.plus(l.receivedQuantity),new Prisma.Decimal(0)).toString(), value: r.lines.reduce((sum,l) => sum.plus(l.lineTotal),new Prisma.Decimal(0)).toString(), inspection: r.inspection ? { outcome: r.inspection.outcome, reason: r.inspection.reason, evidenceNotes: r.inspection.evidenceNotes, inspector: actorName(r.inspection.inspectedBy), inspectedById: r.inspection.inspectedById, at: r.inspection.inspectedAt.toISOString() } : null, resolution: r.inspectionResolution ? { decision: r.inspectionResolution.decision, reason: r.inspectionResolution.reason, resolver: actorName(r.inspectionResolution.resolvedBy), at: r.inspectionResolution.resolvedAt.toISOString() } : null, ...outcome, currency: correction?.currency ?? outcome.currency ?? saved?.currency ?? null, decision: saved, ...(r.purchaseDelivery ? {
        delivery: r.purchaseDelivery,
        inspectionLines: r.lines.map(line => ({
          id: line.id, nameEn: line.item.nameEn, nameFr: line.item.nameFr ?? line.item.nameEn,
          quantity: line.receivedQuantity.toString(), reason: line.notes || null,
        })),
      } : {}), ...(correction ? { correction } : {}), canAccept: canResolve && r.inspection?.inspectedById !== scope.actorId, canReject: canResolve })
    }
    const lines = c.order.lines.map(l => ({ id: l.id, itemId: l.itemId, nameEn: l.item.nameEn, nameFr: l.item.nameFr ?? l.item.nameEn, ordered: l.orderedQuantity.toString(), received: l.receivedQuantity.toString(), held: (c.heldByLine.get(l.id) ?? new Prisma.Decimal(0)).toString(), available: Prisma.Decimal.max(0,l.orderedQuantity.minus(l.receivedQuantity).minus(c.heldByLine.get(l.id) ?? 0)).toString(), unitCost: l.unitCost.toString(), trackBatches: l.item.trackBatches, trackSerialNumbers: l.item.trackSerialNumbers, trackExpiry: l.item.trackExpiry, active: l.item.organizationId === scope.organizationId && l.item.isActive && !l.item.deletedAt }))
    const canReceiveOrder = !!canWrite && ["APPROVED", "PARTIALLY_RECEIVED"].includes(c.order.status) && lines.some(line => line.active && Number(line.available) > 0)
    const destinations = canReceiveOrder ? await tx.location.findMany({
      where: purchaseReceivingDestinationWhere(scope.organizationId, c.order.locationId),
      select: { id: true, name: true, code: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }) : []
    return { organizationId: scope.organizationId, actorId: scope.actorId, orderId, orderNumber: c.order.orderNumber, orderStatus: c.order.status, supplier: c.order.supplier.name, currency: c.order.organization.currency, checkedAt: new Date().toISOString(), revision: c.revision, locationId: c.order.locationId, location: c.order.location.name, destinations, canReviewAccounting: !!c.authority.canReviewAccounting && write.allowed && !c.order.deletedAt, canReturn: !!c.authority.canReturn && write.allowed && !c.order.deletedAt, canReceive: canReceiveOrder && destinations.length > 0, lines, receipts, olderReceipts: rows.length > 100 }
  }, { timeout: 15000 })
}

async function reviewMixedAllocations(tx: Prisma.TransactionClient, draft: MixedDraft, current: Awaited<ReturnType<typeof context>>) {
  const orderLines = new Map(current.order.lines.map(line => [line.id, line]))
  const quantities = new Map<string, Prisma.Decimal>()
  const serials = new Set<string>()
  let trackedUnits = 0
  for (const allocation of draft.allocations) {
    const line = orderLines.get(allocation.lineId)
    if (!line || line.item.organizationId !== current.order.organizationId || !line.item.isActive || line.item.deletedAt) {
      throw new BusinessRuleError("A receiving item is unavailable.")
    }
    const quantity = (quantities.get(line.id) ?? new Prisma.Decimal(0)).plus(allocation.receivedQuantity)
    if (line.orderedQuantity.minus(line.receivedQuantity).minus(current.heldByLine.get(line.id) ?? 0).lt(quantity)) {
      throw new ConflictError("The combined inspection quantities exceed the available quantity on an order line.")
    }
    quantities.set(line.id, quantity)
    if (line.item.trackSerialNumbers) {
      if (!Number.isInteger(allocation.receivedQuantity)) throw new BusinessRuleError("Serial-tracked items require whole units.")
      if (allocation.disposition !== "REJECT") trackedUnits += allocation.receivedQuantity
    }
    if (allocation.disposition !== "REJECT" && line.item.trackExpiry && !allocation.expiryDate) {
      throw new BusinessRuleError("Record an expiry date for the tracked item.")
    }
    for (const serial of allocation.serialNumbers ?? []) {
      if (serials.has(serial)) throw new ConflictError("Duplicate serial numbers found in this delivery.")
      serials.add(serial)
    }
  }
  if (trackedUnits > 5000 || serials.size > 5000) throw new BusinessRuleError("Receive at most 5000 serial-tracked units in one request.")

  const staged: NonNullable<Parameters<typeof loadPurchaseReceiptCommercialBasis>[3]>[number][] = []
  const lines: PurchaseReceivingPreview["lines"] = []
  for (const disposition of partitionOrder) {
    const entries = draft.allocations.filter(entry => entry.disposition === disposition)
    if (entries.length === 0) continue
    const commercial = await loadPurchaseReceiptCommercialBasis(tx, current.order, entries, staged)
    for (const entry of entries) {
      const line = orderLines.get(entry.lineId)!
      const basis = commercial.get(entry.lineId)!
      lines.push({
        id: line.id, nameEn: line.item.nameEn, nameFr: line.item.nameFr ?? line.item.nameEn,
        quantity: String(entry.receivedQuantity), unitCost: line.unitCost.toString(), value: basis.net, disposition,
      })
      if (disposition !== "REJECT") staged.push({
        purchaseOrderLineId: line.id, receivedQuantity: new Prisma.Decimal(entry.receivedQuantity),
        unitCost: line.unitCost, lineTotal: basis.net, commercialBasis: basis,
      })
    }
  }
  return { lines, staged }
}

async function previewInTx(tx: Prisma.TransactionClient, scope: PurchaseReceivingScope, draft: PurchaseReceivingDraft, lockDestination = false): Promise<PurchaseReceivingPreview> {
  const c = await context(tx, scope, draft.orderId, draft.kind === "resolve" ? "resolve" : "receive")
  if (c.order.deletedAt) throw new BusinessRuleError("This order has been archived.")
  let disposition: PurchaseReceivingPreview["disposition"], lines: PurchaseReceivingPreview["lines"], evidence: unknown, locationName: string
  if (draft.kind !== "resolve") {
    await assertSupplierDeliveryReferenceAvailable(tx, scope.organizationId, draft.orderId, draft.supplierDeliveryReference && supplierDeliveryReferenceKey(draft.supplierDeliveryReference))
    if (!["APPROVED", "PARTIALLY_RECEIVED"].includes(c.order.status)) throw new BusinessRuleError("This order is unavailable for new receiving.")
    const location = await requirePurchaseReceivingDestination(tx, scope.organizationId, c.order.locationId, draft.locationId ?? c.order.locationId, lockDestination)
    locationName = location.name
    if (draft.kind === "receiveMixed") {
      const reviewed = await reviewMixedAllocations(tx, draft, c)
      lines = reviewed.lines
      disposition = "MIXED"
      evidence = { revision: c.revision, destination: location, lines, commercial: reviewed.staged }
    } else {
      let serialQuantity = 0
      const reviewedLines = draft.items.map(item => {
        const line = c.order.lines.find(l => l.id === item.lineId)
        if (!line || line.item.organizationId !== scope.organizationId || !line.item.isActive || line.item.deletedAt) throw new BusinessRuleError("A receiving item is unavailable.")
        if (line.orderedQuantity.minus(line.receivedQuantity).minus(c.heldByLine.get(line.id) ?? 0).lt(item.receivedQuantity)) throw new ConflictError("Available quantities changed. Review current receiving and held receipts.")
        if (item.unitPrice !== undefined && !line.unitCost.eq(item.unitPrice)) throw new ConflictError("Receiving must preserve the approved order cost.")
        if (line.item.trackExpiry && !item.expiryDate) throw new BusinessRuleError("Record an expiry date for the tracked item.")
        if (line.item.trackSerialNumbers) { if (!Number.isInteger(item.receivedQuantity)) throw new BusinessRuleError("Serial-tracked items require whole units."); serialQuantity += item.receivedQuantity }
        return { id: line.id, nameEn: line.item.nameEn, nameFr: line.item.nameFr ?? line.item.nameEn, quantity: String(item.receivedQuantity), unitCost: line.unitCost.toString() }
      })
      if (serialQuantity > 5000) throw new BusinessRuleError("Receive at most 5000 serial-tracked units in one request.")
      const commercial = await loadPurchaseReceiptCommercialBasis(tx, c.order, draft.items)
      lines = reviewedLines.map(line => ({ ...line, value: commercial.get(line.id)!.net }))
      disposition = draft.inspectionOutcome === "PASSED" ? "RECEIVED" : "HELD"
      evidence = { revision: c.revision, destination: location, commercial: [...commercial] }
    }
  } else {
    const receipt = await tx.goodsReceipt.findFirst({ where: { id: draft.goodsReceiptId, organizationId: scope.organizationId, purchaseOrderId: draft.orderId, deletedAt: null }, include: receiptInclude })
    if (!receipt) throw new NotFoundError("Goods receipt not found")
    if (receipt.status !== "HELD" || !receipt.inspection || receipt.inspectionResolution) throw new ConflictError("This inspection is no longer awaiting a decision.")
    if (!["APPROVED", "PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED"].includes(c.order.status)) throw new BusinessRuleError("The order is unavailable for inspection resolution.")
    if (draft.decision === "ACCEPT" && receipt.inspection.inspectedById === scope.actorId) throw new BusinessRuleError("A different authorized receiver must accept this inspection.", "SOD_VIOLATION")
    if (draft.decision === "ACCEPT") assertLegacyPurchaseReceiptPricing(c.order, receipt.lines)
    locationName = receipt.location.name
    disposition = draft.decision === "ACCEPT" ? "RECEIVED" : "REJECTED"
    lines = receipt.lines.map(l => ({ id: l.id, nameEn: l.item.nameEn, nameFr: l.item.nameFr ?? l.item.nameEn, quantity: l.receivedQuantity.toString(), unitCost: l.unitCost.toString(), value: l.lineTotal.toString() }))
    evidence = { revision: c.revision, receipt: { id: receipt.id, status: receipt.status, payloadHash: receipt.payloadHash, inspection: receipt.inspection.id, updatedAt: receipt.updatedAt, lines: receipt.lines.map(l => ({ id: l.id, quantity: l.receivedQuantity.toString(), value: l.lineTotal.toString(), commercialBasis: l.commercialBasis, batch: l.batchNumber, expiry: l.expiryDate, serials: l.serialNumbers })) } }
  }
  return { organizationId: scope.organizationId, actorId: scope.actorId, orderId: draft.orderId, orderNumber: c.order.orderNumber, currency: c.order.organization.currency, location: locationName, revision: hashBusinessPayload({ draft, evidence }), draft, disposition, quantity: lines.reduce((s,l) => s.plus(l.quantity),new Prisma.Decimal(0)).toString(), value: lines.reduce((s,l) => s.plus(disposition === "MIXED" && l.disposition !== "ACCEPT" ? 0 : l.value),new Prisma.Decimal(0)).toString(), lines, requiresFreshAuth: draft.kind === "resolve" && !c.authority.fresh, checkedAt: new Date().toISOString() }
}

export async function previewPurchaseReceiving(draftInput: PurchaseReceivingDraft, scopeInput: PurchaseReceivingScope) {
  const draft = purchaseReceivingDraftSchema.parse(draftInput), scope = purchaseReceivingScopeSchema.parse(scopeInput)
  return db.$transaction(tx => previewInTx(tx,scope,draft), { timeout:15000 })
}

async function recordReceivingDecision(tx: Prisma.TransactionClient, scope: PurchaseReceivingScope, result: PurchaseReceivingDecision, evidence: Prisma.InputJsonObject) {
  const event = await recordBusinessEventInTx(tx, {
    organizationId: scope.organizationId, eventType: eventType(result.kind), eventSource: "INTERNAL", schemaVersion: 1,
    idempotencyKey: eventKey(result.requestReference), sourceId: result.orderId, actorId: scope.actorId,
    occurredAt: new Date(result.recordedAt), payload: { ...evidence, result }, outboxMessages: [],
  })
  if (!event.created) throw new IdempotencyConflictError("This receiving reference belongs to another request.")
  await markBusinessEventAppliedInTx(tx, scope.organizationId, event.event.id)
}

async function recordMixedDelivery(
  tx: Prisma.TransactionClient, scope: PurchaseReceivingScope, command: PurchaseReceivingCommand,
  draft: MixedDraft, commandHash: string, preview: PurchaseReceivingPreview,
): Promise<MixedDecision & { replayed: false }> {
  // Record rejected and held partitions before acceptance can complete the order.
  // Only held and accepted receipts consume commercial capacity.
  const active = partitionOrder.filter(disposition => draft.allocations.some(entry => entry.disposition === disposition))
  const anchorDisposition = active[active.length - 1]
  const receipts: Receipt[] = []
  const components: MixedDecision["components"] = []
  const common = { orderId: draft.orderId, actorId: scope.actorId, reviewedRevision: command.expectedRevision, currency: preview.currency }
  for (const disposition of active) {
    const items = draft.allocations.filter(entry => entry.disposition === disposition).map(({ disposition: _disposition, reason, ...item }) => ({
      ...item, ...(reason ? { notes: reason } : {}),
    }))
    const requestReference = `mixed-receipt:${hashBusinessPayload({ commandHash, disposition })}`
    const result = await receiveItems({
      purchaseOrderId: draft.orderId, organizationId: scope.organizationId, receivedById: scope.actorId,
      idempotencyKey: requestReference, locationId: draft.locationId, items,
      supplierDeliveryReference: disposition === anchorDisposition ? draft.supplierDeliveryReference : undefined,
      inspectionOutcome: inspectionOutcomes[disposition],
      inspectionReason: items.length === 1 ? items[0].notes : disposition === "ACCEPT" ? undefined : "See the inspection reason on each delivery line.",
    }, scope, tx, disposition === "REJECT" ? { rejectAtInspection: true } : undefined)
    if (result.replayed) throw new BusinessRuleError("An earlier receipt already uses this reference. Inspect its retained history.", "RECEIPT_EVIDENCE_REQUIRED")
    const receipt = await tx.goodsReceipt.findFirst({
      where: { organizationId: scope.organizationId, purchaseOrderId: draft.orderId, idempotencyKey: requestReference },
      include: receiptInclude,
    })
    const reviewed = new Map(preview.lines.filter(line => line.disposition === disposition).map(line => [line.id, line]))
    if (!receipt?.payloadHash || receipt.lines.length !== reviewed.size || receipt.lines.some(line => {
      const expected = reviewed.get(line.purchaseOrderLineId)
      return !expected || !line.receivedQuantity.eq(expected.quantity) || !line.lineTotal.eq(expected.value)
    })) throw new ConflictError("A recorded allocation differs from the reviewed delivery.")

    const childResult: ReceiptDecision = {
      ...common, kind: "receive", goodsReceiptId: receipt.id, receiptNumber: receipt.receiptNumber,
      requestReference, recordedAt: receipt.receiptDate.toISOString(),
      disposition: disposition === "ACCEPT" ? "RECEIVED" : disposition === "HOLD" ? "HELD" : "REJECTED",
      quantity: receipt.lines.reduce((sum, line) => sum.plus(line.receivedQuantity), new Prisma.Decimal(0)).toString(),
      value: receipt.lines.reduce((sum, line) => sum.plus(line.lineTotal), new Prisma.Decimal(0)).toString(),
      ...await outcomes(tx, scope.organizationId, receipt, preview.currency),
      ...(receipt.supplierDeliveryReference ? { supplierDeliveryReference: receipt.supplierDeliveryReference } : {}),
    }
    if (receipt.status !== childResult.disposition) throw new ConflictError("The recorded inspection decision could not be verified.")
    await recordReceivingDecision(tx, scope, childResult, { entityType: "GoodsReceipt", commandHash, receiptPayloadHash: receipt.payloadHash })
    const { goodsReceiptId, receiptNumber, disposition: status, quantity, value, stockStatus, accountingStatus } = childResult
    components.push({ goodsReceiptId, receiptNumber, disposition: status, quantity, value, stockStatus, accountingStatus })
    receipts.push(receipt)
  }
  const serials = receipts.flatMap(receipt => receipt.lines.flatMap(line => line.serialNumbers))
  if (new Set(serials).size !== serials.length) throw new ConflictError("Duplicate serial numbers found in this delivery.")
  const anchor = receipts[receipts.length - 1]
  const recordedAt = new Date()
  const allocationManifest = {
    version: 1,
    allocations: draft.allocations.map(entry => ({
      lineId: entry.lineId, disposition: entry.disposition, quantity: entry.receivedQuantity, reason: entry.reason ?? null,
    })),
  }
  const delivery = await tx.purchaseDelivery.create({
    data: {
      organizationId: scope.organizationId, purchaseOrderId: draft.orderId, locationId: anchor.locationId,
      number: anchor.receiptNumber, receivedAt: recordedAt, supplierDeliveryReference: draft.supplierDeliveryReference, allocationManifest,
    },
  })
  const linked = await tx.goodsReceipt.updateMany({
    where: { organizationId: scope.organizationId, purchaseOrderId: draft.orderId, locationId: anchor.locationId, purchaseDeliveryId: null, id: { in: receipts.map(receipt => receipt.id) } },
    data: { purchaseDeliveryId: delivery.id },
  })
  if (linked.count !== receipts.length) throw new ConflictError("The receipts could not be linked to their delivery.")
  const accepted = components.find(component => component.disposition === "RECEIVED")
  const result: MixedDecision = {
    ...common, kind: "receiveMixed", goodsReceiptId: anchor.id, receiptNumber: delivery.number, deliveryId: delivery.id,
    requestReference: command.idempotencyKey, recordedAt: recordedAt.toISOString(), disposition: "MIXED", components,
    quantity: preview.quantity, value: preview.value,
    stockStatus: accepted?.stockStatus ?? "unavailable", accountingStatus: accepted?.accountingStatus ?? "not_started",
    ...(draft.supplierDeliveryReference ? { supplierDeliveryReference: draft.supplierDeliveryReference } : {}),
  }
  await recordReceivingDecision(tx, scope, result, {
    entityType: "PurchaseDelivery", commandHash, deliveryManifestHash: hashBusinessPayload(allocationManifest),
    componentPayloadHashes: Object.fromEntries(receipts.map(receipt => [receipt.id, receipt.payloadHash])),
  })
  return { ...result, replayed: false }
}

export async function confirmPurchaseReceiving(commandInput: PurchaseReceivingCommand, scopeInput: PurchaseReceivingScope): Promise<PurchaseReceivingDecision & { replayed: boolean }> {
  const command = purchaseReceivingCommandSchema.parse(commandInput), scope = purchaseReceivingScopeSchema.parse(scopeInput), commandHash = hashBusinessPayload({ command, organizationId: scope.organizationId, actorId: scope.actorId })
  return db.$transaction(async tx => {
    await purchaseReceivingAuthority(tx,scope,command.draft.kind === "resolve" ? "resolve" : "receive")
    await tx.$queryRaw`SELECT s.id FROM suppliers s JOIN purchase_orders p ON p."supplierId" = s.id WHERE p.id = ${command.draft.orderId} AND p."organizationId" = ${scope.organizationId} AND s."organizationId" = ${scope.organizationId} FOR UPDATE OF s`
    await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${command.draft.orderId} AND "organizationId" = ${scope.organizationId} FOR UPDATE`
    const previous = await decision(tx,scope,command,commandHash); if (previous) return previous
    const preview = await previewInTx(tx,scope,command.draft,true)
    if (preview.revision !== command.expectedRevision) throw new ConflictError("The reviewed receiving information changed. Review the current version.")
    if (preview.requiresFreshAuth) throw new BusinessRuleError("Verify your current password before resolving the inspection.","FRESH_AUTH_REQUIRED")
    if (command.draft.kind === "receiveMixed") return recordMixedDelivery(tx, scope, command, command.draft, commandHash, preview)
    let receipt: Receipt | null
    if (command.draft.kind === "receive") {
      const { kind: _kind, orderId, ...selection } = command.draft
      const result = await receiveItems({ ...selection, purchaseOrderId: orderId, organizationId: scope.organizationId, receivedById: scope.actorId, idempotencyKey: command.idempotencyKey },scope,tx)
      if (result.replayed) throw new BusinessRuleError("An earlier receipt already uses this reference. Inspect its retained history.", "RECEIPT_EVIDENCE_REQUIRED")
      receipt = await tx.goodsReceipt.findFirst({ where: { organizationId: scope.organizationId, purchaseOrderId: orderId, idempotencyKey: command.idempotencyKey }, include: receiptInclude })
    } else {
      const { kind: _kind, orderId: _orderId, ...selection } = command.draft
      const result = await resolveGoodsReceiptInspection({ ...selection, organizationId: scope.organizationId, resolvedById: scope.actorId, idempotencyKey: command.idempotencyKey },scope,tx)
      if (result.replayed) throw new BusinessRuleError("An earlier inspection decision uses this reference. Inspect its retained history.", "RECEIPT_EVIDENCE_REQUIRED")
      receipt = await tx.goodsReceipt.findFirst({ where: { organizationId: scope.organizationId, id: command.draft.goodsReceiptId, purchaseOrderId: command.draft.orderId }, include: receiptInclude })
    }
    if (!receipt) throw new ConflictError("The receiving result could not be verified.")
    const recordedAt = new Date(), outcome = await outcomes(tx,scope.organizationId,receipt,preview.currency)
    const result = purchaseReceivingDecisionSchema.parse({ kind: command.draft.kind, orderId: command.draft.orderId, goodsReceiptId: receipt.id, receiptNumber: receipt.receiptNumber, requestReference: command.idempotencyKey, reviewedRevision: command.expectedRevision, actorId: scope.actorId, recordedAt: recordedAt.toISOString(), disposition: receipt.status, quantity: preview.quantity, value: preview.value, currency: preview.currency, ...outcome, ...(receipt.supplierDeliveryReference ? { supplierDeliveryReference: receipt.supplierDeliveryReference } : {}) })
    await recordReceivingDecision(tx, scope, result, { entityType: "GoodsReceipt", commandHash, receiptPayloadHash: receipt.payloadHash })
    return {...result,replayed:false}
  },{timeout:20000})
}
