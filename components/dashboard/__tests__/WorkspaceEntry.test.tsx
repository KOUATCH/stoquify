import { render, screen } from "@testing-library/react"

import { CommandWorkHome, FirstWorkingWeek } from "@/components/dashboard/WorkspaceEntry"
import type { WorkspaceEntry } from "@/services/dashboard/workspace-entry.service"

jest.mock("next-intl/routing", () => ({ defineRouting: (value: unknown) => value }))
jest.mock("@/components/dashboard/primitives", () => ({ dashboardPanelClass: "dashboard-panel" }))

const entry: WorkspaceEntry = {
  destinations: ["/dashboard/pos", "/dashboard/daily-digest"],
  workHomePilot: true,
  firstSale: "not_recorded",
  saleScope: "personal",
  canStartSale: true,
}

it("starts an authorized cashier at the register without offering workspace admin actions", () => {
  render(<FirstWorkingWeek entry={entry} locale="fr" />)

  expect(screen.getByRole("link", { name: "Ouvrir la caisse" })).toHaveAttribute("href", "/fr/dashboard/pos")
  expect(screen.getAllByRole("link")).toHaveLength(1)
  expect(screen.getByText(/votre propre clôture de vente/)).toBeInTheDocument()
})

it("shows the unavailable state without directing a stopped register to start a sale", () => {
  render(<FirstWorkingWeek entry={{ ...entry, canStartSale: false, firstSale: "unavailable" }} locale="en" />)

  expect(screen.getByText("Sale evidence is unavailable in your current scope.")).toBeInTheDocument()
  expect(screen.queryByRole("link", { name: "Open the register" })).not.toBeInTheDocument()
})

it("shows completed sale proof without inferring a new action", () => {
  render(<FirstWorkingWeek entry={{ ...entry, firstSale: "verified" }} locale="en" />)

  expect(screen.getByText("First sale verified")).toBeInTheDocument()
  expect(screen.queryByRole("link", { name: "Open the register" })).not.toBeInTheDocument()
})

it("offers only the pilot destinations already authorized for the user", () => {
  const view = render(<CommandWorkHome entry={entry} locale="en" />)
  expect(screen.getByRole("link", { name: "My work" })).toHaveAttribute("href", "/en/dashboard/daily-digest?followUpView=mine#work-follow-up")
  expect(screen.getByRole("link", { name: "Waiting for a response" })).toHaveAttribute("href", "/en/dashboard/daily-digest?followUpView=waiting#work-follow-up")
  expect(screen.queryByRole("link", { name: "Business exposure" })).not.toBeInTheDocument()

  view.rerender(<CommandWorkHome entry={{ ...entry, workHomePilot: false }} locale="en" />)
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
})
