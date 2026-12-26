"use server"

import { protect } from "@/services/_shared/protect"
import { previewSyntheticNativeBankStatement } from "@/services/payments/native-bank-statement-preview"
import { statementPreviewMaxBytes, statementPreviewSample, type StatementPreviewResult } from "@/services/payments/native-bank-statement-preview-contracts"
import { PaymentIngestionError } from "@/services/payments/payment-ingestion.types"

const preview = protect<unknown, StatementPreviewResult>({
  permission: "payments.reconciliation.read",
  auditResource: "NativeBankStatementPreview",
  auditAllowed: false,
  module: {
    moduleSlug: "payment_reconciliation", surface: "finance.reconciliation.statement-preview", surfaceType: "action",
    accessIntent: "read", mode: "enforce", audit: false,
  },
}, async (input) => {
  if (!(input instanceof FormData)) return { kind: "file_required" }
  const files = input.getAll("statement")
  let bytes: Uint8Array
  if (input.get("sample") === "true" && files.length === 0) {
    bytes = new TextEncoder().encode(statementPreviewSample)
  } else {
    const [file] = files
    if (files.length !== 1 || !file || typeof file === "string" || file.size === 0) return { kind: "file_required" }
    if (file.size > statementPreviewMaxBytes) return { kind: "file_too_large" }
    bytes = new Uint8Array(await file.arrayBuffer())
  }

  try {
    return { kind: "ready", statement: previewSyntheticNativeBankStatement(bytes) }
  } catch (error) {
    if (!(error instanceof PaymentIngestionError)) throw error
    const row = error.safeDetails.sourceRow
    return { kind: "invalid_statement", sourceRow: typeof row === "number" && Number.isInteger(row) ? row : null }
  }
})

export async function previewNativeBankStatementAction(input: unknown) {
  return preview(input)
}
