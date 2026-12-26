import requestCopy from "@/messages/payment-request/en.json"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { PaymentExecutionWorkbench, paymentExecutionStorageKey } from "../PaymentExecutionWorkbench"
import * as actions from "@/actions/purchasing/payment-release.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import en from "@/messages/payment-execution/en.json"
import fr from "@/messages/payment-execution/fr.json"
let mockLocale="en"
const mockValue=(key:string)=>key.split('.').reduce<unknown>((current,part)=>(current as Record<string,unknown>)?.[part],mockLocale==="fr"?fr:en)
const mockTranslate=Object.assign((key:string)=>String(mockValue(key)),{has:(key:string)=>typeof mockValue(key)==="string"})
jest.mock("next-intl",()=>({useTranslations:()=>mockTranslate,useLocale:()=>mockLocale}))
jest.mock("lucide-react",()=>({X:()=>null,AlertTriangle:()=>null,FileClock:()=>null}))
jest.mock("@/actions/purchasing/payment-release.actions",()=>({loadSupplierPaymentExecutions:jest.fn(),reviewSupplierPaymentExecution:jest.fn(),recordSupplierPaymentExecution:jest.fn(),loadSupplierPaymentExecutionOutcome:jest.fn()}))
jest.mock("@/actions/security/step-up-auth.actions",()=>({stepUpWithPasswordAction:jest.fn()}))
const scope={organizationId:"org",actorId:"actor"},key=paymentExecutionStorageKey("org","actor")
const draft={paymentRequestId:"p",executionReference:"BANK/TXN-1",executedAt:"2026-09-08T12:01:00Z",evidenceUri:"https://example.invalid/executed",evidenceSha256:"a".repeat(64)}
const command={draft,expectedRevision:"b".repeat(64),idempotencyKey:"record-1"}
const row={id:"p",number:"PAY-1",paymentDate:"2026-09-08",supplierName:"Supplier",status:"APPROVED",amount:"100.25",currency:"XAF",independentRecorderRequired:false}
const preview={...scope,draft,paymentRequestId:"p",paymentNumber:"PAY-1",approvedAt:"2026-09-08T12:00:00Z",approvedDate:"2026-09-08",approvedMethod:"BANK_TRANSFER",periodName:"September",warnings:["POSTING_RULE_UNAVAILABLE"],revision:command.expectedRevision,total:"100.25",currency:"XAF",supplierName:"Supplier",bankLabel:"Bank ****0000",fresh:false,invoices:[{id:"i",number:"INV-1",amount:"100.25",available:"200.00"}]}
const outcome={...scope,paymentRequestId:"p",paymentNumber:"PAY-1",status:"RELEASED",total:"100.25",currency:"XAF",recordedAt:"2026-09-08T12:02:00Z",executedAt:draft.executedAt,executionReference:draft.executionReference,requestReference:command.idempotencyKey,reviewedRevision:command.expectedRevision,executionEventId:"e",releaseEventId:"r",postingBatchId:"b",ledgerStatus:"FAILED",paymentTransactionId:"t",reconciliationState:"SUSPENSE",observedAt:"2026-09-08T12:03:00Z"}
function mount(locale="en"){mockLocale=locale;Object.defineProperty(crypto,"randomUUID",{configurable:true,value:()=>"record-1"});return render(<PaymentExecutionWorkbench {...scope}/>)}
beforeEach(()=>{sessionStorage.clear();jest.clearAllMocks();for(const fn of Object.values(actions))if(jest.isMockFunction(fn))fn.mockReset();jest.mocked(stepUpWithPasswordAction).mockReset();jest.mocked(actions.loadSupplierPaymentExecutions).mockResolvedValue({success:true,data:{...scope,checkedAt:"2026-09-08T12:00:00Z",rows:[row],next:null}} as never);jest.mocked(actions.reviewSupplierPaymentExecution).mockResolvedValue({success:true,data:preview} as never);jest.mocked(stepUpWithPasswordAction).mockResolvedValue({success:true} as never)})
async function review(copy= en){fireEvent.click(await screen.findByRole("button",{name:copy.choose}));for(const [field,label]of [["executionReference","reference"],["executedAt","executedAt"],["evidenceUri","uri"],["evidenceSha256","hash"]] as const)fireEvent.change(screen.getByLabelText(copy[label],{exact:true}),{target:{value:draft[field]}});fireEvent.click(screen.getByRole("button",{name:copy.review}));return await screen.findByRole("dialog")}
it.each(["en","fr"])("records execution with real outcome distinctions in %s",async locale=>{const copy=locale==="fr"?fr:en;jest.mocked(actions.recordSupplierPaymentExecution).mockImplementation(async input=>({success:true,data:{...outcome,requestReference:input.idempotencyKey,replayed:false}} as never));mount(locale);const dialog=await review(copy);expect(dialog).toHaveTextContent(copy.effect);expect(dialog).toHaveTextContent(copy.warningsCopy.POSTING_RULE_UNAVAILABLE);fireEvent.change(within(dialog).getByLabelText(copy.password),{target:{value:"password"}});fireEvent.click(within(dialog).getByRole("button",{name:copy.confirm}));await waitFor(()=>expect(within(dialog).getByRole("status")).toHaveTextContent(copy.states.SUSPENSE));expect(within(dialog).getByRole("status")).toHaveTextContent(copy.states.FAILED);expect(sessionStorage.getItem(key)).toBeNull();expect(actions.recordSupplierPaymentExecution).toHaveBeenCalledWith(expect.objectContaining({draft,expectedRevision:command.expectedRevision}))})
it("retains the exact confirmation across a lost response and reload",async()=>{sessionStorage.setItem(key,JSON.stringify(command));jest.mocked(actions.recordSupplierPaymentExecution).mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce({success:true,data:{...outcome,replayed:true}} as never);const view=mount();let dialog=await screen.findByRole("dialog");fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}});fireEvent.click(within(dialog).getByRole("button",{name:en.retry}));await waitFor(()=>expect(within(dialog).getByRole("alert")).toHaveTextContent(en.unknown));expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(command);view.unmount();mount();dialog=await screen.findByRole("dialog");fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}});fireEvent.click(within(dialog).getByRole("button",{name:en.retry}));await waitFor(()=>expect(within(dialog).getByRole("status")).toHaveTextContent(en.states.RELEASED));expect(actions.recordSupplierPaymentExecution).toHaveBeenNthCalledWith(1,command);expect(actions.recordSupplierPaymentExecution).toHaveBeenNthCalledWith(2,command)})
it("keeps incomplete drafts after reload",async()=>{sessionStorage.setItem(key+":draft",JSON.stringify({...draft,evidenceUri:"",evidenceSha256:""}));mount();expect(await screen.findByLabelText(en.reference,{exact:true})).toHaveValue(draft.executionReference);expect(screen.getByLabelText(en.uri,{exact:true})).toHaveValue("")})
it("retains the retry reference when success cannot be bound to the reviewed command",async()=>{sessionStorage.setItem(key,JSON.stringify(command));jest.mocked(actions.recordSupplierPaymentExecution).mockResolvedValue({success:true,data:{...outcome,requestReference:"different",replayed:false}} as never);mount();const dialog=await screen.findByRole("dialog");fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}});fireEvent.click(within(dialog).getByRole("button",{name:en.retry}));await waitFor(()=>expect(within(dialog).getByRole("alert")).toHaveTextContent(en.unknown));expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(command);expect(within(dialog).queryByRole("status")).not.toBeInTheDocument()})
it("retains an editable draft after stale confirmation without reporting success",async()=>{jest.mocked(actions.recordSupplierPaymentExecution).mockResolvedValue({success:false,data:null,error:"changed",code:"CONFLICT"});mount();const dialog=await review();fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}});fireEvent.click(within(dialog).getByRole("button",{name:en.confirm}));await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument());expect(screen.getByRole("alert")).toHaveTextContent(en.stale);expect(screen.getByLabelText(en.reference,{exact:true})).toHaveValue(draft.executionReference);expect(sessionStorage.getItem(key)).toBeNull()})
it("does not turn a failed queue read into an empty state",async()=>{jest.mocked(actions.loadSupplierPaymentExecutions).mockRejectedValue(new Error("database failed"));mount();expect(await screen.findByRole("alert")).toHaveTextContent(en.loadFailed);expect(screen.queryByText(en.empty)).not.toBeInTheDocument()})
it("prevents requester or approver selection with a visible reason",async()=>{jest.mocked(actions.loadSupplierPaymentExecutions).mockResolvedValue({success:true,data:{...scope,checkedAt:"2026-09-08T12:00:00Z",rows:[{...row,independentRecorderRequired:true}],next:null}} as never);mount();expect(await screen.findByRole("button",{name:en.choose})).toBeDisabled();expect(screen.getByText(en.independent)).toBeVisible()})
it("rejects a mismatched response identity and clears private draft state",async()=>{jest.mocked(actions.reviewSupplierPaymentExecution).mockResolvedValue({success:true,data:{...preview,organizationId:"other"}} as never);mount();fireEvent.click(await screen.findByRole("button",{name:en.choose}));for(const [field,label]of [["executionReference","reference"],["executedAt","executedAt"],["evidenceUri","uri"],["evidenceSha256","hash"]] as const)fireEvent.change(screen.getByLabelText(en[label],{exact:true}),{target:{value:draft[field]}});fireEvent.click(screen.getByRole("button",{name:en.review}));expect(await screen.findByRole("alert")).toHaveTextContent(en.denied);expect(screen.queryByText("PAY-1")).not.toBeInTheDocument();expect(sessionStorage.getItem(key+":draft")).toBeNull()})
it("keeps a verified outcome distinct from a local cleanup failure",async()=>{
  jest.mocked(actions.recordSupplierPaymentExecution).mockResolvedValue({success:true,data:outcome} as never)
  mount();const dialog=await review()
  const remove=jest.spyOn(Storage.prototype,"removeItem").mockImplementation(()=>{throw new Error("storage unavailable")})
  try {
    fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}})
    fireEvent.click(within(dialog).getByRole("button",{name:en.confirm}))
    await waitFor(()=>expect(within(dialog).getByRole("status")).toHaveTextContent(en.states.RELEASED))
    expect(within(dialog).queryByText(en.unknown)).not.toBeInTheDocument()
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/browser|navigateur/i)
    expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(command)
  } finally {remove.mockRestore()}
})
it("returns focus to the page heading when completion removes the review control",async()=>{
  jest.mocked(actions.recordSupplierPaymentExecution).mockResolvedValue({success:true,data:outcome} as never)
  mount();const dialog=await review()
  fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}})
  fireEvent.click(within(dialog).getByRole("button",{name:en.confirm}))
  await waitFor(()=>expect(within(dialog).getByRole("status")).toHaveTextContent(en.states.RELEASED))
  fireEvent.click(within(dialog).getAllByRole("button",{name:en.close})[0])
  await waitFor(()=>expect(screen.getByRole("heading",{level:1})).toHaveFocus())
})

it("recovers the editable payment after a bank route is revoked during final review",async()=>{
  jest.mocked(actions.recordSupplierPaymentExecution).mockResolvedValue({success:false,data:null,error:"The approval changed",code:"BANK_SETTLEMENT_UNAVAILABLE"})
  mount()
  const dialog=await review()
  fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}})
  fireEvent.click(within(dialog).getByRole("button",{name:en.confirm}))
  await waitFor(()=>expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  expect(screen.getByRole("alert")).toHaveTextContent(requestCopy.eligibility.reason.BANK_SETTLEMENT_UNAVAILABLE)
  expect(screen.getByLabelText(en.reference,{exact:true})).toHaveValue(draft.executionReference)
  expect(sessionStorage.getItem(key)).toBeNull()
})

it("retains the exact confirmation across a temporary concurrent writer",async()=>{
  jest.mocked(actions.recordSupplierPaymentExecution)
    .mockResolvedValueOnce({success:false,data:null,error:"Retry",code:"CONCURRENCY_CONFLICT"})
    .mockResolvedValueOnce({success:true,data:outcome} as never)
  mount()
  const dialog=await review()
  fireEvent.change(within(dialog).getByLabelText(en.password),{target:{value:"password"}})
  fireEvent.click(within(dialog).getByRole("button",{name:en.confirm}))
  await waitFor(()=>expect(within(dialog).getByRole("alert")).toHaveTextContent(en.retryConflict))
  const first=jest.mocked(actions.recordSupplierPaymentExecution).mock.calls[0][0]
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(first)
  fireEvent.click(within(dialog).getByRole("button",{name:en.retry}))
  await waitFor(()=>expect(within(dialog).getByRole("status")).toHaveTextContent(en.states.RELEASED))
  expect(jest.mocked(actions.recordSupplierPaymentExecution).mock.calls[1][0]).toEqual(first)
})
