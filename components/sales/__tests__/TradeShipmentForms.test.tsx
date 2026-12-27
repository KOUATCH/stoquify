import { fireEvent, render, screen, within } from "@testing-library/react"
import { TradeShipmentDispatchForm } from "../TradeShipmentDispatchForm"
import { TradeShipmentProofForm } from "../TradeShipmentProofForm"
import type { DeliveryShipmentReadRow, DeliveryShipmentWorkbench } from "@/services/order-to-cash/delivery-shipment.schemas"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key, useLocale: () => "en" }))
const item = { id: "L1", sku: "CASE", nameEn: "Case", nameFr: null, quantity: "10", tracked: false,
  trackSerialNumbers: false, trackBatches: false, trackExpiry: false, picks: [] }
const custody: DeliveryShipmentWorkbench = {
  salesOrderId: "order", locationId: "site", version: 3, enabled: true, isSplit: true,
  lines: [{ salesOrderLineId: "L1", ordered: "10", unshipped: "4", awaitingProof: "0", accepted: "5", billed: "0",
    replacementDue: "1", returnDue: "1", cancelledUnshipped: "0", cancelledReplacement: "0" }],
  shipments: [], reservedPicks: [], permissions: { dispatch: true, recordProof: true, cancel: true, inspect: true },
}
const submit = jest.fn()
beforeEach(() => submit.mockClear())

it("keeps cancellation of a refusal separate from the four units that never left the warehouse", () => {
  render(<TradeShipmentDispatchForm items={[item]} custody={custody} locale="en" kind="cancel" disabled={false}
    replacement={{ lineId: "L1", refusedLineId: "refused-line", due: "1" }} submit={submit}/>)
  fireEvent.click(screen.getByText("Cancel replacement", { selector: "summary" }))
  fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "1" } })
  fireEvent.change(screen.getByLabelText("Cancellation reason"), { target: { value: "Customer declined a replacement" } })
  fireEvent.submit(screen.getByRole("form", { name: "Cancel replacement" }))
  expect(submit).toHaveBeenCalledWith({ kind: "cancel", reason: "Customer declined a replacement",
    lines: [{ salesOrderLineId: "L1", quantity: "1", replacementForLineId: "refused-line" }] })
})

it("requires the physical serial to match the selected reservation before dispatch", () => {
  render(<TradeShipmentDispatchForm items={[{ ...item, tracked: true, trackSerialNumbers: true }]}
    custody={{ ...custody, reservedPicks: [{ id: "pick-2", salesOrderLineId: "L1", quantity: "1", serialNumber: "S2",
      batchNumber: "B500", expiryDate: "2030-05-01" }] }} locale="en" kind="dispatch" disabled={false} submit={submit}/>)
  fireEvent.click(screen.getByText("Dispatch shipment", { selector: "summary" }))
  const scan = screen.getByLabelText(/Scan serial · S2/)
  fireEvent.change(scan, { target: { value: "S1" } })
  fireEvent.submit(screen.getByRole("form"))
  expect(screen.getByRole("alert")).toHaveTextContent("stock identities")
  expect(submit).not.toHaveBeenCalled()
  fireEvent.change(scan, { target: { value: "S2" } })
  fireEvent.submit(screen.getByRole("form"))
  expect(submit).toHaveBeenCalledWith({ kind: "dispatch", lines: [
    { salesOrderLineId: "L1", quantity: "1", picks: [{ pickId: "pick-2", quantity: "1" }] },
  ] })
})

it("requires every dispatched unit and a refusal reason before recording recipient evidence", () => {
  const row: DeliveryShipmentReadRow = { id: "unit", shipmentId: "shipment", salesOrderLineId: "L1", itemId: "case",
    inventoryTransactionId: "movement", trackedPickId: null, serialNumber: null, batchNumber: null, expiryDate: null,
    quantity: "6", cost: null, proofId: null, accepted: "0", refused: "0", returned: "0", replacementDue: "0",
    returnDue: "0", refusalReason: null, recipientName: null, proofReference: null, dispatchedAt: "2026-11-21T00:00:00Z",
    proofAt: null, replacementForLineId: null, billingOutcomeId: null, canInspect: false, returnDueValue: null }
  render(<TradeShipmentProofForm rows={[row]} lineNames={{ L1: "CASE" }} locale="en" submit={submit} disabled={false}/>)
  const form = screen.getByRole("form", { name: "Proof of delivery" })
  const fields = within(form)
  fireEvent.change(fields.getByLabelText("Recipient name"), { target: { value: "Depot recipient" } })
  fireEvent.change(fields.getByLabelText("Delivery proof reference"), { target: { value: "POD-1" } })
  fireEvent.change(fields.getByLabelText("Accepted quantity"), { target: { value: "5" } })
  fireEvent.change(fields.getByLabelText("Refused quantity"), { target: { value: "0" } })
  fireEvent.submit(form)
  expect(submit).not.toHaveBeenCalled()
  fireEvent.change(fields.getByLabelText("Refused quantity"), { target: { value: "1" } })
  fireEvent.submit(form)
  expect(submit).not.toHaveBeenCalled()
  fireEvent.change(fields.getByLabelText("Refusal reason"), { target: { value: "Damaged packaging" } })
  fireEvent.submit(form)
  expect(submit).toHaveBeenCalledWith({ shipmentId: "shipment", recipientName: "Depot recipient", proofReference: "POD-1",
    lines: [{ shipmentLineId: "unit", acceptedQuantity: "5", refusedQuantity: "1", refusalReason: "Damaged packaging" }] })
})
