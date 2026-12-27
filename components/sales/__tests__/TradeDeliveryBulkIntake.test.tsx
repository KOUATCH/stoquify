/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { createReviewedDeliveryBulkDraftAction, previewDeliveryBulkIntakeAction, recoverReviewedDeliveryBulkDraftAction } from "@/actions/order-to-cash/delivery-bulk-intake.actions"
import { DELIVERY_BULK_HEADER } from "@/services/order-to-cash/delivery-bulk-intake.contracts"
import { TradeDeliveryBulkIntake } from "../TradeDeliveryBulkIntake"

jest.mock("@/actions/order-to-cash/delivery-bulk-intake.actions", () => ({
  previewDeliveryBulkIntakeAction: jest.fn(), createReviewedDeliveryBulkDraftAction: jest.fn(), recoverReviewedDeliveryBulkDraftAction: jest.fn(),
}))

const text = `${DELIVERY_BULK_HEADER}\nfixture-order\tfixture-customer\tfixture-item\tbox\t2`

test("shows the scoped hold in French and clears it when the paste changes", async () => {
  jest.mocked(previewDeliveryBulkIntakeAction).mockResolvedValue({ success: true, error: null, status: 200, data: {
    locationId: "site", currency: "XAF", unassigned: [], orders: [{
      reference: "fixture-order", customerCode: "fixture-customer", customerName: "Client de test",
      ready: false, priceRevision: null, rows: [{
        line: 2, reference: "fixture-order", customerCode: "fixture-customer", sku: "fixture-item", unit: "box", quantity: "2", issues: ["UNIT"],
      }],
    }],
  } })
  render(<TradeDeliveryBulkIntake locationId="site" locale="fr" />)
  fireEvent.click(screen.getByText("Vérifier des commandes collées"))
  const input = screen.getByLabelText("Tableau des commandes séparé par tabulations")
  fireEvent.change(input, { target: { value: text } })
  fireEvent.click(screen.getByRole("button", { name: "Vérifier les commandes" }))
  expect(await screen.findByText(/fixture-order · Client de test · Bloquée/)).toBeInTheDocument()
  expect(screen.getByText(/Unité différente du catalogue/)).toBeInTheDocument()
  expect(previewDeliveryBulkIntakeAction).toHaveBeenCalledWith({ text, locationId: "site" })
  fireEvent.change(input, { target: { value: text.replace("box", "ea") } })
  expect(screen.queryByText(/Client de test/)).not.toBeInTheDocument()
})

test("opens the sidebar destination and recovers a lost draft response without retaining the pasted order", async () => {
  sessionStorage.clear()
  const input = text.replace("box", "ea")
  jest.mocked(previewDeliveryBulkIntakeAction).mockResolvedValue({ success: true, error: null, status: 200, data: {
    locationId: "site", currency: "XAF", unassigned: [], draftCreationEnabled: true, orders: [{
      reference: "fixture-order", customerCode: "fixture-customer", customerName: "Fixture buyer",
      ready: true, priceRevision: "a".repeat(64), rows: [{
        line: 2, reference: "fixture-order", customerCode: "fixture-customer", sku: "fixture-item", unit: "ea", quantity: "2", issues: [],
        itemId: "item", unitPrice: "20.00", taxRate: "0.000",
      }],
    }],
  } })
  jest.mocked(createReviewedDeliveryBulkDraftAction).mockRejectedValueOnce(new Error("Simulated lost response"))
  jest.mocked(recoverReviewedDeliveryBulkDraftAction).mockResolvedValue({ success: true, error: null, status: 200,
    data: { orderId: "native-id", orderNumber: "DO-123", replayed: true },
  })
  const workspace = { locationId: "site", locale: "en" as const, organizationId: "tenant", actorId: "actor" }
  const first = render(<TradeDeliveryBulkIntake {...workspace} openFromNavigation />)
  expect(screen.getByText("Review pasted orders").closest("details")).toHaveAttribute("open")
  fireEvent.change(screen.getByLabelText("Tab-separated order table"), { target: { value: input } })
  fireEvent.click(screen.getByRole("button", { name: "Review orders" }))
  expect(createReviewedDeliveryBulkDraftAction).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole("button", { name: "Create delivery draft" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Some drafts could not be confirmed")
  const key = 'stoquify:delivery-bulk:["tenant","actor","site"]'
  const pending = JSON.parse(sessionStorage.getItem(key) ?? "null")
  expect(pending).toEqual([{ locationId: "site", commandId: expect.any(String) }])
  expect(createReviewedDeliveryBulkDraftAction).toHaveBeenCalledWith(expect.objectContaining({ ...pending[0], text: input }))
  first.unmount()
  render(<TradeDeliveryBulkIntake {...workspace} intakeEnabled={false} />)
  fireEvent.click(await screen.findByRole("button", { name: "Retry pending drafts" }))
  expect(await screen.findByRole("link", { name: "DO-123" })).toHaveAttribute("href", "/en/dashboard/sales/deliveries?site=site&order=native-id")
  expect(recoverReviewedDeliveryBulkDraftAction).toHaveBeenCalledWith(pending[0])
  expect(sessionStorage.getItem(key)).toBeNull()
})
