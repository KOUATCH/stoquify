import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma, type SupplierInvoiceCapture } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { BusinessRuleError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { INVOICE_CAPTURE_MAX_BYTES, INVOICE_CAPTURE_PATH, invoiceCaptureOrigin, invoiceCapturePilot } from "./invoice-capture-config"
import { captureDigest, invoiceCaptureScanProofSchema, invoiceCaptureStorage, type InvoiceCaptureStorage } from "./invoice-capture-storage"
import { extractInvoiceCapture, InvoiceCaptureParserUnavailableError, type InvoiceCaptureExtraction } from "./invoice-capture-parser"
import { hasCleanInvoiceCaptureEvidence } from "./invoice-capture-binding"
import { invoicePreparationAuthority, type InvoicePreparationScope } from "./invoice-preparation-authority"
import { invoicePostingAuthority } from "./invoice-ledger-recovery-authority"
import { loadInvoicePreparationSources } from "./invoice-preparation.service"

const requestSchema = z.object({
  supplierId: z.string().min(1).max(128),
  requestKey: z.string().regex(/^[A-Za-z0-9:_-]{8,128}$/),
}).strict()

function unavailable() {
  return new BusinessRuleError("The invoice capture source is unavailable.", "INVOICE_CAPTURE_UNAVAILABLE")
}

function unsupported() {
  return new BusinessRuleError("This PDF needs manual invoice preparation.", "INVOICE_CAPTURE_UNSUPPORTED")
}

export async function authorizeInvoiceCaptureUpload(scope: InvoicePreparationScope) {
  await db.$transaction(tx => invoicePreparationAuthority(tx, scope, "review"))
}

async function reserveCapture(scope: InvoicePreparationScope, request: z.infer<typeof requestSchema>, bytes: Uint8Array, storage: InvoiceCaptureStorage) {
  const pilot = invoiceCapturePilot(scope.organizationId, request.supplierId), origin = invoiceCaptureOrigin()
  if (!pilot || !origin) throw new NotFoundError("PDF intake is unavailable for this supplier.")
  const documentSha256 = captureDigest(bytes)
  const requestHash = captureDigest(JSON.stringify([request.supplierId, pilot.layout, pilot.supplierReference, documentSha256]))
  return db.$transaction(async tx => {
    await invoicePreparationAuthority(tx, scope, "review")
    const supplier = await tx.supplier.findFirst({ where: { id: request.supplierId, organizationId: scope.organizationId, isActive: true, deletedAt: null }, select: { id: true } })
    if (!supplier) throw new NotFoundError("Supplier is unavailable.")
    const key = { organizationId: scope.organizationId, makerId: scope.actorId, requestKey: request.requestKey }
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["ap-invoice-capture-request", key])}, 0))::text`
    const prior = await tx.supplierInvoiceCaptureRequest.findUnique({ where: { organizationId_makerId_requestKey: key }, include: { capture: true } })
    if (prior) {
      if (prior.requestHash !== requestHash) throw new IdempotencyConflictError()
      return { capture: prior.capture, pilot }
    }
    const id = randomUUID()
    const source = { organizationId: scope.organizationId, supplierId: supplier.id, documentSha256 }
    await tx.supplierInvoiceCapture.createMany({ skipDuplicates: true, data: {
      ...source, id, makerId: scope.actorId, byteLength: bytes.byteLength, objectKey: `ap-invoice/${id}`,
      storageProvider: storage.name, documentReference: `${origin}${INVOICE_CAPTURE_PATH}/${id}/document`,
      layout: pilot.layout, templateVersion: 1, status: "RESERVED", revision: 1,
    } })
    const capture = await tx.supplierInvoiceCapture.findUniqueOrThrow({ where: { organizationId_supplierId_documentSha256: source } })
    if (capture.makerId !== scope.actorId) throw new BusinessRuleError("This invoice file has already been received for this supplier.", "INVOICE_CAPTURE_DUPLICATE")
    if (capture.layout !== pilot.layout) throw unsupported()
    await tx.supplierInvoiceCaptureRequest.create({ data: { ...key, requestHash, captureId: capture.id } })
    return { capture, pilot }
  })
}

async function finishCapture(scope: InvoicePreparationScope, capture: SupplierInvoiceCapture, data: { status: string; scanProof: Prisma.InputJsonObject; proposal?: Prisma.InputJsonObject }) {
  return db.$transaction(async tx => {
    await invoicePreparationAuthority(tx, scope, "review")
    if (!invoiceCapturePilot(scope.organizationId, capture.supplierId)) throw unavailable()
    await tx.supplierInvoiceCapture.updateMany({
      where: { id: capture.id, organizationId: scope.organizationId, makerId: scope.actorId, status: "RESERVED", revision: capture.revision },
      data: { ...data, revision: { increment: 1 } },
    })
    return tx.supplierInvoiceCapture.findUniqueOrThrow({ where: { id: capture.id } })
  })
}

async function suggestReceiptLines(scope: InvoicePreparationScope, capture: SupplierInvoiceCapture, extraction: InvoiceCaptureExtraction) {
  const { poReference } = extraction.header
  if (!poReference) return extraction.lines
  const receipts = await db.goodsReceipt.findMany({
    where: { organizationId: scope.organizationId, deletedAt: null, status: { in: ["RECEIVED", "COMPLETED"] }, purchaseOrder: { organizationId: scope.organizationId, supplierId: capture.supplierId, orderNumber: poReference, deletedAt: null } },
    select: { id: true }, take: 2,
  })
  if (receipts.length !== 1) return extraction.lines
  const sources = await loadInvoicePreparationSources({ supplierId: capture.supplierId, receiptId: receipts[0].id, supplierSearch: "" }, scope)
  if (sources.receiptNext || !sources.receipts.length) return extraction.lines
  const lines = await db.goodsReceiptLine.findMany({
    where: { id: { in: sources.receipts.map(receipt => receipt.id) }, goodsReceiptId: receipts[0].id, goodsReceipt: { organizationId: scope.organizationId }, item: { organizationId: scope.organizationId } },
    select: { id: true, itemId: true, item: { select: { unit: { select: { symbol: true } } } } },
  })
  const aliases = await db.itemSupplier.findMany({
    where: { supplierId: capture.supplierId, itemId: { in: lines.map(line => line.itemId) }, supplierSku: { not: null } },
    select: { itemId: true, supplierSku: true },
  })
  const available = new Map(sources.receipts.map(receipt => [receipt.id, new Prisma.Decimal(receipt.available)]))
  const mappings = extraction.lines.map(line => {
    if (!line.quantity || !line.unit || !line.supplierItemCode) return null
    const itemIds = aliases.filter(alias => alias.supplierSku === line.supplierItemCode).map(alias => alias.itemId)
    if (itemIds.length !== 1) return null
    const quantity = new Prisma.Decimal(line.quantity)
    const candidates = lines.filter(candidate => candidate.itemId === itemIds[0] && candidate.item.unit?.symbol.trim().toLowerCase() === line.unit?.trim().toLowerCase() && available.get(candidate.id)?.gte(quantity))
    return candidates.length === 1 ? candidates[0].id : null
  })
  return extraction.lines.map((line, index) => {
    const id = mappings[index]
    return id && mappings.indexOf(id) === mappings.lastIndexOf(id) ? { ...line, goodsReceiptLineId: id } : line
  })
}

export async function captureSupplierInvoicePdf(scope: InvoicePreparationScope, raw: unknown, bytes: Uint8Array, ports?: InvoiceCaptureStorage) {
  const request = requestSchema.parse(raw)
  if (bytes.byteLength > INVOICE_CAPTURE_MAX_BYTES || Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") throw unsupported()
  const storage = ports ?? invoiceCaptureStorage()
  const retained = await reserveCapture(scope, request, bytes, storage)
  let { capture } = retained
  if (capture.storageProvider !== storage.name || capture.documentSha256 !== captureDigest(bytes) || capture.byteLength !== bytes.byteLength) throw unavailable()

  if (capture.status === "RESERVED") {
    await storage.put(capture.objectKey, bytes)
    const proof = invoiceCaptureScanProofSchema.parse(await storage.scan(bytes, capture.documentSha256))
    if (proof.sha256 !== capture.documentSha256) throw unavailable()
    if (proof.verdict === "REJECTED") {
      await finishCapture(scope, capture, { status: "REJECTED", scanProof: proof })
      throw unsupported()
    }
    let extraction: InvoiceCaptureExtraction
    try { extraction = await extractInvoiceCapture(bytes, retained.pilot.layout) }
    catch (error) { if (error instanceof InvoiceCaptureParserUnavailableError) throw unavailable(); throw error }
    const supported = extraction.lines.length > 0 && extraction.header.supplierReference === retained.pilot.supplierReference
    capture = await finishCapture(scope, capture, { status: supported ? "READY" : "UNSUPPORTED", scanProof: proof,
      ...(supported ? { proposal: JSON.parse(JSON.stringify(extraction)) as Prisma.InputJsonObject } : {}) })
  }
  if (!hasCleanInvoiceCaptureEvidence(capture) || !capture.proposal) throw unsupported()
  const extraction = capture.proposal as unknown as InvoiceCaptureExtraction
  if (extraction.header.supplierReference !== retained.pilot.supplierReference) throw unsupported()
  const lines = await suggestReceiptLines(scope, capture, extraction)
  await authorizeInvoiceCaptureUpload(scope)
  return { id: capture.id, revision: capture.revision, documentReference: capture.documentReference, documentSha256: capture.documentSha256, header: extraction.header, lines, warnings: extraction.warnings }
}

export async function downloadSupplierInvoicePdf(scope: InvoicePreparationScope, id: string, ports?: InvoiceCaptureStorage) {
  const authorize = () => db.$transaction(async tx => {
    const capture = await tx.supplierInvoiceCapture.findFirst({ where: { id, organizationId: scope.organizationId } })
    if (!capture || !hasCleanInvoiceCaptureEvidence(capture)) throw new NotFoundError("Invoice document is unavailable.")
    if (capture.makerId === scope.actorId) await invoicePreparationAuthority(tx, scope, "load")
    else {
      const invoice = capture.boundInvoiceId && await tx.supplierInvoice.findFirst({ where: { id: capture.boundInvoiceId, organizationId: scope.organizationId, supplierId: capture.supplierId, deletedAt: null }, select: { id: true } })
      if (!invoice) throw new NotFoundError("Invoice document is unavailable.")
      await invoicePostingAuthority(tx, scope, "review", "approval")
    }
    return capture
  })
  const capture = await authorize()
  const storage = ports ?? invoiceCaptureStorage()
  if (capture.storageProvider !== storage.name) throw unavailable()
  const bytes = await storage.get(capture.objectKey)
  if (bytes.byteLength !== capture.byteLength || captureDigest(bytes) !== capture.documentSha256) throw unavailable()
  const current = await authorize()
  if (current.revision !== capture.revision) throw unavailable()
  return bytes
}
