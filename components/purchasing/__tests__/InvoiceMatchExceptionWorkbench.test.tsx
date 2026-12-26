import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { InvoiceMatchExceptionWorkbench, invoiceMatchExceptionStorageKey } from "../InvoiceMatchExceptionWorkbench"
import { loadInvoiceMatchException, loadInvoiceMatchExceptionHistory, reviewInvoiceMatchException, submitInvoiceMatchException } from "@/actions/purchasing/invoice-match-exception.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import en from "@/messages/en.json"
import fr from "@/messages/fr.json"
let mockLocale: "en"|"fr" = "en"
const mockT=(key:string)=>key.split('.').reduce((value:any,part)=>value[part],(mockLocale==='en'?en:fr).invoiceMatchException)
jest.mock("next-intl",()=>({useLocale:()=>mockLocale,useTranslations:(scope:string)=>scope === "invoiceMatchComparison" ? (key: string) => key.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown>)[part], (mockLocale === "fr" ? fr : en).invoiceMatchComparison) : mockT}))
jest.mock("lucide-react",()=>({X:()=>null,AlertTriangle:()=>null,CheckCircle2:()=>null,History:()=>null}))
jest.mock("@/actions/purchasing/invoice-match-exception.actions",()=>({loadInvoiceMatchException:jest.fn(),loadInvoiceMatchExceptionHistory:jest.fn(),reviewInvoiceMatchException:jest.fn(),submitInvoiceMatchException:jest.fn()}))
jest.mock("@/actions/security/step-up-auth.actions",()=>({stepUpWithPasswordAction:jest.fn()}))
const preview={organizationId:"org",actorId:"actor",invoiceId:"invoice",invoiceNumber:"INV-1",supplierName:"Supplier",kind:"request",exceptionId:null,total:"2700.00",currency:"XAF",variance:"200.00",reason:"Supplier variance",evidenceReference:"https://example.invalid/proof",expiresAt:"2099-10-01T10:00:00Z",blockers:[],requiresFreshAuth:false,revision:"a".repeat(64),checkedAt:"2026-09-08T10:00:00Z",lines:[]}
const result={organizationId:"org",actorId:"actor",invoiceId:"invoice",invoiceNumber:"INV-1",exceptionId:"exception",kind:"request",status:"OPEN",requestReference:"exception-request-1",reviewedRevision:preview.revision,recordedAt:"2026-09-08T10:00:00Z",sourceEventId:"event",expiresAt:preview.expiresAt,variance:"200.00",currency:"XAF"}
const show=(kind:"request"|"review"="request")=>render(<InvoiceMatchExceptionWorkbench organizationId="org" actorId="actor" kind={kind} canApproveInvoice/>)
async function form(kind:"request"|"review"="request"){fireEvent.click(await screen.findByRole("radio"));if(kind==='request'){fireEvent.change(screen.getByLabelText(mockT('reason')),{target:{value:'Supplier variance'}});fireEvent.change(screen.getByLabelText(mockT('evidenceReference')),{target:{value:preview.evidenceReference}});fireEvent.change(screen.getByLabelText(mockT('expires')),{target:{value:'2099-10-01T10:00'}})}else fireEvent.change(screen.getByLabelText(mockT('exception')),{target:{value:'exception'}});await screen.findByText(mockT('historyEmpty'))}
async function review(kind:"request"|"review"="request"){await form(kind);fireEvent.click(screen.getByRole('button',{name:mockT('review')}));await screen.findByRole('dialog')}
beforeEach(()=>{jest.clearAllMocks();sessionStorage.clear();mockLocale='en';Object.defineProperty(crypto,'randomUUID',{configurable:true,value:()=>result.requestReference});(loadInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{organizationId:'org',actorId:'actor',checkedAt:preview.checkedAt,next:null,invoices:[{id:'invoice',invoiceNumber:'INV-1',total:'2700.00',currency:'XAF',independentReviewerRequired:false,exceptions:[{id:'exception',reason:'Supplier variance',expiresAt:preview.expiresAt,requestedById:'other',evidenceReference:preview.evidenceReference}]}]}});(loadInvoiceMatchExceptionHistory as jest.Mock).mockResolvedValue({success:true,data:{organizationId:'org',actorId:'actor',invoiceId:'invoice',records:[],next:null}});(reviewInvoiceMatchException as jest.Mock).mockImplementation(draft=>Promise.resolve({success:true,data:{...preview,kind:draft.kind,exceptionId:draft.kind==='review'?'exception':null}}));(submitInvoiceMatchException as jest.Mock).mockImplementation(command=>Promise.resolve({success:true,data:{...result,kind:command.draft.kind,status:command.draft.kind==='review'?(command.draft.decision==='APPROVE'?'APPROVED':'REJECTED'):'OPEN'}}))})
test.each(['en','fr'] as const)('request and independent review outcomes in %s',async locale=>{mockLocale=locale;const view=show();await review();fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}));expect(await screen.findByText(mockT('outcomes.OPEN'))).toBeVisible();view.unmount();show('review');await review('review');fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}));expect(await screen.findByText(mockT('outcomes.APPROVED'))).toBeVisible();expect(screen.getByRole('link',{name:mockT('openApproval')})).toBeVisible()})
test('partial form survives remount without pretending it is valid',async()=>{const view=show();fireEvent.click(await screen.findByRole('radio'));fireEvent.change(screen.getByLabelText(mockT('reason')),{target:{value:'Partial justification'}});await waitFor(()=>expect(sessionStorage.getItem(invoiceMatchExceptionStorageKey('org','actor','request')+':draft')).toContain('Partial justification'));view.unmount();show();expect(await screen.findByLabelText(mockT('reason'))).toHaveValue('Partial justification');fireEvent.click(screen.getByRole('button',{name:mockT('review')}));expect(await screen.findByRole('alert')).toHaveTextContent(mockT('invalid'));expect(reviewInvoiceMatchException).not.toHaveBeenCalled()})
test.each(['en','fr'] as const)('replacement preview explains preserved expiry and a new independent decision in %s',async locale=>{
  mockLocale=locale
  ;(reviewInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{...preview,previousRequests:[{id:'old',reason:'Earlier supplier justification',status:'EXPIRED',expiresAt:preview.expiresAt}]}})
  show();await review()
  const previous=screen.getByRole('region',{name:mockT('previousRequests')})
  expect(previous).toHaveTextContent(mockT('replacementHelp'))
  expect(previous).toHaveTextContent(mockT('statuses.EXPIRED'))
  expect(previous).toHaveTextContent('Earlier supplier justification')
  expect(submitInvoiceMatchException).not.toHaveBeenCalled()
})
test.each(['en','fr'] as const)('unverified refusal has an explicit warning and honest recorded outcome in %s',async locale=>{
  mockLocale=locale
  ;(reviewInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{...preview,kind:'review',exceptionId:'exception',sourceVerified:false}})
  ;(submitInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{...result,kind:'review',status:'REJECTED',sourceVerification:'UNVERIFIED'}})
  show('review');await form('review')
  fireEvent.change(screen.getByLabelText(mockT('decision')),{target:{value:'REJECT'}})
  fireEvent.change(screen.getByLabelText(mockT('decisionReason')),{target:{value:'Original source cannot be verified'}})
  fireEvent.click(screen.getByRole('button',{name:mockT('review')}))
  expect(await screen.findByText(mockT('refusalWarning'))).toBeVisible()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}))
  expect(await screen.findByText(mockT('refusedUnverified'))).toBeVisible()
  expect(screen.queryByRole('link',{name:mockT('openApproval')})).not.toBeInTheDocument()
})
test('lost response retains the exact command across remount',async()=>{(submitInvoiceMatchException as jest.Mock).mockRejectedValueOnce(new Error('response lost'));const view=show();await review();fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}));expect(await screen.findByRole('alert')).toHaveTextContent(mockT('unknown'));const command=JSON.parse(sessionStorage.getItem(invoiceMatchExceptionStorageKey('org','actor','request'))!);view.unmount();show();fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:mockT('retry')}));expect(await screen.findByText(mockT('outcomes.OPEN'))).toBeVisible();expect(submitInvoiceMatchException).toHaveBeenLastCalledWith(command)})
test('mismatched decision is not a successful operation',async()=>{(submitInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{...result,requestReference:'wrong-request'}});show();await review();fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}));expect(await screen.findByRole('alert')).toHaveTextContent(mockT('unknown'));expect(screen.queryByText(mockT('outcomes.OPEN'))).toBeNull()})
test('stale result retains form and requires review again',async()=>{(submitInvoiceMatchException as jest.Mock).mockResolvedValue({success:false,code:'CONFLICT'});show();await review();fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}));expect(await screen.findByRole('alert')).toHaveTextContent(mockT('stale'));expect(screen.getByLabelText(mockT('reason'))).toHaveValue('Supplier variance');expect(sessionStorage.getItem(invoiceMatchExceptionStorageKey('org','actor','request'))).toBeNull()})
test('blocked evidence cannot be confirmed',async()=>{(reviewInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{...preview,blockers:['SOURCE_REVIEW']}});show();await review();expect(screen.getByText(mockT('blockers.SOURCE_REVIEW'))).toBeVisible();expect(screen.queryByRole('button',{name:mockT('confirm')})).toBeNull()})
test('query failure does not masquerade as empty data',async()=>{(loadInvoiceMatchException as jest.Mock).mockResolvedValue({success:false,code:'DATABASE_UNAVAILABLE'});show();expect(await screen.findByRole('alert')).toHaveTextContent(mockT('loadFailed'));expect(screen.queryByText(mockT('empty'))).toBeNull()})
test('password assurance is required and never persisted',async()=>{(reviewInvoiceMatchException as jest.Mock).mockResolvedValue({success:true,data:{...preview,requiresFreshAuth:true}});(stepUpWithPasswordAction as jest.Mock).mockResolvedValue({success:true});show();await review();expect(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')})).toBeDisabled();fireEvent.change(screen.getByLabelText(mockT('password')),{target:{value:'private-password'}});fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:mockT('confirm')}));expect(await screen.findByText(mockT('outcomes.OPEN'))).toBeVisible();expect(JSON.stringify(sessionStorage)).not.toContain('private-password')})
test('rejection needs an explanation before review',async()=>{show('review');await form('review');fireEvent.change(screen.getByLabelText(mockT('decision')),{target:{value:'REJECT'}});fireEvent.click(screen.getByRole('button',{name:mockT('review')}));expect(await screen.findByRole('alert')).toHaveTextContent(mockT('invalid'));expect(reviewInvoiceMatchException).not.toHaveBeenCalled()})

test('a focused invoice filters the authorized queue without choosing a new decision', async () => {
  render(<InvoiceMatchExceptionWorkbench organizationId="org" actorId="actor" kind="review" initialInvoiceId="invoice" />)
  expect(await screen.findByRole('radio')).not.toBeChecked()
  expect(loadInvoiceMatchException).toHaveBeenCalledWith(expect.objectContaining({ kind: 'review', invoiceId: 'invoice' }))
  expect(screen.getByRole('link', { name: mockT('allInvoices') })).toHaveAttribute('href', '/en/dashboard/purchases/payables/exceptions/review')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(reviewInvoiceMatchException).not.toHaveBeenCalled()
  expect(loadInvoiceMatchExceptionHistory).not.toHaveBeenCalled()
})
