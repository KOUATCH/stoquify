import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { completeVerifiedTransferReceipt, getTransferCustodyReview, listTransferCustodyReviews, recordTransferCustodyFinding, requestTransferCustodyReview } from "@/actions/inventory/transferCustodyActions"
import en from "@/messages/en.json"
import fr from "@/messages/fr.json"
import { TransferCustodyPanel, TransferCustodyQueue } from "../TransferCustodyPanel"

jest.mock("@/actions/inventory/transferCustodyActions", () => ({
  completeVerifiedTransferReceipt: jest.fn(), getTransferCustodyReview: jest.fn(), listTransferCustodyReviews: jest.fn(),
  recordTransferCustodyFinding: jest.fn(), requestTransferCustodyReview: jest.fn(),
}))
jest.mock("@/hooks/useTransferQueries", () => ({ TransferKeys: { all: ["transfers"], detail: (id: string, org: string) => ["transfers", id, org], lists: () => ["transfers", "list"] } }))
jest.mock("@/i18n/routing", () => ({ pickLocale: (locale: string) => locale, localizePath: (path: string, locale: string) => "/" + locale + path }))
let mockLocale: "en" | "fr" = "en"
jest.mock("next-intl", () => ({
  useLocale: () => mockLocale,
  useTranslations: (namespace: string) => (key: string, values: Record<string, string> = {}) => {
    const messages = mockLocale === "fr" ? fr : en
    const value = (namespace + "." + key).split(".").reduce((obj: any, part) => obj[part], messages)
    return String(value).replace(/\{(\w+)\}/g, (_, name) => values[name])
  },
}))
const base = { state: "NEEDS_REVIEW", verifiable: false, canRequest: true, canComplete: false, canRecordFinding: false,
  reviewer: null, finding: null, revision: "a".repeat(64), notes: null, owner: "Site manager", requester: null,
  movementIds: ["movement-a"], lines: [{ lineId: "line", sku: "TRACK-1", outstanding: "2", batchNumber: null, expiryDate: null, serialNumbers: [] }] }
function mount(element: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>)
}
const panel = <TransferCustodyPanel organizationId="org" transferId="transfer" locationId="b" destination="Warehouse B" completed={false} />
beforeEach(() => {
  jest.clearAllMocks()
  mockLocale = "en"
})
it.each(["en", "fr"] as const)("opens an evidence-only review for an uncertain receipt in %s", async lang => {
  mockLocale = lang
  const copy = (lang === "fr" ? fr : en).inventoryTransferLifecycle.custody
  ;(getTransferCustodyReview as jest.Mock).mockResolvedValue({ success: true, data: base })
  ;(requestTransferCustodyReview as jest.Mock).mockResolvedValue({ success: true, data: { ...base, state: "REQUESTED", canRequest: false } })
  mount(panel)
  expect(await screen.findByRole("region", { name: copy.title })).toBeVisible()
  expect(screen.getByText(copy.ambiguousHelp)).toBeVisible()
  const save = screen.getByRole("button", { name: copy.request })
  expect(save).toBeDisabled()
  await userEvent.type(screen.getByRole("textbox", { name: copy.notes }), "Packing list attached to shipment")
  await userEvent.click(save)
  await waitFor(() => expect(requestTransferCustodyReview).toHaveBeenCalledWith({
    organizationId: "org", transferId: "transfer", notes: "Packing list attached to shipment", expectedRevision: base.revision, requestId: expect.any(String),
  }))
  expect(completeVerifiedTransferReceipt).not.toHaveBeenCalled()
})
it.each(["finding", "complete"])("requires independent destination confirmation before %s", async action => {
  const copy = en.inventoryTransferLifecycle.custody
  const verified = action === "complete"
  ;(getTransferCustodyReview as jest.Mock).mockResolvedValue({ success: true, data: { ...base, state: "REQUESTED", canRequest: false,
    canRecordFinding: !verified, verifiable: verified, canComplete: verified, notes: "Prior inspection", requester: "Clerk" } })
  const run = verified ? completeVerifiedTransferReceipt : recordTransferCustodyFinding
  ;(run as jest.Mock).mockResolvedValue({ success: true, data: { ...base, state: "RESOLVED", canRequest: false } })
  mount(panel)
  const button = await screen.findByRole("button", { name: verified ? copy.complete : copy.recordFinding })
  await userEvent.type(screen.getByRole("textbox", { name: copy.notes }), "Checked source movements")
  expect(button).toBeDisabled()
  await userEvent.click(screen.getByRole("checkbox"))
  await userEvent.click(button)
  await waitFor(() => expect(run).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: base.revision, locationId: "b" })))
  if (!verified) expect(completeVerifiedTransferReceipt).not.toHaveBeenCalled()
})
it("paginates beyond an empty candidate page to a scoped transfer detail", async () => {
  ;(listTransferCustodyReviews as jest.Mock).mockResolvedValueOnce({ success: true, data: { rows: [], nextCursor: "next-page" } })
    .mockResolvedValueOnce({ success: true, data: { rows: [{ transferId: "abc", transferNumber: "TR-2", status: "COMPLETED", state: "NEEDS_REVIEW", owner: null }], nextCursor: null } })
  mount(<TransferCustodyQueue organizationId="org" />)
  expect(await screen.findByText(en.inventoryTransferLifecycle.custody.emptyPage)).toBeVisible()
  await userEvent.click(screen.getByRole("button", { name: en.inventoryTransferLifecycle.next }))
  expect(await screen.findByRole("link", { name: "TR-2" })).toHaveAttribute("href", "/en/dashboard/inventory/transfers/abc")
  expect(listTransferCustodyReviews).toHaveBeenLastCalledWith({ organizationId: "org", after: "next-page" })
})
