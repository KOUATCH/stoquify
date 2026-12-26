import "@testing-library/jest-dom"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { findCommercialAgentReceiptEvidence, loadCommercialAgentFinanceWorkspace, postCommercialAgentSale, prepareCommercialAgentReceipt, reconcileCommercialAgentDeposit } from "@/actions/commercial-agents/commercial-agent-finance.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import type { CommercialAgentFinanceWorkspaceData } from "@/services/commercial-agents/commercial-agent-finance.contracts"
import { CommercialAgentFinanceWorkspace } from "../CommercialAgentFinanceWorkspace"

const mockRouter = { refresh: jest.fn() }
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter }))
jest.mock("@/i18n/navigation", () => ({ Link: "a" }))
jest.mock("lucide-react", () => ({ X: () => null }))
jest.mock("@/components/dashboard/primitives/command-center-primitives", () => ({ dashboardPanelClass: "dashboard-glass-panel" }))
jest.mock("@/actions/commercial-agents/commercial-agent-finance.actions", () => ({
  calculateCommercialAgentMonthlyCommission: jest.fn(), findCommercialAgentReceiptEvidence: jest.fn(), loadCommercialAgentFinanceWorkspace: jest.fn(),
  postCommercialAgentSale: jest.fn(), prepareCommercialAgentReceipt: jest.fn(), reconcileCommercialAgentDeposit: jest.fn(),
}))
jest.mock("@/actions/security/step-up-auth.actions", () => ({ stepUpWithPasswordAction: jest.fn() }))
jest.mock("@/actions/commercial-agents/commercial-agent-control.actions", () => ({
  loadAgentFinanceControl: jest.fn(), requestAgentFinanceControl: jest.fn(), reviewAgentFinanceControl: jest.fn(),
}))

const settlement = { id: "settlement", reference: "DAY-1", agentName: "Pilot agent", locationName: "Sales point", businessDate: "2026-11-20",
  currency: "XAF", gross: "500.00", receiptReference: "CASH-1", posting: null }
const workspace: CommercialAgentFinanceWorkspaceData = {
  history: { scope: "org:user", moreSettlements: false, moreStatements: false },
  currency: "XAF", defaultMonth: "2026-11", capabilities: { post: true, reconcile: false, commission: false },
  agents: [{ id: "agent", name: "Pilot agent", code: "AG-1" }],
  accounts: [
    { id: "receivable", code: "411", name: "Agent receivable", type: "ASSET" }, { id: "inventory", code: "311", name: "Inventory", type: "ASSET" },
    { id: "revenue", code: "701", name: "Revenue", type: "REVENUE" }, { id: "tax", code: "443", name: "Tax", type: "LIABILITY" },
    { id: "clearing", code: "471", name: "Clearing", type: "LIABILITY", allowManualPost: true }, { id: "cogs", code: "603", name: "COGS", type: "EXPENSE" },
  ],
  settlements: [settlement], statements: [],
}
const posting = { id: "posting", journalEntryId: "journal", journalNumber: "SALE-1", net: "400.00", tax: "100.00", cost: "25.00",
  verified: "0.00", outstanding: "500.00", allocations: [] }
const deposits = { ...workspace, capabilities: { post: false, reconcile: true, commission: false }, settlements: [{ ...settlement, posting }] }
const reconciled = { ...deposits, settlements: [{ ...settlement, posting: {
  ...posting, verified: "500.00", outstanding: "0.00",
  allocations: [{ id: "allocation", amount: "500.00", verifiedAt: "2026-11-20T10:00:00Z", proofNumber: "CA-1", journalNumber: "DEP-1" }],
} }] }

beforeEach(() => jest.clearAllMocks())

test("retains the posting form through identity verification and waits for explicit resubmission", async () => {
  const post = jest.mocked(postCommercialAgentSale)
  post.mockResolvedValueOnce({ success: false, code: "FRESH_AUTH_REQUIRED", status: 403, error: "Verify identity" } as Awaited<ReturnType<typeof postCommercialAgentSale>>)
  post.mockResolvedValueOnce({ success: true, status: 200, data: { id: "sale", journalEntryId: "journal" }, error: null })
  jest.mocked(stepUpWithPasswordAction).mockResolvedValueOnce({ success: true, data: { verifiedAt: "2026-12-15T09:30:00Z", method: "password", assuranceLevel: 1 }, error: null, code: null, retryAfterSeconds: null })

  render(<CommercialAgentFinanceWorkspace workspace={{ ...workspace, history: { ...workspace.history, moreSettlements: true } }} locale="en" />)
  const panel = within(screen.getByRole("tabpanel", { name: "Post sales" }))
  const fields = { Settlement: "settlement", "Reviewed output tax": "100", "Tax review evidence reference": "TAX-1",
    "Agent receivable": "receivable", "Sales revenue": "revenue", "Output tax liability": "tax", "Cost of goods sold": "cogs",
    "Inventory asset": "inventory", "Deposit clearing liability": "clearing" }
  for (const [label, value] of Object.entries(fields)) fireEvent.change(panel.getByLabelText(label, { exact: true }), { target: { value } })
  expect(within(panel.getByLabelText("Deposit clearing liability")).queryByRole("option", { name: /443/ })).toBeNull()
  fireEvent.click(panel.getByRole("button", { name: "Post approved sale" }))

  const auth = within(await screen.findByRole("dialog"))
  fireEvent.change(auth.getByLabelText("Current password"), { target: { value: "Synthetic verification input" } })
  fireEvent.click(auth.getByRole("button", { name: "Verify identity" }))
  expect(await panel.findByText("Identity verified. Review the details and submit again.")).toBeVisible()
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: {
    ...workspace, settlements: [{ ...settlement, id: "earlier", reference: "DAY-0", businessDate: "2026-11-19" }],
  } })
  fireEvent.click(screen.getByRole("button", { name: "Load older approved settlements" }))
  expect(await panel.findByRole("option", { name: /DAY-0/ })).toBeInTheDocument()
  await waitFor(() => expect(panel.getByRole("button", { name: "Post approved sale" })).toBeEnabled())
  expect(load).toHaveBeenCalledWith("en", { kind: "settlements", id: "settlement" })
  expect(panel.getByLabelText("Settlement")).toHaveValue("settlement")
  expect(post).toHaveBeenCalledTimes(1)
  expect(panel.getByLabelText("Tax review evidence reference")).toHaveValue("TAX-1")

  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: { ...workspace, settlements: [{ ...settlement, posting }] } })
  fireEvent.click(panel.getByRole("button", { name: "Post approved sale" }))
  expect(await panel.findByText("Sales journal posted.")).toBeVisible()
  expect(await panel.findByText(/DAY-1 .*SALE-1/)).toBeVisible()
  expect(load).toHaveBeenNthCalledWith(2, "en")
  expect(mockRouter.refresh).not.toHaveBeenCalled()
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[1][0]).toEqual(post.mock.calls[0][0])
})

test("retries a failed statement page in French and preserves the earlier page", async () => {
  const statement = { id: "latest", agentName: "Pilot agent", month: "2026-11", currency: "XAF", netSales: "1000.00",
    commissionAmount: "25.00", ratePercent: "2.5", eligibleSettlementCount: 1 }
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockRejectedValueOnce(new Error("Interrupted"))
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: {
    ...workspace, statements: [{ ...statement, id: "earlier", month: "2026-10" }],
  } })
  render(<CommercialAgentFinanceWorkspace workspace={{ ...workspace, history: { ...workspace.history, moreStatements: true },
    capabilities: { post: false, reconcile: false, commission: true }, statements: [statement] }} locale="fr" />)
  fireEvent.click(screen.getByRole("button", { name: "Afficher les relevés de commission antérieurs" }))
  fireEvent.click(await screen.findByRole("button", { name: "Réessayer le chargement" }))
  expect(await screen.findByText(/Pilot agent · 2026-10/)).toBeVisible()
  expect(screen.getByText(/Pilot agent · 2026-11/)).toBeVisible()
  expect(load).toHaveBeenNthCalledWith(1, "fr", { kind: "statements", id: "latest" })
  expect(load).toHaveBeenNthCalledWith(2, "fr", { kind: "statements", id: "latest" })
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

test("prepares a partial receipt once on retry without marking the draft as collected", async () => {
  const prepare = jest.mocked(prepareCommercialAgentReceipt)
  prepare.mockRejectedValueOnce(new Error("Lost response"))
  prepare.mockResolvedValueOnce({ success: true, status: 200, error: null, data: { entryNumber: "JE-9", replayed: true } })
  render(<CommercialAgentFinanceWorkspace locale="en" workspace={{ ...workspace, capabilities: { post: false, reconcile: false, commission: false },
    receiptBooks: [{ id: "cash", label: "Cash · 571" }], settlements: [{ ...settlement, countedCash: "250.00", posting: {
      id: "posting", journalEntryId: "journal", journalNumber: "SALE-1", clearingCode: "471", net: "400.00", tax: "100.00",
      cost: "25.00", verified: "0.00", outstanding: "500.00", allocations: [],
    } }],
  }} />)
  const panel = within(screen.getByRole("tabpanel", { name: "Reconcile deposits" }))
  fireEvent.click(panel.getByText(/DAY-1 · Pilot agent/))
  expect(panel.getByText("471")).toBeVisible()
  expect(panel.getByText("250.00 XAF")).toBeVisible()
  fireEvent.change(panel.getByLabelText("Cash or bank journal and debit account"), { target: { value: "cash" } })
  fireEvent.change(panel.getByLabelText("Receipt date"), { target: { value: "2026-11-20" } })
  fireEvent.change(panel.getByLabelText("Amount received (XAF)"), { target: { value: "250,00" } })
  fireEvent.click(panel.getByRole("button", { name: "Create receipt draft" }))
  fireEvent.click(await panel.findByRole("button", { name: "Retry same submission" }))
  expect(await panel.findByText("JE-9")).toBeVisible()
  expect(prepare.mock.calls[0][0]).toEqual({ settlementId: "settlement", journalId: "cash", amount: "250.00",
    entryDate: "2026-11-20", requestKey: expect.any(String) })
  expect(prepare.mock.calls[1]).toEqual(prepare.mock.calls[0])
  expect(panel.getByText(/Outstanding 500.00 XAF/)).toBeVisible()
  expect(panel.queryByRole("button", { name: "Find posted receipts" })).toBeNull()
  expect(reconcileCommercialAgentDeposit).not.toHaveBeenCalled()
})

async function submitCurrentDeposit() {
  jest.mocked(findCommercialAgentReceiptEvidence).mockResolvedValueOnce({ success: true, status: 200, error: null, data: [
    { id: "receipt-line", journalNumber: "CA-1", reference: "CASH-1", date: "2026-11-20", amount: "500.00", currency: "XAF" },
  ] })
  jest.mocked(reconcileCommercialAgentDeposit).mockResolvedValueOnce({ success: true, status: 200, error: null,
    data: { id: "allocation" } } as Awaited<ReturnType<typeof reconcileCommercialAgentDeposit>>)
  const view = render(<CommercialAgentFinanceWorkspace locale="en" workspace={deposits} />)
  const panel = within(screen.getByRole("tabpanel", { name: "Reconcile deposits" }))
  fireEvent.click(panel.getByText(/DAY-1 .*Outstanding 500.00 XAF/))
  fireEvent.click(panel.getByRole("button", { name: "Find posted receipts" }))
  fireEvent.change(await panel.findByLabelText("Posted receipt"), { target: { value: "receipt-line" } })
  fireEvent.change(panel.getByLabelText("Reconciliation reason"), { target: { value: "Verified handover" } })
  fireEvent.click(panel.getByRole("button", { name: "Verify and reconcile deposit" }))
  return view
}

test("rechecks a replayed pre-deposit page without offering the same payment again", async () => {
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: reconciled })
    .mockResolvedValueOnce({ success: true, status: 200, error: null, data: reconciled })
  const view = await submitCurrentDeposit()
  expect(await screen.findByText(/DAY-1 .*Outstanding 0.00 XAF/)).toBeVisible()
  view.rerender(<CommercialAgentFinanceWorkspace locale="en" workspace={JSON.parse(JSON.stringify(deposits))} />)
  expect(screen.queryByText(/Outstanding 500.00 XAF/)).toBeNull()
  expect(await screen.findByText(/DAY-1 .*Outstanding 0.00 XAF/)).toBeVisible()
  expect(screen.queryByRole("button", { name: "Find posted receipts" })).toBeNull()
  expect(load).toHaveBeenCalledTimes(2)
  expect(reconcileCommercialAgentDeposit).toHaveBeenCalledTimes(1)
})

test("reloads the current balance and journal from the protected workspace after a deposit", async () => {
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: reconciled })
  await submitCurrentDeposit()
  const panel = within(screen.getByRole("tabpanel", { name: "Reconcile deposits" }))
  expect(await panel.findByText(/DAY-1 .*Outstanding 0.00 XAF/)).toBeVisible()
  expect(panel.getByText(/CA-1 → DEP-1/)).toBeVisible()
  expect(panel.queryByRole("button", { name: "Find posted receipts" })).toBeNull()
  expect(load).toHaveBeenCalledWith("en")
  expect(reconcileCommercialAgentDeposit).toHaveBeenCalledTimes(1)
  expect(mockRouter.refresh).not.toHaveBeenCalled()
})

test("a failed replay check hides both balances and retry accepts an authorized reversal", async () => {
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: reconciled })
    .mockRejectedValueOnce(new Error("Temporarily unavailable"))
    .mockResolvedValueOnce({ success: true, status: 200, error: null, data: deposits })
  const view = await submitCurrentDeposit()
  expect(await screen.findByText(/DAY-1 .*Outstanding 0.00 XAF/)).toBeVisible()
  view.rerender(<CommercialAgentFinanceWorkspace locale="en" workspace={JSON.parse(JSON.stringify(deposits))} />)
  const retry = await screen.findByRole("button", { name: "Reload records" })
  expect(screen.queryByText(/DAY-1 .*Outstanding/)).toBeNull()
  fireEvent.click(retry)
  expect(await screen.findByText(/DAY-1 .*Outstanding 500.00 XAF/)).toBeVisible()
  expect(load).toHaveBeenCalledTimes(3)
  expect(reconcileCommercialAgentDeposit).toHaveBeenCalledTimes(1)
})

test("hides stale balances when a post-save read fails and retries only the read", async () => {
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockRejectedValueOnce(new Error("Read interrupted"))
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: reconciled })
  await submitCurrentDeposit()
  const retry = await screen.findByRole("button", { name: "Reload records" })
  expect(screen.queryByRole("tabpanel", { name: "Reconcile deposits" })).toBeNull()
  expect(screen.queryByText(/Outstanding 500.00 XAF/)).toBeNull()
  fireEvent.click(retry)
  expect(await screen.findByText(/DAY-1 .*Outstanding 0.00 XAF/)).toBeVisible()
  expect(load.mock.calls).toEqual([["en"], ["en"]])
  expect(reconcileCommercialAgentDeposit).toHaveBeenCalledTimes(1)
  expect(mockRouter.refresh).not.toHaveBeenCalled()
})

test.each(["scope changed", "access revoked"])("discards a post-save read after %s", async mode => {
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  if (mode === "scope changed") {
    load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: {
      ...reconciled, history: { ...workspace.history, scope: "other:user" },
    } })
  } else {
    load.mockResolvedValueOnce({ success: false, status: 403, code: "FORBIDDEN", error: "Denied" } as Awaited<ReturnType<typeof loadCommercialAgentFinanceWorkspace>>)
  }
  await submitCurrentDeposit()
  await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalled())
  expect(screen.queryByRole("tabpanel", { name: "Reconcile deposits" })).toBeNull()
  expect(screen.queryAllByText(/DAY-1 · Pilot agent/)).toHaveLength(0)
  expect(reconcileCommercialAgentDeposit).toHaveBeenCalledTimes(1)
})

test("reconciles a selected posted receipt with a stable reference and server-owned amount", async () => {
  const find = jest.mocked(findCommercialAgentReceiptEvidence)
  find.mockResolvedValueOnce({ success: true, status: 200, error: null, data: [
    { id: "receipt-line", journalNumber: "CA-1", reference: "CASH-1", date: "2026-11-20", amount: "250.00", currency: "XAF" },
  ] })
  const reconcile = jest.mocked(reconcileCommercialAgentDeposit)
  reconcile.mockRejectedValueOnce(new Error("Transport interrupted"))
  reconcile.mockResolvedValueOnce({ success: true, status: 200, error: null, data: { id: "allocation" } } as Awaited<ReturnType<typeof reconcileCommercialAgentDeposit>>)

  const firstPage = { ...deposits, history: { ...workspace.history, moreSettlements: true },
    settlements: [{ ...settlement, id: "latest", reference: "DAY-2" }] }
  const load = jest.mocked(loadCommercialAgentFinanceWorkspace)
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: deposits })
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: { ...deposits, settlements: [{ ...settlement,
    posting: { ...posting, verified: "250.00", outstanding: "250.00" } }] } })
  load.mockResolvedValueOnce({ success: true, status: 200, error: null, data: firstPage })
  render(<CommercialAgentFinanceWorkspace locale="en" workspace={firstPage} />)
  const panel = within(screen.getByRole("tabpanel", { name: "Reconcile deposits" }))
  fireEvent.click(screen.getByRole("button", { name: "Load older approved settlements" }))
  fireEvent.click(await panel.findByText(/DAY-1 · Pilot agent/))
  const lookup = panel.getByRole("button", { name: "Find posted receipts" })
  await waitFor(() => expect(lookup).toBeEnabled())
  fireEvent.click(lookup)
  fireEvent.change(await panel.findByLabelText("Posted receipt"), { target: { value: "receipt-line" } })
  fireEvent.change(panel.getByLabelText("Reconciliation reason"), { target: { value: "Verified handover" } })
  fireEvent.click(panel.getByRole("button", { name: "Verify and reconcile deposit" }))
  fireEvent.click(await panel.findByRole("button", { name: "Retry same submission" }))
  expect(await panel.findByText("Deposit reconciled.")).toBeVisible()
  expect(await panel.findByText(/DAY-1 · Pilot agent .*Outstanding 250.00 XAF/)).toBeVisible()
  expect(load).toHaveBeenNthCalledWith(1, "en", { kind: "settlements", id: "latest" })
  expect(load).toHaveBeenNthCalledWith(2, "en", { kind: "settlement", id: "settlement" })
  expect(load).toHaveBeenNthCalledWith(3, "en")
  expect(find).toHaveBeenCalledWith({ settlementId: "settlement" })
  const command = { settlementId: "settlement", evidenceJournalLineId: "receipt-line", requestKey: "deposit:settlement:receipt-line", reason: "Verified handover" }
  expect(reconcile).toHaveBeenNthCalledWith(1, command)
  expect(reconcile).toHaveBeenNthCalledWith(2, command)
})
