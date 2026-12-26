/** @jest-environment jsdom */
import "@testing-library/jest-dom"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { CustomerReceiptCreditWorkspace } from "../CustomerReceiptCreditWorkspace"
import { CustomerReceiptCreditQueue } from "../CustomerReceiptCreditQueue"
import { readCustomerReceiptCreditAction, listPendingCustomerReceiptCreditsAction, saveCustomerReceiptCreditAction } from "@/actions/finance/customer-receipt-credit.actions"
import { collectCustomerSettlementAction, getCustomerSettlementWorkbenchAction } from "@/actions/finance/customer-settlement.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"

jest.mock("next/link", () => ({ __esModule: true, default: ({ href, children }: { href: string; children: import("react").ReactNode }) => <a href={href}>{children}</a> }))
jest.mock("@/actions/finance/customer-receipt-credit.actions", () => ({
  readCustomerReceiptCreditAction: jest.fn(), saveCustomerReceiptCreditAction: jest.fn(), listPendingCustomerReceiptCreditsAction: jest.fn(),
}))
jest.mock("@/actions/finance/customer-settlement.actions", () => ({
  getCustomerSettlementWorkbenchAction: jest.fn(), collectCustomerSettlementAction: jest.fn(), reverseCustomerSettlementAction: jest.fn(),
}))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))

const read = jest.mocked(readCustomerReceiptCreditAction), save = jest.mocked(saveCustomerReceiptCreditAction)
const access = { organizationId:"org", userId:"cashier", customerId:"customer", documentId:"ar-1" }
const finance = { ...access, userId:"finance" }
const success = (data: unknown) => ({ success:true, status:200, error:null, data }) as never
const pendingCredit = { id:"cr-1", status:"PROPOSED", receiptReference:"BANK-100", amount:"100.00", allocatedAmount:"90.00",
  currency:"XAF", originalCredit:"10.00", remainingCredit:"0.00", effectiveDate:"2026-11-21", reason:"Customer remittance",
  canApprove:false, canApply:false, canReverse:false, settlementId:null, history:[], applications:[],
  allocations:[{documentId:"ar-1", documentNumber:"INV-1", amount:"60.00"},{documentId:"ar-2", documentNumber:"INV-2", amount:"30.00"}] }
const permissions = ["finance.receivables.read", "finance.receivables.collect"]
const financePermissions = [...permissions,"finance.receivables.reverse","accounting.journal.post"]
function workspace(user = access, grants = permissions, locale = "en") {
  return <CustomerReceiptCreditWorkspace scope={{ ...user, permissions:grants }} customerId={user.customerId} referenceId={user.documentId}
    otherInvoices={[{referenceId:"ar-2",documentNumber:"INV-2",openAmount:"30.00"}]} locale={locale} onChanged={jest.fn()}/>
}
beforeEach(() => {
  jest.resetAllMocks()
  sessionStorage.clear()
  Object.defineProperty(crypto, "randomUUID", { configurable:true, value:() => "246da212-4aec-4f9e-813b-02f55c529a45" })
  read.mockImplementation(async scope => success({ ...(scope as object), view:{enabled:true,canPropose:true,credits:[]} }))
  jest.mocked(getCustomerSettlementWorkbenchAction).mockImplementation(async input => success({
    scope:{organizationId:"org",actorUserId:"cashier"}, canCollect:true, document:{ customerId:"customer",referenceId:"ar-1",documentNumber:"INV-1",openAmount:"60.00",currency:"XAF" },
    settlements:[], providerReceipts: (input as {receiptLookup?:{wholeReceipt?:boolean}}).receiptLookup?.wholeReceipt ?
      [{id:"bank",method:"BANK_TRANSFER",providerReference:"BANK-100",accountLabel:"Bank",amount:"100.00",currency:"XAF",occurredAt:"2026-11-21T12:00:00.000Z"}] : [],
  }))
})

it("prepares the 60 and 30 split as a proposal, and replays the exact request after an acknowledgement is lost", async () => {
  save.mockRejectedValueOnce(new Error("connection lost"))
  const first = render(workspace())
  await act(async () => {})
  fireEvent.click(await screen.findByRole("button",{name:"Record customer payment"}))
  fireEvent.click(screen.getByRole("button",{name:"Allocate across invoices"}))
  await screen.findByRole("option",{name:/BANK-100/})
  fireEvent.change(screen.getByLabelText("Confirmed provider receipt (optional)"),{target:{value:"bank"}})
  fireEvent.change(screen.getByLabelText("Add an invoice"),{target:{value:"ar-2"}})
  fireEvent.change(screen.getByLabelText("INV-2",{exact:true}),{target:{value:"30.00"}})
  fireEvent.click(screen.getByRole("button",{name:"Review customer credit"}))
  expect(screen.getByText("Customer credit · 10.00 XAF")).toBeInTheDocument()
  expect(save).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText("Reason"),{target:{value:"Keep the surplus for this customer"}})
  fireEvent.click(screen.getByRole("button",{name:"Submit for Finance approval"}))
  await screen.findByRole("button",{name:"Retry the same credit request"})
  const original = save.mock.calls[0][0]
  expect(original.command).toMatchObject({kind:"propose",customerId:"customer",paymentTransactionId:"bank", allocations:[
    {documentId:"ar-1",amount:"60.00"},{documentId:"ar-2",amount:"30.00"}]})
  expect(collectCustomerSettlementAction).not.toHaveBeenCalled()
  first.unmount()
  read.mockResolvedValue(success({...access,view:{enabled:true,canPropose:false,credits:[pendingCredit]}}))
  save.mockResolvedValue(success({...access,result:{creditId:"cr-1",replayed:true}}))
  render(workspace())
  fireEvent.click(await screen.findByRole("button",{name:"Retry the same credit request"}))
  await screen.findByText("Credit request recorded.")
  expect(save.mock.calls[1][0]).toEqual(original)
  expect(screen.queryByRole("button",{name:"Review credit approval"})).not.toBeInTheDocument()
})

it("requires separate password verification and replays Finance's exact approval only when the approver confirms again", async () => {
  read.mockResolvedValue(success({...finance,view:{enabled:true,canPropose:false,credits:[{...pendingCredit,canApprove:true}]}}))
  save.mockResolvedValueOnce({success:false,status:403,code:"FRESH_AUTH_REQUIRED"} as never)
    .mockResolvedValueOnce(success({...finance,result:{creditId:"cr-1",settlementId:"settlement"}}))
  jest.mocked(stepUpWithPasswordAction).mockResolvedValue(success({}))
  render(workspace(finance,financePermissions))
  fireEvent.click(await screen.findByRole("button",{name:"Review credit approval"}))
  fireEvent.click(screen.getByRole("button",{name:"Approve and post receipt"}))
  fireEvent.change(await screen.findByLabelText("Current password"),{target:{value:"synthetic"}})
  fireEvent.click(screen.getByRole("button",{name:"Verify identity"}))
  await screen.findByText("Identity verified. Retry the saved request.")
  expect(save).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button",{name:"Retry the same credit request"}))
  await waitFor(()=>expect(save).toHaveBeenCalledTimes(2))
  expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
})

it("refreshes a decision taken by another reviewer after a lost response without issuing a new command", async () => {
  const before={...finance,view:{enabled:true,canPropose:false,credits:[{...pendingCredit,canApprove:true}]}}
  read.mockResolvedValueOnce(success(before)).mockResolvedValue(success({...finance,view:{enabled:true,canPropose:false,credits:[{...pendingCredit,status:"APPROVED"}]}}))
  save.mockRejectedValueOnce(new Error("connection lost"))
    .mockResolvedValueOnce({success:false,status:409,code:"CONFLICT",retryable:false,error:"Already approved"} as never)
  render(workspace(finance,financePermissions))
  fireEvent.click(await screen.findByRole("button",{name:"Review credit approval"}))
  fireEvent.click(screen.getByRole("button",{name:"Approve and post receipt"}))
  fireEvent.click(await screen.findByRole("button",{name:"Retry the same credit request"}))
  await screen.findByText("Already approved")
  await waitFor(()=>expect(screen.queryByRole("button",{name:"Retry the same credit request"})).not.toBeInTheDocument())
  expect(save.mock.calls[0][0]).toEqual(save.mock.calls[1][0])
  expect(sessionStorage.length).toBe(0)
  expect(screen.queryByRole("button",{name:"Review credit approval"})).not.toBeInTheDocument()
})

it("only offers the existing application for undo and explains why the original receipt is blocked", async () => {
  read.mockResolvedValue(success({...finance,view:{enabled:false,canPropose:false,credits:[{...pendingCredit,status:"APPROVED",applications:[
    {id:"app",documentId:"later",documentNumber:"INV-LATER",amount:"10.00",effectiveDate:"2026-11-21",reason:"Pay later invoice",undone:false,canUndo:true}]
  }]}}))
  render(workspace(finance,financePermissions,"fr"))
  fireEvent.click(await screen.findByRole("button",{name:"Annuler l’affectation"}))
  expect(screen.getByText(/Annulez d’abord chaque affectation ultérieure/)).toBeInTheDocument()
  expect(screen.queryByRole("button",{name:"Annuler l’encaissement d’origine"})).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText("Motif"),{target:{value:"Annuler la dernière affectation"}})
  fireEvent.click(screen.getByRole("button",{name:"Confirmer l’annulation de l’affectation"}))
  await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({command:expect.objectContaining({kind:"undo",applicationId:"app",creditId:"cr-1"})})))
})

it.each(["apply", "reverse"] as const)("confirms the exact %s command from the live eligible row", async operation => {
  read.mockResolvedValue(success({...finance,view:{enabled:true,canPropose:false,credits:[{...pendingCredit,status:"APPROVED",
    remainingCredit:"10.00",settlementId:"posted",canApply:operation==="apply",canReverse:operation==="reverse"}]}}))
  save.mockResolvedValue(success({...finance,result:{creditId:"cr-1"}}))
  render(workspace(finance,financePermissions))
  fireEvent.click(await screen.findByRole("button",{name:operation==="apply" ? "Apply customer credit":"Reverse original receipt"}))
  fireEvent.change(screen.getByLabelText("Effective date"),{target:{value:"2026-11-22"}})
  fireEvent.change(screen.getByLabelText("Reason"),{target:{value:"Finance checked the evidence"}})
  if(operation==="apply") fireEvent.change(screen.getByLabelText("Amount to apply (XAF)"),{target:{value:"10.00"}})
  expect(save).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button",{name:operation==="apply" ? "Confirm credit application":"Confirm original receipt reversal"}))
  await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({command:expect.objectContaining({
    kind:operation,creditId:"cr-1",effectiveDate:"2026-11-22",...(operation==="apply" ? {documentId:"ar-1",amount:"10.00"}:{}),
  })})))
})

it("lets independent Finance decline a paused proposal only after entering a reason", async () => {
  read.mockResolvedValue(success({...finance,view:{enabled:false,canPropose:false,credits:[{...pendingCredit,canDecline:true}]}}))
  save.mockResolvedValue(success({...finance,result:{creditId:"cr-1"}}))
  render(workspace(finance,financePermissions))
  fireEvent.click(await screen.findByRole("button",{name:"Decline proposal"}))
  expect(screen.queryByLabelText("Effective date")).not.toBeInTheDocument()
  expect(screen.queryByRole("button",{name:"Approve and post receipt"})).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText("Reason"),{target:{value:"Customer requested a different split"}})
  fireEvent.click(screen.getByRole("button",{name:"Confirm decline"}))
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({command:expect.objectContaining({kind:"decline",creditId:"cr-1",reason:"Customer requested a different split"})})))
})

it("opens the next independently scoped page of Finance approvals", async () => {
  const queue=jest.mocked(listPendingCustomerReceiptCreditsAction)
  const row={creditId:"c-100",customerId:"customer",documentId:"ar-1",documentNumber:"INV-1",receiptReference:"BANK-100",originalCredit:"10.00",currency:"XAF"}
  queue.mockResolvedValueOnce(success({organizationId:"org",userId:"finance",rows:[row],nextCursor:"c-100"}))
    .mockResolvedValueOnce(success({organizationId:"org",userId:"finance",rows:[{...row,creditId:"c-101",receiptReference:"BANK-101"}],nextCursor:null}))
  render(<CustomerReceiptCreditQueue organizationId="org" userId="finance" locale="en"/>)
  fireEvent.click(screen.getByRole("button",{name:"Customer credits awaiting approval"}))
  fireEvent.click(await screen.findByRole("button",{name:"Next credits"}))
  expect(await screen.findByRole("link",{name:/BANK-101/})).toHaveAttribute("href",expect.stringContaining("selected=ar-1"))
  expect(queue).toHaveBeenLastCalledWith({organizationId:"org",userId:"finance",after:"c-100"})
  expect(screen.queryByRole("link",{name:/BANK-100/})).not.toBeInTheDocument()
})

it("withholds another workspace's pending receipts and drawer commands", async () => {
  jest.mocked(listPendingCustomerReceiptCreditsAction).mockResolvedValue(success({organizationId:"other",userId:"finance",rows:[{receiptReference:"PRIVATE-REF"}]}))
  read.mockResolvedValue(success({...finance,organizationId:"other",view:{enabled:true,canPropose:true,credits:[pendingCredit]}}))
  render(<><CustomerReceiptCreditQueue organizationId="org" userId="finance" locale="en"/>{workspace(finance,financePermissions)}</>)
  fireEvent.click(screen.getByRole("button",{name:"Customer credits awaiting approval"}))
  await screen.findByText("Pending customer credits could not be loaded.")
  expect(await screen.findByText("Customer credit could not be loaded.")).toBeInTheDocument()
  expect(screen.queryByText(/PRIVATE-REF|BANK-100/)).not.toBeInTheDocument()
  expect(screen.queryByRole("button",{name:"Review credit approval"})).not.toBeInTheDocument()
})
