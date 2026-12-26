import "@testing-library/jest-dom"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { approveCommercialAgentCarryover, loadCommercialAgentRegister, registerCommercialAgentRecall } from "@/actions/commercial-agents/commercial-agent.actions"
import type { AgentDay, CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import { AgentDailyRegister } from "../AgentDailyRegister"

jest.mock("@/components/dashboard/primitives/command-center-primitives", () => ({ dashboardPanelClass: "dashboard-glass-panel" }))
jest.mock("@/actions/commercial-agents/commercial-agent.actions", () => ({
  approveCommercialAgentCarryover: jest.fn(), loadCommercialAgentRegister: jest.fn(), registerCommercialAgentRecall: jest.fn(),
}))

const stock: AgentDay["lines"][number] = {
  itemId: "item", sku: "SKU", itemName: "Flour", unitLabel: "kg", issued: "3.005", opening: "1", authorized: "1", entrusted: "4.005",
  sold: "1", restocked: "1", quality: "0.005", missing: "0", damaged: "0", expired: "0", received: "0", pending: "0",
  unreported: "2", closing: "2", sourceLocationId: "site", reference: "OUT-1", dispatchLineId: "line", batchNumber: "B1",
  issuedOn: "2026-12-10", age: 2, recalled: false, unitPrice: "2",
}
const day: AgentDay = {
  agentId: "agent", status: "OPEN", businessDate: "2026-12-12", lines: [stock], supervisor: "Lee",
  canCarry: true, returned: true, pendingCount: 0, corrections: 0, unresolved: 1,
  cash: [{ currency: "XAF", reported: "1000000000001.01", declared: "500", counted: "400" }],
}
const workspace: CommercialAgentWorkspace = {
  userId: "reviewer", businessDate: day.businessDate, currency: "XAF", settlementsVisible: true,
  agents: [{ id: "agent", code: "AG1", name: "Pilot Agent", isActive: true }, { id: "other", code: "AG2", name: "Other", isActive: true }],
  locations: [{ id: "site", code: "WH", name: "Factory", canDispatch: true }],
  capabilities: { createAgent: false, intake: false, dispatch: false, review: true, register: true },
  register: [day], items: [], dispatches: [], sessions: [], settlements: [],
}
const props = { workspace, refresh: jest.fn(), refreshing: false }
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

beforeEach(() => jest.clearAllMocks())

it("shows visible-site counts, approval-only cash by currency, and separate stock totals by unit", () => {
  render(<AgentDailyRegister {...props} locale="en" workspace={{ ...workspace, register: [day, {
    ...day, agentId: "other", status: "PENDING", canCarry: false, unresolved: 2, pendingCount: 2, corrections: 1,
    cash: [{ currency: "XAF", reported: "0.99", declared: "10", counted: "10" }, { currency: "EUR", reported: "8", declared: "7", counted: "6" }],
    lines: [{ ...stock, dispatchLineId: "other", opening: "0", authorized: "0", issued: "1", entrusted: "1", sold: "0", restocked: "0",
      quality: "0", closing: "1", pending: "1", received: "1", unreported: "0", unitLabel: "box", unitPrice: "10" }],
  }] }} />)
  const overview = within(screen.getByRole("region", { name: "Day overview" }))
  expect(overview.getByText(/Dispatch sites.*Factory/)).toBeVisible()
  expect(overview.getByText("Open exceptions").nextElementSibling).toHaveTextContent("3")
  expect(overview.getByText("Pending settlements").nextElementSibling).toHaveTextContent("2")
  expect(overview.getByText("Corrections needed").nextElementSibling).toHaveTextContent("1")
  expect(overview.getByText("1,000,000,000,002.00 XAF")).toBeVisible()
  expect(overview.getByText("8.00 EUR")).toBeVisible()
  fireEvent.click(overview.getByText("Product totals"))
  expect(overview.getByText("Flour · SKU · kg")).toBeVisible()
  expect(overview.getByText("Flour · SKU · box")).toBeVisible()
  expect(overview.getByText("6.01 XAF")).toBeVisible()
  expect(overview.getByText("10.00 XAF")).toBeVisible()
})

it("separates reclassified shortages from fresh dispatch, entrusted totals, value and closing stock", () => {
  const reclassified = { ...stock, fromMissing: "1.25", sold: "2", restocked: "1.25" }
  const updated = { ...workspace, register: [{ ...day, lines: [reclassified] }] }
  const { rerender } = render(<AgentDailyRegister {...props} locale="en" workspace={updated} />)
  const overview = within(screen.getByRole("region", { name: "Day overview" }))
  expect(overview.getByText(/Closing equals opening plus dispatched and reclassified units/)).toBeVisible()
  fireEvent.click(overview.getByText("Product totals"))
  expect(overview.getByText("Dispatched").nextElementSibling).toHaveTextContent("3.005")
  expect(overview.getByText("Entrusted").nextElementSibling).toHaveTextContent("4.005")
  expect(overview.getByText("Reclassified from missing").nextElementSibling).toHaveTextContent("1.25")
  expect(overview.getByText("Dispatch estimate").nextElementSibling).toHaveTextContent("6.01 XAF")
  expect(overview.getByText("Closing").nextElementSibling).toHaveTextContent("2")
  fireEvent.click(screen.getByText(/Pilot Agent.*Open/))
  expect(screen.getAllByText("Reclassified from missing")).toHaveLength(2)
  rerender(<AgentDailyRegister {...props} locale="fr" workspace={updated} />)
  expect(screen.getAllByText("Manquants reclassés")).toHaveLength(2)
  expect(screen.getByText(/les expéditions et les unités reclassées/)).toBeVisible()
})

it("retries a batch hold unchanged and limits the warning to commercial-agent operations", async () => {
  const recall = jest.mocked(registerCommercialAgentRecall)
  recall.mockRejectedValueOnce(new Error("Interrupted"))
  recall.mockResolvedValueOnce({ success: true, data: { id: "recall" }, status: 200, error: null })
  render(<AgentDailyRegister {...props} locale="en" />)
  fireEvent.click(screen.getByText(/Pilot Agent.*Open/))
  fireEvent.click(screen.getByText("Record batch recall"))
  expect(screen.getByText(/ordinary POS sales/)).toBeVisible()
  change("Recall reference", "NOTICE-1")
  change("Reason for recall", "Supplier recall")
  fireEvent.click(screen.getByRole("button", { name: "Place batch on hold" }))
  fireEvent.click(await screen.findByRole("button", { name: "Retry same submission" }))
  expect(await screen.findByText(/Recalled batch/)).toBeVisible()
  expect(recall).toHaveBeenCalledTimes(2)
  expect(recall.mock.calls[0][0]).toEqual({ dispatchLineId: "line", reference: "NOTICE-1", reason: "Supplier recall" })
  expect(recall.mock.calls[1][0]).toEqual(recall.mock.calls[0][0])
  expect(props.refresh).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole("button", { name: "Approve overnight custody" })).toBeNull()
})

it("retains the exact current closing quantity for overnight approval", async () => {
  const carry = jest.mocked(approveCommercialAgentCarryover)
  carry.mockResolvedValueOnce({ success: true, data: { id: "carry" }, status: 200, error: null })
  render(<AgentDailyRegister {...props} locale="en" />)
  fireEvent.click(screen.getByText(/Pilot Agent.*Open/))
  change("Custody confirmation and reason", "Confirmed two kilograms")
  fireEvent.click(screen.getByRole("button", { name: "Approve overnight custody" }))
  expect(await screen.findByText("Overnight balance recorded.")).toBeVisible()
  expect(carry).toHaveBeenCalledWith({
    agentId: "agent", businessDate: day.businessDate, reason: "Confirmed two kilograms",
    lines: [{ dispatchLineId: "line", quantity: "2" }],
  })
})

it("hides mutation controls for read-only staff and handles a failed historical lookup in French", async () => {
  jest.mocked(loadCommercialAgentRegister).mockRejectedValueOnce(new Error("Unavailable"))
  render(<AgentDailyRegister {...props} locale="fr" workspace={{ ...workspace, capabilities: { ...workspace.capabilities, review: false } }} />)
  fireEvent.click(screen.getByText(/Pilot Agent.*En cours/))
  expect(screen.queryByText("Enregistrer un rappel de lot")).toBeNull()
  expect(screen.queryByText("Approuver le report")).toBeNull()
  change("Date d’activité", "2026-12-10")
  fireEvent.click(screen.getByRole("button", { name: "Afficher" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Impossible de charger")
  expect(screen.queryByText(/Pilot Agent/)).toBeNull()
})
