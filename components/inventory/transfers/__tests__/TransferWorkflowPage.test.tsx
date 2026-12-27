import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TransferWorkflowPage } from "../TransferWorkflowPage"
import { receiptSelection } from "../TransferTrackingFields"
import type { TransferTrackingRow } from "@/types/transferLifecycle"
import en from "@/messages/en.json"
import fr from "@/messages/fr.json"

jest.mock("../TransferDamagePanel", () => ({ TransferDamagePanel: () => null }))
jest.mock("../TransferShortagePanel", () => ({ TransferShortagePanel: () => null }))
jest.mock("../TransferCustodyPanel", () => ({ TransferCustodyPanel: () => <p>Custody review panel</p> }))
jest.mock("lucide-react", () => ({ ArrowLeft: () => null, ArrowRight: () => null, CheckCircle2: () => null, RefreshCw: () => null, Truck: () => null }))
jest.mock("@/i18n/routing", () => ({ pickLocale: (locale: string) => locale, localizePath: (path: string, locale: string) => "/" + locale + path }))
let mockLocale = "en"
const mockMutate = jest.fn()
let mockQuery: any
jest.mock("@/hooks/useTransferLifecycle", () => ({
  useTransferWorkflow: () => mockQuery,
  useTransferCommand: () => ({ mutateAsync: mockMutate, reset: jest.fn(), isPending: false, isError: false }),
}))
jest.mock("next-intl", () => ({
  useLocale: () => mockLocale,
  useTranslations: (namespace: string) => {
    const lookup = (key: string) => (namespace.endsWith(".tracking") ? "tracking." + key : key).split(".").reduce((value: any, part) => value?.[part], (mockLocale === "fr" ? fr : en).inventoryTransferLifecycle)
    const translate = (key: string, values: Record<string, string | number> = {}) => String(lookup(key)).replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
    translate.has = (key: string) => Boolean(lookup(key))
    return translate
  },
}))
beforeEach(() => {
  jest.clearAllMocks(); mockLocale = "en"; mockMutate.mockResolvedValue({})
  mockQuery = { refetch: jest.fn(), data: { allowedOperations: ["RECEIVE"], history: [], transfer: {
    id: "transfer", organizationId: "org", status: "IN_TRANSIT", transferNumber: "TR-1",
    fromLocationId: "source", toLocationId: "destination", fromLocation: { name: "Warehouse" }, toLocation: { name: "Shop" },
    createdAt: "2026-09-12T10:00:00Z", updatedAt: "2026-09-12T10:01:00Z",
    lines: [{ id: "line", item: { name: "Test item", sku: "SKU" }, requestedQuantity: 5, shippedQuantity: 5, receivedQuantity: 2 }],
  } } }
})
it.each(["en", "fr"])("renders a routed %s receiving form and requires actual quantities and destination confirmation", async locale => {
  mockLocale = locale
  const copy = (locale === "fr" ? fr : en).inventoryTransferLifecycle
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: copy.operation.RECEIVE }))
  const form = screen.getByRole("region", { name: copy.operation.RECEIVE })
  const save = within(form).getByRole("button", { name: copy.operation.RECEIVE })
  const input = within(form).getByRole("spinbutton")
  expect(save).toBeDisabled()
  await userEvent.type(input, "2")
  expect(save).toBeDisabled()
  await userEvent.click(within(form).getByRole("checkbox"))
  expect(save).toBeEnabled()
  await userEvent.click(save)
  await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({
    operation: "RECEIVE", locationId: "destination", lines: [{ lineId: "line", quantity: 2 }],
    expectedUpdatedAt: "2026-09-12T10:01:00.000Z",
  })))
})
it.each(["4", "-1", "0.0001"])("blocks invalid quantity %s", async quantity => {
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(screen.getByRole("button", { name: "Record receipt" }))
  const form = screen.getByRole("region", { name: "Record receipt" })
  await userEvent.type(within(form).getByRole("spinbutton"), quantity)
  await userEvent.click(within(form).getByRole("checkbox"))
  expect(within(form).getByRole("button", { name: "Record receipt" })).toBeDisabled()
  expect(within(form).getByRole("alert")).toBeInTheDocument()
  expect(mockMutate).not.toHaveBeenCalled()
})
it("retains receipt quantities when saving fails", async () => {
  mockMutate.mockRejectedValue(new Error("Connection lost"))
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(screen.getByRole("button", { name: "Record receipt" }))
  const form = screen.getByRole("region", { name: "Record receipt" })
  await userEvent.type(within(form).getByRole("spinbutton"), "2")
  await userEvent.click(within(form).getByRole("checkbox"))
  await userEvent.click(within(form).getByRole("button", { name: "Record receipt" }))
  await waitFor(() => expect(mockMutate).toHaveBeenCalled())
  expect(within(form).getByRole("spinbutton")).toHaveValue(2)
})
it("shows a retryable error instead of an endless loading state", async () => {
  mockQuery = { isError: true, error: new Error("Transfer not found"), refetch: jest.fn() }
  render(<TransferWorkflowPage organizationId="org" transferId="missing" />)
  expect(screen.getByRole("alert")).toHaveTextContent("Transfer not found")
  await userEvent.click(screen.getByRole("button", { name: "Try again" }))
  expect(mockQuery.refetch).toHaveBeenCalled()
})
it("does not expose actions when the server grants none", () => {
  mockQuery.data.allowedOperations = []
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  expect(screen.queryByRole("button", { name: "Record receipt" })).not.toBeInTheDocument()
})

it("keeps the reviewed revision when a background refresh arrives during receipt entry", async () => {
  const view = render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(screen.getByRole("button", { name: "Record receipt" }))
  const form = screen.getByRole("region", { name: "Record receipt" })
  await userEvent.type(within(form).getByRole("spinbutton"), "1")
  await userEvent.click(within(form).getByRole("checkbox"))
  mockQuery.data.transfer.updatedAt = "2026-09-12T10:05:00Z"
  view.rerender(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(within(form).getByRole("button", { name: "Record receipt" }))
  await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({ expectedUpdatedAt: "2026-09-12T10:01:00.000Z" })))
})

it.each(["en", "fr"])("shows reviewed draft correction instead of a broken dispatch action in %s", async locale => {
  mockLocale = locale
  const copy = (locale === "fr" ? fr : en).inventoryTransferLifecycle
  mockQuery.data.transfer.status = "APPROVED"
  mockQuery.data.transfer.lines[0].receivedQuantity = 0
  mockQuery.data.blockingIssue = "RECORDED_QUANTITIES"
  mockQuery.data.allowedOperations = ["RETURN_TO_DRAFT"]
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  expect(screen.getAllByText(copy.needsCorrection)).toHaveLength(2)
  expect(screen.queryByRole("button", { name: copy.operation.DISPATCH })).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: copy.operation.RETURN_TO_DRAFT }))
  const form = screen.getByRole("region", { name: copy.operation.RETURN_TO_DRAFT })
  const save = within(form).getByRole("button", { name: copy.operation.RETURN_TO_DRAFT })
  expect(save).toBeDisabled()
  await userEvent.click(within(form).getByRole("checkbox"))
  expect(save).toBeDisabled()
  await userEvent.type(within(form).getByRole("textbox"), "No goods left; seed error")
  await userEvent.click(save)
  expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({ operation: "RETURN_TO_DRAFT", confirmNoMovement: true, notes: "No goods left; seed error" }))
})
it("requires a fresh review after an explicit refresh", async () => {
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(screen.getByRole("button", { name: "Record receipt" }))
  await userEvent.click(screen.getByRole("button", { name: "Refresh transfer" }))
  expect(screen.queryByRole("region", { name: "Record receipt" })).not.toBeInTheDocument()
  expect(mockQuery.refetch).toHaveBeenCalled()
  mockQuery.data.transfer.updatedAt = "2026-09-12T10:05:00Z"
  await userEvent.click(screen.getByRole("button", { name: "Record receipt" }))
  const form = screen.getByRole("region", { name: "Record receipt" })
  await userEvent.type(within(form).getByRole("spinbutton"), "1")
  await userEvent.click(within(form).getByRole("checkbox"))
  await userEvent.click(within(form).getByRole("button", { name: "Record receipt" }))
  expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({ expectedUpdatedAt: "2026-09-12T10:05:00.000Z" }))
})
it("submits valid dispatch with the reviewed revision and source confirmation", async () => {
  mockQuery.data.transfer.status = "APPROVED"
  mockQuery.data.allowedOperations = ["DISPATCH", "CANCEL"]
  mockQuery.data.transfer.lines[0].shippedQuantity = 0
  mockQuery.data.transfer.lines[0].receivedQuantity = 0
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(screen.getByRole("button", { name: "Dispatch items" }))
  const form = screen.getByRole("region", { name: "Dispatch items" })
  const save = within(form).getByRole("button", { name: "Dispatch items" })
  expect(save).toBeDisabled()
  await userEvent.click(within(form).getByRole("checkbox"))
  await userEvent.click(save)
  expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({ operation: "DISPATCH", locationId: "source", expectedUpdatedAt: "2026-09-12T10:01:00.000Z" }))
})

it.each(["en", "fr"])("identifies a blocked tracked SKU before dispatch in %s", locale => {
  mockLocale = locale
  const copy = (locale === "fr" ? fr : en).inventoryTransferLifecycle
  mockQuery.data.transfer.status = "APPROVED"
  mockQuery.data.transfer.lines[0].item.trackSerialNumbers = true
  mockQuery.data.allowedOperations = ["CANCEL"]
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  expect(screen.getByText(copy.custody.hold.replace("{items}", "SKU"))).toBeVisible()
  expect(screen.queryByRole("button", { name: copy.operation.DISPATCH })).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: copy.operation.CANCEL })).toBeVisible()
})

it("directs an operator with movement-only access to an independent approver", () => {
  const copy = en.inventoryTransferLifecycle
  mockQuery.data.transfer.status = "SUBMITTED"
  mockQuery.data.allowedOperations = ["CANCEL"]
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  expect(screen.getByText(copy.independentApproval)).toBeVisible()
  expect(screen.queryByRole("button", { name: copy.operation.APPROVE })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: copy.operation.REJECT })).not.toBeInTheDocument()
})

it.each(["current", "retained"])("routes a line with %s tracking evidence to review while the ordinary remainder can still be received", async evidence => {
  if (evidence === "retained") mockQuery.data.retainedCustodyLineIds = ["tracked"]
  mockQuery.data.transfer.lines.push({
    id: "tracked", item: { name: "Lot item", sku: "LOT", trackBatches: evidence === "current" },
    requestedQuantity: 3, shippedQuantity: 3, receivedQuantity: 0,
  })
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  expect(screen.getByText("Custody review panel")).toBeVisible()
  await userEvent.click(screen.getByRole("button", { name: en.inventoryTransferLifecycle.operation.RECEIVE }))
  expect(screen.getAllByRole("spinbutton")).toHaveLength(1)
  expect(screen.getByRole("spinbutton")).toHaveAccessibleName(/Test item/)
})

it("requires distinct selected identities before a tracked submission", async () => {
  const { transfer } = mockQuery.data
  transfer.status = "DRAFT"
  Object.assign(transfer.lines[0], { requestedQuantity: 2, shippedQuantity: 0, receivedQuantity: 0 })
  Object.assign(transfer.lines[0].item, { trackSerialNumbers: true, trackBatches: true, trackExpiry: true })
  mockQuery.data.trackedDispatchEnabled = true
  mockQuery.data.allowedOperations = ["SUBMIT"]
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  const label = en.inventoryTransferLifecycle.operation.SUBMIT
  await userEvent.click(screen.getByRole("button", { name: label }))
  const form = within(screen.getByRole("region", { name: label }))
  await userEvent.type(form.getByLabelText("Lot number"), "LOT")
  await userEvent.type(form.getByLabelText("Expiry date"), "2030-01-01")
  const serials = form.getByLabelText("Serial numbers, one per line")
  await userEvent.type(serials, "S1{enter}S1")
  expect(form.getByRole("button", { name: label })).toBeDisabled()
  await userEvent.clear(serials)
  await userEvent.type(serials, "S1{enter}S2")
  await userEvent.click(form.getByRole("button", { name: label }))
  await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({
    operation: "SUBMIT", lines: [{ lineId: "line", quantity: 2, allocations: [
      { quantity: 2, serialNumbers: ["S1", "S2"], batchNumber: "LOT", expiryDate: "2030-01-01" },
    ] }],
  })))
})

it("receives only selected in-transit identities when new tracked dispatch is paused", async () => {
  const { transfer } = mockQuery.data
  Object.assign(transfer.lines[0], { requestedQuantity: 2, shippedQuantity: 2, receivedQuantity: 1 })
  transfer.lines[0].item.trackSerialNumbers = true
  mockQuery.data.trackedDispatchEnabled = false
  const balances = { lineId: "line", itemId: "item", batchNumber: "LOT", expiryDate: "2030-01-01", currency: "XAF", siteCurrency: "XAF",
    dispatchedQuantity: 1, dispatchedValue: "100.00", sourceQuantity: 1, sourceValue: "100.00", destinationQuantity: 1, destinationValue: "100.00" }
  mockQuery.data.tracking = [
    { ...balances, allocationId: "a", serialNumber: "S1", inTransitQuantity: 0, inTransitValue: "0.00", receivedQuantity: 1, receivedValue: "100.00" },
    { ...balances, allocationId: "b", serialNumber: "S2", inTransitQuantity: 1, inTransitValue: "100.00", receivedQuantity: 0, receivedValue: "0.00" },
  ]
  render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  const label = en.inventoryTransferLifecycle.operation.RECEIVE
  await userEvent.click(screen.getByRole("button", { name: label }))
  const form = within(screen.getByRole("region", { name: label }))
  expect(form.queryByRole("checkbox", { name: /S1/ })).not.toBeInTheDocument()
  await userEvent.click(form.getByRole("checkbox", { name: /S2/ }))
  await userEvent.click(form.getByRole("checkbox", { name: /Shop/ }))
  await userEvent.click(form.getByRole("button", { name: label }))
  await waitFor(() => expect(mockMutate).toHaveBeenCalledWith(expect.objectContaining({ operation: "RECEIVE",
    lines: [{ lineId: "line", quantity: 1, allocations: [{ quantity: 1, serialNumbers: ["S2"], batchNumber: "LOT", expiryDate: "2030-01-01" }] }],
  })))
})

const nativeLot: TransferTrackingRow = {
  allocationId: "live", lineId: "line", itemId: "item", batchNumber: "LIVE", serialNumber: null,
  expiryDate: "2030-01-01", currency: "XAF", siteCurrency: "XAF", dispatchedQuantity: 1, dispatchedValue: "100.00",
  receivedQuantity: 0, receivedValue: "0.00", inTransitQuantity: 1, inTransitValue: "100.00",
  sourceQuantity: null, sourceValue: null, destinationQuantity: 1, destinationValue: "100.00",
  movements: [{ id: "posted-movement", kind: "DISPATCH", occurredAt: "2026-01-02T00:00:00Z", quantity: 1, value: "100.00" }],
}

it.each(["en", "fr"])("shows held allocation reasons and only authorized site totals in %s, including when no action is available", async locale => {
  mockLocale = locale
  const copy = (locale === "fr" ? fr : en).inventoryTransferLifecycle
  const held = { ...nativeLot, allocationId: "expired", batchNumber: "EXPIRED", receiptHold: "EXPIRED" }
  const mismatch = { ...nativeLot, allocationId: "currency", batchNumber: "FOREIGN", receiptHold: "CURRENCY_CHANGED" }
  mockQuery.data.transfer.lines[0].item.trackBatches = true
  mockQuery.data.tracking = [held, mismatch]
  mockQuery.data.allowedOperations = []
  const view = render(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  const region = within(screen.getByRole("region", { name: copy.tracking.balances }))
  expect(region.getByText(copy.tracking.expiredHold)).toBeVisible()
  expect(region.getByText(copy.tracking.currencyHold)).toBeVisible()
  expect(region.queryByText(/Warehouse/)).not.toBeInTheDocument()
  expect(region.getByText(/Shop/)).toBeVisible()
  expect(region.getAllByText(/posted-movement/)).toHaveLength(2)
  expect(screen.queryByRole("button", { name: copy.operation.RECEIVE })).not.toBeInTheDocument()
  mockQuery.data.tracking.push(nativeLot)
  mockQuery.data.allowedOperations = ["RECEIVE"]
  view.rerender(<TransferWorkflowPage organizationId="org" transferId="transfer" />)
  await userEvent.click(screen.getByRole("button", { name: copy.operation.RECEIVE }))
  const form = within(screen.getByRole("region", { name: copy.operation.RECEIVE }))
  expect(form.getAllByRole("spinbutton")).toHaveLength(1)
  expect(form.getByRole("spinbutton")).toHaveAccessibleName(/LIVE/)
})

it("ignores stale held selections and valid explicit zero lots while validating and submitting eligible quantities", () => {
  const held = { ...nativeLot, allocationId: "held", receiptHold: "EXPIRED" as const }
  const zero = { ...nativeLot, allocationId: "zero", batchNumber: "ZERO" }
  const rows = [held, zero, nativeLot]
  expect(receiptSelection(rows, { held: "1", zero: "0.000", live: "0.625" })).toEqual([{
    lineId: "line", quantity: 0.625, allocations: [{ quantity: 0.625, batchNumber: "LIVE", expiryDate: "2030-01-01" }],
  }])
  expect(receiptSelection(rows, { zero: "0.0000", live: "0.625" })).toBeNull()
})
