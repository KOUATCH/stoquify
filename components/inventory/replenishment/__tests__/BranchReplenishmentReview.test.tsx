import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createReviewedShortageGroup } from "@/actions/inventory/siteShortageReviewActions"
import type { BranchReplenishmentResult, BranchReplenishmentRow } from "@/services/inventory/branch-replenishment.contracts"
import { BranchReplenishmentReview } from "../BranchReplenishmentReview"

jest.mock("@/i18n/navigation", () => ({
  Link: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}))
jest.mock("@/actions/inventory/siteShortageReviewActions", () => ({ createReviewedShortageGroup: jest.fn() }))
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }))

const destination = { id: "branch", name: "Central" }
const asOf = "2026-11-28T10:00:00.000Z"
const base: BranchReplenishmentRow = {
  id: "missing", sku: "M-01", nameEn: "Missing bolts", nameFr: "Vis sans solde", unit: "pc",
  overdue: null, supplyAfterCutoff: null, supplier: null, donors: [], exceptions: [], proposal: null,
  review: { organizationId: "org", locationId: "branch", itemId: "missing", reviewedBy: "actor", asOf, revision: "missing",
    state: "MISSING_SITE_LEVEL", policy: null, configuredOrderQuantity: null, available: null, reserved: null,
    transferInTransit: 0, purchaseDue: null, projectedAvailable: null, shortfall: null, held: null, rejected: null,
    transferUncertain: 0, unassignedPurchase: null },
}
const result: BranchReplenishmentResult = {
  asOf, businessDay: "2026-11-28", cutoff: "2026-12-12", timeZone: "Africa/Douala", currency: "XAF",
  locations: [destination], locationsLimited: false, destination, next: "next-item", groups: [], rows: [base, {
    ...base, id: "low", sku: "L-02", nameEn: "Low clamps", nameFr: "Pinces en manque", exceptions: ["AFTER_CUTOFF"],
    review: { ...base.review, itemId: "low", state: "SHORTFALL", policy: { source: "SITE_OVERRIDE", threshold: 8, revision: 1 },
      available: 0, reserved: 0, purchaseDue: 0, projectedAvailable: 2, shortfall: 6 },
  }],
  counts: { SHORTFALL: 1, MISSING_SITE_LEVEL: 1, PURCHASING_UNAVAILABLE: 0, UNCONFIRMED_THRESHOLD: 0, AT_THRESHOLD: 0, COVERED: 0 },
}

it("preserves missing balances and literal zero in a French branch review", () => {
  render(<BranchReplenishmentReview result={result} locale="fr" />)
  expect(screen.getByRole("heading", { name: "Planifier le réapprovisionnement" })).toBeVisible()
  const missing = within(screen.getByRole("row", { name: /Vis sans solde/ }))
  expect(missing.getByText("Solde du site manquant")).toBeVisible()
  expect(missing.getAllByRole("cell")[0]).toHaveTextContent("Indisponible")
  const low = within(screen.getByRole("row", { name: /Pinces en manque/ }))
  expect(low.getAllByRole("cell")[0]).toHaveTextContent("0")
  expect(low.getByText("Des approvisionnements arrivent après la date limite.")).toBeVisible()
  expect(screen.getByRole("link", { name: "Articles suivants" })).toHaveAttribute("href", expect.stringContaining("after=next-item"))
  expect(screen.queryByRole("button", { name: /Créer|Envoyer|Confirmer/ })).toBeNull()
})

it("shows read-only group totals and the residual need", () => {
  render(<BranchReplenishmentReview result={{
    ...result,
    groups: [{ key: "vendor", kind: "PURCHASE_ORDER", sourceId: "supplier", sourceName: "Supplier A", date: "2026-12-01",
      estimatedSubtotal: "40.00", lines: [{ itemId: "low", sku: "L-02", unit: "pc", quantity: 4, remaining: 2, revision: "z" }] }],
  }} locale="en" />)
  expect(screen.getByRole("heading", { name: /Purchase · Supplier A/ })).toBeVisible()
  expect(screen.getByText(/Estimated purchase subtotal before tax and charges 40.00 XAF/)).toBeVisible()
  expect(screen.getByText(/L-02 · 4 pc · Remaining shortage 2/)).toBeVisible()
})

it("requires explicit tax review, then recovers the same pilot purchase request after reload", async () => {
  sessionStorage.clear()
  const revision = "a".repeat(64)
  const previousDecisionId = "a91513a9-36bf-4297-82ee-1ace9101b48b"
  const proposal = { kind: "PURCHASE_ORDER" as const, sourceId: "supplier", sourceName: "Supplier A",
    date: "2026-12-01", quantity: 4, remaining: 0, unitCost: "10.00", estimatedSubtotal: "40.00" }
  const confirmation = { organizationId: "org", actorId: "actor", purchaseEnabled: true, transferEnabled: false,
    heads: { low: { previousDecisionId, openDraft: false } } }
  const pilot: BranchReplenishmentResult = {
    ...result, rows: result.rows.map(row => row.id === "low" ? { ...row, proposal } : row),
    draftConfirmation: confirmation,
    groups: [{ key: "supplier", kind: "PURCHASE_ORDER", sourceId: "supplier", sourceName: "Supplier A", date: proposal.date,
      estimatedSubtotal: "40.00", lines: [{ itemId: "low", sku: "L-02", unit: "pc", quantity: 4, remaining: 0, revision }] }],
  }
  const action = jest.mocked(createReviewedShortageGroup)
  action.mockReset().mockRejectedValueOnce(new Error("Lost reply")).mockResolvedValueOnce({
    success: true, data: { kind: "PURCHASE_ORDER", documentId: "native-order", documentNumber: "PO-001",
      lines: [{ itemId: "low", decisionId: "retained-decision", nativeLineId: "native-line" }], replayed: true },
  })
  const view = render(<BranchReplenishmentReview result={pilot} locale="en" />)
  fireEvent.click(screen.getByRole("button", { name: "Review purchase terms" }))
  expect(screen.getByRole("alert")).toHaveTextContent("tax rates")
  expect(action).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText(/Tax rate/), { target: { value: "19.25" } })
  fireEvent.click(screen.getByRole("button", { name: "Review purchase terms" }))
  expect(action).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Create purchase draft" }))
  await screen.findByText(/The draft outcome is uncertain/)
  const exactCommand = action.mock.calls[0][0]
  expect(exactCommand).toMatchObject({
    supplierId: "supplier", locationId: "branch", expectedCurrency: "XAF", expectedDate: proposal.date,
    lines: [{ itemId: "low", expectedRevision: revision, previousDecisionId, unitPrice: "10.00", taxRate: "19.25", quantity: "4" }],
  })
  view.unmount()

  render(<BranchReplenishmentReview result={{ ...pilot, groups: [], draftConfirmation: { ...confirmation, purchaseEnabled: false, heads: {} } }} locale="en" />)
  fireEvent.click(await screen.findByRole("button", { name: "Retry original request" }))
  expect(await screen.findByRole("link", { name: "Open purchase order PO-001" })).toHaveAttribute("href", "/dashboard/purchase-orders/native-order")
  await waitFor(() => expect(action).toHaveBeenNthCalledWith(2, exactCommand))
  sessionStorage.clear()
})

it("gates transfer confirmation independently and opens the exact native transfer draft", async () => {
  sessionStorage.clear()
  const expectedRevision = "b".repeat(64)
  const confirmation = {
    organizationId: "org", actorId: "actor", purchaseEnabled: false, transferEnabled: false,
    heads: { low: { previousDecisionId: null, openDraft: false } },
  }
  const pilot: BranchReplenishmentResult = {
    ...result, draftConfirmation: confirmation,
    groups: [{ key: "donor", kind: "TRANSFER", sourceId: "donor", sourceName: "Warehouse", date: result.businessDay,
      estimatedSubtotal: null, lines: [{ itemId: "low", sku: "L-02", unit: "pc", quantity: 4, remaining: 0, revision: expectedRevision }] }],
  }
  const action = jest.mocked(createReviewedShortageGroup)
  action.mockReset().mockResolvedValueOnce({
    success: true, data: { kind: "TRANSFER", documentId: "native-transfer", documentNumber: "TR-001",
      lines: [{ itemId: "low", decisionId: "retained-decision", nativeLineId: "native-line" }], replayed: false },
  })
  const view = render(<BranchReplenishmentReview result={pilot} locale="en" />)
  expect(screen.queryByRole("button", { name: "Review transfer details" })).toBeNull()

  view.rerender(<BranchReplenishmentReview result={{ ...pilot, draftConfirmation: { ...confirmation, transferEnabled: true } }} locale="en" />)
  expect(screen.queryByText(/Tax rate/)).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Review transfer details" }))
  expect(action).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Create transfer draft" }))
  expect(await screen.findByRole("link", { name: "Open transfer TR-001" })).toHaveAttribute("href", "/dashboard/inventory/transfers/native-transfer")
  expect(action).toHaveBeenCalledWith(expect.objectContaining({
    kind: "TRANSFER", fromLocationId: "donor", locationId: "branch", expectedDate: result.businessDay, planningCutoff: result.cutoff,
    lines: [{ itemId: "low", expectedRevision, previousDecisionId: null, quantity: "4" }],
  }))
  sessionStorage.clear()
})
