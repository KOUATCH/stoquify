import { fireEvent, render, screen } from "@testing-library/react"
import type { SVGProps } from "react"
import { DashboardMobileNavigation } from "../DashboardMobileNavigation"
import { filterSidebarLinksByPermission, getSidebarSections, searchSidebarDestinations, sidebarLinks } from "@/config/sidebar"
import { localizeSidebarLinks } from "@/lib/dashboard/presentation"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"

jest.mock("@/i18n/routing", () => ({ localizePath: (href: string, locale: string) => `/${locale}${href}` }))
jest.mock("lucide-react", () => new Proxy({ __esModule: true }, {
  get: (_target, key) => key === "__esModule" ? true : (props: SVGProps<SVGSVGElement>) => <svg {...props} />,
}))

const permitted = (grants: string[]) => filterSidebarLinksByPermission(sidebarLinks, (permission) =>
  hasRbacPermission(grants, permission),
)

it("starts with the active module expanded and keeps other modules keyboard-disclosable", () => {
  const onNavigate = jest.fn()
  const links = permitted(["finance.payables.read", "purchases.orders.read", "purchases.orders.create"])
  const { container } = render(<DashboardMobileNavigation sections={getSidebarSections(links)} locale="en"
    activeHref="/dashboard/purchase-orders" pathname="/dashboard/purchase-orders" searching={false} onNavigate={onNavigate} />)
  const purchases = screen.getByText("Purchasing").closest("details")!
  const finance = screen.getByText("Finance").closest("details")!
  expect(purchases.open).toBe(true)
  expect(finance.open).toBe(false)
  expect(container.querySelectorAll('a[aria-current="page"]')).toHaveLength(1)
  expect(screen.getByRole("link", { name: "Purchase Orders" })).toHaveAttribute("aria-current", "page")
  expect(screen.getByRole("link", { name: "New Purchase Order" })).toHaveAttribute("href", "/en/dashboard/purchase-orders/new")
  expect(screen.getByRole("link", { name: "Purchasing Exceptions" })).toHaveAttribute("href", "/en/dashboard/purchase-orders/exceptions")
  fireEvent.click(screen.getByText("Finance"))
  expect(finance.open).toBe(true)
  fireEvent.click(screen.getByRole("link", { name: "Supplier Payables", exact: true }))
  expect(onNavigate).toHaveBeenCalledTimes(1)
  expect(screen.queryByText("Inventory")).not.toBeInTheDocument()
})

it("opens French search results and removes destinations when authority changes", () => {
  const links = localizeSidebarLinks(permitted(["purchasing.ap.invoice.view"]), "fr")
  const results = searchSidebarDestinations(links, "facture fournisseur")
  const { container, rerender } = render(<DashboardMobileNavigation sections={[]} locale="fr" pathname="/dashboard"
    searching searchResults={results} onNavigate={jest.fn()} />)
  expect([...container.querySelectorAll("details")].every(d => d.open)).toBe(true)
  expect([...container.querySelectorAll("a")].every(a => a.getAttribute("href")?.startsWith("/fr/"))).toBe(true)
  expect(screen.getByRole("navigation", { name: "Navigation mobile du tableau de bord" })).toBeVisible()
  expect(screen.getByRole("link", { name: "Factures et paiements fournisseurs" })).toHaveAttribute("href", "/fr/dashboard/purchases/payables")
  rerender(<DashboardMobileNavigation sections={[]} locale="fr" pathname="/dashboard" searching searchResults={[]} onNavigate={jest.fn()} />)
  expect(container.querySelectorAll("a")).toHaveLength(0)
  expect(screen.getByRole("status")).toHaveTextContent("Aucune page ni tâche")
})
