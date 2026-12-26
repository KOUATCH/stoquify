/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { previewNativeBankStatementAction } from "@/actions/payments/native-bank-statement-preview.actions"
import { NativeBankStatementPreview } from "../NativeBankStatementPreview"

jest.mock("@/actions/payments/native-bank-statement-preview.actions", () => ({ previewNativeBankStatementAction: jest.fn() }))

const preview = jest.mocked(previewNativeBankStatementAction)

beforeEach(() => { preview.mockReset() })

it("renders the French synthetic preview and clears the previous result when a file is selected", async () => {
  preview.mockResolvedValueOnce({ success: true, status: 200, error: null, data: { kind: "ready", statement: {
    profile: "STOQUIFY_SYNTHETIC_BANK_V1", account: "STOQUIFY-SYNTHETIC-ACCOUNT", version: "1", currency: "XAF", sourceSha256: "source", normalizedSha256: "normalized",
    coverage: { kind: "SYNTHETIC_DECLARED", start: "2026-11-01", end: "2026-11-30" },
    totals: { count: 1, opening: "10.00", closing: "20.00", net: "10.00", credit: "10.00", debit: "0.00", fee: "0.00" },
    rows: [{ sourceRow: 2, sourceRowSha256: "row", transactionId: "FIX-1", date: "2026-11-02", direction: "CREDIT", amount: "10.00", signedAmount: "10.00", returnOf: null }],
  } } })
  preview.mockResolvedValueOnce({ success: true, status: 200, error: null, data: { kind: "invalid_statement", sourceRow: 2 } })
  render(<NativeBankStatementPreview locale="fr" />)
  expect(screen.getByRole("link", { name: "Télécharger l’exemple CSV" })).toHaveAttribute("download", "stoquify-synthetic-bank-statement.csv")
  fireEvent.click(screen.getByRole("button", { name: "Afficher un exemple" }))
  expect(await screen.findByRole("heading", { name: "Contrôles du relevé réussis" })).toBeVisible()
  expect(screen.getByText("20,00 XAF")).toBeVisible()
  expect(screen.getByText("FIX-1")).toBeVisible()
  expect((preview.mock.calls[0][0] as FormData).get("sample")).toBe("true")

  const file = new File(["synthetic"], "statement.csv", { type: "text/csv" })
  fireEvent.change(screen.getByLabelText("Relevé CSV fictif"), { target: { files: [file] } })
  expect(screen.queryByRole("heading", { name: "Contrôles du relevé réussis" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Vérifier le relevé" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("La ligne 2 du CSV a échoué")
  expect((preview.mock.calls[1][0] as FormData).get("statement")).toEqual(file)
})
