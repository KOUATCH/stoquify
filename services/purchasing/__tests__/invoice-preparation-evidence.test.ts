import { Prisma } from "@prisma/client"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import {
  isInvoiceCaptureDocumentReference,
  isInvoiceCapturePreparationValidInTx,
  resolveInvoiceCaptureForPreparationInTx,
} from "../invoice-capture-binding"
import {
  assertCapturedInvoiceTotals,
  invoicePreparationDocumentEvidence,
  readInvoicePreparationEvidence,
  verifyInvoicePreparationDocumentInTx,
} from "../invoice-preparation-evidence"
import { invoiceCorrectionCommandSchema } from "../invoice-correction-contracts"
import { invoicePreparationSourceHash } from "../invoice-source-evidence"

jest.mock("server-only", () => ({}))
jest.mock("@/services/events/business-event.service", () => ({
  hashBusinessPayload: (value: unknown) => require("node:crypto").createHash("sha256").update(JSON.stringify(value)).digest("hex"),
}))
jest.mock("../invoice-capture-binding", () => ({
  isInvoiceCaptureDocumentReference: jest.fn(),
  isInvoiceCapturePreparationValidInTx: jest.fn(),
  resolveInvoiceCaptureForPreparationInTx: jest.fn(),
}))

const capture = { id: "capture-1", revision: 2 }
const captureReference = "https://stoquify.example/api/purchasing/invoice-captures/capture-1/document"
const manualReference = "https://records.example/invoice"
const documentSha256 = "a".repeat(64)
const retained = { documentReference: captureReference, documentSha256, subtotal: "20.00", tax: "5.00", total: "25.00" }
const scope = { organizationId: "org", actorId: "maker", sessionId: "session", sessionToken: "session-token" }
const manualDraft = {
  supplierId: "supplier",
  invoiceNumber: "INV-20",
  invoiceDate: "2026-11-27",
  currency: "XAF",
  documentReference: manualReference,
  documentSha256,
  lines: [{ goodsReceiptLineId: "line", description: "Stock", quantity: "2", unitCost: "10.00", taxRate: "25" }],
}
const captureDraft = { ...manualDraft, documentReference: captureReference, capture }

const recordedAt = new Date("2026-11-27T10:00:00Z")
const invoice = {
  id: "invoice", organizationId: scope.organizationId, supplierId: manualDraft.supplierId,
  createdById: scope.actorId, invoiceNumber: manualDraft.invoiceNumber, total: new Prisma.Decimal(25),
  currency: manualDraft.currency, documentHash: `sha256:${documentSha256}`, idempotencyKey: "invoice-preparation:request-1",
  lines: [], threeWayMatches: [],
} as unknown as Parameters<typeof readInvoicePreparationEvidence>[1]
const eventLookup = jest.fn()
const tx = { businessEvent: { findFirst: eventLookup } } as unknown as Prisma.TransactionClient

function recordedPreparation(documentReference: string, evidence: object) {
  const payload = {
    result: {
      organizationId: scope.organizationId, actorId: scope.actorId, invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber, recordedAt: recordedAt.toISOString(), requestReference: "request-1",
      reviewedRevision: "b".repeat(64), preparationStatus: "MATCHED", total: "25.00",
      currency: invoice.currency, documentReference, documentSha256,
    },
    sourceHash: invoicePreparationSourceHash(invoice),
    ...evidence,
  }
  return {
    id: "preparation-event", sourceId: invoice.id, actorId: scope.actorId, eventSource: "INTERNAL",
    schemaVersion: 1, status: "APPLIED", occurredAt: recordedAt, processedAt: recordedAt,
    idempotencyKey: invoice.idempotencyKey, payloadHash: hashBusinessPayload(payload), payload,
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(isInvoiceCaptureDocumentReference).mockImplementation(reference => reference === captureReference)
  jest.mocked(resolveInvoiceCaptureForPreparationInTx).mockResolvedValue(retained)
})

it("preserves separate manual evidence and rejects manual use of a reserved capture reference", async () => {
  await expect(verifyInvoicePreparationDocumentInTx(tx, manualDraft, scope)).resolves.toBeNull()
  await expect(verifyInvoicePreparationDocumentInTx(tx, { ...manualDraft, documentReference: captureReference }, scope))
    .rejects.toMatchObject({ code: "INVOICE_EVIDENCE_REQUIRED" })
  expect(resolveInvoiceCaptureForPreparationInTx).not.toHaveBeenCalled()
  expect(invoicePreparationDocumentEvidence(undefined)).toEqual({ documentEvidence: "maker_supplied_reference_and_file_hash" })
})

it("verifies the claimed reference and hash against a tenant, supplier, actor and revision", async () => {
  await expect(verifyInvoicePreparationDocumentInTx(tx, captureDraft, scope, invoice.id)).resolves.toEqual(retained)
  expect(resolveInvoiceCaptureForPreparationInTx).toHaveBeenCalledWith(tx, {
    organizationId: scope.organizationId, actorId: scope.actorId, supplierId: manualDraft.supplierId, capture, invoiceId: invoice.id,
  })
  await expect(verifyInvoicePreparationDocumentInTx(tx, { ...captureDraft, documentReference: manualReference }, scope))
    .rejects.toMatchObject({ code: "INVOICE_EVIDENCE_REQUIRED" })
  await expect(verifyInvoicePreparationDocumentInTx(tx, { ...captureDraft, documentSha256: "b".repeat(64) }, scope))
    .rejects.toMatchObject({ code: "INVOICE_EVIDENCE_REQUIRED" })
})

it("requires complete captured amounts that match the checked AP arithmetic", () => {
  const totals = { subtotal: new Prisma.Decimal(20), tax: new Prisma.Decimal(5), total: new Prisma.Decimal(25) }
  expect(() => assertCapturedInvoiceTotals(retained, totals)).not.toThrow()
  expect(() => assertCapturedInvoiceTotals(null, totals)).not.toThrow()
  expect(() => assertCapturedInvoiceTotals({ ...retained, tax: undefined }, totals)).toThrow("must match")
  expect(() => assertCapturedInvoiceTotals({ ...retained, total: "25.01" }, totals)).toThrow("must match")
})

it("keeps an original manual decision valid and refuses a reserved reference without a capture binding", async () => {
  eventLookup.mockResolvedValue(recordedPreparation(manualReference, invoicePreparationDocumentEvidence(undefined)))
  await expect(readInvoicePreparationEvidence(tx, invoice, scope.organizationId)).resolves.toMatchObject({ valid: true })
  eventLookup.mockResolvedValue(recordedPreparation(captureReference, invoicePreparationDocumentEvidence(undefined)))
  await expect(readInvoicePreparationEvidence(tx, invoice, scope.organizationId)).resolves.toMatchObject({ valid: false })
  expect(isInvoiceCapturePreparationValidInTx).not.toHaveBeenCalled()
})

it("validates the captured preparation's event-specific binding and detects a revoked one", async () => {
  eventLookup.mockResolvedValue(recordedPreparation(captureReference, invoicePreparationDocumentEvidence(capture)))
  jest.mocked(isInvoiceCapturePreparationValidInTx).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await expect(readInvoicePreparationEvidence(tx, invoice, scope.organizationId)).resolves.toMatchObject({ valid: true, capture })
  expect(isInvoiceCapturePreparationValidInTx).toHaveBeenCalledWith(tx, {
    organizationId: scope.organizationId, supplierId: manualDraft.supplierId, invoiceId: invoice.id,
    preparationEventId: "preparation-event", capture, documentReference: captureReference, documentSha256,
  })
  await expect(readInvoicePreparationEvidence(tx, invoice, scope.organizationId)).resolves.toMatchObject({ valid: false })
})

it("keeps capture evidence on a correction that retains the same document", async () => {
  const original = recordedPreparation(captureReference, invoicePreparationDocumentEvidence(capture))
  const corrected = { ...invoice, metadata: { currentPreparationEventId: "correction-event" } }
  const command = {
    draft: { invoiceId: invoice.id, reason: "Correct the receipt association", preparation: { ...manualDraft, documentReference: captureReference } },
    expectedRevision: "b".repeat(64), idempotencyKey: "request-1",
  }
  const payload = {
    ...original.payload,
    operation: "correction",
    reason: command.draft.reason,
    beforeSourceHash: "c".repeat(64),
    command,
    commandHash: hashBusinessPayload(command),
  }
  const event = { ...original, id: "correction-event", idempotencyKey: "invoice-correction:request-1" }
  eventLookup.mockResolvedValue({ ...event, payload, payloadHash: hashBusinessPayload(payload) })
  jest.mocked(isInvoiceCapturePreparationValidInTx).mockResolvedValue(true)
  await expect(readInvoicePreparationEvidence(tx, corrected, scope.organizationId)).resolves.toMatchObject({ valid: true, capture })

  const mismatchedCommand = invoiceCorrectionCommandSchema.parse({
    ...command,
    draft: { ...command.draft, preparation: { ...command.draft.preparation, capture: { ...capture, revision: 3 } } },
  })
  const inconsistent = { ...payload, command: mismatchedCommand, commandHash: hashBusinessPayload(mismatchedCommand) }
  eventLookup.mockResolvedValue({ ...event, payload: inconsistent, payloadHash: hashBusinessPayload(inconsistent) })
  await expect(readInvoicePreparationEvidence(tx, corrected, scope.organizationId)).resolves.toMatchObject({ valid: false })
  expect(isInvoiceCapturePreparationValidInTx).toHaveBeenCalledTimes(1)
})
