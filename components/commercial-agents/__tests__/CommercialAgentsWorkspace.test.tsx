import "@testing-library/jest-dom"
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react"

import { createCommercialAgent, dispatchCommercialAgentStock, loadCommercialAgentTraceOptions, loadCommercialAgentWorkspace, saveCommercialAgentAssignment, submitCommercialAgentSettlement, updateCommercialAgentActivity } from "@/actions/commercial-agents/commercial-agent.actions"
import { ErrorCategory, ErrorSeverity } from "@/lib/error-handling/types"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"

import { CommercialAgentsWorkspace } from "../CommercialAgentsWorkspace"
import { useAgentWorkspace } from "../useAgentWorkspace"
import { stockQuantity } from "../AgentQuantityConverter"
import { allocateProduct, groupForSettlement } from "../commercial-agent-settlement-draft"
import { commercialAgentsCopy } from "../commercial-agents-copy"

const mockRefresh = jest.fn()

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }))
jest.mock("@/i18n/navigation", () => ({ Link: "a" }))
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
  createCommercialAgent: jest.fn(),
  dispatchCommercialAgentStock: jest.fn(),
  loadCommercialAgentTraceOptions: jest.fn(),
  loadCommercialAgentWorkspace: jest.fn(),
  updateCommercialAgentActivity: jest.fn(),
  saveCommercialAgentAssignment: jest.fn(),
  submitCommercialAgentSettlement: jest.fn(),
  reviewCommercialAgentSettlement: jest.fn(),
}))

const fixture: CommercialAgentWorkspace = {
  businessDate: "2026-12-15",
  currency: "XAF",
  userId: "cashier-1",
  settlementsVisible: true,
  capabilities: { createAgent: false, dispatch: false, intake: true, review: false },
  agents: [{ id: "agent-1", name: "Alex", code: "AG-1", isActive: true }],
  locations: [{ id: "site-1", name: "Main site", code: "MAIN", canDispatch: true }],
  items: [],
  sessions: [{ id: "shift-1", locationId: "site-1", sessionNumber: "REG-12" }],
  dispatches: [{
    id: "dispatch-1", agentId: "agent-1", sourceLocationId: "site-1", businessDate: "2026-12-14", reference: "LOAD-7",
    lines: [{ id: "line-1", itemId: "item-1", itemName: "Bread", sku: "BREAD", unitLabel: "pc", quantity: "10", remainingQuantity: "10", availableQuantity: "8", unitPrice: "250" }],
  }],
  settlements: [],
}

const loadWorkspace = jest.mocked(loadCommercialAgentWorkspace)

function renderWorkspace(workspace: CommercialAgentWorkspace, locale: "en" | "fr" = "en") {
  loadWorkspace.mockResolvedValue({ success: true, data: workspace, error: null, status: 200 })
  return render(<CommercialAgentsWorkspace workspace={workspace} locale={locale} />)
}

describe("Commercial agent sales-point workspace", () => {
  beforeEach(() => jest.resetAllMocks())

  const registration = { ...fixture, capabilities: { ...fixture.capabilities, intake: false, createAgent: true } }
  const saved = {
    ...registration,
    agents: [...registration.agents, { id: "agent-2", name: "Sam", code: "AG-2", isActive: true }],
  }

  it("keeps the review queue mounted on identical session renewal but invalidates it on data or access changes", () => {
    const { result, rerender } = renderHook((workspace: CommercialAgentWorkspace) =>
      useAgentWorkspace(workspace, "en", loadWorkspace, () => true), { initialProps: fixture })
    rerender(JSON.parse(JSON.stringify(fixture)))
    expect(result.current.workspace).toBe(fixture)
    const changed = { ...fixture, agents: [{ ...fixture.agents[0], isActive: false }] }
    rerender(changed)
    expect(result.current.workspace).toBe(changed)
    const restricted = { ...changed, settlementsVisible: false, historyScope: "restricted" }
    rerender(restricted)
    expect(result.current.workspace).toBe(restricted)
  })

  it("ignores an outstanding read if a new server scope takes over", async () => {
    loadWorkspace.mockResolvedValueOnce({ success: true, data: saved, error: null, status: 200 })
    const { result, rerender } = renderHook((workspace: CommercialAgentWorkspace) =>
      useAgentWorkspace(workspace, "en", loadWorkspace, () => true), { initialProps: fixture })
    let reading!: Promise<void>
    act(() => { reading = result.current.refresh() })
    expect(result.current.refreshing).toBe(true)
    const restricted = { ...fixture, agents: [], historyScope: "restricted" }
    rerender(restricted)
    await act(() => reading)
    expect(result.current.workspace).toBe(restricted)
    expect(result.current.refreshing).toBe(false)
  })

  function addAgent() {
    jest.mocked(createCommercialAgent).mockResolvedValueOnce({ success: true, data: { id: "agent-2" }, error: null, status: 200 })
    renderWorkspace(registration)
    const panel = within(screen.getByRole("tabpanel", { name: "Agents" }))
    expect(panel.queryByText("Sam")).not.toBeInTheDocument()
    fireEvent.change(panel.getByLabelText("Name"), { target: { value: "Sam" } })
    fireEvent.change(panel.getByLabelText("Agent code"), { target: { value: "ag-2" } })
    fireEvent.click(panel.getByRole("button", { name: "Add agent" }))
    return panel
  }

  it("shows the persisted agent from the protected workspace read after registration", async () => {
    loadWorkspace.mockResolvedValueOnce({ success: true, data: saved, error: null, status: 200 })
    const panel = addAgent()
    expect(await panel.findByText("· AG-2")).toBeVisible()
    expect(panel.getByText("Sam")).toBeVisible()
    expect(panel.getByText("Agent added.")).toBeVisible()
    expect(createCommercialAgent).toHaveBeenCalledWith({ name: "Sam", code: "ag-2" })
    expect(createCommercialAgent).toHaveBeenCalledTimes(1)
    expect(loadWorkspace).toHaveBeenCalledTimes(1)
    expect(loadWorkspace).toHaveBeenCalledWith()
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it("hides stale records and retries only the read when registration succeeded but reload failed", async () => {
    loadWorkspace.mockRejectedValueOnce(new Error("Connection interrupted"))
      .mockResolvedValueOnce({ success: true, data: saved, error: null, status: 200 })
    addAgent()
    const retry = await screen.findByRole("button", { name: "Reload records" })
    expect(screen.queryByRole("tabpanel", { name: "Agents" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Retry same submission" })).not.toBeInTheDocument()
    expect(loadWorkspace).toHaveBeenCalledTimes(1)
    fireEvent.click(retry)
    expect(await screen.findByText("· AG-2")).toBeVisible()
    expect(createCommercialAgent).toHaveBeenCalledTimes(1)
    expect(loadWorkspace).toHaveBeenCalledTimes(2)
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it("hides stale records and rechecks the route when workspace access has been revoked", async () => {
    loadWorkspace.mockResolvedValueOnce({
      success: false, data: null, error: "Forbidden", status: 403, code: "FORBIDDEN",
      correlationId: "access-revoked", category: ErrorCategory.AUTHORIZATION, severity: ErrorSeverity.MEDIUM, retryable: false,
    })
    renderWorkspace(registration)
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole("tabpanel", { name: "Agents" })).not.toBeInTheDocument()
    expect(loadWorkspace).toHaveBeenCalledTimes(1)
    expect(createCommercialAgent).not.toHaveBeenCalled()
  })

  it.each([{ userId: "other-user" }, { historyScope: "other-scope" }])(
    "does not display a snapshot from a changed access context %j", async changed => {
      loadWorkspace.mockResolvedValueOnce({ success: true, data: { ...saved, ...changed }, error: null, status: 200 })
      renderWorkspace(registration)
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
      expect(await screen.findByRole("alert")).toHaveTextContent("Reload them before continuing")
      expect(screen.queryByText("Sam")).not.toBeInTheDocument()
      expect(screen.queryByText("Alex")).not.toBeInTheDocument()
      expect(mockRefresh).toHaveBeenCalledTimes(1)
    },
  )

  it("uses exact stock precision, including decimal rates, without rounding a partial pack", () => {
    expect(stockQuantity("12", "12")).toBe("1")
    expect(stockQuantity("500", "1000")).toBe("0.5")
    expect(stockQuantity("0,000000001", "0.000001")).toBe("0.001")
    expect(stockQuantity("1", "12")).toBeNull()
    expect(stockQuantity("1", "0")).toBeNull()
    expect(stockQuantity("1000000000", "1")).toBeNull()
    expect(stockQuantity("99999999999900000000", "100000000000")).toBe("999999999.999")
  })

  it("applies the base-unit calculator only to the selected outcome and sends stock units only", async () => {
    const submit = jest.mocked(submitCommercialAgentSettlement)
    submit.mockResolvedValueOnce({ success: true, data: { id: "settlement" }, error: null, status: 200 })
    const dispatch = fixture.dispatches[0]
    renderWorkspace({
      ...fixture, dispatches: [{ ...dispatch, lines: [{ ...dispatch.lines[0], unitLabel: "carton", baseUnit: "pc", conversionRate: "12" }] }],
    })
    const panel = within(screen.getByRole("tabpanel", { name: "Daily settlement" }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Agent", "agent-1")
    change("POS session", "shift-1")
    change("Paper slip reference", "RETURN-1")
    fireEvent.click(panel.getByRole("checkbox", { name: /bread.*load-7/i }))
    fireEvent.click(panel.getByText("Convert from pc"))
    change("Base quantity (pc)", "1")
    change("Quantity to fill", "saleableQuantity")
    const apply = panel.getByRole("button", { name: "Apply quantity" })
    expect(apply).toBeDisabled()
    change("Base quantity (pc)", "12")
    expect(panel.getByText("1 carton")).toBeVisible()
    expect(panel.getByLabelText("Saleable returns")).toHaveValue("")
    fireEvent.click(apply)
    expect(panel.getByLabelText("Sold")).toHaveValue("")
    expect(panel.getByLabelText("Saleable returns")).toHaveValue("1")
    change("Declared cash (XAF)", "0")
    change("Counted cash (XAF)", "0")
    fireEvent.click(panel.getByLabelText("I inspected and counted all returns."))
    fireEvent.click(panel.getByRole("button", { name: "Record settlement" }))
    expect(await panel.findByText("Settlement recorded.")).toBeVisible()
    expect(submit.mock.calls[0][0]).toMatchObject({ lines: [{ saleableQuantity: "1" }] })
    expect(JSON.stringify(submit.mock.calls[0][0])).not.toMatch(/baseUnit|conversionRate/)
  })

  it("preserves the daily settlement and retries the same request after an uncertain save", async () => {
    const submit = jest.mocked(submitCommercialAgentSettlement)
    submit.mockRejectedValueOnce(new Error("Connection interrupted"))
    submit.mockResolvedValueOnce({ success: true, data: { id: "settlement-1" }, error: null, status: 200 })
    renderWorkspace(fixture)

    const panel = within(screen.getByRole("tabpanel", { name: "Daily settlement" }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Agent", "agent-1")
    change("POS session", "shift-1")
    change("Paper slip reference", "DAY-8")
    fireEvent.click(panel.getByRole("checkbox", { name: /bread.*load-7/i }))
    expect(panel.getByText(/available to settle 8 pc/i)).toBeVisible()
    change("Sold", "2")
    change("Saleable returns", "1")
    change("Sales total (XAF)", "500")
    change("Declared cash (XAF)", "500")
    change("Counted cash (XAF)", "500")
    change("Existing cash receipt reference", "RCPT-19")
    expect(panel.getByRole("button", { name: "Record settlement" })).toBeDisabled()
    fireEvent.click(panel.getByLabelText("I inspected and counted all returns."))
    fireEvent.click(panel.getByRole("button", { name: "Record settlement" }))

    const retry = await panel.findByRole("button", { name: "Retry same submission" })
    expect(panel.getByLabelText("Paper slip reference")).toHaveValue("DAY-8")
    expect(panel.getByLabelText("Sold")).toHaveValue("2")
    expect(panel.getByLabelText("Sold")).toBeDisabled()
    expect(loadWorkspace).not.toHaveBeenCalled()
    fireEvent.click(retry)

    const payload = {
      agentId: "agent-1", posSessionId: "shift-1", businessDate: "2026-12-15", reference: "DAY-8",
      declaredCash: "500", countedCash: "500", cashReceiptReference: "RCPT-19",
      inspected: true,
      lines: [{ dispatchLineId: "line-1", soldQuantity: "2", saleableQuantity: "1", damagedQuantity: "0", expiredQuantity: "0", qualityQuantity: "0", awaitingQuantity: "0", missingQuantity: "0", lineAmount: "500" }],
    }
    expect(submit).toHaveBeenNthCalledWith(1, payload)
    expect(submit).toHaveBeenNthCalledWith(2, payload)
    expect(await panel.findByText("Settlement recorded.")).toBeVisible()
    expect(loadWorkspace).toHaveBeenCalledTimes(1)
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it("previews grams in French and applies only the canonical kilogram dispatch quantity", async () => {
    const dispatch = jest.mocked(dispatchCommercialAgentStock)
    dispatch.mockResolvedValueOnce({ success: true, data: { id: "load-1" }, error: null, status: 200 })
    renderWorkspace({
      ...fixture,
      capabilities: { ...fixture.capabilities, dispatch: true, intake: false },
      items: [{ id: "item-1", sku: "FLOUR", nameEn: "Flour", nameFr: "Farine", unitLabel: "kg", baseUnit: "g", conversionRate: "1000",
        trackSerialNumbers: false, trackBatches: false, trackExpiry: false }],
    }, "fr")
    const panel = within(screen.getByRole("tabpanel", { name: "Sorties de marchandises" }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Agent", "agent-1")
    change("Site de départ", "site-1")
    change("Référence du bordereau papier", "LOAD-1")
    change("Référence de l’accusé de réception", "ACK-1")
    change("Produit", "item-1")
    fireEvent.click(panel.getByText("Convertir depuis g"))
    change("Quantité de base (g)", "500")
    expect(panel.getByText("0,5 kg")).toBeVisible()
    fireEvent.click(panel.getByRole("button", { name: "Appliquer la quantité" }))
    expect(panel.getByLabelText("Quantité")).toHaveValue("0.5")
    fireEvent.click(panel.getByRole("button", { name: "Enregistrer la sortie" }))
    expect(await panel.findByText("Sortie enregistrée.")).toBeVisible()
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ lines: [{ itemId: "item-1", quantity: "0.5" }] }))
  })

  it("uses the selected location's stock, prevents duplicate serials and preserves both batch and expiry", async () => {
    const options = jest.mocked(loadCommercialAgentTraceOptions)
    const dispatch = jest.mocked(dispatchCommercialAgentStock)
    const traces = ["SN-1", "SN-2"].map(serialNumber => ({ serialNumber, batchNumber: "B01", expiryDate: "2027-06-12", quantity: "1" }))
    options.mockResolvedValueOnce({ success: true, data: traces, error: null, status: 200 })
    dispatch.mockResolvedValueOnce({ success: true, data: { id: "load-1" }, error: null, status: 200 })
    renderWorkspace({
      ...fixture,
      capabilities: { ...fixture.capabilities, dispatch: true, intake: false },
      items: [{
        id: "item-1", sku: "KIT", nameEn: "Kit", nameFr: "Coffret", unitLabel: "ct", baseUnit: "pc", conversionRate: "12",
        trackSerialNumbers: true, trackBatches: true, trackExpiry: true,
      }],
    }, "fr")
    const panel = within(screen.getByRole("tabpanel", { name: "Sorties de marchandises" }))
    const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })
    change(panel.getByLabelText("Agent"), "agent-1")
    change(panel.getByLabelText("Site de départ"), "site-1")
    change(panel.getByLabelText("Référence du bordereau papier"), "LOAD-8")
    expect(panel.getByLabelText("Référence de l’accusé de réception")).toBeRequired()
    change(panel.getByLabelText("Référence de l’accusé de réception"), "ACK-8")
    change(panel.getByLabelText("Notes de sortie"), "Remis au quai 1")
    change(panel.getByLabelText("Produit"), "item-1")
    const first = await panel.findByLabelText("Stock disponible")
    expect(options).toHaveBeenCalledWith({ locationId: "site-1", itemId: "item-1" })
    expect(panel.getByLabelText("Quantité")).toHaveAttribute("readonly")
    expect(panel.getByText("1 ct = 12 pc")).toBeVisible()
    expect(panel.queryByText(/Convertir depuis/)).toBeNull()
    change(first, (within(first).getByRole("option", { name: /SN-1.*B01.*2027-06-12/ }) as HTMLOptionElement).value)
    fireEvent.click(panel.getByRole("button", { name: "Ajouter un produit" }))
    change(panel.getAllByLabelText("Produit")[1], "item-1")
    const second = panel.getAllByLabelText("Stock disponible")[1]
    expect(within(second).queryByRole("option", { name: /SN-1/ })).not.toBeInTheDocument()
    change(second, (within(second).getByRole("option", { name: /SN-2/ }) as HTMLOptionElement).value)
    fireEvent.click(panel.getByRole("button", { name: "Enregistrer la sortie" }))
    expect(await panel.findByText("Sortie enregistrée.")).toBeVisible()
    expect(dispatch).toHaveBeenCalledWith({
      agentId: "agent-1", sourceLocationId: "site-1", businessDate: fixture.businessDate, reference: "LOAD-8",
      acknowledgement: "ACK-8", notes: "Remis au quai 1",
      lines: traces.map(trace => ({ itemId: "item-1", ...trace })),
    })
  })

  it.each(["en", "fr"] as const)("retains a timely sale when a rejected return expires (%s)", async locale => {
    const copy = commercialAgentsCopy[locale]
    const submit = jest.mocked(submitCommercialAgentSettlement)
    submit.mockResolvedValueOnce({ success: true, data: { id: "corrected" }, error: null, status: 200 })
    const slip = fixture.dispatches[0]
    const day = slip.businessDate
    renderWorkspace({
      ...fixture,
      dispatches: [{ ...slip, lines: [{ ...slip.lines[0], batchNumber: "LOT-1", expiryDate: day, availableQuantity: "0" }] }],
      settlements: [{
        id: "old", agentId: "agent-1", locationId: "site-1", businessDate: day, reference: "YESTERDAY",
        declaredCash: "745.55", countedCash: "745.55", cashReceiptReference: "CASH-1", salesTotal: "745.55",
        referenceTotal: "750", currency: "XAF", status: "REJECTED", awaitingCorrection: true, exceptionNote: null,
        reviewNote: "Return expired before inspection", submittedById: "cashier-1", createdAt: day + "T16:00:00Z",
        lines: [{ id: "held", dispatchLineId: "line-1", sku: "BREAD", itemName: "Bread", soldQuantity: "3",
          saleableQuantity: "2", missingQuantity: "0", damagedQuantity: "0", lineAmount: "745.55" }],
      }],
    }, locale)
    const panel = within(screen.getByRole("tabpanel", { name: copy.settlements }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change(copy.agent, "agent-1")
    change(copy.register, "shift-1")
    change(copy.correction, "old")
    change(copy.paperReference, "REVIEW-1")
    fireEvent.click(panel.getByRole("checkbox", { name: /LOT-1/ }))
    expect(panel.getByText(copy.retainedSale)).toBeVisible()
    for (const [label, value] of [[copy.businessDate, day], [copy.sold, "3"], [copy.salesAmount + " (XAF)", "745.55"]]) {
      expect(panel.getByLabelText(label)).toHaveAttribute("readonly")
      expect(panel.getByLabelText(label)).toHaveValue(value)
    }
    expect(panel.queryByLabelText(copy.saleable)).toBeNull()
    change(copy.expired, "3")
    expect(panel.getByRole("button", { name: copy.saveSettlement })).toBeDisabled()
    change(copy.expired, "2")
    change(copy.declared + " (XAF)", "745.55")
    change(copy.varianceReason, "Original discount, returned goods expired")
    fireEvent.click(panel.getByLabelText(copy.inspected))
    fireEvent.click(panel.getByRole("button", { name: copy.saveSettlement }))
    expect(await panel.findByText(copy.savedSettlement)).toBeVisible()
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      replacesId: "old", businessDate: day, cashReceiptReference: "CASH-1", countedCash: "745.55",
      lines: [expect.objectContaining({ dispatchLineId: "line-1", soldQuantity: "3", expiredQuantity: "2",
        saleableQuantity: "0", lineAmount: "745.55" })],
    }))
  })

  it("preserves a rejected receipt, records individual serial outcomes and takes a single product total", async () => {
    const submit = jest.mocked(submitCommercialAgentSettlement)
    submit.mockResolvedValueOnce({ success: true, data: { id: "corrected" }, error: null, status: 200 })
    const original = fixture.dispatches[0]
    renderWorkspace({
      ...fixture, agents: [{ ...fixture.agents[0], isActive: false }],
      dispatches: [{ ...original, lines: ["A", "B", "C"].map(serialNumber => ({
        ...original.lines[0], id: serialNumber, serialNumber, batchNumber: "LOT-" + serialNumber,
        expiryDate: serialNumber === "C" ? "2026-12-14" : "2026-12-20", availableQuantity: "0", remainingQuantity: "1",
      })) }],
      settlements: [{
        id: "rejected", agentId: "agent-1", locationId: "site-1", businessDate: "2026-12-15", reference: "DAY-8",
        declaredCash: "500", countedCash: "500", cashReceiptReference: "RCPT-19", salesTotal: "500", referenceTotal: "500", currency: "XAF",
        status: "REJECTED", awaitingCorrection: true, exceptionNote: null, reviewNote: "Check returned serial C", submittedById: "cashier-1",
        lines: ["A", "B", "C"].map(id => ({
          id: "rejected-" + id, dispatchLineId: id, sku: "BREAD", itemName: "Bread",
          soldQuantity: id === "C" ? "0" : "1", saleableQuantity: "0", missingQuantity: "0", damagedQuantity: id === "C" ? "1" : "0",
          lineAmount: id === "C" ? "0" : "250",
        })),
      }],
    })
    const panel = within(screen.getByRole("tabpanel", { name: "Daily settlement" }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Agent", "agent-1")
    change("POS session", "shift-1")
    expect(panel.queryByRole("checkbox", { name: /bread.*lot-c/i })).not.toBeInTheDocument()
    change("Correct a rejected settlement", "rejected")
    expect(panel.getByLabelText("Existing cash receipt reference")).toHaveAttribute("readonly")
    expect(panel.getByLabelText("Counted cash (XAF)")).toHaveValue("500")
    change("Paper slip reference", "DAY-9")
    fireEvent.click(panel.getByRole("checkbox", { name: /bread.*lot-c/i }))
    expect(within(panel.getByLabelText("Outcome · C")).queryByRole("option", { name: "Sold" })).not.toBeInTheDocument()
    change("Outcome · A", "soldQuantity")
    change("Outcome · C", "missingQuantity")
    expect(panel.getByText(/Preserve the original return quantity/)).toBeVisible()
    change("Outcome · C", "expiredQuantity")
    fireEvent.click(panel.getByLabelText("I inspected and counted all returns."))
    change("Outcome · B", "soldQuantity")
    expect(panel.getByLabelText("I inspected and counted all returns.")).not.toBeChecked()
    change("Sales total (XAF)", "500")
    change("Declared cash (XAF)", "500")
    change("Reason for discrepancy", "Serial C expired")
    fireEvent.click(panel.getByLabelText("I inspected and counted all returns."))
    fireEvent.click(panel.getByRole("button", { name: "Record settlement" }))
    expect(await panel.findByText("Settlement recorded.")).toBeVisible()
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      replacesId: "rejected", reference: "DAY-9", inspected: true, cashReceiptReference: "RCPT-19", countedCash: "500",
      lines: [
        expect.objectContaining({ dispatchLineId: "A", soldQuantity: "1", lineAmount: "250" }),
        expect.objectContaining({ dispatchLineId: "B", soldQuantity: "1", lineAmount: "250" }),
        expect.objectContaining({ dispatchLineId: "C", soldQuantity: "0", expiredQuantity: "1", damagedQuantity: "0", lineAmount: "0" }),
      ],
    }))
  })

  it("saves a supervisor and site assignment against the original revision", async () => {
    const save = jest.mocked(saveCommercialAgentAssignment)
    save.mockResolvedValueOnce({ success: true, data: { id: "v2" }, error: null, status: 200 })
    renderWorkspace({
      ...fixture, capabilities: { ...fixture.capabilities, intake: false, updateAgent: true },
      supervisors: [{ id: "manager", name: "Lee" }],
      locations: [...fixture.locations, { id: "no-pos", name: "Dispatch only", code: "DEPOT", canDispatch: true, canSettle: false }],
      agents: [{ ...fixture.agents[0], assignments: [{ id: "v1", effectiveAt: "2026-12-01T07:00:00Z", contact: "Desk 2",
        sourceLocationId: null, locationId: null, supervisorId: null }] }],
    })
    const panel = within(screen.getByRole("tabpanel", { name: "Agents" }))
    fireEvent.click(panel.getByText("Assignment and history"))
    expect(within(panel.getByLabelText("Designated sales point")).queryByRole("option", { name: "Dispatch only" })).toBeNull()
    expect(within(panel.getByLabelText("Authorized dispatch source")).getByRole("option", { name: "Dispatch only" })).toBeInTheDocument()
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Contact information", "Desk 4")
    change("Responsible supervisor", "manager")
    change("Designated sales point", "site-1")
    change("Authorized dispatch source", "site-1")
    fireEvent.click(panel.getByRole("button", { name: "Save assignment" }))
    expect(await panel.findByText("Assignment saved.")).toBeVisible()
    expect(save).toHaveBeenCalledWith({
      agentId: "agent-1", previousAssignmentId: "v1", contact: "Desk 4", supervisorId: "manager", locationId: "site-1", sourceLocationId: "site-1",
    })
  })

  it("does not allow a recalled serial to be sold or restocked and gives expiry priority", () => {
    const original = fixture.dispatches[0]
    renderWorkspace({
      ...fixture, dispatches: [{ ...original, lines: ["A", "B"].map(serialNumber => ({
        ...original.lines[0], id: serialNumber, serialNumber, batchNumber: "HOLD-LOT", recalled: true,
        expiryDate: serialNumber === "A" ? "2026-12-20" : "2026-12-14", availableQuantity: "1", remainingQuantity: "1",
      })) }],
    })
    const panel = within(screen.getByRole("tabpanel", { name: "Daily settlement" }))
    fireEvent.change(panel.getByLabelText("Agent"), { target: { value: "agent-1" } })
    fireEvent.click(panel.getByRole("checkbox", { name: /bread.*recalled batch/i }))
    const outcomes = (serial: string) => within(panel.getByLabelText("Outcome · " + serial)).getAllByRole("option").map(option => option.textContent)
    expect(outcomes("A")).toEqual(["Still with agent", "Damaged", "Quality rejected", "Missing"])
    expect(outcomes("B")).toEqual(["Still with agent", "Expired", "Missing"])
  })

  it("reserves goods awaiting inspection without certifying an inspection", async () => {
    const submit = jest.mocked(submitCommercialAgentSettlement)
    submit.mockResolvedValueOnce({ success: true, data: { id: "held" }, error: null, status: 200 })
    renderWorkspace(fixture)
    const panel = within(screen.getByRole("tabpanel", { name: "Daily settlement" }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Agent", "agent-1")
    change("POS session", "shift-1")
    change("Paper slip reference", "HOLD-2")
    fireEvent.click(panel.getByRole("checkbox", { name: /bread.*load-7/i }))
    change("Awaiting inspection", "2")
    change("Supporting document reference", "DOC-2")
    change("Reason for discrepancy", "Waiting for product inspector")
    change("Declared cash (XAF)", "0")
    change("Counted cash (XAF)", "0")
    expect(panel.queryByLabelText(/I inspected/)).not.toBeInTheDocument()
    fireEvent.click(panel.getByRole("button", { name: "Record settlement" }))
    expect(await panel.findByText("Settlement recorded.")).toBeVisible()
    expect(submit.mock.calls[0][0]).not.toHaveProperty("inspected")
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      evidenceReference: "DOC-2", lines: [expect.objectContaining({ awaitingQuantity: "2", saleableQuantity: "0" })],
    }))
  })

  it("keeps uninspected intake distinct and requires supporting evidence on a quality rejection", async () => {
    const submit = jest.mocked(submitCommercialAgentSettlement)
    submit.mockResolvedValueOnce({ success: true, data: { id: "hold" }, error: null, status: 200 })
    renderWorkspace({
      ...fixture, agents: [{ ...fixture.agents[0], assignments: [{ id: "v1", effectiveAt: "2026-12-01T07:00:00Z", contact: null,
        sourceLocationId: null, locationId: "site-1", supervisorId: null }] }],
      sessions: [...fixture.sessions, { id: "shift-2", locationId: "site-2", sessionNumber: "REG-99" }],
    })
    const panel = within(screen.getByRole("tabpanel", { name: "Daily settlement" }))
    const change = (label: string, value: string) => fireEvent.change(panel.getByLabelText(label), { target: { value } })
    change("Agent", "agent-1")
    expect(panel.queryByRole("option", { name: /REG-99/ })).not.toBeInTheDocument()
    change("POS session", "shift-1")
    change("Paper slip reference", "HOLD-1")
    fireEvent.click(panel.getByRole("checkbox", { name: /bread.*load-7/i }))
    change("Awaiting inspection", "3")
    expect(panel.queryByLabelText(/I inspected/)).not.toBeInTheDocument()
    expect(panel.getByLabelText("Supporting document reference")).toBeRequired()
    change("Quality rejected", "1")
    change("Supporting document reference", "INSPECT-101")
    change("Reason for discrepancy", "Quarantine pending inspection")
    change("Declared cash (XAF)", "0")
    change("Counted cash (XAF)", "0")
    fireEvent.click(panel.getByRole("checkbox", { name: /I inspected/ }))
    fireEvent.click(panel.getByRole("button", { name: "Record settlement" }))
    expect(await panel.findByText("Settlement recorded.")).toBeVisible()
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      evidenceReference: "INSPECT-101", inspected: true,
      lines: [expect.objectContaining({ qualityQuantity: "1", awaitingQuantity: "3", damagedQuantity: "0", saleableQuantity: "0" })],
    }))
  })

  it("restricts suspension to authorized staff and sends the last decision reviewed", async () => {
    const update = jest.mocked(updateCommercialAgentActivity)
    update.mockResolvedValueOnce({ success: true, data: { id: "agent-1" }, error: null, status: 200 })
    const workspace = {
      ...fixture, capabilities: { ...fixture.capabilities, intake: false },
      agents: [{ ...fixture.agents[0], lastActivity: { id: "v1", actorId: "manager", createdAt: "2026-12-14T12:00:00Z", reason: "On duty" } }],
    }
    const { rerender } = renderWorkspace(workspace)
    const panel = within(screen.getByRole("tabpanel", { name: "Agents" }))
    expect(panel.queryByRole("button", { name: /Suspend/ })).not.toBeInTheDocument()
    const authorized = { ...workspace, capabilities: { ...workspace.capabilities, updateAgent: true } }
    loadWorkspace.mockResolvedValueOnce({ success: true, data: authorized, error: null, status: 200 })
    rerender(<CommercialAgentsWorkspace locale="en" workspace={authorized} />)
    fireEvent.click(panel.getByRole("button", { name: /Suspend.*Alex/ }))
    const confirm = panel.getByRole("button", { name: "Confirm suspension" })
    expect(confirm).toBeDisabled()
    expect(panel.getByText(/Outstanding goods and cash can still be settled/)).toBeVisible()
    fireEvent.change(panel.getByLabelText("Reason for status change"), { target: { value: "  Away  " } })
    fireEvent.click(confirm)
    expect(await panel.findByText("Agent status updated.")).toBeVisible()
    expect(update).toHaveBeenCalledWith({ agentId: "agent-1", previousActivityId: "v1", reason: "Away", isActive: false })
  })

  it("presents a submitting cashier's history without their own review controls", () => {
    renderWorkspace({
      ...fixture,
      capabilities: { ...fixture.capabilities, intake: false, review: true },
      settlements: [{
        id: "settlement-1", agentId: "agent-1", locationId: "site-1", businessDate: "2026-12-15", reference: "DAY-8",
        declaredCash: "500", countedCash: "500", cashReceiptReference: "RCPT-19", salesTotal: "500", referenceTotal: "500", currency: "XAF",
        status: "SUBMITTED", exceptionNote: null, reviewNote: null, submittedById: "cashier-1", lines: [],
      }],
    }, "fr")

    const panel = within(screen.getByRole("tabpanel", { name: "Historique" }))
    fireEvent.click(panel.getByText(/DAY-8 · Alex/))
    expect(panel.getByText("Un autre utilisateur autorisé doit contrôler ce rapprochement.")).toBeVisible()
    expect(panel.queryByLabelText("Décision de contrôle")).not.toBeInTheDocument()
  })
})

describe("Agent product summary", () => {
  const original = fixture.dispatches[0]
  const slip = (id: string, available: string, price = "500") => ({
    ...original, reference: id, id,
    lines: [{ ...original.lines[0], id, quantity: available, availableQuantity: available, remainingQuantity: available, unitPrice: price }],
  })
  const today = fixture.businessDate

  it("requires a reason for a zero-value sale even at a zero reference price", () => {
    const [product] = groupForSettlement([slip("A", "10", "0")], "agent-1", today)
    const preview = allocateProduct(product, { quantities: { untracked: { soldQuantity: "2" } }, amount: "0" }, today)
    expect(preview.exception).toBe(true)
  })

  it("does not redistribute an expired serial's original sale into a fresh lot or allow a new sale", () => {
    const day = original.businessDate
    const dispatch = { ...original, lines: ["A", "B"].map(id => ({
      ...original.lines[0], id, serialNumber: id, expiryDate: id === "A" ? day : today, availableQuantity: "1",
    })) }
    const correction: CommercialAgentWorkspace["settlements"][number] = {
      id: "old", agentId: "agent-1", locationId: "site-1", businessDate: day, reference: "DAY-1",
      declaredCash: "450", countedCash: "450", cashReceiptReference: "RCPT-1", salesTotal: "450", referenceTotal: "500",
      currency: "XAF", status: "REJECTED", exceptionNote: null, reviewNote: "Check serial", submittedById: "cashier-1",
      lines: ["A", "B"].map(id => ({ id: "held-" + id, dispatchLineId: id, sku: "BREAD", itemName: "Bread",
        soldQuantity: "1", saleableQuantity: "0", missingQuantity: "0", damagedQuantity: "0", lineAmount: id === "A" ? "200" : "250" })),
    }
    const [expired, fresh] = groupForSettlement([dispatch], "agent-1", day, correction, today)
    expect(allocateProduct(expired, { quantities: {}, amount: "" }, today).allocations[0].line)
      .toMatchObject({ dispatchLineId: "A", soldQuantity: "1", lineAmount: "200" })
    expect(allocateProduct(fresh, { quantities: { B: { soldQuantity: "1" } }, amount: "230" }, today).sales).toBe(BigInt(23000))
    const [normal] = groupForSettlement([dispatch], "agent-1", day, undefined, today)
    expect(allocateProduct(normal, { quantities: { A: { soldQuantity: "1" } }, amount: "250" }, today).invalid).toBe(true)
  })

  it("allocates repeated top-ups in slip order, preserving quantities and cents without blending prices", () => {
    const groups = groupForSettlement([slip("B", "40"), slip("C", "10", "550"), slip("A", "60")], "agent-1", today)
    expect(groups).toHaveLength(2)
    const result = allocateProduct(groups[0], {
      quantities: { untracked: { soldQuantity: "75", saleableQuantity: "20", expiredQuantity: "1", damagedQuantity: "2", missingQuantity: "2" } },
      amount: "37500,01",
    }, today)
    expect(result.allocations.map(({ line }) => line)).toEqual([
      { dispatchLineId: "A", soldQuantity: "60", saleableQuantity: "0", expiredQuantity: "0", damagedQuantity: "0", qualityQuantity: "0", awaitingQuantity: "0", missingQuantity: "0", lineAmount: "30000.01" },
      { dispatchLineId: "B", soldQuantity: "15", saleableQuantity: "20", expiredQuantity: "1", damagedQuantity: "2", qualityQuantity: "0", awaitingQuantity: "0", missingQuantity: "2", lineAmount: "7500" },
    ])
    expect(result).toMatchObject({ expected: BigInt(3750000), remaining: BigInt(0), exception: true, returns: true, invalid: false })
  })

  it("uses exact cents for fractional quantities, blocks over-allocation, and leaves partial stock open", () => {
    const [product] = groupForSettlement([slip("A", "0.005", "1"), slip("B", "0.020", "1")], "agent-1", today)
    const preview = (soldQuantity: string) => allocateProduct(product, { quantities: { untracked: { soldQuantity } }, amount: "0.02" }, today)
    const result = preview("0,010")
    expect(result.allocations.map(({ line }) => line.lineAmount)).toEqual(["0.01", "0.01"])
    expect(result).toMatchObject({ remaining: BigInt(15), exception: false, invalid: false })
    expect(preview("0.026").invalid).toBe(true)
    expect(preview("0").amountWithoutSale).toBe(true)
    expect(groupForSettlement([slip("A", "0.001", "1"), slip("B", "0.020", "1")], "agent-1", today)[0].key).not.toBe(product.key)
  })
})
