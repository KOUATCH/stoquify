import { filterDashboardNavigation, flattenSidebarDestinations } from "@/config/sidebar"
import type { ModuleNavigationSnapshot } from "@/lib/modules/navigation"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"

jest.mock("lucide-react", () => {
  const Icon = () => null

  return new Proxy({ __esModule: true }, {
    get: (target, name) => Reflect.has(target, name) ? Reflect.get(target, name) : Icon,
  })
})

const payrollModules: ModuleNavigationSnapshot = {
  visibleModules: ["payroll"],
  routes: [{ prefix: "/dashboard/payroll", moduleSlug: "payroll" }],
}

const hiddenDashboardModule: ModuleNavigationSnapshot = {
  visibleModules: [],
  routes: [{ prefix: "/dashboard/daily-digest", moduleSlug: "dashboard" }],
}

function navigation(grants: string[], modules?: ModuleNavigationSnapshot, scope?: Parameters<typeof filterDashboardNavigation>[2]) {
  return filterDashboardNavigation((permission) => hasRbacPermission(grants, permission), modules, scope)
}

describe("dashboard navigation authority", () => {
  it("shows Payroll Payments in the payroll submenu and flattened destinations for a payment reconciler", () => {
    const links = navigation(["payments.reconciliation.read"], payrollModules)
    const payroll = links.find((link) => link.title === "HR & Payroll")
    const destinations = flattenSidebarDestinations(links).map(({ href }) => href)

    expect(payroll?.dropdownMenu).toContainEqual(expect.objectContaining({ href: "/dashboard/payroll/payments" }))
    expect(destinations).toContain("/dashboard/payroll/payments")
    expect(destinations).not.toContain("/dashboard/payroll")
  })

  it("shows Payroll overview and omits Payments for a payroll command reader", () => {
    const links = navigation(["payroll.command.read"], payrollModules)
    const payroll = links.find((link) => link.title === "HR & Payroll")
    const destinations = flattenSidebarDestinations(links).map(({ href }) => href)

    expect(payroll?.dropdownMenu?.map(({ href }) => href)).not.toContain("/dashboard/payroll/payments")
    expect(destinations).toContain("/dashboard/payroll")
    expect(destinations).not.toContain("/dashboard/payroll/payments")
  })

  it("keeps Payroll Payments out of navigation when the payroll module is unavailable", () => {
    const links = navigation(["payments.reconciliation.read"], { ...payrollModules, visibleModules: [] })

    expect(flattenSidebarDestinations(links).map(({ href }) => href)).not.toContain("/dashboard/payroll/payments")
  })

  it.each(["finance.read", "accounting.close.read", "inventory.read", "analytics.read"])(
    "shows Daily Digest to a %s specialist even when dashboard module navigation is hidden",
    (grant) => {
      const links = navigation([grant], hiddenDashboardModule)
      const commandCenter = links.find((link) => link.title === "Command Center")
      const destinations = flattenSidebarDestinations(links).map(({ href }) => href)

      expect(commandCenter?.dropdownMenu?.map(({ href }) => href)).toEqual(["/dashboard/daily-digest"])
      expect(destinations).toContain("/dashboard/daily-digest")
    },
  )

  it.each([
    [undefined, ["/dashboard/daily-digest"]],
    [{ managerActionCenter: false, ownerWarRoom: false }, ["/dashboard/daily-digest"]],
    [{ managerActionCenter: true, ownerWarRoom: false }, ["/dashboard/daily-digest", "/dashboard/manager-action-center"]],
    [{ managerActionCenter: true, ownerWarRoom: true }, ["/dashboard/daily-digest", "/dashboard/manager-action-center", "/dashboard/owner-war-room"]],
  ] as const)("respects Command Center scope %j in both navigation surfaces", (scope, expected) => {
    const links = navigation(["dashboard.read"], undefined, scope)
    const commandCenter = links.find((link) => link.title === "Command Center")
    const searchable = flattenSidebarDestinations(links).filter(({ parentTitle }) => parentTitle === "Command Center")

    expect(commandCenter?.dropdownMenu?.map(({ href }) => href)).toEqual(expected)
    expect(searchable.map(({ href }) => href)).toEqual(expected)
  })
})
