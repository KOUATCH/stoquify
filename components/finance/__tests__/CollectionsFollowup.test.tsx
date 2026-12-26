import "@testing-library/jest-dom"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { CollectionsInvoiceFollowup } from "../CollectionsInvoiceFollowup"
import { readCollectionsFollowupAction, saveCollectionsFollowupAction } from "@/actions/finance/collections-followup.actions"
import type { CollectionsFollowupView } from "@/services/finance/collections-followup.contract"

jest.mock("@/actions/finance/collections-followup.actions", () => ({ readCollectionsFollowupAction: jest.fn(), saveCollectionsFollowupAction: jest.fn() }))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key, useLocale: () => "en" }))
const load = jest.mocked(readCollectionsFollowupAction), save = jest.mocked(saveCollectionsFollowupAction)
const props = { scope: { organizationId: "org", userId: "collector" }, customerId: "customer", documentId: "invoice", locale: "en" }
const view: CollectionsFollowupView = {
  available: true, writesPaused: false, invoicePaidByCash: true, customerId: "customer", documentId: "invoice", customerName: "Ada Ltd", documentNumber: "AR-2",
  currency: "XAF", openAmount: "0.00", timezone: "Africa/Douala", businessDate: "2026-06-08", canManage: false, collectors: [],
  followup: { id: "follow", revision: 1, ownerId: "collector", ownerName: "Eva", nextContactDate: "2026-06-08", responseId: "promise", note: "Call buyer" },
  responses: [{ id: "promise", type: "PROMISE_TO_PAY", amount: "100.00", promisedFor: "2026-06-05", eligible: true, reviewReason: null }],
  cash: { byDeadline: "60.00", afterDeadline: "40.00", reversed: "0.00", fulfilledOnTime: false, entries: [], entryCount: 0 }, history: [],
}
const success = { success: true as const, organizationId: "org", actorId: "collector" }
beforeEach(() => {
  jest.clearAllMocks(); sessionStorage.clear()
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: () => "77a3e9c6-e075-4d6f-836a-780071597630" })
  load.mockResolvedValue({ ...success, data: view })
})

it("shows dated settlement facts while withholding manager-only reassignment", async () => {
  render(<CollectionsInvoiceFollowup {...props}/>)
  expect((await screen.findByText("Paid on time")).parentElement).toHaveTextContent("60.00 XAF")
  expect(screen.getByText("Paid late").parentElement).toHaveTextContent("40.00 XAF")
  expect(screen.getByText("Invoice paid")).toBeVisible()
  expect(screen.queryByText("Promise paid in full on time")).toBeNull()
  expect(screen.queryByLabelText("Assigned collector")).toBeNull()
  expect(screen.queryByLabelText("Linked invoice response")).toBeNull()
})

it("shows when the whole promise was paid by the deadline", async () => {
  load.mockResolvedValue({ ...success, data: { ...view, cash: { ...view.cash!, byDeadline: "100.00", afterDeadline: "0.00", fulfilledOnTime: true } } })
  render(<CollectionsInvoiceFollowup {...props}/>)
  expect(await screen.findByText("Promise paid in full on time")).toBeVisible()
  expect(screen.getByText("Paid on time").parentElement).toHaveTextContent("100.00 XAF")
})

it("recovers the same request and expected revision after an uncertain save", async () => {
  save.mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({ ...success, data: { id: "follow", revision: 2, replayed: true } })
  const first = render(<CollectionsInvoiceFollowup {...props}/>)
  const form = await screen.findByRole("form", { name: "Update invoice follow-up" })
  fireEvent.change(screen.getByLabelText("Follow-up note"), { target: { value: "Called after Monday payment" } })
  fireEvent.submit(form)
  await screen.findByRole("button", { name: "Retry the saved follow-up" })
  expect(save).toHaveBeenCalledTimes(1)
  first.unmount()
  render(<CollectionsInvoiceFollowup {...props}/>)
  fireEvent.click(await screen.findByRole("button", { name: "Retry the saved follow-up" }))
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
  expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
  expect(save.mock.calls[0][0]).toMatchObject({ expectedRevision: 1, ownerId: "collector", responseId: "promise", documentId: "invoice" })
})

it("shows retained follow-up after writes are paused", async () => {
  load.mockResolvedValue({ ...success, data: { ...view, writesPaused: true } })
  render(<CollectionsInvoiceFollowup {...props}/>)
  expect(await screen.findByText("Follow-up updates are paused.")).toBeVisible()
  expect(screen.queryByRole("button", { name: "Save follow-up" })).toBeNull()
  expect(screen.getByText(/Eva.*Next contact/)).toBeVisible()
})
