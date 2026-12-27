import { fireEvent, render, screen, within } from "@testing-library/react"
import type { ComponentProps, SVGProps } from "react"
import Sidebar from "../Sidebar"

jest.mock("next/link", () => function MockLink({ prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) {
  return <a {...props} data-prefetch={prefetch === false ? "off" : "default"} />
})

let mockPathname = "/en/dashboard/purchases/payables/prepare"
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }))
jest.mock("@/i18n/routing", () => ({ localizePath: (href: string, locale: string) => `/${locale}${href}` }))
jest.mock("@/lib/auth-client", () => ({ signOut: jest.fn() }))
jest.mock("@/components/NotificationMenu", () => ({ NotificationMenu: () => null }))
jest.mock("@/components/global/kit-logo", () => ({ __esModule: true, default: () => <span>Stoquify</span> }))
jest.mock("lucide-react", () => new Proxy({ __esModule: true }, {
  get(target, prop: string) {
    if (prop in target) return target[prop as keyof typeof target]
    return (props: SVGProps<SVGSVGElement>) => <svg {...props} />
  },
}))
const session = { user: { name: "Owned test", roles: [{ code: "ACCOUNTANT", name: "Accountant", nameEn: "Accountant", nameFr: "Comptable" }], permissions: ["purchases.orders.read", "finance.payables.read", "purchasing.ap.invoice.view"] } }
const currentLinks = () => document.querySelectorAll('aside a[aria-current]')

describe("Sidebar current destination and disclosure", () => {
  beforeEach(() => { mockPathname = "/en/dashboard/purchases/payables/prepare" })

  it.each(["en", "fr"])("loads sidebar destinations on demand only on the %s receivables aging screen", locale => {
    mockPathname = `/${locale}/dashboard/finance/receivables`
    const { rerender } = render(<Sidebar session={session} />)
    const links = () => Array.from(document.querySelectorAll<HTMLAnchorElement>("aside a[href]"))
    expect(links().length).toBeGreaterThan(1)
    expect(links().every(link => link.dataset.prefetch === "off")).toBe(true)
    expect(links().some(link => link.getAttribute("href") === `/${locale}/dashboard`)).toBe(true)
    mockPathname += "/history"
    rerender(<Sidebar session={session} />)
    expect(links().every(link => link.dataset.prefetch === "default")).toBe(true)
  })

  it("uses the localized role label without granting navigation permissions", () => {
    mockPathname = "/fr/dashboard"
    render(<Sidebar session={{ user: { name: "Owned test", permissions: [], roles: [{ name: "Accountant", nameEn: "Accountant", nameFr: "Comptable", code: "ACCOUNTANT" }] } }} />)
    expect(screen.getByText("Comptable")).toBeVisible()
    expect(screen.queryByText("Accountant")).not.toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Supplier Invoices & Payments" })).not.toBeInTheDocument()
  })

  it("marks the nearest authorized destination once without marking other purchasing links", () => {
    render(<Sidebar session={session} />)
    expect(currentLinks()).toHaveLength(1)
    expect(currentLinks()[0]).toHaveAttribute("href", "/en/dashboard/purchases/payables")
    expect(currentLinks()[0]).toHaveAttribute("aria-current", "location")
    const orders = screen.getByRole("link", { name: "Purchase Orders" })
    expect(orders).not.toHaveAttribute("aria-current")
    expect(orders).toHaveAttribute("data-active", "false")
  })

  it("allows closing and reopening the selected group and follows a changed route", () => {
    const { rerender } = render(<Sidebar session={session} />)
    const group = screen.getByRole("button", { name: "Purchasing menu" })
    expect(group).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(group)
    expect(group).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("link", { name: "Supplier Invoices & Payments" })).not.toBeInTheDocument()
    fireEvent.click(group)
    expect(group).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(group)
    mockPathname = "/en/dashboard/purchases/payables/history"
    rerender(<Sidebar session={session} />)
    expect(group).toHaveAttribute("aria-expanded", "true")
    expect(currentLinks()).toHaveLength(1)
    expect(currentLinks()[0]).toHaveAttribute("href", "/en/dashboard/purchases/payables/history")
    expect(currentLinks()[0]).toHaveAttribute("aria-current", "page")
  })

  it("does not move the current marker when search hides the selected destination", () => {
    render(<Sidebar session={session} />)
    const search = screen.getByRole("textbox", { name: "Search pages" })
    fireEvent.change(search, { target: { value: "Purchase Analytics" } })
    expect(screen.getByRole("link", { name: "Purchase Analytics" })).toBeVisible()
    expect(currentLinks()).toHaveLength(0)
    fireEvent.change(search, { target: { value: "purchasing workflow" } })
    expect(screen.getByRole("link", { name: "Supplier Invoices & Payments" })).toBeVisible()
    expect(currentLinks()).toHaveLength(1)
  })

  it("opens the purchasing disclosure from the dashboard and exposes direct workflow links", () => {
    mockPathname = "/en/dashboard"
    render(<Sidebar session={{ user: { ...session.user, permissions: [...session.user.permissions, "purchases.orders.create"] } }} />)

    const group = screen.getByRole("button", { name: "Purchasing menu" })
    expect(group).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(group)
    expect(screen.getByRole("link", { name: "Purchase Orders" })).toHaveAttribute("href", "/en/dashboard/purchase-orders")
    expect(screen.getByRole("link", { name: "New Purchase Order" })).toHaveAttribute("href", "/en/dashboard/purchase-orders/new")
    expect(screen.getByRole("link", { name: "Purchasing Exceptions" })).toHaveAttribute("href", "/en/dashboard/purchase-orders/exceptions")
    expect(screen.getByRole("link", { name: "Supplier Invoices & Payments" })).toHaveAttribute("href", "/en/dashboard/purchases/payables")
  })

  it("opens the five localized Productivity workflows and removes links when access changes", () => {
    mockPathname = "/fr/dashboard"
    const permissions = ["purchasing.ap.invoice.prepare", "inventory.items.read", "inventory.levels.read", "inventory.replenishment.manage",
      "sales.orders.create", "payments.reconciliation.read", "finance.receivables.read", "finance.receivables.update", "accounting.exports.create"]
    const moduleNavigation = {
      visibleModules: ["purchasing", "inventory", "sales", "payment_reconciliation", "finance", "accounting"],
      writableModules: ["purchasing"],
      routes: [
        { prefix: "/dashboard/purchases", moduleSlug: "purchasing" },
        { prefix: "/dashboard/inventory", moduleSlug: "inventory" },
        { prefix: "/dashboard/sales", moduleSlug: "sales" },
        { prefix: "/dashboard/finance/reconciliation", moduleSlug: "payment_reconciliation" },
        { prefix: "/dashboard/finance", moduleSlug: "finance" },
      ],
    }
    const user = { ...session.user, permissions, moduleNavigation }
    const { rerender } = render(<Sidebar session={{ user }} />)
    const menu = screen.getByRole("button", { name: /^Productivité/ })
    menu.focus()
    expect(menu).toHaveFocus()
    expect(menu).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(menu)
    expect(menu).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("link", { name: "Factures fournisseurs depuis un PDF" })).toHaveAttribute("href", "/fr/dashboard/purchases/payables/prepare")
    expect(screen.getByRole("link", { name: "Réapprovisionnement des sites" })).toHaveAttribute("href", "/fr/dashboard/inventory/replenishment")
    expect(screen.getByRole("link", { name: "Saisie groupée des commandes" })).toHaveAttribute("href", "/fr/dashboard/sales/deliveries?workflow=bulk#bulk-order-intake")
    expect(screen.getByRole("link", { name: "Aperçu de l’import des relevés" })).toHaveAttribute("href", "/fr/dashboard/finance/reconciliation/statement-preview")
    expect(screen.getByRole("link", { name: "Revue groupée des relances" })).toHaveAttribute("href", "/fr/dashboard/finance/receivables/batch-review")

    rerender(<Sidebar session={{ user: { ...user, permissions: permissions.filter(permission => permission !== "finance.receivables.read"),
      moduleNavigation: { ...moduleNavigation, writableModules: [] } } }} />)
    expect(screen.queryByRole("link", { name: "Factures fournisseurs depuis un PDF" })).toBeNull()
    expect(screen.queryByRole("link", { name: "Revue groupée des relances" })).toBeNull()
    expect(screen.getByRole("link", { name: "Réapprovisionnement des sites" })).toBeVisible()
    rerender(<Sidebar session={{ user: { ...user, permissions: [] } }} />)
    expect(screen.queryByRole("button", { name: /^Productivité/ })).toBeNull()
  })

  it.each([
    ["en", "admin", "Purchasing menu", "Review Supplier Payments"],
    ["fr", "super_admin", /Achats/, "Examiner les paiements fournisseurs"],
  ] as const)("shows the purchasing payment review submenu to %s %s accounts", (locale, code, menu, title) => {
    mockPathname = `/${locale}/dashboard`
    render(<Sidebar session={{ user: {
      ...session.user,
      roles: [{ code, name: code }],
      permissions: [...session.user.permissions, "purchasing.ap.payment.approve"],
    } }} />)

    fireEvent.click(screen.getByRole("button", { name: menu }))
    expect(screen.getByRole("link", { name: title })).toHaveAttribute("href", `/${locale}/dashboard/purchases/payables/payments/approve`)
  })

  it("recomputes after permission and module visibility changes without retaining unauthorized destinations", () => {
    const { rerender } = render(<Sidebar session={session} />)
    rerender(<Sidebar session={{ user: { ...session.user, permissions: ["purchases.orders.read"] } }} />)
    expect(screen.queryByRole("link", { name: "Supplier Invoices & Payments" })).not.toBeInTheDocument()
    expect(currentLinks()).toHaveLength(0)
    rerender(<Sidebar session={{ user: { ...session.user, moduleNavigation: { visibleModules: [], routes: [{prefix: "/dashboard/purchases", moduleSlug: "purchasing"}] } } }} />)
    // A partial snapshot leaves unrelated /purchase-orders destinations under the existing policy.
    expect(screen.queryByRole("link", { name: "Supplier Invoices & Payments" })).not.toBeInTheDocument()
    expect(currentLinks()).toHaveLength(0)
    rerender(<Sidebar session={{ user: { ...session.user, moduleNavigation: { visibleModules: [], routes: [{prefix: "/dashboard/purchases", moduleSlug: "purchasing"}, {prefix: "/dashboard/purchase-orders", moduleSlug: "purchasing"}] } } }} />)
    expect(screen.queryByRole("button", { name: "Purchasing menu" })).not.toBeInTheDocument()
    expect(currentLinks()).toHaveLength(0)
  })

  it.each([
    ["en", /Purchasing menu/, "Review Purchasing Access"],
    ["fr", /Achats/, "Vérifier l’accès aux achats"],
  ] as const)("shows the localized purchasing access recovery link on the %s dashboard", (locale, group, title) => {
    mockPathname = `/${locale}/dashboard`
    render(<Sidebar session={{ user: {
      ...session.user,
      permissions: [...session.user.permissions, "MANAGE_SYSTEM_SETTINGS"],
      moduleNavigation: {
        visibleModules: ["settings"],
        routes: [
          { prefix: "/dashboard/purchases", moduleSlug: "purchasing" },
          { prefix: "/dashboard/purchase-orders", moduleSlug: "purchasing" },
          { prefix: "/dashboard/settings", moduleSlug: "settings" },
        ],
      },
    } }} />)

    fireEvent.click(screen.getByRole("button", { name: group }))
    expect(screen.getByRole("link", { name: title })).toHaveAttribute("href", `/${locale}/dashboard/settings/modules?module=purchasing`)
    expect(document.querySelector(`a[href="/${locale}/dashboard/purchase-orders"]`)).not.toBeInTheDocument()
  })

  it("keeps exact French history selection and provides no current marker for an unknown path", () => {
    mockPathname = "/fr/dashboard/purchases/payables/history"
    const { rerender } = render(<Sidebar session={session} />)
    expect(currentLinks()).toHaveLength(1)
    expect(currentLinks()[0]).toHaveAttribute("href", "/fr/dashboard/purchases/payables/history")
    expect(within(currentLinks()[0] as HTMLElement).getByText("Historique des opérations fournisseurs")).toBeVisible()
    mockPathname = "/fr/dashboard/unregistered-destination"
    rerender(<Sidebar session={session} />)
    expect(currentLinks()).toHaveLength(0)
  })
})
