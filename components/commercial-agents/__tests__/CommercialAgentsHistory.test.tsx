import "@testing-library/jest-dom"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { loadCommercialAgentArchive, resolveCommercialAgentException, reviewCommercialAgentSettlement } from "@/actions/commercial-agents/commercial-agent.actions"
import { loadCommercialAgentExceptions, openCommercialAgentCase, reviewCommercialAgentCase } from "@/actions/commercial-agents/commercial-agent-exceptions.actions"
import type { CommercialAgentArchive, CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"

import { CommercialAgentsHistory } from "../CommercialAgentsHistory"

jest.mock("lucide-react", () => ({ X: () => null }))
jest.mock("@/components/dashboard/primitives/command-center-primitives", () => ({ dashboardPanelClass: "dashboard-glass-panel" }))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))
jest.mock("@/actions/commercial-agents/commercial-agent-reversal.actions", () => ({
  listCommercialAgentReversals: jest.fn(), requestCommercialAgentReversal: jest.fn(), reviewCommercialAgentReversal: jest.fn(),
}))
jest.mock("@/actions/commercial-agents/commercial-agent-shortage.actions", () => ({
  listCommercialAgentShortages: jest.fn(), requestCommercialAgentShortage: jest.fn(), reviewCommercialAgentShortage: jest.fn(),
}))
jest.mock("@/actions/commercial-agents/commercial-agent-changes.actions", () => ({
  listCommercialAgentChanges: jest.fn(), requestCommercialAgentChange: jest.fn(), reviewCommercialAgentChange: jest.fn(),
}))
jest.mock("@/actions/commercial-agents/commercial-agent-exceptions.actions", () => ({
  loadCommercialAgentExceptions: jest.fn(), openCommercialAgentCase: jest.fn(), reviewCommercialAgentCase: jest.fn(),
}))
jest.mock("@/actions/commercial-agents/commercial-agent.actions", () => ({
  loadCommercialAgentArchive: jest.fn(),
  resolveCommercialAgentException: jest.fn(),
  reviewCommercialAgentSettlement: jest.fn(),
}))

const settlement: CommercialAgentWorkspace["settlements"][number] = {
  id: "day", reference: "DAY-7", businessDate: "2026-06-07", agentId: "agent", locationId: "site",
  referenceTotal: "37500", salesTotal: "37500", declaredCash: "37000", countedCash: "36500", currency: "XAF",
  cashReceiptReference: "CASH-1", status: "APPROVED", exceptionNote: "Stock and cash differences.",
  reviewNote: "Recount complete.", submittedById: "cashier", reviewedById: "supervisor", reviewedAt: "2026-06-07T16:45:00Z",
  returnsInspected: true, approvedCorrections: 1, replacesReference: "DAY-6", lines: [{
    id: "line", dispatchLineId: "load", dispatchReference: "LOAD-6", itemName: "Bread", sku: "BR", unitLabel: "pc",
    batchNumber: "LOT-3", expiryDate: "2026-06-07", unitPrice: "500", soldQuantity: "75", saleableQuantity: "20",
    damagedQuantity: "3", expiredQuantity: "1", missingQuantity: "2", lineAmount: "37500",
  }],
}

const workspace: CommercialAgentWorkspace = {
  historyScope: "scope", businessDate: "2026-06-09", currency: "XAF", userId: "supervisor", settlementsVisible: true,
  capabilities: { createAgent: false, dispatch: false, intake: false, review: true },
  agents: [{ id: "agent", name: "Alex", code: "A1", isActive: true }],
  locations: [{ id: "site", code: "MAIN", name: "Main", canDispatch: true }],
  items: [], dispatches: [], sessions: [], settlements: [settlement],
}

const refresh = jest.fn()
const props = { workspace, refresh, refreshing: false }
const load = jest.mocked(loadCommercialAgentArchive)
function respond(data: Partial<CommercialAgentArchive>) {
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: {
    historyScope: "scope", dispatches: [], settlements: [], hasMore: false, totals: [], ...data,
  } })
}

beforeEach(() => jest.clearAllMocks())

test("filters all pages by agent, location, day and trace, preserving complete approved totals after refresh", async () => {
  const totals = [{ ...settlement, count: 41, salesTotal: "1000000000000.01" }]
  respond({ settlements: [settlement], hasMore: true, totals })
  respond({ settlements: [{ ...settlement, reference: "DAY-5" }], totals })
  respond({ settlements: [{ ...settlement, reference: "DAY-5", resolutionNote: "Quality case logged.", resolvedAt: "2026-06-08T09:00:00Z" }], totals })
  const { rerender } = render(<CommercialAgentsHistory {...props} locale="en" />)
  for (const [label, value] of [["Agent", "agent"], ["Location", "site"], ["Archive business date", "2026-06-07"], ["Reference, receipt, product, batch or serial", " LOT-3 "]]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
  }
  fireEvent.click(screen.getByRole("button", { name: "Search archive" }))
  expect(await screen.findByText(/Approved settlements across all pages · 41/)).toBeVisible()
  expect(screen.getByText("1,000,000,000,000.01 XAF")).toBeVisible()
  const filters = { agentId: "agent", locationId: "site", search: "LOT-3", businessDate: "2026-06-07" }
  expect(load).toHaveBeenCalledWith({ ...filters, page: 0 })
  fireEvent.click(screen.getByRole("button", { name: "Next page" }))
  expect(await screen.findByText(/DAY-5 · Alex/)).toBeVisible()
  expect(load).toHaveBeenLastCalledWith({ ...filters, page: 1 })
  expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled()
  rerender(<CommercialAgentsHistory {...props} workspace={{ ...workspace }} locale="en" />)
  fireEvent.click(await screen.findByText(/DAY-5 · Alex/))
  expect(screen.getByText("Quality case logged.")).toBeVisible()
  expect(screen.queryByRole("button", { name: "Close follow-up" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Clear and show recent activity" }))
  expect(screen.getByText(/DAY-7 · Alex/)).toBeVisible()
})

test("fails closed on an archive scope change and allows retry after a network failure in French", async () => {
  load.mockRejectedValueOnce(new Error("Interrupted"))
  respond({ historyScope: "other", settlements: [{ ...settlement, reference: "OTHER" }] })
  render(<CommercialAgentsHistory {...props} locale="fr" />)
  fireEvent.click(screen.getByRole("button", { name: "Rechercher dans les archives" }))
  fireEvent.click(await screen.findByRole("button", { name: "Réessayer" }))
  expect(await screen.findByText(/Reconnectez-vous/)).toBeVisible()
  expect(screen.queryByText(/OTHER/)).toBeNull()
  expect(screen.queryByText(/DAY-7 · Alex/)).toBeNull()
})

test("shows the separate variances and returns and retries the same follow-up after an interrupted save", async () => {
  const resolve = jest.mocked(resolveCommercialAgentException)
  resolve.mockRejectedValueOnce(new Error("Interrupted"))
  resolve.mockResolvedValueOnce({ success: true, data: { id: "day" }, status: 200, error: null })
  render(<CommercialAgentsHistory {...props} locale="en" />)
  fireEvent.click(screen.getByText(/DAY-7 · Alex/))
  for (const value of ["Confirmed", "DAY-6", "LOAD-6", "LOT-3", "−1,000.00 XAF"]) expect(screen.getByText(value)).toBeVisible()
  expect(screen.getAllByText("−500.00 XAF")).toHaveLength(2)
  expect(screen.getByText("Expired").nextElementSibling).toHaveTextContent("1 pc")
  expect(screen.getByText("Damaged").nextElementSibling).toHaveTextContent("2 pc")
  fireEvent.change(screen.getByLabelText("Follow-up evidence"), { target: { value: "  Case Q1  " } })
  fireEvent.click(screen.getByRole("button", { name: "Close follow-up" }))
  const retry = await screen.findByRole("button", { name: "Retry same submission" })
  expect(screen.getByRole("button", { name: "Search archive" })).toBeDisabled()
  fireEvent.click(retry)
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(resolve.mock.calls).toEqual([[{ settlementId: "day", reason: "Case Q1" }], [{ settlementId: "day", reason: "Case Q1" }]])
})

test("prints only the selected slip's read-only evidence", () => {
  render(<CommercialAgentsHistory {...props} workspace={{ ...workspace, settlements: [settlement,
    { ...settlement, id: "other", reference: "OTHER", cashReceiptReference: "SECRET" }] }} locale="en" />)
  const slip = screen.getByText(/DAY-7 · Alex/)
  fireEvent.click(slip)
  const frame = document.createElement("iframe")
  document.body.appendChild(frame)
  const target = frame.contentWindow!
  const print = jest.spyOn(target, "print").mockImplementation(() => {})
  const getter = jest.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(target)
  try {
    fireEvent.click(within(slip.closest("details")!).getByRole("button", { name: "Print acknowledgement" }))
    expect(print).toHaveBeenCalledTimes(1)
    expect(target.document.body).toHaveTextContent("CASH-1")
    expect(target.document.body).toHaveTextContent("Approved corrections · 1")
    expect(target.document.body).toHaveTextContent("DAY-7")
    expect(target.document.body).not.toHaveTextContent("SECRET")
    expect(target.document.body.querySelector("form,button,textarea")).toBeNull()
    target.dispatchEvent(new Event("afterprint"))
  } finally {
    getter.mockRestore()
    print.mockRestore()
    frame.remove()
  }
})

test("requests an independent category decision without allowing a quarantine release", async () => {
  const common = {
    locationId: "site", agentId: "agent", createdAt: "2026-06-07T16:45:00Z", businessDate: "2026-06-07",
    age: 2, sourceReference: "DAY-7", owner: "supervisor", openedById: "cashier", settlementId: "day",
    explanation: "Incident", evidenceReference: "I-1", lines: [],
  }
  jest.mocked(loadCommercialAgentExceptions).mockResolvedValue({ success: true, status: 200, error: null, data: {
    historyScope: "scope", count: 2, hasMore: false, rows: [
      { ...common, category: "CASH_SHORT", reference: "EX-1", canResolve: true, amount: "1000", currency: "XAF" },
      { ...common, category: "QUARANTINE", reference: "EX-2", canResolve: false },
    ],
  } })
  jest.mocked(reviewCommercialAgentCase).mockResolvedValueOnce({ success: true, status: 200, data: { id: "decision" }, error: null })
  render(<CommercialAgentsHistory {...props} workspace={{ ...workspace, capabilities: { ...workspace.capabilities, register: true } }} locale="en" />)
  fireEvent.click(screen.getByText("Exceptions and incidents"))
  fireEvent.click(await screen.findByText(/Goods under quarantine · Alex/))
  expect(screen.getByText(/Keep these goods blocked/)).toBeVisible()
  fireEvent.click(screen.getByText(/Overall cash shortage · Alex/))
  fireEvent.change(screen.getByLabelText("Decision and reason"), { target: { value: "Shortage independently verified." } })
  fireEvent.change(screen.getByLabelText("Decision evidence reference"), { target: { value: "DOC-3" } })
  fireEvent.click(screen.getByRole("button", { name: "Record decision" }))
  await waitFor(() => expect(refresh).toHaveBeenCalled())
  expect(reviewCommercialAgentCase).toHaveBeenCalledWith({
    category: "CASH_SHORT", settlementId: "day", reason: "Shortage independently verified.", evidenceReference: "DOC-3",
  })
  expect(resolveCommercialAgentException).not.toHaveBeenCalled()
})

test("reports unidentified stock against an owned shift without inventing a batch", async () => {
  jest.mocked(loadCommercialAgentExceptions).mockResolvedValue({ success: true, status: 200, error: null, data: {
    historyScope: "scope", count: 0, hasMore: false, rows: [],
  } })
  jest.mocked(openCommercialAgentCase).mockResolvedValueOnce({ success: true, status: 200, data: { id: "case" }, error: null })
  render(<CommercialAgentsHistory {...props} workspace={{ ...workspace, capabilities: { ...workspace.capabilities, intake: true, review: false },
    sessions: [{ id: "shift", locationId: "site", sessionNumber: "POS-9" }],
    dispatches: [{ id: "dispatch", agentId: "agent", sourceLocationId: "site", reference: "TRIP", businessDate: "2026-06-09",
      lines: [{ id: "line", itemId: "bread", sku: "BR", itemName: "Bread", unitLabel: "pc", quantity: "8", remainingQuantity: "8",
        availableQuantity: "8", batchNumber: "BATCH", unitPrice: "100" }] }],
  }} locale="en" />)
  fireEvent.click(screen.getByText("Exceptions and incidents"))
  const title = await screen.findByText("Report an incident")
  fireEvent.click(title)
  const form = within(title.closest("details")!)
  for (const [label, value] of [["Agent", "agent"], ["Affected dispatch", "dispatch"], ["POS session", "shift"],
    ["Report reference", "INCIDENT"], ["Product", "bread"], ["Quantity", "3"], ["Supporting document reference", "HOLD"],
    ["Description and reason", "Unreadable labels. Goods held at POS."]]) {
    fireEvent.change(form.getByLabelText(label), { target: { value } })
  }
  expect(form.queryByLabelText("Batch")).toBeNull()
  fireEvent.click(form.getByRole("button", { name: "Save report" }))
  expect(await form.findByText("Report recorded.")).toBeVisible()
  expect(openCommercialAgentCase).toHaveBeenCalledWith({
    agentId: "agent", category: "UNKNOWN_BATCH", dispatchId: "dispatch", posSessionId: "shift", businessDate: "2026-06-09",
    reference: "INCIDENT", quantity: "3", itemId: "bread", evidenceReference: "HOLD", description: "Unreadable labels. Goods held at POS.",
  })
})

test("offers cancellation only on rejection when neither cash nor physical returns have been handed over", async () => {
  jest.mocked(reviewCommercialAgentSettlement).mockResolvedValueOnce({ success: true, status: 200, data: { id: "day" }, error: null })
  render(<CommercialAgentsHistory {...props} workspace={{ ...workspace, settlements: [
    { ...settlement, status: "SUBMITTED" },
    { ...settlement, status: "SUBMITTED", id: "other", reference: "OTHER", countedCash: "0", cashReceiptReference: null,
      lines: [{ ...settlement.lines[0], saleableQuantity: "0", damagedQuantity: "0", expiredQuantity: "0" }] },
  ] }} locale="en" />)
  for (const title of [/DAY-7 · Alex/, /OTHER · Alex/]) {
    const label = screen.getByText(title)
    fireEvent.click(label)
    const panel = within(label.closest("details")!)
    fireEvent.change(panel.getByLabelText("Review decision"), { target: { value: "REJECTED" } })
    if (label.textContent?.includes("DAY-7")) {
      expect(panel.queryByRole("checkbox")).toBeNull()
    } else {
      fireEvent.click(panel.getByRole("checkbox"))
      fireEvent.change(panel.getByLabelText("Reason for rejection"), { target: { value: "Wrong trip." } })
      fireEvent.click(panel.getByRole("button", { name: "Record review" }))
    }
  }
  await waitFor(() => expect(refresh).toHaveBeenCalled())
  expect(reviewCommercialAgentSettlement).toHaveBeenCalledWith({ settlementId: "other", decision: "REJECTED", note: "Wrong trip.", cancel: true })
})
