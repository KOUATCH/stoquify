import { fireEvent, render, screen } from "@testing-library/react"
import { PurchaseOrderJourney } from "../PurchaseOrderJourney"
import type { PurchaseReceivingWorkbench } from "@/services/purchase-order/purchase-receiving-contracts"
import type { PurchaseOrderAPJourney } from "@/services/purchasing/purchase-order-ap-journey.service"

const checkedAt = "2026-11-20T10:00:00.000Z"
const receipt = {
  id: "rc-1", number: "GR-001", supplierDeliveryReference: null, recordedAt: checkedAt,
  status: "RECEIVED", location: "Douala", receiver: "Warehouse", quantity: "3", value: "3000",
  currency: "XAF", inspection: null, resolution: null, stockStatus: "recorded", accountingStatus: "posted",
  decision: null, canAccept: false, canReject: false,
} as const

const receiving: PurchaseReceivingWorkbench = {
  organizationId: "org", actorId: "actor", orderId: "order-1", orderNumber: "PO-001",
  orderStatus: "PARTIALLY_RECEIVED", supplier: "Supplier", currency: "XAF", checkedAt,
  revision: "a".repeat(64), locationId: "location", location: "Douala", destinations: [],
  canReceive: false, canReviewAccounting: false, lines: [], olderReceipts: false,
  receipts: [
    receipt,
    { ...receipt, id: "rc-2", number: "GR-002", status: "HELD", quantity: "1", stockStatus: "unavailable", accountingStatus: "not_started" },
  ],
}

const ap: PurchaseOrderAPJourney = {
  checkedAt,
  invoices: [{ id: "inv-1", number: "INV-001", status: "DISPUTED", mismatch: true, reviewRequested: true, reviewApproved: false, canRequestReview: false, canReview: true }],
  payments: [
    { id: "pay-approved", number: "PAY-001", status: "APPROVED" },
    { id: "pay-released", number: "PAY-002", status: "RELEASED" },
  ],
  moreInvoices: false,
  morePayments: false,
}

it("shows partial receiving and match review while keeping payment approval distinct from recorded execution", () => {
  render(<PurchaseOrderJourney locale="en" receiving={receiving} loading={false} canPrepareInvoice={false}
    access={{ ap, canReviewMismatch: true, canReadReconciliation: true }} />)
  fireEvent.click(screen.getByText("Follow this purchase"))

  expect(screen.getByText("PO-001 · Partially received")).toBeInTheDocument()
  expect(screen.getByText("Douala · Held for inspection · 1")).toBeInTheDocument()
  expect(screen.getByText("Stock recorded · Receipt posted")).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "GR-002" })).toHaveAttribute("href", "/en/dashboard/purchase-orders/order-1?tab=receipts&receipt=rc-2")
  expect(screen.getByText("Independent match review requested")).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Open the match review (INV-001)" })).toHaveAttribute("href", "/en/dashboard/purchases/payables/exceptions/review?invoice=inv-1")
  expect(screen.getByText("PAY-001 · Approved for execution")).toBeInTheDocument()
  expect(screen.getByText("PAY-002 · Execution recorded")).toBeInTheDocument()
  expect(screen.queryByRole("link", { name: "Open payment and reconciliation evidence (PAY-001)" })).not.toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Open payment and reconciliation evidence (PAY-002)" })).toHaveAttribute("href", "/en/dashboard/purchases/payables/payments/reconcile?payment=pay-released")
})

it("shows a restricted French AP stage alongside authorized receipts without financial statuses or links", () => {
  render(<PurchaseOrderJourney locale="fr" receiving={receiving} loading={false} canPrepareInvoice={false}
    access={{ ap: "restricted", canReviewMismatch: false, canReadReconciliation: false }} />)
  fireEvent.click(screen.getByText("Suivre cet achat"))

  expect(screen.getByText("PO-001 · Partiellement réceptionnée")).toBeInTheDocument()
  expect(screen.getAllByText("Votre rôle ne donne pas accès à cette étape.")).toHaveLength(2)
  expect(screen.queryByText(/INV-001|PAY-001|PAY-002/)).not.toBeInTheDocument()
  expect(screen.getByRole("link", { name: "GR-001" })).toHaveAttribute("href", "/fr/dashboard/purchase-orders/order-1?tab=receipts&receipt=rc-1")
})

it("shows approved match evidence while leaving the invoice disputed and withholding completed match actions", () => {
  render(<PurchaseOrderJourney locale="en" receiving={receiving} loading={false} canPrepareInvoice
    access={{ ap: { ...ap, invoices: [{ ...ap.invoices[0], reviewRequested: false, reviewApproved: true, canReview: false }] }, canReviewMismatch: true, canReadReconciliation: false }} />)
  fireEvent.click(screen.getByText("Follow this purchase"))

  expect(screen.getByText("INV-001 · Disputed")).toBeInTheDocument()
  expect(screen.getByText("Match exception approved. The invoice still needs separate approval.")).toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Open invoice evidence (INV-001)" })).toBeInTheDocument()
  expect(screen.queryByRole("link", { name: /request a match review|open the match review/i })).not.toBeInTheDocument()
})
