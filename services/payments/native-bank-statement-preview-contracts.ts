import type { previewSyntheticNativeBankStatement } from "./native-bank-statement-preview"

export const statementPreviewMaxBytes = 1024 * 1024

export const statementPreviewSample = [
  "profile,account,currency,periodStart,periodEnd,openingBalance,closingBalance,bookedDate,transactionId,entry,signedAmount,returnOf",
  "STOQUIFY_SYNTHETIC_BANK_V1,STOQUIFY-SYNTHETIC-ACCOUNT,XAF,2026-11-01,2026-11-30,100.00,135.00,2026-11-02,FIX-1,CREDIT,50.00,",
  "STOQUIFY_SYNTHETIC_BANK_V1,STOQUIFY-SYNTHETIC-ACCOUNT,XAF,2026-11-01,2026-11-30,100.00,135.00,2026-11-03,FIX-2,DEBIT,-20.00,",
  "STOQUIFY_SYNTHETIC_BANK_V1,STOQUIFY-SYNTHETIC-ACCOUNT,XAF,2026-11-01,2026-11-30,100.00,135.00,2026-11-04,FIX-3,FEE,-5.00,",
  "STOQUIFY_SYNTHETIC_BANK_V1,STOQUIFY-SYNTHETIC-ACCOUNT,XAF,2026-11-01,2026-11-30,100.00,135.00,2026-11-05,FIX-4,RETURN,10.00,FIX-2",
].join("\n")

export type StatementPreviewResult =
  | { kind: "ready"; statement: ReturnType<typeof previewSyntheticNativeBankStatement> }
  | { kind: "file_required" | "file_too_large" }
  | { kind: "invalid_statement"; sourceRow: number | null }
