import { fireEvent, render, screen, within } from "@testing-library/react"
import { getSiteShortageReview } from "@/actions/inventory/siteShortageReviewActions"
import type { SiteShortageReview } from "@/types/siteShortageReview"
import { SiteShortageReviewPanel } from "../SiteShortageReviewPanel"

jest.mock("@/actions/inventory/siteShortageReviewActions", () => ({ getSiteShortageReview: jest.fn() }))
jest.mock("@/i18n/navigation", () => ({ Link: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
const load = jest.mocked(getSiteShortageReview)
const input = { organizationId: "org", itemId: "item", locationId: "site" }
const shortage: SiteShortageReview = {
  ...input, asOf: "2026-11-20T10:00:00Z", reviewedBy: "planner", revision: "revision",
  state: "SHORTFALL", policy: { source: "SITE_OVERRIDE", threshold: 10, revision: 1 },
  projectedAvailable: 6, shortfall: 4, configuredOrderQuantity: 12, available: 2,
  reserved: 0, transferInTransit: 0, purchaseDue: 4, held: 3, rejected: 1,
  transferUncertain: 0, unassignedPurchase: null,
}

beforeEach(() => jest.resetAllMocks())

it("shows the current shortfall separately from the ordering quantity and clears a superseded result on denial", async () => {
  load.mockResolvedValueOnce({ success: true, data: shortage }).mockRejectedValueOnce(new Error("access revoked"))
  render(<SiteShortageReviewPanel {...input} locale="en" />)
  const button = screen.getByRole("button", { name: "Review replenishment need" })
  expect(load).not.toHaveBeenCalled()
  fireEvent.click(button)
  const review = within(await screen.findByRole("region", { name: "Review replenishment need" }))
  for (const [label, value] of [
    ["Projected available at review", "6"], ["Reorder threshold", "10"],
    ["Quantity below threshold", "4"], ["Configured order quantity", "12"],
  ]) {
    expect(review.getByText(label).nextElementSibling).toHaveTextContent(value)
  }
  fireEvent.click(button)
  expect(await screen.findByRole("alert")).toHaveTextContent("unavailable")
  expect(screen.queryByText("Quantity below threshold")).toBeNull()
  expect(load).toHaveBeenCalledWith(input)
})

it("explains a historical zero without presenting a shortage quantity", async () => {
  load.mockResolvedValueOnce({ success: true, data: { ...shortage, state: "UNCONFIRMED_THRESHOLD",
    policy: { source: "LEGACY_ZERO", threshold: 0, revision: 0 }, shortfall: null, configuredOrderQuantity: null } })
  render(<SiteShortageReviewPanel {...input} locale="fr" />)
  fireEvent.click(screen.getByRole("button", { name: "Vérifier le besoin de réapprovisionnement" }))
  expect(await screen.findByText(/Confirmez l’ancien seuil à zéro/)).toBeVisible()
  expect(screen.getByText("Non définie")).toBeVisible()
  expect(screen.queryByText("Quantité manquante au seuil")).toBeNull()
})

it("ignores a successful response for a different site", async () => {
  load.mockResolvedValueOnce({ success: true, data: { ...shortage, locationId: "another-site" } })
  render(<SiteShortageReviewPanel {...input} locale="en" />)
  fireEvent.click(screen.getByRole("button", { name: "Review replenishment need" }))
  expect(await screen.findByRole("alert")).toBeVisible()
  expect(screen.queryByRole("region")).toBeNull()
})
