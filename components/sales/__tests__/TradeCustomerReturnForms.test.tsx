import "@testing-library/jest-dom"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { BilledReturnCredit, BilledReturnReceipt, type ReturnWorkbench } from "../TradeCustomerReturnForms"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key, useLocale: () => "en" }))
const line: ReturnWorkbench["eligibleLines"][number] = {
  proofId: "proof", shipmentLineId: "shipment-line", billingOutcomeId: "billing", invoiceNumber: "INV-23",
  itemId: "item", itemSku: "FILTER", itemNameEn: "Filter", itemNameFr: "Filtre", serialNumber: "S2", batchNumber: "B1",
  expiryDate: null, remainingQuantity: "1.000",
}
const receipt: ReturnWorkbench["returns"][number] = {
  returnId: "r", inspectionReference: "Bench inspection", disposition: "RESTOCK", quantity: "1.000", status: "AWAITING_FINANCE",
  creditId: null, creditAmount: "79.49", currency: "XAF", canApprove: true, originInvoiceNumber: "INV-23",
  issuedAt: "2024-06-18", receivedDate: "2024-07-07", merchandiseNet: "66.66", merchandiseTax: "12.83",
  retainedFreight: "3.34", retainedFreightTax: "0.64",
}
const periods = [{ id: "june", name: "June", startDate: "2024-06-01", endDate: "2024-06-30" },
  { id: "july", name: "July", startDate: "2024-07-01", endDate: "2024-07-31" }]

it("lets a receiving-only actor quarantine the identified unit", () => {
  const submit = jest.fn()
  render(<BilledReturnReceipt line={line} canRestock={false} disabled={false} fr={false} submit={submit}/>)
  expect(screen.getByText(/FILTER.*S2.*B1/)).toBeVisible()
  expect(screen.queryByRole("option", { name: "Restock inspected goods" })).toBeNull()
  fireEvent.change(screen.getByLabelText("Inspection reference"), { target: { value: "INSP-4" } })
  fireEvent.submit(screen.getByRole("form"))
  expect(submit).toHaveBeenCalledWith("receive", { proofId: "proof", shipmentLineId: "shipment-line", billingOutcomeId: "billing",
    inspectionReference: "INSP-4", quantity: "1", disposition: "HOLD" })
})

it("shows the approved merchandise and retained freight and allows a date after the physical return", () => {
  const submit = jest.fn()
  render(<BilledReturnCredit receipt={receipt} periods={periods} fr={false} disabled={false} submit={submit}/>)
  expect(screen.queryByRole("option", { name: /June/ })).toBeNull()
  expect(screen.getByText("Item-only credit").parentElement).toHaveTextContent("79.49 XAF")
  expect(screen.getByText("Freight retained").parentElement).toHaveTextContent("3.34 XAF")
  expect(screen.getByText("Freight tax retained").parentElement).toHaveTextContent("0.64 XAF")
  const form = screen.getByRole("form", { name: "Item credit approval" })
  const date = within(form).getByLabelText("Credit posting date")
  expect(date).toHaveAttribute("min", receipt.receivedDate)
  expect(date).toHaveAttribute("max", "2024-07-31")
  fireEvent.change(date, { target: { value: "2024-07-10" } })
  fireEvent.change(within(form).getByLabelText("Credit reason"), { target: { value: "Original item returned" } })
  fireEvent.submit(form)
  expect(submit).toHaveBeenCalledWith("credit", { returnId: "r", postingDate: "2024-07-10", reason: "Original item returned" })
})

it("keeps a reviewed return visible while independent Finance approval is unavailable", () => {
  render(<BilledReturnCredit receipt={{ ...receipt, canApprove: false }} periods={periods} fr disabled={false} submit={jest.fn()}/>)
  expect(screen.getByText(/INV-23/)).toHaveTextContent("En attente de Finance")
  expect(screen.queryByRole("form")).toBeNull()
})
