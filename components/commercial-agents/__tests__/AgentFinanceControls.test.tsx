import "@testing-library/jest-dom"
import { fireEvent, render, screen, within } from "@testing-library/react"
import {
  loadAgentFinanceControl, requestAgentFinanceControl, reviewAgentFinanceControl,
} from "@/actions/commercial-agents/commercial-agent-control.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import type { ControlDetails } from "@/services/commercial-agents/commercial-agent-control.contracts"
import { AgentFinanceControls } from "../AgentFinanceControls"

jest.mock("lucide-react", () => ({ X: () => null }))
jest.mock("@/actions/commercial-agents/commercial-agent-control.actions", () => ({
  loadAgentFinanceControl: jest.fn(), requestAgentFinanceControl: jest.fn(), reviewAgentFinanceControl: jest.fn(),
}))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))

const load = jest.mocked(loadAgentFinanceControl)
const request = jest.mocked(requestAgentFinanceControl)
const review = jest.mocked(reviewAgentFinanceControl)
const refresh = jest.fn()
const sale: ControlDetails = {
  version: "v1", scope: "org:user", reference: "HANDOVER-8", currency: "XAF", allowed: ["CORRECT_SALE", "REVERSE_DEPOSIT"], warning: null,
  accounts: [{ id: "tax-1", type: "tax", label: "443 · Tax payable" }],
  sale: { originalGross: "1000", gross: "975", tax: "75", verified: "300",
    allocations: [{ id: "allocation", label: "RCPT-1", amount: "300" }] }, statement: null, history: [],
}
const statement: ControlDetails = {
  ...sale, reference: "AGENT-1 · 2026-10", sale: null, allowed: ["PAY", "REVERSE_PAYMENT"],
  accounts: [{ id: "bank", type: "cash", label: "521 · Bank" }, { id: "expense", type: "expense", label: "619 · Expense" },
    { id: "payable", type: "payable", label: "469 · Liability" }],
  statement: { ratePercent: "10", netSales: "900", commissionAmount: "90", accrued: true, stale: false, paid: "35", outstanding: "55",
    payments: [{ id: "payment", label: "TRANSFER-35", amount: "35" }] },
}
const pending: ControlDetails["history"][number] = {
  id: "decision", reference: "PAY-01", operation: "PAY", status: "PENDING", reason: "Verified transfer", evidenceReference: "PROOF-PAY",
  createdAt: "2026-11-02T00:00:00Z", requestedBy: "Finance officer", reviewedAt: null, reviewedBy: null, reviewNote: null, reviewEvidence: null,
  fields: { cashAccountId: "bank", paymentReference: "BANK-001", amount: "25" }, journals: [], canReview: true,
}
const ok = { success: true, status: 200, error: null, data: { id: "decision" } }
const result = (data: ControlDetails) => ({ ...ok, data } as Awaited<ReturnType<typeof load>>)
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
const reference = { version: "v1", reference: "REQ-1", reason: "Reviewed the evidence", evidenceReference: "SOURCE-1" }
function evidence() {
  fill("Request reference", reference.reference)
  fill("Request reason", reference.reason)
  fill("Request evidence reference", reference.evidenceReference)
}
async function open(details: ControlDetails, locale: "en" | "fr" = "en") {
  const target = details.sale ? { settlementId: "day" } : { statementId: "month" }
  load.mockResolvedValue(result(details))
  render(<AgentFinanceControls locale={locale} scope="org:user" target={target} refresh={refresh} refreshing={false} />)
  expect(load).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(/Corrections and reversals|Commission approval and payments|Approbation et règlement des commissions/))
  await screen.findByText(details.reference + " · XAF")
  expect(load).toHaveBeenCalledWith(target)
}
beforeEach(() => {
  jest.resetAllMocks()
  request.mockResolvedValue(ok as Awaited<ReturnType<typeof request>>)
  review.mockResolvedValue(ok as Awaited<ReturnType<typeof review>>)
})

test("loads on demand and removes financial details after a changed session", async () => {
  await open(sale)
  expect(screen.getByText("975.00 XAF")).toBeVisible()
  load.mockResolvedValueOnce(result({ ...sale, scope: "org:another" }))
  click("Refresh financial record")
  expect(await screen.findByRole("alert")).toHaveTextContent("Financial record unavailable")
  expect(screen.queryByText("975.00 XAF")).toBeNull()
  expect(refresh).toHaveBeenCalled()
})

test("checks gross against verified collections and submits the complete tax evidence with the version", async () => {
  await open(sale)
  fill("Financial action", "CORRECT_SALE")
  fill("Corrected gross (XAF)", "250")
  fill("Corrected output tax (XAF)", "50,00")
  fill("Tax review evidence reference", "TAX-2")
  fill("Output tax liability", "tax-1")
  evidence()
  click("Submit for independent review")
  expect(screen.getByRole("alert")).toHaveTextContent("verified collections")
  expect(request).not.toHaveBeenCalled()
  fill("Corrected gross (XAF)", "860,25")
  click("Submit for independent review")
  expect(await screen.findByText("Request submitted for independent review.")).toBeVisible()
  expect(request).toHaveBeenCalledWith({ ...reference, settlementId: "day", operation: "CORRECT_SALE", gross: "860.25", tax: "50.00",
    taxEvidenceReference: "TAX-2", outputTaxAccountId: "tax-1" })
  expect(load).toHaveBeenCalledTimes(2)
})

test("requests a full receipt reversal only from the verified allocations", async () => {
  await open(sale)
  fill("Financial action", "REVERSE_DEPOSIT")
  expect(screen.getByText(/mistaken receipt or a completed refund/)).toBeVisible()
  expect(screen.getByRole("option", { name: "RCPT-1 · 300.00 XAF" })).toBeInTheDocument()
  fill("Verified deposit", "allocation")
  evidence()
  click("Submit for independent review")
  await screen.findByText("Request submitted for independent review.")
  expect(request).toHaveBeenCalledWith({ ...reference, settlementId: "day", operation: "REVERSE_DEPOSIT", allocationId: "allocation" })
})

test("keeps the cost impact visible before cancelling a sale and sends no replacement amounts", async () => {
  await open({ ...sale, allowed: ["REVERSE_SALE"], sale: { ...sale.sale!, verified: "0", allocations: [] } })
  fill("Financial action", "REVERSE_SALE")
  expect(screen.getByText(/issue cost stays recorded/)).toBeVisible()
  evidence()
  click("Submit for independent review")
  await screen.findByText("Request submitted for independent review.")
  expect(request).toHaveBeenCalledWith({ ...reference, settlementId: "day", operation: "REVERSE_SALE" })
})

test("explains changed earning sources in French and offers only the authorized operation", async () => {
  await open({ ...statement, warning: "REVISE_REQUIRED", allowed: ["REVISE"],
    statement: { ...statement.statement!, stale: true, accrued: false, paid: "0", payments: [] } }, "fr")
  expect(screen.getByText(/Les sources ont changé/)).toBeVisible()
  expect(screen.queryByRole("option", { name: "Enregistrer un règlement de commission" })).toBeNull()
  fill("Opération financière", "REVISE")
  fill("Taux de commission (%)", "7,25")
  fill("Référence de la demande", reference.reference)
  fill("Motif de la demande", reference.reason)
  fill("Justificatif de la demande", reference.evidenceReference)
  click("Soumettre au contrôle indépendant")
  await screen.findByText("Demande transmise pour contrôle indépendant.")
  expect(request).toHaveBeenCalledWith({ ...reference, statementId: "month", operation: "REVISE", ratePercent: "7.25" })
})

test("keeps accrual separate from payment and uses only the selected accounts", async () => {
  await open({ ...statement, allowed: ["ACCRUE"], statement: { ...statement.statement!, accrued: false, paid: "0", payments: [] } })
  fill("Financial action", "ACCRUE")
  expect(screen.queryByRole("option", { name: "521 · Bank" })).toBeNull()
  fill("Expense account", "expense")
  fill("Commission payable account", "payable")
  evidence()
  click("Submit for independent review")
  await screen.findByText("Request submitted for independent review.")
  expect(request).toHaveBeenCalledWith({ ...reference, statementId: "month", operation: "ACCRUE", expenseAccountId: "expense", payableAccountId: "payable" })
})

test("prevents overpayment and retains the exact payment proof on an interrupted save", async () => {
  request.mockRejectedValueOnce(new Error("Lost response"))
  await open(statement)
  fill("Financial action", "PAY")
  expect(screen.getByText(/without sending funds/)).toBeVisible()
  fill("Payment amount (XAF)", "56")
  fill("Cash or bank account", "bank")
  fill("Payment reference", "BANK-014")
  evidence()
  click("Submit for independent review")
  expect(screen.getByRole("alert")).toHaveTextContent("outstanding commission")
  expect(request).not.toHaveBeenCalled()
  fill("Payment amount (XAF)", "15,50")
  click("Submit for independent review")
  const retry = await screen.findByRole("button", { name: "Retry same submission" })
  expect(screen.getByLabelText("Payment reference")).toBeDisabled()
  expect(screen.getByRole("button", { name: "Refresh financial record" })).toBeDisabled()
  fireEvent.click(retry)
  await screen.findByText("Request submitted for independent review.")
  expect(request.mock.calls[0][0]).toEqual({ ...reference, statementId: "month", operation: "PAY", amount: "15.50", cashAccountId: "bank", paymentReference: "BANK-014" })
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  expect(load).toHaveBeenCalledTimes(2)
})

test("keeps earlier decisions and journals visible while a separate payment is under review", async () => {
  await open({ ...statement, history: [{ ...pending, canReview: false },
    { ...pending, id: "earlier", reference: "PAY-OLD", status: "APPROVED", reviewedBy: "Reviewer", journals: ["JE-42"] }] })
  expect(screen.getByText(/independent authorized reviewer/)).toBeVisible()
  expect(screen.queryByLabelText("Review decision")).toBeNull()
  expect(screen.queryByLabelText("Financial action")).toBeNull()
  fireEvent.click(screen.getByText("Decision history"))
  expect(screen.getByText("JE-42")).toBeVisible()
})

test("requires confirmation and explicit resubmission after independent reviewer verification", async () => {
  review.mockResolvedValueOnce({ success: false, code: "FRESH_AUTH_REQUIRED", status: 403, error: "Verify identity" } as Awaited<ReturnType<typeof review>>)
  jest.mocked(stepUpWithPasswordAction).mockResolvedValueOnce({ success: true, data: {
    verifiedAt: "2026-12-17T12:05:00Z", method: "password", assuranceLevel: 1,
  }, error: null, code: null, retryAfterSeconds: null })
  await open({ ...statement, history: [pending] })
  expect(screen.getByText("BANK-001")).toBeVisible()
  expect(screen.getByText("25.00 XAF")).toBeVisible()
  fill("Review decision", "APPROVED")
  fill("Review reason", "Reviewed payment evidence")
  fill("Review evidence reference", "VER-01")
  click("Record review decision")
  expect(review).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText(/I confirm/))
  click("Record review decision")
  const dialog = within(await screen.findByRole("dialog"))
  fireEvent.change(dialog.getByLabelText("Current password"), { target: { value: "Synthetic verification" } })
  fireEvent.click(dialog.getByRole("button", { name: "Verify identity" }))
  expect(await screen.findByText(/Identity verified/)).toBeVisible()
  expect(review).toHaveBeenCalledTimes(1)
  click("Record review decision")
  await screen.findByText("Review decision recorded.")
  expect(review).toHaveBeenLastCalledWith({ controlId: "decision", decision: "APPROVED", evidenceReference: "VER-01", reason: "Reviewed payment evidence" })
})

test("selects an actual payment for reversal without requesting a free-form amount", async () => {
  await open(statement)
  fill("Financial action", "REVERSE_PAYMENT")
  fill("Recorded payment", "payment")
  expect(screen.queryByLabelText("Payment amount (XAF)")).toBeNull()
  evidence()
  click("Submit for independent review")
  await screen.findByText("Request submitted for independent review.")
  expect(request).toHaveBeenCalledWith({ ...reference, statementId: "month", operation: "REVERSE_PAYMENT", paymentId: "payment" })
})
