jest.mock("lucide-react", () => {
  const React = require("react")
  const createIcon = (name: string) => {
    const Icon = (props: Record<string, unknown>) =>
      React.createElement("svg", { "data-testid": `icon-${name}`, ...props })
    Icon.displayName = name
    return Icon
  }

  return new Proxy(
    { __esModule: true },
    {
      get(target, prop: string) {
        if (prop in target) return target[prop as keyof typeof target]
        return createIcon(prop)
      },
    },
  )
})

import fs from "fs"
import path from "path"

import { adminPermissions } from "@/config/permissions"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"

import {
  filterSidebarLinksByPermission,
  filterDashboardNavigation,
  getNavigationQuickAccess,
  getDefaultSidebarLinks,
  getSidebarSections,
  isSidebarHrefActive,
  searchSidebarDestinations,
  searchSidebarLinks,
  sidebarLinks,
} from "../sidebar"

function allSidebarHrefs() {
  return sidebarLinks.flatMap((link) => [
    link.href,
    ...(link.dropdownMenu?.map((item) => item.href) ?? []),
  ]).filter((href): href is string => Boolean(href))
}

function collectDashboardRoutes() {
  const root = process.cwd()
  const dashboardRoot = path.join(root, "app", "[locale]", "(dashboard)", "dashboard")
  const routes = new Set<string>()

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const current = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        walk(current)
        continue
      }

      if (entry.isFile() && entry.name === "page.tsx") {
        let relative = path.relative(dashboardRoot, current).replace(/\\/g, "/")
        relative = relative === "page.tsx" ? "" : relative.replace(/\/page\.tsx$/, "")
        routes.add(relative === "" ? "/dashboard" : `/dashboard/${relative}`)
      }
    }
  }

  walk(dashboardRoot)

  return routes
}

function expectOverviewThenAlphabetical(items: { title: string }[]) {
  const titles = items.map((item) => item.title)
  const overview = titles[0] === "Overview" ? [titles[0]] : []
  const rest = titles.slice(overview.length)

  expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)))
}

describe("sidebar information architecture", () => {
  it("puts operating and self-service entry points first in their sections", () => {
    const sections = getSidebarSections(sidebarLinks)
    expect(sections.find((section) => section.key === "command")?.links.map(({ title }) => title)).toEqual(["Dashboard", "Command Center", "Analytics"])
    expect(sections.find((section) => section.key === "operations")?.links.map(({ title }) => title)).toEqual(["Productivity", "Point of Sale", "Inventory", "Purchasing", "Sales", "Commercial Agents"])
    expect(sections.find((section) => section.key === "people")?.links.map(({ title }) => title)).toEqual(["My HR", "My Payslips", "People Directory", "HR Tasks", "HR & Payroll"])
  })

  it("keeps settings submenu labels alphabetical after an optional Overview entry", () => {
    for (const link of sidebarLinks) {
      if (link.section === "governance" && link.dropdownMenu?.length) {
        expectOverviewThenAlphabetical(link.dropdownMenu)
      }
    }
  })

  it("introduces real primary dashboard routes that were previously absent", () => {
    expect(allSidebarHrefs()).toEqual(expect.arrayContaining([
      "/dashboard/accounting",
      "/dashboard/analytics",
      "/dashboard/assurance/control-tower",
      "/dashboard/compliance",
      "/dashboard/customers",
      "/dashboard/commercial-agents",
      "/dashboard/finance/profit-loss",
      "/dashboard/purchase-orders",
      "/dashboard/purchase-orders/new",
      "/dashboard/purchase-orders/exceptions",
      "/dashboard/people",
      "/dashboard/purchases/payables",
      "/dashboard/purchases/suppliers",
      "/dashboard/sales",
      "/dashboard/settings/appearance",
      "/dashboard/settings/notifications",
      "/dashboard/settings/security",
    ]))
  })

  it("does not expose stale legacy links without a dashboard page", () => {
    expect(allSidebarHrefs()).not.toEqual(expect.arrayContaining([
      "/dashboard/admin",
      "/dashboard/blogs",
      "/dashboard/inventory/stock",
      "/dashboard/orders",
      "/dashboard/production",
      "/dashboard/session-pos-sync",
    ]))
  })

  it("only links sidebar entries to existing dashboard pages", () => {
    const routes = collectDashboardRoutes()

    for (const href of allSidebarHrefs()) {
      if (href.startsWith("/dashboard")) {
        expect(routes.has(href.split(/[?#]/, 1)[0])).toBe(true)
      }
    }
  })
})

describe("sidebar purchasing destinations", () => {
  it("puts purchase orders, exceptions, and the AP workflow before supporting links", () => {
    const purchases = sidebarLinks.find((link) => link.title === "Purchasing")

    expect(purchases?.dropdownMenu?.slice(0, 6).map((item) => item.href)).toEqual([
      "/dashboard/purchase-orders",
      "/dashboard/purchase-orders/new",
      "/dashboard/purchase-orders/exceptions",
      "/dashboard/purchases/suppliers",
      "/dashboard/purchases/payables",
      "/dashboard/purchases/payables/history",
    ])
    expect(allSidebarHrefs()).not.toContain("/dashboard/purchases")
  })

  it.each<[string, string[]]>([
    ["purchases.orders.read", ["Purchase Orders", "Purchasing Exceptions", "Purchase Analytics"]],
    ["purchases.orders.create", ["New Purchase Order"]],
    ["purchasing.ap.invoice.view", ["Purchasing Exceptions", "Supplier Invoices & Payments", "Supplier Transaction History"]],
    ["purchasing.ap.invoice.prepare", ["Purchasing Exceptions"]],
  ])("shows only purchasing destinations authorized by %s", (grant, titles) => {
    const filtered = filterSidebarLinksByPermission(sidebarLinks, (permission) =>
      hasRbacPermission([grant], permission),
    )

    expect(filtered.find((link) => link.title === "Purchasing")?.dropdownMenu?.map((item) => item.title)).toEqual(titles)
  })

  it("keeps legacy purchase-order grants working on the corresponding destinations", () => {
    const filtered = filterSidebarLinksByPermission(sidebarLinks, (permission) =>
      hasRbacPermission(["READ_PURCHASE_ORDERS", "CREATE_PURCHASE_ORDERS"], permission),
    )

    expect(filtered.find((link) => link.title === "Purchasing")?.dropdownMenu?.slice(0, 2).map((item) => item.title)).toEqual([
      "Purchase Orders",
      "New Purchase Order",
    ])
  })

  it("does not treat a general purchases read grant as purchase-order access", () => {
    const filtered = filterSidebarLinksByPermission(sidebarLinks, (permission) =>
      hasRbacPermission(["purchases.read"], permission),
    )

    expect(filtered.find((link) => link.title === "Purchasing")).toBeUndefined()
  })
})

describe("sidebar purchasing access recovery", () => {
  const unavailablePurchasing = {
    visibleModules: ["finance", "settings"],
    routes: [
      { prefix: "/dashboard/purchases", moduleSlug: "purchasing" },
      { prefix: "/dashboard/purchase-orders", moduleSlug: "purchasing" },
      { prefix: "/dashboard/finance", moduleSlug: "finance" },
      { prefix: "/dashboard/settings", moduleSlug: "settings" },
    ],
  }
  const findPurchasing = (links: ReturnType<typeof filterDashboardNavigation>) => links.find((link) => link.title === "Purchasing")

  it.each([
    ["admin", ["MANAGE_SYSTEM_SETTINGS"]],
    ["super_admin", ["*", "MANAGE_SYSTEM_SETTINGS"]],
  ] as const)("shows one Settings recovery link to %s", (role, grants) => {
    const can = (permission: string) => hasRbacPermission([...grants, "purchases.orders.read", "purchasing.ap.invoice.view"], permission)
    const links = filterDashboardNavigation(can, unavailablePurchasing)
    const purchasing = findPurchasing(getDefaultSidebarLinks(links, "/dashboard", [role]))

    expect(purchasing?.dropdownMenu).toEqual([
      expect.objectContaining({ title: "Review Purchasing Access", href: "/dashboard/settings/modules?module=purchasing" }),
    ])
    expect(searchSidebarDestinations(links, "PO").map(({ href }) => href)).toEqual(["/dashboard/settings/modules?module=purchasing"])
    expect(searchSidebarDestinations(links, "supplier invoice").map(({ href }) => href)).not.toContain("/dashboard/purchases/payables")
  })

  it("keeps recovery out of the menu when Settings is unauthorized or unavailable", () => {
    const grants = ["purchases.orders.read"]
    expect(findPurchasing(filterDashboardNavigation((permission) => hasRbacPermission(grants, permission), unavailablePurchasing))).toBeUndefined()

    const can = (permission: string) => hasRbacPermission([...grants, "MANAGE_SYSTEM_SETTINGS"], permission)
    const unavailableSettings = { ...unavailablePurchasing, visibleModules: ["finance"] }
    expect(findPurchasing(filterDashboardNavigation(can, unavailableSettings))).toBeUndefined()
  })

  it("keeps regular purchase-order navigation when Purchasing is visible", () => {
    const can = (permission: string) => hasRbacPermission(["MANAGE_SYSTEM_SETTINGS", "purchases.orders.read"], permission)
    const availablePurchasing = { ...unavailablePurchasing, visibleModules: ["finance", "purchasing", "settings"] }

    const links = findPurchasing(filterDashboardNavigation(can, availablePurchasing))?.dropdownMenu?.map(({ href }) => href)
    expect(links).toContain("/dashboard/purchase-orders")
    expect(links).not.toContain("/dashboard/settings/modules?module=purchasing")
  })
})

describe("sidebar Commercial Agents access recovery", () => {
  const moduleNavigation = {
    visibleModules: ["settings", "accounting"],
    routes: [
      { prefix: "/dashboard/commercial-agents", moduleSlug: "commercial_agents" },
      { prefix: "/dashboard/settings", moduleSlug: "settings" },
    ],
  }
  const can = (permission: string) => hasRbacPermission(["*", "MANAGE_SYSTEM_SETTINGS"], permission)
  const findCommercialAgents = (links: ReturnType<typeof filterDashboardNavigation>) => links.find((link) => link.moduleSlug === "commercial_agents")

  it("gives Super Admin a Settings link while the organization lacks Commercial Agents", () => {
    const links = filterDashboardNavigation(can, moduleNavigation)
    const recovery = "/dashboard/settings/modules?module=commercial_agents"

    expect(findCommercialAgents(getDefaultSidebarLinks(links, "/dashboard", ["super_admin"]))?.dropdownMenu?.map(({ href }) => href)).toEqual([recovery])
    expect(searchSidebarDestinations(links, "agents commerciaux").map(({ href }) => href)).toEqual([recovery])
  })

  it("requires access to Settings for the recovery link", () => {
    const canReadAgentsOnly = (permission: string) => hasRbacPermission(["COMMERCIAL_AGENTS_READ", "commercial-agents.finance.read"], permission)

    expect(findCommercialAgents(filterDashboardNavigation(canReadAgentsOnly, moduleNavigation))).toBeUndefined()
    expect(findCommercialAgents(filterDashboardNavigation(can, { ...moduleNavigation, visibleModules: ["accounting"] }))).toBeUndefined()
  })

  it("shows the workspace links after activation and requires Accounting for Agent Finance", () => {
    const links = filterDashboardNavigation(can, { ...moduleNavigation, visibleModules: ["commercial_agents", "settings", "accounting"] })
    const withoutAccounting = filterDashboardNavigation(can, { ...moduleNavigation, visibleModules: ["commercial_agents", "settings"] })

    expect(findCommercialAgents(links)?.dropdownMenu?.map(({ href }) => href)).toEqual(["/dashboard/commercial-agents", "/dashboard/commercial-agents/finance"])
    expect(findCommercialAgents(withoutAccounting)?.dropdownMenu?.map(({ href }) => href)).toEqual(["/dashboard/commercial-agents"])
  })
})

describe("role-based navigation and shared search", () => {
  const purchaseModules = {
    visibleModules: ["purchasing", "finance"],
    writableModules: ["purchasing"],
    newWorkModules: ["purchasing"],
    routes: [
      { prefix: "/dashboard/purchases", moduleSlug: "purchasing" },
      { prefix: "/dashboard/purchase-orders", moduleSlug: "purchasing" },
      { prefix: "/dashboard/finance", moduleSlug: "finance" },
    ],
  }

  it.each([
    ["admin", adminPermissions],
    ["administrator", adminPermissions],
    ["super_admin", ["*", ...adminPermissions]],
  ] as const)("includes every authorized Purchasing destination in the default menu for %s", (role, grants) => {
    const links = filterDashboardNavigation((permission) => hasRbacPermission(grants, permission), purchaseModules)
    const purchasing = getDefaultSidebarLinks(links, "/dashboard", [role]).find((link) => link.moduleSlug === "purchasing")

    expect(purchasing?.dropdownMenu?.map(({ href }) => href)).toEqual([
      "/dashboard/purchase-orders",
      "/dashboard/purchase-orders/new",
      "/dashboard/purchase-orders/exceptions",
      "/dashboard/purchases/suppliers",
      "/dashboard/purchases/payables",
      "/dashboard/purchases/payables/history",
      "/dashboard/purchases/payables/payments/approve",
      "/dashboard/purchases/payables/payments/record",
      "/dashboard/purchases/payables/exceptions/review",
      "/dashboard/purchases/suppliers/create",
      "/dashboard/purchase-orders/analytics",
    ])
  })

  it("continues to filter Purchasing destinations by grant and module availability for administrators", () => {
    const can = (permission: string) => hasRbacPermission(["purchases.orders.read", "purchases.orders.create"], permission)
    const links = filterDashboardNavigation(can, { ...purchaseModules, newWorkModules: [] })
    const purchasing = getDefaultSidebarLinks(links, "/dashboard", ["admin"]).find((link) => link.moduleSlug === "purchasing")

    expect(purchasing?.dropdownMenu?.map(({ href }) => href)).toEqual([
      "/dashboard/purchase-orders",
      "/dashboard/purchase-orders/exceptions",
      "/dashboard/purchase-orders/analytics",
    ])
  })

  it("keeps Purchasing workflow shortcuts contextual for other roles", () => {
    const grants = ["purchasing.ap.invoice.view", "purchasing.ap.payment.approve"]
    const links = filterDashboardNavigation((permission) => hasRbacPermission(grants, permission), purchaseModules)
    const purchasing = getDefaultSidebarLinks(links, "/dashboard", ["controller_approver"]).find((link) => link.moduleSlug === "purchasing")

    expect(purchasing?.dropdownMenu?.map(({ href }) => href)).toContain("/dashboard/purchases/payables")
    expect(purchasing?.dropdownMenu?.map(({ href }) => href)).not.toContain("/dashboard/purchases/payables/payments/approve")
  })

  it.each([
    ["PO", "/dashboard/purchase-orders"],
    ["bon de commande", "/dashboard/purchase-orders"],
    ["reception", "/dashboard/purchase-orders"],
    ["purchasing workflow", "/dashboard/purchases/payables"],
    ["facture fournisseur", "/dashboard/purchases/payables"],
    ["AP", "/dashboard/purchases/payables"],
  ])("ranks %s by operational meaning", (query, route) => {
    expect(searchSidebarDestinations(sidebarLinks, query)[0]?.href).toBe(route)
  })

  it("offers specialist payment review through the menu and quick access without granting invoice view", () => {
    const grant = (permission: string) => hasRbacPermission(["purchasing.ap.payment.approve"], permission)
    const links = filterDashboardNavigation(grant, purchaseModules)
    const review = "/dashboard/purchases/payables/payments/approve"
    expect(getDefaultSidebarLinks(links, "/dashboard").find((link) => link.title === "Purchasing")?.dropdownMenu?.map(({ href }) => href)).toEqual([review])
    expect(getNavigationQuickAccess(links, ["CONTROLLER_APPROVER"]).map(({ href }) => href)).toEqual([review])
    expect(searchSidebarDestinations(links, "purchasing workflow")).toEqual([])
  })

  it("offers Receivables to eligible finance roles through the existing navigation filter", () => {
    const route = "/dashboard/finance/receivables"
    const grantsReceivables = (permission: string) => permission === "finance.receivables.read"
    const eligible = filterDashboardNavigation(grantsReceivables, purchaseModules)
    const denied = filterDashboardNavigation(() => false, purchaseModules)
    const withoutFinance = filterDashboardNavigation(grantsReceivables, {
      ...purchaseModules,
      visibleModules: ["purchasing"],
    })

    expect(getNavigationQuickAccess(eligible, ["accountant"])[0]?.href).toBe(route)
    expect(getNavigationQuickAccess(denied, ["accountant"])).toEqual([])
    expect(getNavigationQuickAccess(withoutFinance, ["accountant"])).toEqual([])
  })

  it("checks both modules for payables and separates purchase-order reading from new work", () => {
    const grants = ["finance.read", "purchases.orders.read", "purchases.orders.create"]
    const grant = (permission: string) => hasRbacPermission(grants, permission)
    const readOnly = filterDashboardNavigation(grant, { ...purchaseModules, writableModules: [], newWorkModules: [] })
    expect(searchSidebarDestinations(readOnly, "PO")[0]?.href).toBe("/dashboard/purchase-orders")
    expect(searchSidebarDestinations(readOnly, "create PO")).toEqual([])
    expect(searchSidebarDestinations(readOnly, "supplier payables")[0]?.href).toBe("/dashboard/finance/payables")
    const financeOnly = filterDashboardNavigation(grant, { ...purchaseModules, visibleModules: ["finance"] })
    expect(searchSidebarDestinations(financeOnly, "supplier payables")).toEqual([])
  })

  it("keeps a direct create fallback for a role without its list and keeps creation searchable for list users", () => {
    const findSupplier = (grants: string[]) => filterDashboardNavigation((permission) => hasRbacPermission(grants, permission), purchaseModules)
    const createOnly = getDefaultSidebarLinks(findSupplier(["purchases.suppliers.create"]), "/dashboard")
    expect(createOnly.find((link) => link.title === "Purchasing")?.dropdownMenu?.map(({ href }) => href)).toEqual(["/dashboard/purchases/suppliers/create"])

    const listUser = findSupplier(["purchases.suppliers.read", "purchases.suppliers.create"])
    const browseMenu = getDefaultSidebarLinks(listUser, "/dashboard").find((link) => link.title === "Purchasing")
    expect(browseMenu?.dropdownMenu?.map(({ href }) => href)).not.toContain("/dashboard/purchases/suppliers/create")
    expect(searchSidebarDestinations(listUser, "new supplier")[0]).toMatchObject({ href: "/dashboard/purchases/suppliers/create", kind: "create" })
  })
})

describe("sidebar finance reconciliation permissions", () => {
  it("exposes the finance reconciliation route to read-only reconciliation users", () => {
    const finance = sidebarLinks.find((link) => link.title === "Finance")
    const reconciliation = finance?.dropdownMenu?.find((item) => item.href === "/dashboard/finance/reconciliation")

    expect(reconciliation).toEqual(
      expect.objectContaining({
        title: "Reconciliation",
        permission: "payments.reconciliation.read",
        moduleSlug: "payment_reconciliation",
      }),
    )
  })
})

describe("sidebar governed data onboarding ownership", () => {
  it("exposes exactly one canonical settings-module entry through any readable target", () => {
    const destinations = sidebarLinks.flatMap((link) => link.dropdownMenu ?? [])
    const onboarding = destinations.filter((item) => item.href === "/dashboard/settings/data-onboarding")

    expect(onboarding).toHaveLength(1)
    expect(onboarding[0]).toEqual(expect.objectContaining({
      title: "Data onboarding",
      moduleSlug: "settings",
      permissionMode: "any",
      permissions: ["customers.read", "purchases.suppliers.read", "inventory.items.read"],
    }))
  })
})

describe("sidebar HR and payroll visibility", () => {
  it("exposes the implemented payroll command, declaration, payment, employee, and self-service routes", () => {
    const hrPayroll = sidebarLinks.find((link) => link.title === "HR & Payroll")

    expect(hrPayroll).toEqual(
      expect.objectContaining({
        dropdown: true,
        permission: "payroll.command.read",
      }),
    )
    expect(hrPayroll?.dropdownMenu).toEqual([
      expect.objectContaining({ title: "Overview", href: "/dashboard/payroll", permission: "payroll.command.read" }),
      expect.objectContaining({ title: "Compensation", href: "/dashboard/payroll/compensation", permission: "payroll.compensation.read" }),
      expect.objectContaining({ title: "Contracts", href: "/dashboard/payroll/contracts", permission: "payroll.contracts.read" }),
      expect.objectContaining({ title: "Declarations", href: "/dashboard/payroll/declarations", permission: "payroll.command.read" }),
      expect.objectContaining({ title: "Employees", href: "/dashboard/payroll/employees", permission: "payroll.employees.read" }),
      expect.objectContaining({ title: "Attendance & Payment Readiness", href: "/dashboard/payroll/attendance", permission: "payroll.payment_destination.read" }),
      expect.objectContaining({ title: "Payments", href: "/dashboard/payroll/payments", permission: "payments.reconciliation.read" }),
      expect.objectContaining({ title: "Register", href: "/dashboard/payroll/register", permission: "payroll.reports.read" }),
      expect.objectContaining({ title: "Runs", href: "/dashboard/payroll/runs", permission: "payroll.command.read" }),
      expect.objectContaining({ title: "Setup", href: "/dashboard/payroll/setup", permission: "payroll.runs.calculate" }),
      expect.objectContaining({ title: "Workforce", href: "/dashboard/people/team", permission: "hris.people.read" }),
    ])
    expect(sidebarLinks).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "My HR", href: "/dashboard/people/me", section: "people", permission: "hris.self_service.read" }),
      expect.objectContaining({ title: "My Payslips", href: "/dashboard/payroll/payslips", section: "people", permission: "payroll.payslips.self.read" }),
    ]))
  })

  it("does not expose missing presence or payroll subroutes", () => {
    expect(allSidebarHrefs()).not.toEqual(expect.arrayContaining([
      "/dashboard/presence",
      "/dashboard/payroll/salary-list",
    ]))
  })

  it("exposes the HRIS People workspace through its own permission", () => {
    const people = sidebarLinks.find((link) => link.title === "People Directory")

    expect(people).toEqual(
      expect.objectContaining({
        href: "/dashboard/people",
        dropdown: false,
        permission: "hris.people.read",
      }),
    )
  })

  it("keeps payroll pages visible for legacy payroll grants", () => {
    const legacyPayrollGrants = ["PAYROLL_READ", "PAYROLL_REPORTS_READ", "EMPLOYEE_SALARY_READ", "PAYROLL_PROCESS"]
    const filtered = filterSidebarLinksByPermission(sidebarLinks, (permission) =>
      hasRbacPermission(legacyPayrollGrants, permission),
    )
    const hrPayroll = filtered.find((link) => link.title === "HR & Payroll")

    expect(filtered.find((link) => link.title === "People Directory")).toBeUndefined()
    expect(filtered.find((link) => link.href === "/dashboard/payroll/payslips")).toBeDefined()
    expect(hrPayroll?.dropdownMenu?.map((item) => item.href)).toEqual([
      "/dashboard/payroll",
      "/dashboard/payroll/compensation",
      "/dashboard/payroll/contracts",
      "/dashboard/payroll/declarations",
      "/dashboard/payroll/employees",
      "/dashboard/payroll/attendance",
      "/dashboard/payroll/register",
      "/dashboard/payroll/runs",
      "/dashboard/payroll/setup",
    ])
  })

  it("keeps the scoped workforce and People routes visible without payroll access", () => {
    const filtered = filterSidebarLinksByPermission(sidebarLinks, (permission) =>
      hasRbacPermission(["hris.people.read"], permission),
    )

    expect(filtered.map((link) => link.title)).toEqual(["HR & Payroll", "People Directory"])
    expect(filtered.find((link) => link.title === "HR & Payroll")?.dropdownMenu).toEqual([
      expect.objectContaining({ title: "Workforce", href: "/dashboard/people/team" }),
    ])
  })
})

describe("sidebar inventory loss visibility", () => {
  it("exposes the real loss-control route through inventory read authority", () => {
    const inventory = sidebarLinks.find(
      (link) => link.title === "Inventory",
    )
    const lossControl = inventory?.dropdownMenu?.find(
      (item) =>
        item.href === "/dashboard/inventory/loss-control",
    )

    expect(lossControl).toEqual(
      expect.objectContaining({
        title: "Loss Control",
        permission: "inventory.levels.read",
      }),
    )
  })
})

describe("sidebar filtering and route matching", () => {
  it("keeps a parent section visible when a user only has a matching child permission", () => {
    const filtered = filterSidebarLinksByPermission(
      sidebarLinks,
      (permission) => hasRbacPermission(["finance.payables.read"], permission),
    )

    expect(filtered.find((link) => link.title === "Finance")?.dropdownMenu).toEqual([
      expect.objectContaining({ title: "Supplier Payables", href: "/dashboard/finance/payables" }),
    ])
    expect(filtered.find((link) => link.title === "Purchasing")?.dropdownMenu).toEqual([
      expect.objectContaining({ title: "Purchasing Exceptions", href: "/dashboard/purchase-orders/exceptions" }),
      expect.objectContaining({ title: "Supplier Invoices & Payments", href: "/dashboard/purchases/payables" }),
      expect.objectContaining({ title: "Supplier Transaction History", href: "/dashboard/purchases/payables/history" }),
    ])
  })

  it("surfaces transaction-history destinations in the sidebar", () => {
    expect(allSidebarHrefs()).toEqual(expect.arrayContaining([
      "/dashboard/finance/cash-payment-history",
      "/dashboard/finance/receivables/history",
      "/dashboard/purchases/payables/history",
    ]))
  })

  it.each([
    "purchasing.ap.invoice.view",
    "finance.payables.read",
    "purchases.suppliers.read",
  ])("shows AP history to an authorized %s user", (permission) => {
    const filtered = filterSidebarLinksByPermission(
      sidebarLinks,
      (candidate) => candidate === permission,
    )

    expect(filtered.find((link) => link.title === "Purchasing")?.dropdownMenu).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Supplier Transaction History",
          href: "/dashboard/purchases/payables/history",
        }),
      ]),
    )
  })

  it("keeps the AP history navigation rule aligned with the route boundary", () => {
    const purchases = sidebarLinks.find((link) => link.title === "Purchasing")
    const history = purchases?.dropdownMenu?.find(
      (item) => item.href === "/dashboard/purchases/payables/history",
    )

    expect(history).toEqual(expect.objectContaining({
      permissions: [
        "purchasing.ap.invoice.view",
        "finance.payables.read",
        "purchases.suppliers.read",
      ],
      permissionMode: "any",
    }))
  })

  it("keeps the default sidebar broad enough for functional testability", () => {
    const focused = getDefaultSidebarLinks(sidebarLinks, "/dashboard")

    expect(focused.map((link) => link.title)).toEqual(sidebarLinks.map((link) => link.title))
    expect(getSidebarSections(focused).map((section) => section.key)).toEqual([
      "command",
      "operations",
      "finance",
      "people",
      "governance",
    ])
    expect(focused.length).toBe(sidebarLinks.length)
  })

  it("keeps the active parent visible for child routes", () => {
    const focused = getDefaultSidebarLinks(sidebarLinks, "/dashboard/purchases/payables")

    expect(focused.map((link) => link.title)).toContain("Purchasing")
  })

  it("searches parent groups and child destinations without dropping RBAC-filtered children", () => {
    const results = searchSidebarLinks(sidebarLinks, "profit")
    const finance = results.find((link) => link.title === "Finance")

    expect(finance?.dropdownMenu?.map((item) => item.title)).toEqual([
      "Profit & Loss",
      "Profitability",
    ])
  })

  it("matches active routes exactly for dashboard and by segment for child pages", () => {
    expect(isSidebarHrefActive("/dashboard", "/dashboard")).toBe(true)
    expect(isSidebarHrefActive("/dashboard/finance/profit-loss", "/dashboard/finance")).toBe(true)
    expect(isSidebarHrefActive("/dashboard/financeering", "/dashboard/finance")).toBe(false)
  })
})
