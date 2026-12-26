/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { previewCollectionsBatchEligibilityAction, readCollectionsBatchOptionsAction } from "@/actions/finance/collections-batch-preview.actions"
import { CollectionsBatchReview } from "../CollectionsBatchReview"

jest.mock("@/actions/finance/collections-batch-preview.actions", () => ({
  previewCollectionsBatchEligibilityAction: jest.fn(), readCollectionsBatchOptionsAction: jest.fn(),
}))

const identity = { organizationId: "tenant-a", actorId: "staff" }
const options = { kind: "sites" as const, ...identity, sites: [{ id: "site-a", name: "Site A" }, { id: "site-b", name: "Site B" }], currency: "XAF", truncated: false }
const customer = { id: "customer-a", name: "Example Company", code: "A001" }
const response = {
  success: true as const, data: { ...identity, locationId: "site-a", currency: "XAF", businessDate: "2026-11-29", checkedAt: "2026-11-29T12:00:00.000Z",
    candidates: [{ customerId: "customer-a", overdue: { amount: "12.34", invoiceCount: 1 }, holds: ["ACTIVE_DISPUTE" as const], consentStatus: "UNVERIFIED" as const, dispatchEligible: false as const }],
  },
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(readCollectionsBatchOptionsAction).mockResolvedValue({
    success: true, data: { kind: "customers", ...identity, locationId: "site-a", customers: [customer], truncated: false },
  })
})

it("renders French holds and only uses the reviewed customer, site, and currency", async () => {
  jest.mocked(previewCollectionsBatchEligibilityAction).mockResolvedValue(response)
  render(<CollectionsBatchReview locale="fr" options={options} />)
  expect(screen.getByRole("heading", { name: "Revue groupée des relances" })).toBeTruthy()
  fireEvent.change(screen.getByRole("combobox", { name: "Site" }), { target: { value: "site-a" } })
  fireEvent.click(screen.getByRole("button", { name: "Rechercher des clients" }))
  fireEvent.click(await screen.findByRole("checkbox", { name: "Example Company (A001)" }))
  fireEvent.click(screen.getByRole("button", { name: "Vérifier l’admissibilité" }))
  expect(await screen.findByText("Consentement à vérifier")).toBeTruthy()
  expect(screen.getByText("Litige actif")).toBeTruthy()
  expect(screen.getByText("12.34 XAF")).toBeTruthy()
  expect(previewCollectionsBatchEligibilityAction).toHaveBeenCalledWith({ locationId: "site-a", currency: "XAF", customerIds: ["customer-a"] })
  expect(screen.queryByRole("button", { name: /envoyer/i })).toBeNull()
})

it("discards a late response if the user changes the site during review", async () => {
  let finish!: (value: typeof response) => void
  jest.mocked(previewCollectionsBatchEligibilityAction).mockImplementation(() => new Promise(resolve => { finish = resolve }))
  render(<CollectionsBatchReview locale="en" options={options} />)
  const site = screen.getByRole("combobox", { name: "Site" })
  fireEvent.change(site, { target: { value: "site-a" } })
  fireEvent.click(screen.getByRole("button", { name: "Find customers" }))
  fireEvent.click(await screen.findByRole("checkbox", { name: "Example Company (A001)" }))
  fireEvent.click(screen.getByRole("button", { name: "Check eligibility" }))
  fireEvent.change(site, { target: { value: "site-b" } })
  await act(async () => finish(response))
  expect(screen.queryByText("12.34 XAF")).toBeNull()
  expect(screen.queryByText("Consent unverified")).toBeNull()
  expect(screen.queryByRole("checkbox", { name: "Example Company (A001)" })).toBeNull()
})
