import { createHash } from "node:crypto"
import { previewSyntheticNativeBankStatement } from "../native-bank-statement-preview"

jest.mock("server-only", () => ({}))

const header = "profile,account,currency,periodStart,periodEnd,openingBalance,closingBalance,bookedDate,transactionId,entry,signedAmount,returnOf"
const common = "STOQUIFY_SYNTHETIC_BANK_V1,STOQUIFY-SYNTHETIC-ACCOUNT,XAF,2026-11-01,2026-11-28,100.00,135.00"
const rows = [
  "2026-11-02,FIX-1,CREDIT,50.00,",
  "2026-11-03,FIX-2,DEBIT,-20.00,",
  "2026-11-04,FIX-3,FEE,-5.00,",
  "2026-11-05,FIX-4,RETURN,10.00,FIX-2",
]
const csv = [header, ...rows.map(row => common + "," + row)].join("\n") + "\n"
const preview = (value: string = csv) => previewSyntheticNativeBankStatement(Buffer.from(value, "utf8"))
const sha = (value: string) => createHash("sha256").update(value).digest("hex")

it("ties source and normalized digests, exact amounts and physical row coverage to the synthetic statement", () => {
  const result = preview()
  expect(result.coverage).toEqual({ kind: "SYNTHETIC_DECLARED", start: "2026-11-01", end: "2026-11-28" })
  expect(result.sourceSha256).toBe(sha(csv))
  expect(result.totals).toEqual({
    count: 4, opening: "100.00", closing: "135.00", credit: "60.00", debit: "20.00", fee: "5.00", net: "35.00",
  })
  expect(result.rows).toEqual([
    { sourceRow: 2, sourceRowSha256: sha(common + "," + rows[0]), transactionId: "FIX-1", date: "2026-11-02", direction: "CREDIT", amount: "50.00", signedAmount: "50.00", returnOf: null },
    expect.objectContaining({ sourceRow: 3, transactionId: "FIX-2", direction: "DEBIT", amount: "20.00", signedAmount: "-20.00" }),
    expect.objectContaining({ sourceRow: 4, transactionId: "FIX-3", direction: "FEE", amount: "5.00", signedAmount: "-5.00" }),
    expect.objectContaining({ sourceRow: 5, transactionId: "FIX-4", direction: "CREDIT", amount: "10.00", returnOf: "FIX-2" }),
  ])
  expect(result).not.toHaveProperty("rawContent")
})

it("retains byte identity when equivalent transport line endings normalize identically", () => {
  const withBom = "\uFEFF" + csv.replaceAll("\n", "\r\n")
  expect(preview(withBom)).toMatchObject({ normalizedSha256: preview().normalizedSha256, sourceSha256: sha(withBom) })
  expect(preview(withBom).sourceSha256).not.toBe(preview().sourceSha256)
})

it.each([
  ["a changed header", csv.replace("bookedDate", "date")],
  ["a different account", csv.replaceAll("STOQUIFY-SYNTHETIC-ACCOUNT", "UNQUALIFIED")],
  ["mixed currency", csv.replace(",XAF,", ",EUR,")],
  ["a duplicate transaction", csv.replace("FIX-3", "FIX-2")],
  ["an ambiguous line break", csv.replace("\n", "\n\n")],
  ["an impossible transaction date", csv.replace("2026-11-04", "2026-11-31")],
  ["a transaction outside coverage", csv.replace("2026-11-04", "2026-12-01")],
  ["a debit with the wrong sign", csv.replace("DEBIT,-20.00", "DEBIT,20.00")],
  ["a return against unknown source evidence", csv.replace("RETURN,10.00,FIX-2", "RETURN,10.00,FIX-99")],
  ["a return above the original debit", csv.replace("RETURN,10.00,FIX-2", "RETURN,25.00,FIX-2")],
  ["totals that do not tie out", csv.replaceAll("135.00", "135.01")],
])("rejects %s before returning a preview", (_case, value) => {
  expect(() => preview(value)).toThrow()
})

it("rejects invalid original encoding and inherits existing byte and row limits", () => {
  expect(() => previewSyntheticNativeBankStatement(new Uint8Array([0xff, 0xfe]))).toThrow("valid UTF-8")
  expect(() => previewSyntheticNativeBankStatement(new Uint8Array(5 * 1024 * 1024 + 1))).toThrow("5 MiB")
  const tooMany = [header, ...Array.from({ length: 1001 }, (_, index) => common + ",2026-11-02,FIX-" + index + ",CREDIT,50.00,")].join("\n")
  expect(() => preview(tooMany)).toThrow("1000 lines")
})
