import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { InvoicePreparationWorkbench, invoicePreparationStorageKey } from "../InvoicePreparationWorkbench"
import { loadInvoicePreparation, reviewInvoicePreparation, submitInvoicePreparation } from "@/actions/purchasing/invoice-preparation.actions"
import { invoicePdfCaptureCopy } from "../InvoicePdfCapture"
import en from "@/messages/en.json"
import fr from "@/messages/fr.json"
let mockLocale: "en" | "fr" = "en"
const mockT = (key: string) => key.split('.').reduce((v: any,k)=>v[k],(mockLocale==='en'?en:fr).invoicePreparation)
jest.mock("next-intl",()=>({useLocale:()=>mockLocale,useTranslations:(namespace:string)=>namespace === "purchaseExceptions"
  ? (key: keyof typeof en.purchaseExceptions) => (mockLocale === "en" ? en : fr).purchaseExceptions[key]
  : mockT}))
jest.mock("lucide-react",()=>({X:()=>null,AlertTriangle:()=>null,CheckCircle2:()=>null,Clock:()=>null}))
jest.mock("@/actions/purchasing/invoice-preparation.actions",()=>({loadInvoicePreparation:jest.fn(),reviewInvoicePreparation:jest.fn(),submitInvoicePreparation:jest.fn()}))
const draft={supplierId:'supplier',invoiceNumber:'INV-1',invoiceDate:'2026-08-10',currency:'XAF',documentReference:'https://example.invalid/retained',documentSha256:'a'.repeat(64),lines:[{goodsReceiptLineId:'receipt',description:'Goods',quantity:'1',unitCost:'2700.00',taxRate:'0'}]}
const command={draft,expectedRevision:'b'.repeat(64),idempotencyKey:'request-preparation-1'}
const outcome={organizationId:'org',actorId:'actor',invoiceId:'invoice',invoiceNumber:'INV-1',recordedAt:'2026-08-10T10:00:00Z',requestReference:command.idempotencyKey,reviewedRevision:command.expectedRevision,preparationStatus:'DISPUTED',total:'2700.00',currency:'XAF',documentReference:draft.documentReference,documentSha256:draft.documentSha256,replayed:true,sourceEventId:'event',currentPreparationState:'SUPERSEDED',observedInvoiceStatus:'POSTED',observedTotal:'2500.00',observedAt:'2026-09-08T10:00:00Z',archived:false}
const key=invoicePreparationStorageKey('org','actor')
function show(){return render(<InvoicePreparationWorkbench organizationId="org" actorId="actor" />)}
beforeEach(()=>{jest.clearAllMocks();sessionStorage.clear();mockLocale='en';sessionStorage.setItem(key,JSON.stringify(command));(submitInvoicePreparation as jest.Mock).mockResolvedValue({success:true,data:outcome});(loadInvoicePreparation as jest.Mock).mockResolvedValue({success:false,code:'NOT_FOUND'})})
test.each(['en','fr'] as const)('recovery distinguishes original values from current posted observation in %s',async locale=>{
  mockLocale=locale;show();const dialog=await screen.findByRole('dialog');expect(loadInvoicePreparation).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button',{name:mockT('retry')}))
  await waitFor(()=>expect(within(dialog).getByText(mockT('preparationStates.SUPERSEDED'))).toBeVisible())
  expect(dialog).toHaveTextContent(mockT('observationHelp')); expect(dialog).not.toHaveTextContent(mockT('reviewHelp'))
  expect(dialog).toHaveTextContent('2700.00');expect(dialog).toHaveTextContent('2500.00');expect(dialog).toHaveTextContent(mockT('invoiceStates.POSTED'));expect(dialog).not.toHaveTextContent(mockT('disputed'));expect(submitInvoicePreparation).toHaveBeenCalledWith(command)
})
test('invalid current proof is shown as unverified while archived evidence stays historical',async()=>{
  ;(submitInvoicePreparation as jest.Mock).mockResolvedValue({success:true,data:{...outcome,currentPreparationState:'UNVERIFIED',archived:true}})
  show();const dialog=await screen.findByRole('dialog');fireEvent.click(within(dialog).getByRole('button',{name:mockT('retry')}))
  expect(await within(dialog).findByText(mockT('preparationStates.UNVERIFIED'))).toBeVisible();expect(dialog).toHaveTextContent(mockT('archivedObservation'))
})
test('mismatched request is not accepted as recovered preparation',async()=>{
  ;(submitInvoicePreparation as jest.Mock).mockResolvedValue({success:true,data:{...outcome,requestReference:'wrong'}})
  show();const dialog=await screen.findByRole('dialog');fireEvent.click(within(dialog).getByRole('button',{name:mockT('retry')}))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(mockT('unknown'));expect(sessionStorage.getItem(key)).not.toBeNull();expect(within(dialog).queryByText(mockT('preparationStates.SUPERSEDED'))).toBeNull()
})
test('missing current observation does not present old protocol response as current truth',async()=>{
  ;(submitInvoicePreparation as jest.Mock).mockResolvedValue({success:true,data:{...outcome,currentPreparationState:undefined}})
  show();const dialog=await screen.findByRole('dialog');fireEvent.click(within(dialog).getByRole('button',{name:mockT('retry')}))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(mockT('unknown'));expect(sessionStorage.getItem(key)).not.toBeNull()
})
test('denied recovery clears the exact request and private state',async()=>{
  ;(submitInvoicePreparation as jest.Mock).mockResolvedValue({success:false,code:'FORBIDDEN'})
  show();fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:mockT('retry')}))
  expect(await screen.findByRole('alert')).toHaveTextContent(mockT('denied'));expect(sessionStorage.getItem(key)).toBeNull();expect(screen.queryByRole('dialog')).toBeNull()
})

test("a linked receipt defers to an exact invoice request already pending", async () => {
  render(<InvoicePreparationWorkbench organizationId="org" actorId="actor" initialSource={{ supplierId: "another-supplier", receiptId: "linked-receipt" }} />)
  const dialog = await screen.findByRole("dialog")
  expect(loadInvoicePreparation).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole("button", { name: mockT("retry") }))
  await waitFor(() => expect(submitInvoicePreparation).toHaveBeenCalledWith(command))
})

test("a fresh linked receipt loads only its scoped supplier and receipt", async () => {
  sessionStorage.removeItem(key)
  jest.mocked(loadInvoicePreparation).mockResolvedValue({success:true,data:{
    organizationId:"org",actorId:"actor",currency:"XAF",checkedAt:"2026-09-08T10:00:00Z",
    suppliers:[],supplierNext:null,selectedSupplier:{id:"supplier",name:"Fixture supplier"},receipts:[],receiptNext:null,
  }} as never)
  render(<InvoicePreparationWorkbench organizationId="org" actorId="actor" initialSource={{ supplierId: "supplier", receiptId: "linked-receipt" }} />)
  await waitFor(() => expect(loadInvoicePreparation).toHaveBeenCalledWith({supplierId:"supplier",receiptId:"linked-receipt"}))
  expect(screen.getByText(en.purchaseExceptions.linkedReceipt)).toBeVisible()
  expect(await screen.findByRole("option",{name:"Fixture supplier"})).toBeVisible()
})

const originalFetch = globalThis.fetch
const pdfResult = {
  id: "capture-1", revision: 1, documentSha256: "d".repeat(64),
  documentReference: "/api/purchasing/invoice-captures/capture-1/document",
  header: { invoiceNumber: "PDF-100", invoiceDate: "2026-08-10", currency: "XAF", subtotal: "300.00", tax: "0.00", total: "300.00", sources: { invoiceNumber: { page: 1, source: "invoice number" } } },
  lines: [
    { description: "Boxes", quantity: "2", unitCost: "100", taxRate: "0", goodsReceiptLineId: "receipt-1" },
    { description: "Paper", quantity: "1", unitCost: "100", taxRate: "0", goodsReceiptLineId: "unknown-receipt" },
  ],
  warnings: ["UNRESOLVED_RECEIPT"],
}

function loadCapturePage(locale: "en" | "fr" = "en", captureEnabled = true) {
  mockLocale = locale
  sessionStorage.removeItem(key)
  jest.mocked(loadInvoicePreparation).mockResolvedValue({ success: true, data: {
    organizationId: "org", actorId: "actor", currency: "XAF", checkedAt: "2026-09-08T10:00:00Z",
    suppliers: [{ id: "supplier", name: "Fixture supplier" }], supplierNext: null,
    selectedSupplier: { id: "supplier", name: "Fixture supplier" }, receiptNext: null,
    receipts: [
      { id: "receipt-1", receiptNumber: "GR1", orderNumber: "PO1", description: "Boxes", descriptionFr: "Boîtes", available: "10", unitCost: "100" },
      { id: "receipt-2", receiptNumber: "GR2", orderNumber: "PO2", description: "Paper", descriptionFr: "Papier", available: "5", unitCost: "100" },
    ],
  } })
  render(<InvoicePreparationWorkbench organizationId="org" actorId="actor" captureEnabled={captureEnabled} initialSource={{ supplierId: "supplier", receiptId: "linked-receipt" }} />)
  return invoicePdfCaptureCopy(locale)
}

const pdfFile = () => new File(["%PDF-1.7"], "invoice.pdf", { type: "application/pdf" })
const pdfResponse = (data: typeof pdfResult) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) })
afterEach(() => { globalThis.fetch = originalFetch })

test.each(["en", "fr"] as const)("reviews editable PDF suggestions only after mapping receipt lines in %s", async locale => {
  const copy = loadCapturePage(locale)
  const fetchPdf = jest.fn().mockResolvedValue(pdfResponse(pdfResult))
  globalThis.fetch = fetchPdf
  const invoiceNumber = screen.getByLabelText(mockT("number"))
  fireEvent.change(invoiceNumber, { target: { value: "MANUAL-1" } })
  const file = await screen.findByLabelText(copy.file)
  fireEvent.change(file, { target: { files: [pdfFile()] } })
  fireEvent.click(screen.getByRole("button", { name: copy.read }))
  const apply = await screen.findByRole("button", { name: copy.apply })
  expect(invoiceNumber).toHaveValue("MANUAL-1")
  const payload = fetchPdf.mock.calls[0][1].body as FormData
  expect(payload.get("supplierId")).toBe("supplier")
  expect(payload.get("requestKey")).toEqual(expect.any(String))
  fireEvent.click(apply)
  expect(invoiceNumber).toHaveValue("PDF-100")
  expect(screen.getByText(copy.sourcePage(1))).toBeVisible()
  expect(screen.getByRole("link", { name: copy.open })).toHaveAttribute("href", window.location.origin + pdfResult.documentReference)
  const matches = screen.getAllByRole("combobox", { name: new RegExp(copy.receipt) })
  expect(matches[0]).toHaveValue("receipt-1")
  expect(matches[1]).toHaveValue("")
  const reviewButton = screen.getByRole("button", { name: mockT("review") })
  expect(reviewButton).toBeDisabled()
  expect(reviewInvoicePreparation).not.toHaveBeenCalled()
  expect(submitInvoicePreparation).not.toHaveBeenCalled()
  expect(sessionStorage.getItem(key + ":draft")).not.toContain("PDF-100")
  expect(sessionStorage.getItem(key)).toBeNull()

  fireEvent.change(matches[1], { target: { value: "receipt-2" } })
  fireEvent.change(invoiceNumber, { target: { value: "PDF-100-CHECKED" } })
  jest.mocked(reviewInvoicePreparation).mockResolvedValue({ success: false, data: null, code: "CONFLICT", error: "Source changed" })
  fireEvent.click(reviewButton)
  expect(await screen.findByRole("alert")).toHaveTextContent(mockT("stale"))
  expect(reviewInvoicePreparation).toHaveBeenCalledWith(expect.objectContaining({
    capture: { id: pdfResult.id, revision: pdfResult.revision },
    documentSha256: pdfResult.documentSha256,
    invoiceNumber: "PDF-100-CHECKED",
    lines: [expect.objectContaining({ goodsReceiptLineId: "receipt-1" }), expect.objectContaining({ goodsReceiptLineId: "receipt-2" })],
  }))
  expect(submitInvoicePreparation).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: copy.manual }))
  expect(invoiceNumber).toHaveValue("MANUAL-1")
  expect(screen.getByLabelText(mockT("file"))).toBeEnabled()
})

test("rejects out-of-scope document links and retries the same PDF request", async () => {
  const copy = loadCapturePage()
  const fetchPdf = jest.fn().mockResolvedValue(pdfResponse({ ...pdfResult, documentReference: "https://different.example" + pdfResult.documentReference }))
  globalThis.fetch = fetchPdf
  fireEvent.change(await screen.findByLabelText(copy.file), { target: { files: [pdfFile()] } })
  const read = screen.getByRole("button", { name: copy.read })
  fireEvent.click(read)
  expect(await screen.findByText(copy.failed)).toBeVisible()
  expect(screen.queryByRole("link", { name: copy.open })).toBeNull()
  expect(screen.getByLabelText(mockT("file"))).toBeEnabled()
  fireEvent.click(read)
  await waitFor(() => expect(fetchPdf).toHaveBeenCalledTimes(2))
  expect(fetchPdf.mock.calls[1][1].body.get("requestKey")).toBe(fetchPdf.mock.calls[0][1].body.get("requestKey"))
  await screen.findByText(copy.failed)
})

test("leaves the manual invoice fields available when capture is off", async () => {
  const copy = loadCapturePage("en", false)
  await screen.findByRole("option", { name: "Fixture supplier" })
  expect(screen.queryByLabelText(copy.file)).toBeNull()
  expect(screen.getByLabelText(mockT("file"))).toBeEnabled()
})

test("retains the exact captured invoice command after an uncertain submission", async () => {
  const copy = loadCapturePage()
  globalThis.fetch = jest.fn().mockResolvedValue(pdfResponse({
    ...pdfResult,
    lines: [{ ...pdfResult.lines[0], goodsReceiptLineId: "receipt-1" }],
  }))
  fireEvent.change(await screen.findByLabelText(copy.file), { target: { files: [pdfFile()] } })
  fireEvent.click(screen.getByRole("button", { name: copy.read }))
  fireEvent.click(await screen.findByRole("button", { name: copy.apply }))

  jest.mocked(reviewInvoicePreparation).mockImplementationOnce(async input => ({ success: true, data: {
    organizationId: "org", actorId: "actor", draft: input, revision: "f".repeat(64),
    checkedAt: "2026-09-08T10:00:00Z", supplierName: "Fixture supplier",
    subtotal: "200.00", tax: "0.00", total: "200.00", variance: "0.00",
    lines: [{ id: "receipt-1", available: "10", quantity: "2", total: "200.00", variance: "0.00" }],
  } }))
  jest.mocked(submitInvoicePreparation).mockRejectedValue(new Error("lost response"))
  fireEvent.click(screen.getByRole("button", { name: mockT("review") }))
  const dialog = await screen.findByRole("dialog")
  expect(submitInvoicePreparation).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole("button", { name: mockT("confirm") }))
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(mockT("unknown"))
  const retained = JSON.parse(sessionStorage.getItem(key)!)
  expect(retained.draft.capture).toEqual({ id: pdfResult.id, revision: pdfResult.revision })
  expect(retained.draft).not.toHaveProperty("header")
  expect(retained.draft.lines[0]).not.toHaveProperty("sources")
  fireEvent.click(within(dialog).getByRole("button", { name: mockT("retry") }))
  await waitFor(() => expect(submitInvoicePreparation).toHaveBeenCalledTimes(2))
  expect(submitInvoicePreparation).toHaveBeenNthCalledWith(1, retained)
  expect(submitInvoicePreparation).toHaveBeenNthCalledWith(2, retained)
})

test("keeps manual entry available for a PDF without document totals", async () => {
  const copy = loadCapturePage()
  const { tax: _tax, ...header } = pdfResult.header
  globalThis.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true, data: { ...pdfResult, header } }) })
  fireEvent.change(await screen.findByLabelText(copy.file), { target: { files: [pdfFile()] } })
  fireEvent.click(screen.getByRole("button", { name: copy.read }))
  expect(await screen.findByText(copy.missingTotals)).toBeVisible()
  expect(screen.getByRole("button", { name: copy.apply })).toBeDisabled()
  expect(screen.getByLabelText(mockT("file"))).toBeEnabled()
})
