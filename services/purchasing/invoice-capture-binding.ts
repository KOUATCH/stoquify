import "server-only"
import type { Prisma, SupplierInvoiceCapture } from "@prisma/client"
import { z } from "zod"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { INVOICE_CAPTURE_PATH, invoiceCapturePilot } from "./invoice-capture-config"
import { invoiceCaptureScanProofSchema } from "./invoice-capture-storage"

type CaptureRevision = { id: string; revision: number }
type Scope = { organizationId: string; supplierId: string; capture: CaptureRevision }
type PrepareScope = Scope & { actorId: string; invoiceId?: string }
type Binding = Scope & { invoiceId: string; preparationEventId: string }

const currencyAmount = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/)
const proposalHeader = z.object({ header: z.object({ subtotal: currencyAmount, tax: currencyAmount, total: currencyAmount }) })

const invalid = () => new BusinessRuleError("The captured invoice document needs a new review.", "INVOICE_EVIDENCE_REQUIRED")

export function isInvoiceCaptureDocumentReference(reference: string) {
  try {
    const pathname = new URL(reference).pathname
    return decodeURIComponent(pathname).toLowerCase().startsWith(`${INVOICE_CAPTURE_PATH}/`)
  } catch { return false }
}

export function hasCleanInvoiceCaptureEvidence(row: Pick<SupplierInvoiceCapture, "status" | "scanProof" | "documentSha256">) {
  const proof = invoiceCaptureScanProofSchema.safeParse(row.scanProof)
  return row.status === "READY" && proof.success && proof.data.verdict === "CLEAN" && proof.data.sha256 === row.documentSha256
}

export async function resolveInvoiceCaptureForPreparationInTx(tx: Prisma.TransactionClient, scope: PrepareScope) {
  await tx.$queryRaw`SELECT id FROM supplier_invoice_captures WHERE id = ${scope.capture.id} AND "organizationId" = ${scope.organizationId} FOR UPDATE`
  const row = await tx.supplierInvoiceCapture.findFirst({ where: { id: scope.capture.id, organizationId: scope.organizationId, supplierId: scope.supplierId, revision: scope.capture.revision } })
  if (!row || !hasCleanInvoiceCaptureEvidence(row)) throw invalid()
  const existing = !!scope.invoiceId && row.boundInvoiceId === scope.invoiceId
  const pilot = invoiceCapturePilot(scope.organizationId, scope.supplierId)
  if (!existing && (row.boundInvoiceId || row.makerId !== scope.actorId || !pilot || pilot.layout !== row.layout)) throw invalid()

  const proposal = proposalHeader.safeParse(row.proposal)
  if (!proposal.success) throw invalid()
  return { documentReference: row.documentReference, documentSha256: row.documentSha256, ...proposal.data.header }
}

export async function bindInvoiceCaptureToPreparationInTx(tx: Prisma.TransactionClient, scope: Binding & { actorId: string }) {
  await resolveInvoiceCaptureForPreparationInTx(tx, scope)
  const invoice = await tx.supplierInvoice.findFirst({ where: { id: scope.invoiceId, organizationId: scope.organizationId, supplierId: scope.supplierId, deletedAt: null }, select: { id: true } })
  if (!invoice) throw invalid()
  await tx.supplierInvoiceCapture.update({ where: { id: scope.capture.id }, data: { boundInvoiceId: scope.invoiceId } })
  await tx.supplierInvoiceCaptureBinding.create({ data: {
    captureId: scope.capture.id, captureRevision: scope.capture.revision, organizationId: scope.organizationId, invoiceId: scope.invoiceId, preparationEventId: scope.preparationEventId,
  } })
}

export async function isInvoiceCapturePreparationValidInTx(tx: Prisma.TransactionClient, scope: Binding & { documentReference: string; documentSha256: string }) {
  await tx.$queryRaw`SELECT id FROM supplier_invoice_captures WHERE id = ${scope.capture.id} AND "organizationId" = ${scope.organizationId} FOR SHARE`
  const binding = await tx.supplierInvoiceCaptureBinding.findFirst({
    where: {
      preparationEventId: scope.preparationEventId, organizationId: scope.organizationId, invoiceId: scope.invoiceId,
      captureId: scope.capture.id, captureRevision: scope.capture.revision,
      capture: { organizationId: scope.organizationId, supplierId: scope.supplierId, boundInvoiceId: scope.invoiceId, revision: scope.capture.revision, documentReference: scope.documentReference, documentSha256: scope.documentSha256 },
    },
    select: { capture: { select: { status: true, scanProof: true, documentSha256: true } } },
  })
  return binding !== null && hasCleanInvoiceCaptureEvidence(binding.capture)
}
