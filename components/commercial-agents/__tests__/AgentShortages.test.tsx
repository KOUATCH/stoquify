import "@testing-library/jest-dom"
import { useState } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import {
  listCommercialAgentShortages, requestCommercialAgentShortage, reviewCommercialAgentShortage,
} from "@/actions/commercial-agents/commercial-agent-shortage.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import type { ShortageDecision, ShortagePage, ShortageRow } from "@/services/commercial-agents/commercial-agent-shortage.contracts"
import { AgentShortages } from "../AgentShortages"

jest.mock("lucide-react", () => ({ X: () => null }))
jest.mock("@/components/dashboard/primitives/command-center-primitives", () => ({ dashboardPanelClass: "dashboard-glass-panel" }))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))
jest.mock("@/actions/commercial-agents/commercial-agent-shortage.actions", () => ({
  listCommercialAgentShortages: jest.fn(), requestCommercialAgentShortage: jest.fn(), reviewCommercialAgentShortage: jest.fn(),
}))

const workspace: CommercialAgentWorkspace = {
  historyScope: "scope", businessDate: "2026-12-17", userId: "operator", currency: "XAF", settlementsVisible: true,
  capabilities: { createAgent: false, dispatch: false, intake: true, review: false },
  agents: [{ id: "agent", name: "Jo", code: "A-7", isActive: false }],
  locations: [{ id: "site", code: "WH", name: "Store", canDispatch: false }],
  sessions: [{ id: "other", locationId: "other", sessionNumber: "Other shift" },
    { id: "session", locationId: "site", sessionNumber: "Morning shift" }],
  items: [], dispatches: [], settlements: [],
}

const row: ShortageRow = {
  id: "day", agentId: "agent", locationId: "site", businessDate: "2026-12-16", reference: "DAY-1", currency: "XAF",
  declaredCash: "980", countedCash: "900", salesTotal: "1000", referenceTotal: "1000", cashReceiptReference: "CASH-1",
  submittedById: "clerk", reviewNote: null, exceptionNote: "Missing goods", status: "APPROVED",
  lines: [{ id: "line", dispatchLineId: "dispatch", dispatchReference: "SLIP-1", itemName: "Bread", sku: "BR", unitLabel: "pc",
    batchNumber: "LOT-3", expiryDate: "2026-12-25", soldQuantity: "2", damagedQuantity: "0", saleableQuantity: "1",
    missingQuantity: "3", lineAmount: "1000" }],
  version: "v1", disputed: false, posted: true, cashShort: "100", verified: "950", outstanding: "50",
  openLines: [{ dispatchLineId: "dispatch", remaining: "2", canRelease: true }],
  decisions: [], allowed: ["RECOVER", "HOLD", "SALE", "DISPUTE"],
}

const pending: ShortageDecision = {
  id: "loss", operation: "WRITE_OFF", reference: "LOST-1", status: "PENDING", dispatchLineId: "dispatch", quantity: "1",
  amount: null, reason: "Loss confirmed", evidenceReference: "PROOF", requestedById: "clerk", createdAt: "2026-12-17T09:00:00Z",
  reviewedById: null, reviewedAt: null, reviewEvidence: null, reviewNote: null, canReview: true,
  chargeId: null, receivableAccountId: null, receiptLineId: null, posSessionId: null, stockEventId: null,
  adjustmentId: null, journalEntryId: null, supplementaryReference: null, carryingValue: null, outstanding: null,
}

const list = jest.mocked(listCommercialAgentShortages)
const request = jest.mocked(requestCommercialAgentShortage)
const review = jest.mocked(reviewCommercialAgentShortage)
const refresh = jest.fn()
const ok = { success: true, status: 200, error: null, data: { id: "loss" } } as const

function results(rows: ShortageRow[], extra: Partial<ShortagePage> = {}) {
  const data: ShortagePage = { rows, historyScope: "scope", count: rows.length, hasMore: false, accounts: [], receipts: [], ...extra }
  return { success: true, status: 200, error: null, data } as const
}
function Panel({ visible = true, locale = "en" }: { visible?: boolean; locale?: "en" | "fr" }) {
  const [busy, setBusy] = useState(false)
  return <AgentShortages workspace={visible ? workspace : { ...workspace, settlementsVisible: false }}
    locale={locale} refresh={refresh} refreshing={busy} setBusy={setBusy} />
}
async function open(overrides: Partial<ShortageRow> = {}, extra: Partial<ShortagePage> = {}, locale: "en" | "fr" = "en") {
  list.mockResolvedValue(results([{ ...row, ...overrides }], extra))
  render(<Panel locale={locale} />)
  fireEvent.click(screen.getByText(/Missing stock and cash shortages|Produits manquants et écarts de caisse/))
  fireEvent.click(await screen.findByText(/Review DAY-1|Examiner DAY-1/))
}
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
function evidence() {
  fill("Request reference", "SHORT-1")
  fill("Request evidence reference", "PROOF-1")
  fill("Request reason", "Checked original record")
}
const common = { reference: "SHORT-1", evidenceReference: "PROOF-1", reason: "Checked original record", version: "v1", settlementId: "day" }

beforeEach(() => {
  jest.resetAllMocks()
  request.mockResolvedValue(ok as Awaited<ReturnType<typeof request>>)
  review.mockResolvedValue(ok as Awaited<ReturnType<typeof review>>)
})

test("does not fetch hidden records and retains filters across pages without exposing stale data", async () => {
  const { rerender } = render(<Panel visible={false} />)
  expect(screen.queryByText("Missing stock and cash shortages")).toBeNull()
  rerender(<Panel />)
  expect(list).not.toHaveBeenCalled()
  list.mockRejectedValueOnce(new Error("Timeout"))
    .mockResolvedValueOnce(results([row], { hasMore: true }))
    .mockResolvedValueOnce(results([{ ...row, reference: "PRIVATE" }], { historyScope: "another user" }))
  fireEvent.click(screen.getByText("Missing stock and cash shortages"))
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load")
  fill("Find an agent or reference", " DAY ")
  fill("Shortage filter", "PENDING")
  click("Show shortages")
  fireEvent.click(await screen.findByRole("button", { name: "Next shortages" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("Sign in again")
  expect(list).toHaveBeenLastCalledWith({ page: 1, search: "DAY", scope: "PENDING" })
  expect(screen.queryByText(/PRIVATE|DAY-1/)).toBeNull()
})

test("distinguishes the count and posted balances, limits recovery to the site and retries exactly once on demand", async () => {
  request.mockRejectedValueOnce(new Error("Interrupted"))
  await open()
  expect(screen.getByText("Short at handover").nextElementSibling).toHaveTextContent("100.00 XAF")
  expect(screen.getByText("Outstanding sales").nextElementSibling).toHaveTextContent("50.00 XAF")
  expect(screen.getByText("Verified collections").nextElementSibling).toHaveTextContent("950.00 XAF")
  expect(screen.getByText("Still missing").nextElementSibling).toHaveTextContent("2 pc")
  fill("Shortage action", "RECOVER")
  fill("Missing stock line", "dispatch")
  expect(screen.queryByText("Other shift")).toBeNull()
  fill("Quantity to resolve", "2.001")
  expect(screen.getByRole("alert")).toHaveTextContent("exceeds")
  expect(screen.getByRole("button", { name: "Submit shortage request" })).toBeDisabled()
  fill("Quantity to resolve", "1,5")
  fill("POS session", "session")
  evidence()
  click("Submit shortage request")
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText(/I inspected/))
  click("Submit shortage request")
  const retry = await screen.findByRole("button", { name: "Retry same submission" })
  expect(screen.getByRole("button", { name: "Show shortages" })).toBeDisabled()
  expect(screen.getByLabelText("Quantity to resolve")).toBeDisabled()
  fireEvent.click(retry)
  expect(await screen.findByText("Shortage request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  expect(request).toHaveBeenCalledWith({ ...common, operation: "RECOVER", quantity: "1.5",
    dispatchLineId: "dispatch", posSessionId: "session", inspected: true })
  expect(refresh).toHaveBeenCalledTimes(1)
})

test("holds expired serials for inspection and locks the quantity to one in French", async () => {
  await open({ allowed: ["HOLD"], lines: [{ ...row.lines[0], serialNumber: "SN1", expiryDate: "2026-12-12", missingQuantity: "1" }],
    openLines: [{ dispatchLineId: "dispatch", remaining: "1", canRelease: false }] }, {}, "fr")
  expect(screen.getByText(/Remise en vente bloquée/)).toBeVisible()
  expect(screen.queryByRole("option", { name: /Remettre en stock/ })).toBeNull()
  fill("Traitement de l’écart", "HOLD")
  fill("Ligne de stock manquant", "dispatch")
  expect(screen.getByLabelText("Quantité à régulariser")).toHaveAttribute("readonly")
  expect(screen.getByLabelText("Quantité à régulariser")).toHaveValue("1")
  expect(screen.getAllByText(/SN1/).length).toBeGreaterThan(0)
})

test("reports a late sale as a separate amount and never sends the original cash count", async () => {
  await open({ lines: [...row.lines, { ...row.lines[0], id: "other", dispatchLineId: "recalled", batchNumber: "RECALLED" }],
    openLines: [...row.openLines, { dispatchLineId: "recalled", remaining: "1", canRelease: false }] })
  fill("Shortage action", "SALE")
  expect(screen.queryByRole("option", { name: /RECALLED/ })).toBeNull()
  fill("Missing stock line", "dispatch")
  fill("POS session", "session")
  fill("Quantity to resolve", "1")
  fill("Unreported gross sale (XAF)", "499,50")
  evidence()
  click("Submit shortage request")
  expect(await screen.findByText("Shortage request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledWith({ ...common, operation: "SALE", amount: "499.50", posSessionId: "session",
    dispatchLineId: "dispatch", quantity: "1" })
})

test("requires signed acceptance and a receivable account, keeps the carrying value server-owned", async () => {
  await open({ allowed: ["CHARGE"] }, { accounts: [{ id: "ar", label: "Agent receivables" }] })
  fill("Shortage action", "CHARGE")
  fill("Missing stock line", "dispatch")
  fill("Quantity to resolve", "1")
  fill("Agent receivable account", "ar")
  evidence()
  expect(screen.getByRole("button", { name: "Submit shortage request" })).toBeDisabled()
  fill("Amount accepted by agent (XAF)", "40,25")
  click("Submit shortage request")
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText(/I checked the agent/))
  click("Submit shortage request")
  expect(await screen.findByText("Shortage request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledWith({ ...common, operation: "CHARGE", receivableAccountId: "ar", acknowledged: true, amount: "40.25",
    dispatchLineId: "dispatch", quantity: "1" })
})

test("lets the reviewer check the signed amount and receivable account before approval", async () => {
  await open({ decisions: [{ ...pending, operation: "CHARGE", amount: "40.25", receivableAccountId: "ar" }] },
    { accounts: [{ id: "ar", label: "Agent receivables" }] })
  expect(screen.getByText("Amount accepted by agent").nextElementSibling).toHaveTextContent("40.25 XAF")
  expect(screen.getByText("Agent receivables")).toBeVisible()
  expect(screen.getByText(/exact match/)).toBeVisible()
  expect(screen.getByLabelText("Shortage decision")).toBeVisible()
})

test("links only a posted receipt offered for this settlement and its retained charge", async () => {
  await open({ allowed: ["REPAY"], openLines: [], decisions: [
    { ...pending, id: "charge", operation: "CHARGE", status: "APPROVED", outstanding: "48", journalEntryId: "JE-7", carryingValue: "60" },
  ] }, { receipts: [
    { chargeId: "another", receiptLineId: "other", label: "Foreign receipt", amount: "33" },
    { chargeId: "charge", receiptLineId: "proof", label: "Receipt 88", amount: "25" },
  ] })
  expect(screen.getByText("Agent debt remaining").nextElementSibling).toHaveTextContent("48.00 XAF")
  expect(screen.getByText("JE-7")).toBeVisible()
  fill("Shortage action", "REPAY")
  expect(screen.queryByText(/Foreign receipt/)).toBeNull()
  fill("Posted repayment receipt", "proof")
  evidence()
  click("Submit shortage request")
  expect(await screen.findByText("Shortage request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledWith({ ...common, operation: "REPAY", receiptLineId: "proof", chargeId: "charge", amount: "25" })
})

test("protects a financial review when receipt evidence is unavailable", async () => {
  await open({ decisions: [{ ...pending, operation: "REPAY", receiptLineId: null, chargeId: "charge", dispatchLineId: null }] })
  expect(screen.getByRole("alert")).toHaveTextContent("Financial evidence unavailable")
  expect(screen.getByRole("option", { name: "Approve" })).toBeDisabled()
})

test("a dispute permits a request to resume without consuming stock or creating a charge", async () => {
  await open({ disputed: true, allowed: ["RESUME"] })
  expect(screen.getByText(/Dispute open/)).toBeVisible()
  expect(screen.queryByRole("option", { name: /loss|debt/ })).toBeNull()
  fill("Shortage action", "RESUME")
  expect(screen.queryByLabelText("Quantity to resolve")).toBeNull()
  evidence()
  click("Submit shortage request")
  expect(await screen.findByText("Shortage request submitted for review.")).toBeVisible()
  expect(request).toHaveBeenCalledWith({ ...common, operation: "RESUME" })
})

test("requires explicit confirmation and re-submission after identity verification for a stock loss", async () => {
  review.mockResolvedValueOnce({ success: false, code: "FRESH_AUTH_REQUIRED", status: 403, error: "Verify identity" } as Awaited<ReturnType<typeof review>>)
  jest.mocked(stepUpWithPasswordAction).mockResolvedValueOnce({ success: true, data: {
    verifiedAt: "2026-12-17T12:05:00Z", method: "password", assuranceLevel: 1,
  }, error: null, code: null, retryAfterSeconds: null })
  await open({ decisions: [pending] })
  expect(screen.queryByLabelText("Shortage action")).toBeNull()
  fill("Shortage decision", "APPROVED")
  fill("Review reason", "Reviewed evidence")
  fill("Review evidence reference", "REVIEW-1")
  click("Record shortage decision")
  expect(review).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText(/I confirm/))
  click("Record shortage decision")
  const dialog = within(await screen.findByRole("dialog"))
  fireEvent.change(dialog.getByLabelText("Current password"), { target: { value: "Synthetic verification" } })
  fireEvent.click(dialog.getByRole("button", { name: "Verify identity" }))
  expect(await screen.findByText(/Identity verified/)).toBeVisible()
  expect(review).toHaveBeenCalledTimes(1)
  click("Record shortage decision")
  expect(await screen.findByText("Shortage decision recorded.")).toBeVisible()
  expect(review).toHaveBeenLastCalledWith({ shortageId: "loss", decision: "APPROVED", evidenceReference: "REVIEW-1", reason: "Reviewed evidence" })
})

test("a recalled recovery allows rejection and never permits approval", async () => {
  await open({ decisions: [{ ...pending, operation: "RECOVER" }], openLines: [{ ...row.openLines[0], canRelease: false }] })
  expect(screen.getByRole("option", { name: "Approve" })).toBeDisabled()
  fill("Shortage decision", "REJECTED")
  fill("Review reason", "Batch recalled")
  fill("Review evidence reference", "RECALL")
  click("Record shortage decision")
  expect(await screen.findByText("Shortage decision recorded.")).toBeVisible()
  expect(review).toHaveBeenCalledWith({ shortageId: "loss", decision: "REJECTED", evidenceReference: "RECALL", reason: "Batch recalled" })
})

test("keeps unavailable collection amounts and restricted review controls distinct from a zero balance", async () => {
  await open({ decisions: [{ ...pending, canReview: false }], verified: null, outstanding: null, posted: false })
  expect(screen.queryByLabelText("Shortage decision")).toBeNull()
  expect(screen.queryByText("Carrying value")).toBeNull()
  expect(screen.getByText("Verified collections").nextElementSibling).toHaveTextContent("—")
  expect(screen.getByText(/Post the sale in Agent Finance/)).toBeVisible()
})

test("retains the original count after full collection without asking for another deposit", async () => {
  await open({ verified: "1000", outstanding: "0", openLines: [], allowed: [] })
  expect(screen.getByText("Short at handover").nextElementSibling).toHaveTextContent("100.00 XAF")
  expect(screen.getByText("Outstanding sales").nextElementSibling).toHaveTextContent("0.00 XAF")
  expect(screen.getByText(/Verified collections cover the sale/)).toBeVisible()
  expect(screen.queryByText(/Reconcile posted receipts/)).toBeNull()
  expect(screen.queryByLabelText("Shortage action")).toBeNull()
})
