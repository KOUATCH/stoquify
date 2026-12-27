import "@testing-library/jest-dom"
import { useState } from "react"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { listCommercialAgentChanges, requestCommercialAgentChange, reviewCommercialAgentChange } from "@/actions/commercial-agents/commercial-agent-changes.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import type { AgentChange, AgentChangePage, AgentChangeRow } from "@/services/commercial-agents/commercial-agent-changes.contracts"

import { AgentChanges } from "../AgentChanges"

jest.mock("lucide-react", () => ({ X: () => null }))
jest.mock("@/components/dashboard/primitives/command-center-primitives", () => ({ dashboardPanelClass: "dashboard-glass-panel" }))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))
jest.mock("@/actions/commercial-agents/commercial-agent-changes.actions", () => ({
  listCommercialAgentChanges: jest.fn(), requestCommercialAgentChange: jest.fn(), reviewCommercialAgentChange: jest.fn(),
}))

const workspace: CommercialAgentWorkspace = {
  historyScope: "scope", businessDate: "2026-12-16", userId: "reviewer", currency: "XAF", settlementsVisible: true,
  capabilities: { createAgent: false, dispatch: false, intake: false, review: true },
  agents: [{ id: "agent-1", name: "Sam", code: "A-1", isActive: true }],
  locations: [{ id: "site-1", code: "STORE", name: "Store", canDispatch: false }],
  sessions: [], items: [], dispatches: [], settlements: [],
}

const row: AgentChangeRow = {
  id: "day", reference: "DAY-1", businessDate: "2026-12-15", agentId: "agent-1", locationId: "site-1",
  referenceTotal: "1000", salesTotal: "1000", declaredCash: "900", countedCash: "800", currency: "XAF",
  cashReceiptReference: "CASH-1", status: "APPROVED", exceptionNote: "Short.", reviewNote: "Under review.",
  submittedById: "cashier", lines: [{
    id: "line", dispatchLineId: "source-1", dispatchReference: "SLIP-1", itemName: "Bread", sku: "BR", unitLabel: "pc",
    batchNumber: "LOT-3", expiryDate: "2026-12-20", unitPrice: "500", soldQuantity: "2", saleableQuantity: "1",
    damagedQuantity: "2", missingQuantity: "0", lineAmount: "1000",
  }],
  version: "revision-1", canRequest: true, canCorrect: true, hasFinancialLock: false, changes: [],
  holds: [{ dispatchLineId: "source-1", condition: "DAMAGED", remaining: "2", canRelease: true }],
}

const pending: AgentChange = {
  id: "change-1", operation: "DISPOSE", reference: "REQ-1", status: "PENDING", dispatchLineId: "source-1",
  condition: "DAMAGED", quantity: "2", previousAmount: null, lineAmount: null, previousDeclared: null, declaredCash: null,
  reason: "Failed reinspection", evidenceReference: "QA-1", requestedById: "cashier", createdAt: "2026-12-16T12:00:00Z",
  canReview: true, reviewedById: null, reviewedAt: null, reviewNote: null, reviewEvidence: null, stockEventId: null, journalEntryId: null,
}

const list = jest.mocked(listCommercialAgentChanges)
const request = jest.mocked(requestCommercialAgentChange)
const review = jest.mocked(reviewCommercialAgentChange)
const refresh = jest.fn()
const ok = { success: true, status: 200, error: null, data: { id: "change-1" } } as const
function results(rows: AgentChangeRow[], overrides: Partial<AgentChangePage> = {}) {
  return { success: true, status: 200, error: null, data: {
    historyScope: "scope", hasMore: false, count: rows.length, rows, ...overrides,
  } } as const
}

function Panel({ locale = "en", visible = true }: { locale?: "en" | "fr"; visible?: boolean }) {
  const [busy, setBusy] = useState(false)
  return <AgentChanges workspace={visible ? workspace : { ...workspace, settlementsVisible: false }}
    locale={locale} refresh={refresh} refreshing={busy} setBusy={setBusy} />
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function evidence() {
  fill("Request reference", "REQ-1")
  fill("Request evidence reference", "QA-1")
  fill("Request reason", "Inspected and verified.")
}

async function open(overrides: Partial<AgentChangeRow> = {}, locale: "en" | "fr" = "en") {
  list.mockResolvedValue(results([{ ...row, ...overrides }]))
  render(<Panel locale={locale} />)
  expect(list).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(/Quarantine and settlement corrections|Quarantaine et corrections/))
  fireEvent.click(await screen.findByText(/Manage DAY-1|Gérer DAY-1/))
}

beforeEach(() => jest.resetAllMocks())

test("loads only permitted records on demand, pages with the same search and hides data on a scope change", async () => {
  const { rerender } = render(<Panel visible={false} />)
  expect(screen.queryByText(/Quarantine and settlement corrections/)).toBeNull()
  expect(list).not.toHaveBeenCalled()
  rerender(<Panel />)
  list.mockRejectedValueOnce(new Error("Interrupted"))
    .mockResolvedValueOnce(results([row], { hasMore: true }))
    .mockResolvedValueOnce(results([{ ...row, reference: "PRIVATE" }], { historyScope: "other" }))
  fireEvent.click(screen.getByText("Quarantine and settlement corrections"))
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load")
  fill("Find an approved settlement", " DAY ")
  fireEvent.click(screen.getByLabelText("Pending requests only"))
  fireEvent.click(screen.getByRole("button", { name: "Show settlements" }))
  fireEvent.click(await screen.findByRole("button", { name: "Next settlements" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again")
  expect(list).toHaveBeenLastCalledWith({ page: 1, search: "DAY", pendingOnly: true })
  expect(screen.queryByText(/PRIVATE|DAY-1/)).toBeNull()
})

test("blocks over-release, preserves the selected hold and retries an uncertain request verbatim", async () => {
  request.mockRejectedValueOnce(new Error("Interrupted")).mockResolvedValueOnce(ok as Awaited<ReturnType<typeof request>>)
  await open()
  fill("Requested action", "RELEASE")
  fill("Quarantined goods", "source-1-DAMAGED")
  fill("Quantity to process", "2.001")
  expect(screen.getByRole("alert")).toHaveTextContent("exceeds")
  expect(screen.getByRole("button", { name: "Submit request" })).toBeDisabled()
  fill("Quantity to process", "1,25")
  evidence()
  fireEvent.click(screen.getByRole("button", { name: "Submit request" }))
  const retry = await screen.findByRole("button", { name: "Retry same submission" })
  expect(screen.getByRole("button", { name: "Show settlements" })).toBeDisabled()
  expect(screen.getByLabelText("Quantity to process")).toBeDisabled()
  expect(refresh).not.toHaveBeenCalled()
  fireEvent.click(retry)
  expect(await screen.findByText("Request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][0]).toEqual(request.mock.calls[0][0])
  expect(request).toHaveBeenCalledWith({ operation: "RELEASE", settlementId: "day", version: "revision-1",
    dispatchLineId: "source-1", condition: "DAMAGED", quantity: "1.25", reference: "REQ-1", evidenceReference: "QA-1",
    reason: "Inspected and verified." })
  expect(refresh).toHaveBeenCalledTimes(1)
})

test("shows financial locks and keeps expired serial quantities fixed for disposal in French", async () => {
  await open({ hasFinancialLock: true, canCorrect: false,
    lines: [{ ...row.lines[0], serialNumber: "SN-7", expiryDate: "2026-12-01", expiredQuantity: "1", damagedQuantity: "1" }],
    holds: [{ ...row.holds[0], remaining: "1", condition: "EXPIRED", canRelease: false }] }, "fr")
  expect(screen.getByText(/Montants verrouillés/)).toBeVisible()
  expect(screen.queryByRole("option", { name: /Remettre|Corriger/ })).toBeNull()
  fill("Action demandée", "DISPOSE")
  fill("Produits en quarantaine", "source-1-EXPIRED")
  expect(screen.getByLabelText("Quantité à traiter")).toHaveAttribute("readonly")
  expect(screen.getByLabelText("Quantité à traiter")).toHaveValue("1")
  expect(screen.getByText(/période ouverte/)).toBeVisible()
  expect(screen.getAllByText(/SN-7/).length).toBeGreaterThan(0)
})

test("submits only corrected reported amounts against the reviewed revision", async () => {
  request.mockResolvedValueOnce(ok as Awaited<ReturnType<typeof request>>)
  await open()
  fill("Requested action", "CORRECT")
  fill("Sale line", "source-1")
  expect(screen.getByRole("button", { name: "Submit request" })).toBeDisabled()
  fill("Corrected line amount (XAF)", "999,50")
  fill("Corrected declared cash (XAF)", "930")
  evidence()
  fireEvent.click(screen.getByRole("button", { name: "Submit request" }))
  expect(await screen.findByText("Request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledWith({ operation: "CORRECT", settlementId: "day", version: "revision-1",
    dispatchLineId: "source-1", lineAmount: "999.50", declaredCash: "930", reference: "REQ-1", evidenceReference: "QA-1",
    reason: "Inspected and verified." })
})

test("confirms disposal explicitly and requires a second submission following step-up verification", async () => {
  review.mockResolvedValueOnce({ success: false, code: "FRESH_AUTH_REQUIRED", status: 403, error: "Verify identity" } as Awaited<ReturnType<typeof review>>)
    .mockResolvedValueOnce(ok as Awaited<ReturnType<typeof review>>)
  jest.mocked(stepUpWithPasswordAction).mockResolvedValueOnce({ success: true, data: {
    verifiedAt: "2026-12-16T12:05:00Z", method: "password", assuranceLevel: 1,
  }, error: null, code: null, retryAfterSeconds: null })
  await open({ changes: [pending] })
  expect(screen.queryByLabelText("Requested action")).toBeNull()
  fill("Request decision", "APPROVED")
  fill("Review evidence reference", "INSPECT-2")
  fill("Review reason", "Disposal verified.")
  const save = screen.getByRole("button", { name: "Record decision" })
  fireEvent.click(save)
  expect(review).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText(/I confirm/))
  fireEvent.click(save)
  const dialog = within(await screen.findByRole("dialog"))
  fireEvent.change(dialog.getByLabelText("Current password"), { target: { value: "Synthetic verification" } })
  fireEvent.click(dialog.getByRole("button", { name: "Verify identity" }))
  expect(await screen.findByText(/Identity verified/)).toBeVisible()
  expect(review).toHaveBeenCalledTimes(1)
  fireEvent.click(save)
  expect(await screen.findByText("Decision recorded.")).toBeVisible()
  expect(review).toHaveBeenCalledTimes(2)
  expect(review).toHaveBeenLastCalledWith({ changeId: "change-1", decision: "APPROVED", reason: "Disposal verified.", evidenceReference: "INSPECT-2" })
})

test("a newly blocked release can be rejected without implying that goods were released", async () => {
  review.mockResolvedValueOnce(ok as Awaited<ReturnType<typeof review>>)
  await open({ holds: [{ ...row.holds[0], canRelease: false }], changes: [{ ...pending, operation: "RELEASE" }] })
  expect(screen.getByRole("option", { name: "Approve" })).toBeDisabled()
  expect(screen.getByText(/no longer eligible for approval/)).toBeVisible()
  fill("Request decision", "REJECTED")
  fill("Review evidence reference", "RECALL-7")
  fill("Review reason", "Recall confirmed.")
  fireEvent.click(screen.getByRole("button", { name: "Record decision" }))
  expect(await screen.findByText("Decision recorded.")).toBeVisible()
  expect(review).toHaveBeenCalledWith({ changeId: "change-1", decision: "REJECTED", reason: "Recall confirmed.", evidenceReference: "RECALL-7" })
})

test("withholds review controls and exposes the approved trace and accounting references", async () => {
  await open({ changes: [
    { ...pending, canReview: false },
    { ...pending, id: "prev", reference: "REQ-0", status: "APPROVED", canReview: false, stockEventId: "STOCK-1",
      journalEntryId: "JE-1", adjustmentId: "ADJ-1", carryingValue: "25.50" },
  ] })
  expect(screen.queryByLabelText("Request decision")).toBeNull()
  expect(screen.getByText("STOCK-1")).toBeVisible()
  expect(screen.getByText("ADJ-1")).toBeVisible()
  expect(screen.getByText("25.50 XAF")).toBeVisible()
  expect(screen.getByText("JE-1")).toBeVisible()
})
