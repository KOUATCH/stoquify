import "server-only"

import { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { readAvailableInvoiceCommercialBasis } from "@/services/purchasing/invoice-commercial-basis"
import { netUninvoicedReceiptReturns } from "@/services/purchasing/receipt-invoice-capacity"
import type { PurchaseExceptionKind, PurchaseExceptionQueue, PurchaseExceptionRow, PurchaseExceptionsSnapshot } from "./purchase-exceptions.contracts"
import { readReceiptRecognitionSource } from "./receipt-recognition-source"
import { buildEnvelopePayload } from "./supplier-po-acknowledgement.service"

type Tx = Prisma.TransactionClient
type Access = { organizationId: string; permissions: readonly string[]; actorId?: string }
const limit = 20
const evidenceScanLimit = limit * 2
const amount = (value: Prisma.Decimal, currency: string) => ({ value: value.toFixed(2), currency })

function queue(kind: PurchaseExceptionKind, rows: PurchaseExceptionRow[], unscanned = false): PurchaseExceptionQueue {
  return { kind, rows: rows.slice(0, limit), hasMore: unscanned || rows.length > limit }
}

async function lateDeliveries(tx: Tx, organizationId: string, now: Date, currency: string) {
  // Purchase orders store the expected calendar date, which remains due today.
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const orders = await tx.purchaseOrder.findMany({
    where: { organizationId, deletedAt: null, supplier: { organizationId }, expectedDeliveryDate: { lt: today },
      status: { in: ["APPROVED", "PARTIALLY_RECEIVED"] } },
    select: { id: true, orderNumber: true, expectedDeliveryDate: true, total: true, supplier: { select: { id: true, name: true } } },
    orderBy: [{ expectedDeliveryDate: "asc" }, { id: "asc" }], take: limit + 1,
  })
  return queue("lateDelivery", orders.map(order => ({
    kind: "lateDelivery", id: order.id, orderId: order.id, reference: order.orderNumber,
    supplierId: order.supplier.id, supplierName: order.supplier.name,
    since: order.expectedDeliveryDate?.toISOString() ?? null, ownerName: null, amount: amount(order.total, currency),
  })))
}

async function awaitingAcknowledgments(tx: Tx, organizationId: string, now: Date, currency: string) {
  // Check the latest envelope and its most recent usable invitation. An older
  // expired invitation must not outrank a replacement or a supplier response.
  const candidates = await tx.$queryRaw<Array<{ orderId: string; contentHash: string; expiresAt: Date }>>`
    SELECT po.id AS "orderId", envelope."contentHash", invitation."expiresAt"
    FROM purchase_orders po
    JOIN LATERAL (
      SELECT e.id, e."contentHash"
      FROM supplier_po_envelopes e
      WHERE e."organizationId" = po."organizationId" AND e."purchaseOrderId" = po.id AND e."supplierId" = po."supplierId"
      ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1
    ) envelope ON TRUE
    JOIN LATERAL (
      SELECT token."expiresAt"
      FROM supplier_po_access_tokens token
      WHERE token."organizationId" = po."organizationId" AND token."envelopeId" = envelope.id
        AND token."allowRespond" AND token."revokedAt" IS NULL AND token.status IN ('ACTIVE', 'EXPIRED')
        AND token."envelopeContentHash" = envelope."contentHash"
      ORDER BY token."issuedAt" DESC, token.id DESC LIMIT 1
    ) invitation ON TRUE
    WHERE po."organizationId" = ${organizationId} AND po."deletedAt" IS NULL AND po.status = 'APPROVED'
      AND invitation."expiresAt" <= (${now}::timestamptz AT TIME ZONE 'UTC')
      AND NOT EXISTS (
        SELECT 1 FROM supplier_po_proposals proposal
        WHERE proposal."organizationId" = po."organizationId" AND proposal."envelopeId" = envelope.id
      )
    ORDER BY invitation."expiresAt", po.id LIMIT ${evidenceScanLimit + 1}
  `
  const orders = candidates.length ? await tx.purchaseOrder.findMany({
    where: { organizationId, deletedAt: null, id: { in: candidates.slice(0, evidenceScanLimit).map(row => row.orderId) },
      supplier: { organizationId, isActive: true, deletedAt: null }, location: { organizationId } },
    include: { organization: { select: { name: true, tradeName: true, currency: true } },
      supplier: { select: { id: true, name: true, preferredLocale: true } }, location: { select: { name: true } },
      lines: { orderBy: { createdAt: "asc" }, include: { item: { select: { nameEn: true, nameFr: true, sku: true } } } } },
  }) : []
  const byId = new Map(orders.map(order => [order.id, order]))
  const rows: PurchaseExceptionRow[] = []
  for (const candidate of candidates.slice(0, evidenceScanLimit)) {
    const order = byId.get(candidate.orderId)
    if (!order || hashBusinessPayload(buildEnvelopePayload(order)) !== candidate.contentHash) continue
    rows.push({ kind: "awaitingAcknowledgment", id: order.id, orderId: order.id, reference: order.orderNumber,
      supplierId: order.supplier.id, supplierName: order.supplier.name,
      since: candidate.expiresAt.toISOString(), ownerName: null, amount: amount(order.total, currency) })
  }
  return queue("awaitingAcknowledgment", rows, candidates.length > evidenceScanLimit)
}

async function heldReceipts(tx: Tx, organizationId: string) {
  const receipts = await tx.goodsReceipt.findMany({
    where: { organizationId, deletedAt: null, status: "HELD", location: { organizationId },
      purchaseOrder: { organizationId, deletedAt: null, supplier: { organizationId } } },
    select: { id: true, receiptNumber: true, receiptDate: true, purchaseOrderId: true,
      purchaseOrder: { select: { supplier: { select: { id: true, name: true } } } } },
    orderBy: [{ receiptDate: "asc" }, { id: "asc" }], take: limit + 1,
  })
  return queue("heldReceipt", receipts.map(receipt => ({
    kind: "heldReceipt", id: receipt.id, receiptId: receipt.id, orderId: receipt.purchaseOrderId,
    reference: receipt.receiptNumber, supplierId: receipt.purchaseOrder.supplier.id,
    supplierName: receipt.purchaseOrder.supplier.name, since: receipt.receiptDate.toISOString(), ownerName: null,
  })))
}

async function invoiceMismatches(tx: Tx, organizationId: string, now: Date, actorId: string | undefined) {
  // A mismatch is an invoice-level task, even when several match groups fail.
  const invoices = await tx.$queryRaw<Array<{
    id: string; invoiceNumber: string; orderId: string | null; supplierId: string; supplierName: string;
    since: Date; total: Prisma.Decimal; currency: string; reviewRequested: boolean; canReview: boolean; canRequestReview: boolean;
  }>>`
    SELECT i.id, i."invoiceNumber", po.id AS "orderId", s.id AS "supplierId", s.name AS "supplierName",
      MIN(m."matchedAt") AS since, i.total, i.currency, BOOL_OR(EXISTS (
        SELECT 1 FROM supplier_invoice_match_exceptions request
        WHERE request."organizationId" = m."organizationId" AND request."supplierInvoiceId" = i.id
          AND request."threeWayMatchId" = m.id AND request.status = 'OPEN'
          AND request."expiresAt" > (${now}::timestamptz AT TIME ZONE 'UTC')
      )) AS "reviewRequested",
      COALESCE(i."createdById" <> ${actorId ?? null}, FALSE) AND BOOL_OR(EXISTS (
        SELECT 1 FROM supplier_invoice_match_exceptions request
        WHERE request."organizationId" = m."organizationId" AND request."supplierInvoiceId" = i.id
          AND request."threeWayMatchId" = m.id AND request.status = 'OPEN'
          AND request."requestedById" <> ${actorId ?? null}
          AND request."expiresAt" > (${now}::timestamptz AT TIME ZONE 'UTC')
      )) AS "canReview",
      COALESCE(i.status = 'DISPUTED' AND i."createdById" = ${actorId ?? null}, FALSE) AND NOT EXISTS (
        SELECT 1 FROM supplier_invoice_match_exceptions request
        WHERE request."organizationId" = i."organizationId" AND request."supplierInvoiceId" = i.id
          AND request.status IN ('OPEN', 'APPROVED')
          AND request."expiresAt" > (${now}::timestamptz AT TIME ZONE 'UTC')
      ) AS "canRequestReview"
    FROM three_way_matches m
    JOIN supplier_invoices i ON i.id = m."supplierInvoiceId" AND i."organizationId" = m."organizationId"
    JOIN suppliers s ON s.id = i."supplierId" AND s."organizationId" = i."organizationId"
    LEFT JOIN purchase_orders po ON po.id = i."purchaseOrderId" AND po."organizationId" = i."organizationId" AND po."deletedAt" IS NULL
    WHERE m."organizationId" = ${organizationId} AND m.status IN ('EXCEPTION', 'REJECTED')
      AND i."deletedAt" IS NULL AND i.status IN ('DRAFT', 'MATCHED', 'DISPUTED')
    GROUP BY i.id, po.id, s.id
    ORDER BY MIN(m."matchedAt"), i.id LIMIT ${limit + 1}
  `
  return queue("invoiceMismatch", invoices.map(invoice => ({
    kind: "invoiceMismatch", id: invoice.id, invoiceId: invoice.id, reference: invoice.invoiceNumber,
    supplierId: invoice.supplierId, supplierName: invoice.supplierName,
    since: invoice.since.toISOString(), ownerName: null, amount: amount(invoice.total, invoice.currency),
    ...(invoice.reviewRequested ? { reviewRequested: true as const } : {}),
    ...(invoice.canReview ? { canReview: true as const } : {}),
    ...(invoice.canRequestReview ? { canRequestReview: true as const } : {}),
    ...(invoice.orderId ? { orderId: invoice.orderId } : {}),
  })))
}

async function receiptCapacity(tx: Tx, organizationId: string, currency: string) {
  // The filter keeps fully reserved receipts from crowding out older actionable
  // rows. Use the existing return and commercial evidence rules after selection.
  const candidates = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT line.id
    FROM goods_receipt_lines line
    JOIN goods_receipts receipt ON receipt.id = line."goodsReceiptId" AND receipt."organizationId" = ${organizationId}
    JOIN purchase_orders po ON po.id = receipt."purchaseOrderId" AND po."organizationId" = receipt."organizationId"
    JOIN purchase_order_lines pol ON pol.id = line."purchaseOrderLineId" AND pol."purchaseOrderId" = po.id AND pol."itemId" = line."itemId"
    JOIN suppliers supplier ON supplier.id = po."supplierId" AND supplier."organizationId" = po."organizationId"
    JOIN items item ON item.id = line."itemId" AND item."organizationId" = po."organizationId"
    JOIN LATERAL (
      SELECT COALESCE(SUM(il.quantity), 0) AS quantity
      FROM supplier_invoice_lines il
      JOIN supplier_invoices i ON i.id = il."supplierInvoiceId" AND i."organizationId" = il."organizationId"
      WHERE il."organizationId" = receipt."organizationId" AND il."goodsReceiptLineId" = line.id
        AND i."deletedAt" IS NULL AND i.status <> 'CANCELLED'
    ) reserved ON TRUE
    JOIN LATERAL (
      SELECT COALESCE(SUM(CASE WHEN pr.direction = 'REVERSAL' THEN -rl."uninvoicedQuantity" ELSE rl."uninvoicedQuantity" END), 0) AS quantity
      FROM purchase_return_lines rl
      JOIN purchase_returns pr ON pr.id = rl."purchaseReturnId" AND pr."organizationId" = rl."organizationId"
      WHERE rl."organizationId" = receipt."organizationId" AND rl."sourceGoodsReceiptLineId" = line.id
    ) returned ON TRUE
    WHERE receipt."deletedAt" IS NULL AND receipt.status IN ('RECEIVED', 'COMPLETED')
      AND po."deletedAt" IS NULL AND po.status IN ('APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'COMPLETED', 'CANCELLED')
      AND supplier."deletedAt" IS NULL AND supplier."isActive"
      AND line."receivedQuantity" > reserved.quantity + returned.quantity
    ORDER BY receipt."receiptDate", receipt.id, line.id LIMIT ${evidenceScanLimit + 1}
  `
  const ids = candidates.slice(0, evidenceScanLimit).map(row => row.id)
  const lines = ids.length ? await tx.goodsReceiptLine.findMany({
    where: { id: { in: ids }, goodsReceipt: { organizationId } },
    include: { goodsReceipt: { select: { receiptNumber: true, receiptDate: true, purchaseOrderId: true,
      purchaseOrder: { select: { supplier: { select: { id: true, name: true } } } } } },
      item: { select: { nameEn: true, nameFr: true } } },
  }) : []
  const reservations = ids.length ? await tx.supplierInvoiceLine.groupBy({
    by: ["goodsReceiptLineId"], where: { organizationId, goodsReceiptLineId: { in: ids },
      supplierInvoice: { organizationId, deletedAt: null, status: { not: "CANCELLED" } } },
    _sum: { quantity: true },
  }) : []
  const used = new Map(reservations.map(row => [row.goodsReceiptLineId, row._sum.quantity]))
  const linesBySupplier = new Map<string, typeof lines>()
  for (const line of lines) {
    const id = line.goodsReceipt.purchaseOrder.supplier.id
    const supplierLines = linesBySupplier.get(id) ?? []
    supplierLines.push(line)
    linesBySupplier.set(id, supplierLines)
  }

  const byId = new Map<string, PurchaseExceptionRow>()
  const sourceCurrencies = new Map<string, string | null>()
  let unverifiedCount = 0
  for (const [supplierId, supplierLines] of linesBySupplier) {
    let returned: Map<string, Prisma.Decimal>
    try {
      returned = await netUninvoicedReceiptReturns(tx, { organizationId, supplierId, lines: supplierLines })
    } catch (error) {
      if (!(error instanceof BusinessRuleError) || error.code !== "INVOICE_EVIDENCE_REQUIRED") throw error
      unverifiedCount += supplierLines.length
      continue
    }
    for (const line of supplierLines) {
      const reserved = used.get(line.id) ?? new Prisma.Decimal(0)
      const returnedQuantity = returned.get(line.id) ?? new Prisma.Decimal(0)
      const available = line.receivedQuantity.minus(reserved).minus(returnedQuantity)
      if (available.lte(0)) continue
      let expectedAmount: PurchaseExceptionRow["amount"]
      try {
        const basis = await readAvailableInvoiceCommercialBasis(tx, line, organizationId, reserved, returnedQuantity)
        if (basis) {
          if (!sourceCurrencies.has(line.goodsReceiptId)) {
            const source = await readReceiptRecognitionSource(tx, organizationId, line.goodsReceiptId)
            sourceCurrencies.set(line.goodsReceiptId, source?.manifest.currency ?? null)
          }
          const sourceCurrency = sourceCurrencies.get(line.goodsReceiptId)
          if (sourceCurrency && sourceCurrency !== currency) {
            unverifiedCount += 1
            continue
          }
          if (sourceCurrency) expectedAmount = amount(new Prisma.Decimal(basis.net).plus(basis.tax), sourceCurrency)
        }
      } catch (error) {
        if (!(error instanceof BusinessRuleError) || !["INVOICE_EVIDENCE_REQUIRED", "RECEIPT_EVIDENCE_REQUIRED"].includes(error.code)) throw error
        unverifiedCount += 1
        continue
      }
      const receipt = line.goodsReceipt
      byId.set(line.id, { kind: "receiptToInvoice", id: line.id, receiptId: line.goodsReceiptId,
        orderId: receipt.purchaseOrderId, reference: receipt.receiptNumber, supplierId,
        supplierName: receipt.purchaseOrder.supplier.name, since: receipt.receiptDate.toISOString(), ownerName: null,
        itemName: { en: line.item.nameEn, fr: line.item.nameFr }, quantity: available.toString(),
        ...(expectedAmount ? { amount: expectedAmount } : {}),
      })
    }
  }
  const rows = ids.flatMap(id => byId.get(id) ?? [])
  return { ...queue("receiptToInvoice", rows, candidates.length > evidenceScanLimit), unverifiedCount }
}

/** This server-only read model receives the session scope from a guarded route. */
export async function loadPurchaseExceptions(access: Access, now = new Date()): Promise<PurchaseExceptionsSnapshot> {
  const { organizationId, permissions } = access
  const canReadOrders = hasRbacPermission(permissions, "purchases.orders.read")
  const canViewInvoices = hasRbacPermission(permissions, "purchasing.ap.invoice.view")
  const canPrepareInvoices = hasRbacPermission(permissions, "purchasing.ap.invoice.prepare")
  const asOf = now.toISOString()
  if (!canReadOrders && !canViewInvoices && !canPrepareInvoices) return { asOf, queues: [] }

  return db.$transaction(async tx => {
    const { currency } = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { currency: true } })
    const queues: PurchaseExceptionQueue[] = []
    if (canReadOrders) queues.push(...await Promise.all([
      lateDeliveries(tx, organizationId, now, currency), awaitingAcknowledgments(tx, organizationId, now, currency),
      heldReceipts(tx, organizationId),
    ]))
    if (canViewInvoices) queues.push(await invoiceMismatches(tx, organizationId, now, access.actorId))
    if (canPrepareInvoices) queues.push(await receiptCapacity(tx, organizationId, currency))
    return { asOf, queues }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15000 })
}
