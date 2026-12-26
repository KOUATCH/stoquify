import { filterDashboardNavigation, filterSidebarLinksByPermission, getDefaultSidebarLinks, type ISidebarLink } from "@/config/sidebar"
import { moduleVisibleInNavigation, type ModuleNavigationItem, type ModuleNavigationSnapshot } from "@/lib/modules/navigation"
import { ROLE_TEMPLATES } from "@/lib/permissions"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { getModuleNavigationSnapshot } from "../module-navigation.service"

jest.mock("lucide-react", () => new Proxy({}, { get: () => () => null }))
jest.mock("server-only", () => ({}))
jest.mock("@/lib/logger", () => ({ logger: {} }))
jest.mock("@/prisma/db", () => ({ db: {
  organization: { findFirst: jest.fn() },
  tenantModuleConfiguration: { findUnique: jest.fn() },
  tenantModuleGrant: { findMany: jest.fn() },
  tenantModuleConfigurationCommand: { count: jest.fn() },
} }))

const snapshot: ModuleNavigationSnapshot = { visibleModules: ["dashboard", "payment_reconciliation"], routes: [
  { prefix: "/dashboard", moduleSlug: "dashboard" },
  { prefix: "/dashboard/finance", moduleSlug: "finance" },
  { prefix: "/dashboard/finance/reconciliation", moduleSlug: "payment_reconciliation" },
] }
const canShow = (item: ModuleNavigationItem) => moduleVisibleInNavigation(snapshot, item)

describe("workspace navigation", () => {
  it("matches the most specific route and strips locale prefixes", () => {
    expect(canShow({ href: "/fr/dashboard/finance/reconciliation" })).toBe(true)
    expect(canShow({ href: "/fr/dashboard/finance/reconciliation?lane=imports#queue" })).toBe(true)
    expect(canShow({ href: "/en/dashboard/finance" })).toBe(false)
    expect(canShow({ href: "/dashboard/finance/other" })).toBe(false)
  })
  it("honors explicit module ownership for a shared route", () => {
    expect(canShow({ href: "/dashboard/finance/reconciliation", moduleSlug: "finance" })).toBe(false)
  })
  it("does not apply a route prefix to a similarly named sibling", () => {
    expect(canShow({ href: "/dashboard/finance-tools" })).toBe(true)
  })
  it("preserves callers that have no workspace snapshot", () => {
    expect(moduleVisibleInNavigation(undefined, { href: "/dashboard/finance" })).toBe(true)
  })
  it("requires the additional module even when the route's owning module is visible", () => {
    const item = { href: "/dashboard/finance/payables", requiredModules: ["purchasing"] }
    const financeOnly = { ...snapshot, visibleModules: ["finance"] }
    expect(moduleVisibleInNavigation(financeOnly, item)).toBe(false)
    expect(moduleVisibleInNavigation({ ...financeOnly, visibleModules: ["finance", "purchasing"] }, item)).toBe(true)
    expect(moduleVisibleInNavigation({ ...financeOnly, visibleModules: ["purchasing"] }, item)).toBe(false)
  })
  it("preserves reading and completion when new work stops", () => {
    const routes = [{ prefix: "/dashboard/purchase-orders", moduleSlug: "purchasing" }]
    const legacySnapshot = { routes, visibleModules: ["purchasing"] }
    const stoppedSnapshot = { ...legacySnapshot, writableModules: ["purchasing"], newWorkModules: [] }
    const create = { href: "/dashboard/purchase-orders/new", accessIntent: "new-work" as const }
    const receive = { href: "/dashboard/purchase-orders/order-one?tab=receive", accessIntent: "write" as const }
    expect(moduleVisibleInNavigation(legacySnapshot, create)).toBe(false)
    expect(moduleVisibleInNavigation(stoppedSnapshot, create)).toBe(false)
    expect(moduleVisibleInNavigation(stoppedSnapshot, receive)).toBe(true)
    expect(moduleVisibleInNavigation({ ...stoppedSnapshot, newWorkModules: ["purchasing"] }, create)).toBe(true)
    expect(moduleVisibleInNavigation({ ...stoppedSnapshot, writableModules: [] }, receive)).toBe(false)
    expect(moduleVisibleInNavigation({ ...stoppedSnapshot, writableModules: [] }, { href: "/dashboard/purchase-orders" })).toBe(true)
  })
  const links: ISidebarLink[] = [{ title: "Finance", href: "/dashboard/finance", permission: "finance.read", icon: (() => null) as ISidebarLink["icon"], dropdown: true, section: "finance", dropdownMenu: [
    { title: "Reconciliation", href: "/dashboard/finance/reconciliation", permission: "payments.reconciliation.read" },
    { title: "Other", href: "/dashboard/finance/other", permission: "finance.read" },
  ] }]
  it("retains an authorized child without giving it its parent's destination", () => {
    const result = filterSidebarLinksByPermission(links, () => true, canShow)
    expect(result).toHaveLength(1)
    expect(result[0].href).toBeUndefined()
    expect(result[0].dropdownMenu?.map((item) => item.title)).toEqual(["Reconciliation"])
  })
  it("keeps RBAC effective even for selected capabilities", () => {
    expect(filterSidebarLinksByPermission(links, () => false, canShow)).toEqual([])
    expect(filterSidebarLinksByPermission(links, (permission) => permission === "finance.read", canShow)).toEqual([])
  })
})

describe("workspace navigation snapshot", () => {
  const findOrganization = db.organization.findFirst as jest.Mock
  const findConfiguration = db.tenantModuleConfiguration.findUnique as jest.Mock
  const findGrants = db.tenantModuleGrant.findMany as jest.Mock

  beforeEach(() => {
    jest.resetAllMocks()
    findOrganization.mockResolvedValue({ requestedModules: ["purchasing"] })
    findConfiguration.mockResolvedValue(null)
    findGrants.mockResolvedValue([])
    ;(db.tenantModuleConfigurationCommand.count as jest.Mock).mockResolvedValue(0)
  })

  it("retains new work for an entitled legacy organization", async () => {
    const result = await getModuleNavigationSnapshot("tenant-one")
    expect(result.visibleModules).toContain("purchasing")
    expect(result.writableModules).toContain("purchasing")
    expect(result.newWorkModules).toContain("purchasing")
    expect(findOrganization).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "tenant-one", isActive: true, deletedAt: null } }))
  })

  it("shows the Purchasing submenu when an entitled managed workspace has not activated it", async () => {
    findConfiguration.mockResolvedValue({ activeModules: ["settings"], newWorkStoppedModules: [] })
    findGrants.mockResolvedValue(["settings", "purchasing", "inventory"].map(moduleSlug => ({
      moduleSlug, status: "active", source: "manual_override", readOnly: false, trial: false,
    })))

    const result = await getModuleNavigationSnapshot("tenant-one")
    const can = (permission: string) => hasRbacPermission(ROLE_TEMPLATES.SUPER_ADMIN.permissions, permission)
    const links = getDefaultSidebarLinks(filterDashboardNavigation(can, result), "/dashboard", ["super_admin"])

    expect(links.find(link => link.moduleSlug === "purchasing")?.dropdownMenu?.map(item => item.href)).toEqual([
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
    expect(result.visibleModules).not.toContain("inventory")
  })

  it.each([true, false])("shows entitled Commercial Agents before workspace activation with Accounting visible=%s", async (accountingVisible) => {
    const activeModules = accountingVisible ? ["settings", "accounting"] : ["settings"]
    findConfiguration.mockResolvedValue({ activeModules, newWorkStoppedModules: [] })
    findGrants.mockResolvedValue(["settings", "accounting", "commercial_agents"].map(moduleSlug => ({
      moduleSlug, status: "active", source: "manual_override", readOnly: false, trial: false,
    })))

    const result = await getModuleNavigationSnapshot("tenant-one")
    const can = (permission: string) => hasRbacPermission(ROLE_TEMPLATES.SUPER_ADMIN.permissions, permission)
    const links = getDefaultSidebarLinks(filterDashboardNavigation(can, result), "/dashboard", ["super_admin"])
    const expected = ["/dashboard/commercial-agents"]
    if (accountingVisible) expected.push("/dashboard/commercial-agents/finance")

    expect(links.find(link => link.moduleSlug === "commercial_agents")?.dropdownMenu?.map(item => item.href)).toEqual(expected)
  })

  it.each(["purchasing", "commercial_agents"])("does not show %s without a current entitlement", async (moduleSlug) => {
    findConfiguration.mockResolvedValue({ activeModules: [], newWorkStoppedModules: [] })
    findGrants.mockResolvedValueOnce([]).mockResolvedValueOnce([{
      moduleSlug, status: "active", source: "manual_override", readOnly: false, endsAt: new Date("2000-01-01"),
    }])

    expect((await getModuleNavigationSnapshot("tenant-one")).visibleModules).not.toContain(moduleSlug)
    expect((await getModuleNavigationSnapshot("tenant-two")).visibleModules).not.toContain(moduleSlug)
  })

  it.each([
    [true, [], false, false],
    [false, ["purchasing"], true, false],
    [false, [], true, true],
    [false, ["invalid-module"], true, false],
  ] as const)("reflects read-only=%s and stop policy=%p", async (readOnly, stopped, canWrite, canStart) => {
    findConfiguration.mockResolvedValue({ activeModules: [], newWorkStoppedModules: stopped })
    findGrants.mockResolvedValue([{ moduleSlug: "purchasing", status: "active", source: "manual", readOnly, trial: false }])
    const result = await getModuleNavigationSnapshot("tenant-one")
    expect(result.visibleModules).toContain("purchasing")
    expect(result.writableModules?.includes("purchasing")).toBe(canWrite)
    expect(result.newWorkModules?.includes("purchasing")).toBe(canStart)
  })
})
