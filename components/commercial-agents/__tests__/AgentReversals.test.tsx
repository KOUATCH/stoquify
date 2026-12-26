import "@testing-library/jest-dom"
import { useState } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import {
  listCommercialAgentReversals, requestCommercialAgentReversal, reviewCommercialAgentReversal,
} from "@/actions/commercial-agents/commercial-agent-reversal.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import type { ReversalPage, ReversalRow } from "@/services/commercial-agents/commercial-agent-reversal.contracts"
import { AgentReversals } from "../AgentReversals"

jest.mock("lucide-react", () => ({ X: () => null }))
jest.mock("@/components/dashboard/primitives/command-center-primitives", () => ({ dashboardPanelClass: "dashboard-glass-panel" }))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))
jest.mock("@/actions/commercial-agents/commercial-agent-reversal.actions", () => ({
  listCommercialAgentReversals: jest.fn(), requestCommercialAgentReversal: jest.fn(), reviewCommercialAgentReversal: jest.fn(),
}))

const workspace: CommercialAgentWorkspace = {
  historyScope: "scope", businessDate: "2026-12-17", userId: "controller", currency: "XAF", settlementsVisible: true,
  capabilities: { createAgent: false, dispatch: false, intake: false, review: true },
  agents: [], locations: [], sessions: [], items: [], dispatches: [], settlements: [],
}
const row: ReversalRow = {
  sourceId: "disposal-id", operation: "DISPOSE", version: "source-version", reference: "SOURCE-1",
  settlementReference: "SET-1", agentName: "Jo", locationName: "Store", businessDate: "2026-12-16", currency: "XAF",
  dispatchReference: "DISP-1", sku: "BR", itemName: "Bread", batchNumber: "LOT-3", serialNumber: "SN-1", expiryDate: "2026-12-25",
  quantity: "1", unit: "pc", amount: "900", stockEventId: "EVENT-A", journalNumber: "JOURNAL-A", chargeReference: null,
  sourceEvidence: "INSPECTION-1", canRequest: true, blocked: null, history: [],
}
const pending: ReversalRow["history"][number] = {
  id: "pending-id", reference: "UNDO-1", status: "PENDING", requestedBy: "Other user", createdAt: "2026-12-16T09:00:00Z",
  reason: "Both goods counted", evidenceReference: "COUNT-1", canReview: true, reviewedBy: null, reviewedAt: null,
  reviewNote: null, reviewEvidence: null, stockEventId: null, journalNumber: null,
}
const list = jest.mocked(listCommercialAgentReversals)
const request = jest.mocked(requestCommercialAgentReversal)
const review = jest.mocked(reviewCommercialAgentReversal)
const refresh = jest.fn()
const ok = { success: true, status: 200, error: null, data: { id: "pending-id" } } as const
function results(rows: ReversalRow[], extra: Partial<ReversalPage> = {}) {
  const data: ReversalPage = { rows, historyScope: "scope", count: rows.length, hasMore: false, ...extra }
  return { success: true, status: 200, error: null, data } as const
}
function Panel({ visible = true, locale = "en" }: { visible?: boolean; locale?: "en" | "fr" }) {
  const [busy, setBusy] = useState(false)
  return <AgentReversals workspace={visible ? workspace : { ...workspace, settlementsVisible: false }}
    locale={locale} refresh={refresh} refreshing={busy} setBusy={setBusy} />
}
async function open(overrides: Partial<ReversalRow> = {}, locale: "en" | "fr" = "en") {
  list.mockResolvedValue(results([{ ...row, ...overrides }]))
  render(<Panel locale={locale} />)
  fireEvent.click(screen.getByText(/Stock and debt reversals|Contrepassations de stock et de dettes/))
  fireEvent.click(await screen.findByText(/^SOURCE-1 ·/))
}
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
const confirm = () => fireEvent.click(screen.getByLabelText(/I confirm/))
const proof = { reason: "Checked source and evidence", evidenceReference: "PROOF-1" }
function evidence(prefix: "Review" | "Reversal") {
  fill(prefix + " evidence reference", " " + proof.evidenceReference + " ")
  fill(prefix + " reason", " " + proof.reason + " ")
}

beforeEach(() => {
  jest.resetAllMocks()
  request.mockResolvedValue(ok as Awaited<ReturnType<typeof request>>)
  review.mockResolvedValue(ok as Awaited<ReturnType<typeof review>>)
})

test("loads only visible history on demand, retries a failed read, preserves filters and rejects a changed user scope", async () => {
  const { rerender } = render(<Panel visible={false} />)
  expect(screen.queryByText("Stock and debt reversals")).toBeNull()
  rerender(<Panel />)
  expect(list).not.toHaveBeenCalled()
  list.mockRejectedValueOnce(new Error("Timeout"))
    .mockResolvedValueOnce(results([row], { hasMore: true }))
    .mockResolvedValueOnce(results([{ ...row, reference: "PRIVATE" }], { historyScope: "another user" }))
  fireEvent.click(screen.getByText("Stock and debt reversals"))
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load")
  expect(list).toHaveBeenCalledWith({ page: 0, scope: "ACTIVE" })
  fill("Find agent or reference", " Jo ")
  fill("Reversal filter", "PENDING")
  click("Show reversals")
  fireEvent.click(await screen.findByRole("button", { name: "Next reversals" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again")
  expect(list).toHaveBeenLastCalledWith({ page: 1, search: "Jo", scope: "PENDING" })
  expect(screen.queryByText(/PRIVATE|SOURCE-1/)).toBeNull()
})

test("displays the exact disposal and replays only the confirmed request after an uncertain response", async () => {
  request.mockRejectedValueOnce(new Error("Interrupted"))
  await open()
  for (const value of ["DISP-1", "SET-1", "1 pc", "900.00 XAF", "LOT-3", "SN-1", "2026-12-25", "JOURNAL-A", "EVENT-A"]) {
    expect(screen.getByText(value)).toBeVisible()
  }
  expect(screen.getByText(/Never restore goods that were destroyed/)).toBeVisible()
  fill("Reversal reference", " UNDO-1 ")
  evidence("Reversal")
  click("Submit reversal request")
  expect(request).not.toHaveBeenCalled()
  confirm()
  click("Submit reversal request")
  const retry = await screen.findByRole("button", { name: "Retry same submission" })
  expect(screen.getByRole("button", { name: "Show reversals" })).toBeDisabled()
  expect(screen.getByLabelText("Reversal reference")).toBeDisabled()
  fireEvent.click(retry)
  expect(await screen.findByText("Reversal request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  expect(request).toHaveBeenCalledWith({ ...proof, sourceId: row.sourceId, operation: "DISPOSE", version: row.version,
    reference: "UNDO-1", confirmed: true })
  expect(refresh).toHaveBeenCalledTimes(1)
})

test("an independent repayment approval requires explicit confirmation and manual resubmission after fresh auth", async () => {
  review.mockResolvedValueOnce({ success: false, code: "FRESH_AUTH_REQUIRED", status: 403, error: "Verify identity" } as Awaited<ReturnType<typeof review>>)
  jest.mocked(stepUpWithPasswordAction).mockResolvedValueOnce({ success: true, data: {
    verifiedAt: "2026-12-17T12:05:00Z", method: "password", assuranceLevel: 1,
  }, error: null, code: null, retryAfterSeconds: null })
  await open({ operation: "REPAY", stockEventId: null, quantity: null, chargeReference: "DEBT-01", blocked: "PENDING", history: [pending] })
  expect(screen.getByText(/proof of a returned payment or a recording error/)).toBeVisible()
  expect(screen.getByText("DEBT-01")).toBeVisible()
  expect(screen.queryByText("Original stock event")).toBeNull()
  expect(screen.queryByLabelText("Reversal reference")).toBeNull()
  fill("Reversal decision", "APPROVED")
  evidence("Review")
  click("Record reversal decision")
  expect(review).not.toHaveBeenCalled()
  confirm()
  click("Record reversal decision")
  const dialog = within(await screen.findByRole("dialog"))
  fireEvent.change(dialog.getByLabelText("Current password"), { target: { value: "Synthetic verification" } })
  fireEvent.click(dialog.getByRole("button", { name: "Verify identity" }))
  expect(await screen.findByText(/Identity verified/)).toBeVisible()
  expect(review).toHaveBeenCalledTimes(1)
  click("Record reversal decision")
  expect(await screen.findByText("Reversal decision recorded.")).toBeVisible()
  expect(review).toHaveBeenLastCalledWith({ ...proof, reversalId: pending.id, decision: "APPROVED", confirmed: true })
})

test("a debt with repayments can be rejected without confirmation but cannot be approved", async () => {
  await open({ operation: "CHARGE", blocked: "REPAYMENTS", history: [pending] })
  expect(screen.getByText("Reverse all repayments against this debt first.")).toBeVisible()
  expect(screen.getByRole("option", { name: "Approve" })).toBeDisabled()
  fill("Reversal decision", "REJECTED")
  evidence("Review")
  expect(screen.queryByRole("checkbox")).toBeNull()
  click("Record reversal decision")
  expect(await screen.findByText("Reversal decision recorded.")).toBeVisible()
  expect(review).toHaveBeenCalledWith({ ...proof, reversalId: pending.id, decision: "REJECTED" })
})

test("keeps redacted amounts and journals hidden and prevents self-review or duplicate requests", async () => {
  await open({ amount: null, journalNumber: null, blocked: "PENDING", history: [{ ...pending, canReview: false }] })
  expect(screen.getByText(/different authorized user/)).toBeVisible()
  expect(screen.queryByText("Original journal entry")).toBeNull()
  expect(screen.queryByText("Amount")).toBeNull()
  expect(screen.queryByLabelText("Reversal decision")).toBeNull()
  expect(screen.queryByLabelText("Reversal reference")).toBeNull()
})

test("retains original and reversing events and journals in French without exposing new controls", async () => {
  await open({ blocked: "REVERSED", history: [{ ...pending, status: "APPROVED", reviewedAt: "2026-12-17T12:30:00Z",
    reviewedBy: "Controller", reviewEvidence: "AUDIT-1", reviewNote: "Quantité vérifiée", stockEventId: "EVENT-B", journalNumber: "JOURNAL-B" }] }, "fr")
  for (const value of ["EVENT-A", "EVENT-B", "JOURNAL-A", "JOURNAL-B", "AUDIT-1", "Controller", "Quantité vérifiée"]) {
    expect(screen.getByText(value)).toBeVisible()
  }
  expect(screen.getByText("UNDO-1 · Approuvé")).toBeVisible()
  expect(screen.queryByLabelText("Décision de contrepassation")).toBeNull()
  expect(screen.queryByLabelText("Référence de contrepassation")).toBeNull()
})

test.each([
  ["RELEASE", /back into quarantine/], ["RECOVER", /removes the recovered goods from saleable stock/],
  ["HOLD", /removes the recovered goods from quarantine/], ["WRITE_OFF", /reverses the loss/],
] as const)("shows the %s effects before a new request after rejection", async (operation, warning) => {
  await open({ operation, history: [{ ...pending, status: "REJECTED" }] })
  expect(screen.getByText("UNDO-1 · Rejected")).toBeVisible()
  expect(screen.getByText(warning)).toBeVisible()
  expect(screen.getByLabelText("Reversal reference")).toBeEnabled()
})

test.each(["DISPUTED", "DEPENDENCY"] as const)("prevents any new request while the source is blocked by %s", async blocked => {
  await open({ blocked })
  expect(screen.getByText(/Resolve/)).toBeVisible()
  expect(screen.queryByLabelText("Reversal reference")).toBeNull()
})
