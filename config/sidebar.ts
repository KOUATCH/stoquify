import { tradeDeliveryPath, tradeDeliveryPermissions } from "@/config/trade-deliveries"
import type { LucideIcon } from "lucide-react"
import {
  BarChart3,
  CircleDollarSign,
  Command,
  FileCheck2,
  Landmark,
  LayoutDashboard,
  Monitor,
  Package2,
  Settings,
  ShieldCheck,
  ShoppingCart,
  UserCheck,
  UsersRound,
  Wallet,
  Workflow,
} from "lucide-react"

import { PERMISSIONS } from "@/lib/permissions"
import { DAILY_DIGEST_PERMISSIONS } from "@/app/[locale]/(dashboard)/dashboard/daily-digest/daily-digest-route-data-access"
import { moduleVisibleInNavigation, type ModuleNavigationItem, type ModuleNavigationSnapshot } from "@/lib/modules/navigation"
import {
  MASTER_DATA_ONBOARDING_MODULE_SLUG,
  MASTER_DATA_ONBOARDING_READ_PERMISSIONS,
  MASTER_DATA_ONBOARDING_ROUTE,
} from "@/config/master-data-onboarding"

type NavigationKind = "list" | "create" | "report"

export interface ISidebarDropdownItem extends ModuleNavigationItem {
  title: string
  href: string
  permission: string
  permissions?: readonly string[]
  permissionMode?: "any" | "all"
  description?: string
  moduleSlug?: string
  quickAccess?: boolean
  aliases?: readonly string[]
  kind?: NavigationKind
  contextualFrom?: string
}

export interface ISidebarLink extends ModuleNavigationItem {
  title: string
  href?: string
  icon: LucideIcon
  dropdown: boolean
  permission: string
  permissions?: readonly string[]
  permissionMode?: "any" | "all"
  description?: string
  moduleSlug?: string
  section: SidebarSectionKey
  priority?: "primary" | "standard" | "utility"
  order?: number
  aliases?: readonly string[]
  kind?: NavigationKind
  dropdownMenu?: ISidebarDropdownItem[]
}

export type SidebarSectionKey = "command" | "operations" | "finance" | "people" | "governance"

export interface SidebarSection {
  key: SidebarSectionKey
  title: string
  description: string
}

export interface SidebarDestination {
  title: string
  href: string
  permission: string
  icon: LucideIcon
  parentTitle: string
  section: SidebarSection
  description?: string
  moduleSlug?: string
  quickAccess?: boolean
  aliases?: readonly string[]
  kind?: NavigationKind
}

export const sidebarSections: SidebarSection[] = [
  { key: "command", title: "Command", description: "Daily control and executive views" },
  { key: "operations", title: "Operations", description: "Inventory, sales, purchasing, and POS" },
  { key: "finance", title: "Finance & Controls", description: "Accounting, cash, assurance, and compliance" },
  { key: "people", title: "People", description: "Payroll and workforce controls" },
  { key: "governance", title: "Governance", description: "Settings, security, and platform administration" },
]

const sidebarSectionByKey = new Map(sidebarSections.map((section) => [section.key, section]))
const purchasingWorkbench = "/dashboard/purchases/payables"
const purchasingAccessRoute = "/dashboard/settings/modules?module=purchasing"
const commercialAgentsAccessRoute = "/dashboard/settings/modules?module=commercial_agents"
const collectionsBatchReviewRoute = "/dashboard/finance/receivables/batch-review"

export const sidebarLinks: ISidebarLink[] = [
  {
    title: "Productivity",
    icon: Workflow,
    dropdown: true,
    permission: PERMISSIONS.DASHBOARD_READ,
    section: "operations",
    priority: "primary",
    order: -1,
    dropdownMenu: [
      { title: "Supplier invoices from PDF", href: "/dashboard/purchases/payables/prepare", permission: "purchasing.ap.invoice.prepare",
        moduleSlug: "purchasing", accessIntent: "write" },
      { title: "Branch replenishment", href: "/dashboard/inventory/replenishment", permission: "inventory.replenishment.manage",
        permissions: ["inventory.items.read", "inventory.levels.read", "inventory.replenishment.manage"], permissionMode: "all", moduleSlug: "inventory" },
      { title: "Bulk order intake", href: `${tradeDeliveryPath}?workflow=bulk#bulk-order-intake`, permission: "sales.orders.create", moduleSlug: "sales" },
      { title: "Statement import preview", href: "/dashboard/finance/reconciliation/statement-preview", permission: "payments.reconciliation.read", moduleSlug: "payment_reconciliation" },
      { title: "Collections batch review", href: collectionsBatchReviewRoute, permission: "finance.receivables.update",
        permissions: ["finance.receivables.update", "accounting.exports.create"], permissionMode: "all", requiredModules: ["finance", "accounting"] },
    ],
  },
  {
    title: "Dashboard",
    href: "/dashboard",
    icon: LayoutDashboard,
    dropdown: false,
    permission: PERMISSIONS.DASHBOARD_READ,
    description: "Operating overview",
    moduleSlug: "dashboard",
    section: "command",
    priority: "primary",
  },
  {
    title: "Accounting",
    icon: Landmark,
    dropdown: true,
    permission: "accounting.reports.read",
    description: "Ledger, close, reports, and controls",
    moduleSlug: "accounting",
    section: "finance",
    priority: "primary",
    dropdownMenu: [
      { title: "Overview", href: "/dashboard/accounting", permission: "accounting.reports.read" },
      { title: "Accountant Access", href: "/dashboard/accounting/accountant-access", permission: "accounting.close.accountant.invite" },
      { title: "Accountant Portal", href: "/dashboard/accounting/accountant-portal", permission: "accounting.audit.read" },
      { title: "Accountant Portfolio", href: "/dashboard/accounting/accountant-portfolio", permission: "accounting.audit.read" },
      { title: "Accounts", href: "/dashboard/accounting/accounts", permission: "accounting.accounts.read" },
      { title: "Close Center", href: "/dashboard/accounting/close", permission: "accounting.close.read" },
      { title: "Control Center", href: "/dashboard/accounting/control-center", permission: "accounting.setup.manage" },
      { title: "Expense accruals", href: "/dashboard/accounting/expenses", permission: "accounting.journal.read", kind: "list" },
      { title: "Journals", href: "/dashboard/accounting/journals", permission: "accounting.journal.read" },
      { title: "New Journal Entry", href: "/dashboard/accounting/journals/new", permission: "accounting.journal.create" },
      { title: "Setup", href: "/dashboard/accounting/setup", permission: "accounting.setup.manage" },
      { title: "Trial Balance", href: "/dashboard/accounting/reports/trial-balance", permission: "accounting.reports.read" },
    ],
  },
  {
    title: "Analytics",
    icon: BarChart3,
    dropdown: true,
    permission: PERMISSIONS.VIEW_ANALYTICS,
    description: "Business pulse and reports",
    moduleSlug: "analytics",
    section: "command",
    order: 2,
    priority: "primary",
    dropdownMenu: [
      { title: "Overview", href: "/dashboard/analytics", permission: PERMISSIONS.VIEW_ANALYTICS },
      { title: "Referral Funnel", href: "/dashboard/analytics/referrals", permission: PERMISSIONS.VIEW_ANALYTICS },
      { title: "Reports", href: "/dashboard/analytics/reports", permission: PERMISSIONS.VIEW_ANALYTICS },
    ],
  },
  {
    title: "Assurance Control Tower",
    href: "/dashboard/assurance/control-tower",
    icon: ShieldCheck,
    dropdown: false,
    permission: "controls.audit.read",
    description: "Incidents, evidence, and assurance",
    moduleSlug: "close_assurance",
    section: "finance",
    priority: "primary",
  },
  {
    title: "Command Center",
    icon: Command,
    dropdown: true,
    permission: PERMISSIONS.DASHBOARD_READ,
    description: "Owner and manager daily command views",
    moduleSlug: "dashboard",
    section: "command",
    order: 1,
    priority: "primary",
    dropdownMenu: [
      { title: "Daily Digest", href: "/dashboard/daily-digest", permission: PERMISSIONS.DASHBOARD_READ, permissions: DAILY_DIGEST_PERMISSIONS },
      { title: "Manager Action Center", href: "/dashboard/manager-action-center", permission: PERMISSIONS.DASHBOARD_READ },
      { title: "Owner War Room", href: "/dashboard/owner-war-room", permission: PERMISSIONS.DASHBOARD_READ },
    ],
  },
  {
    title: "Compliance",
    href: "/dashboard/compliance",
    icon: FileCheck2,
    dropdown: false,
    permission: "compliance.documents.read",
    description: "Fiscal controls and compliance evidence",
    moduleSlug: "compliance",
    section: "finance",
    priority: "primary",
  },
  {
    title: "Finance",
    icon: Wallet,
    dropdown: true,
    permission: "finance.read",
    description: "Cash, profitability, payments, and reconciliation",
    moduleSlug: "finance",
    section: "finance",
    order: -1,
    priority: "primary",
    dropdownMenu: [
      { title: "Overview", href: "/dashboard/finance", permission: "finance.dashboard.read" },
      { title: "Analytics", href: "/dashboard/finance/analytics", permission: "finance.analytics.read" },
      { title: "Cash Command", href: "/dashboard/finance/cash-command", permission: PERMISSIONS.FINANCIAL_READ },
      { title: "Cash Drawer", href: "/dashboard/finance/cash-drawer", permission: "finance.cash-drawer.read" },
      { title: "Cash Flow", href: "/dashboard/finance/cash-flow", permission: "finance.cash-flow.read" },
      { title: "Cash Payment History", href: "/dashboard/finance/cash-payment-history", permission: "finance.payments.read" },
      { title: "Cost Analysis", href: "/dashboard/finance/costs", permission: "finance.costs.read" },
      { title: "Customer AR History", href: "/dashboard/finance/receivables/history", permission: "finance.receivables.read" },
      {
        title: "Supplier Payables",
        href: "/dashboard/finance/payables", permission: "finance.payables.read",
        permissions: ["finance.payables.read", "finance.read", "purchasing.ap.invoice.view"],
        requiredModules: ["finance", "purchasing"],
        aliases: ["payables", "supplier balances", "AP aging", "balance fournisseurs", "échéances fournisseurs"],
        kind: "report",
      },
      { title: "Payments", href: "/dashboard/finance/payments", permission: "finance.payments.read" },
      { title: "Profit & Loss", href: "/dashboard/finance/profit-loss", permission: "finance.profitability.read" },
      { title: "Profitability", href: "/dashboard/finance/profitability", permission: "finance.profitability.read" },
      { title: "Receivables", href: "/dashboard/finance/receivables", permission: "finance.receivables.read" },
      { title: "Reconciliation", href: "/dashboard/finance/reconciliation", permission: "payments.reconciliation.read", moduleSlug: "payment_reconciliation" },

      { title: "Retail Dashboard", href: "/dashboard/finance/retail", permission: "finance.dashboard.read" },
      { title: "Sales Financial Analysis", href: "/dashboard/finance/sales", permission: "sales.analytics.read" },
      { title: "Stock-to-Cash", href: "/dashboard/finance/stock-to-cash", permission: "finance.read" },
    ],
  },
  {
    title: "My HR",
    href: "/dashboard/people/me",
    icon: UserCheck,
    dropdown: false,
    permission: PERMISSIONS.HRIS_SELF_SERVICE_READ,
    section: "people",
    order: -3,
    priority: "primary",
  },
  {
    title: "My Payslips",
    href: "/dashboard/payroll/payslips",
    icon: FileCheck2,
    dropdown: false,
    permission: "payroll.payslips.self.read",
    moduleSlug: "payroll",
    section: "people",
    order: -2,
    priority: "primary",
  },
  {
    title: "HR & Payroll",
    icon: UserCheck,
    dropdown: true,
    permission: "payroll.command.read",
    description: "Payroll command center",
    moduleSlug: "payroll",
    section: "people",
    order: 2,
    priority: "primary",
    dropdownMenu: [
      { title: "Overview", href: "/dashboard/payroll", permission: "payroll.command.read" },
      { title: "Compensation", href: "/dashboard/payroll/compensation", permission: "payroll.compensation.read" },
      { title: "Contracts", href: "/dashboard/payroll/contracts", permission: "payroll.contracts.read" },
      { title: "Declarations", href: "/dashboard/payroll/declarations", permission: "payroll.command.read" },
      { title: "Employees", href: "/dashboard/payroll/employees", permission: "payroll.employees.read" },
      { title: "Attendance & Payment Readiness", href: "/dashboard/payroll/attendance", permission: "payroll.payment_destination.read", aliases: ["attendance", "payment and attendance checks", "pointage", "présence"] },
      { title: "Payments", href: "/dashboard/payroll/payments", permission: "payments.reconciliation.read" },
      { title: "Register", href: "/dashboard/payroll/register", permission: "payroll.reports.read" },
      { title: "Runs", href: "/dashboard/payroll/runs", permission: "payroll.command.read" },
      { title: "Setup", href: "/dashboard/payroll/setup", permission: "payroll.runs.calculate" },
      { title: "Workforce", href: "/dashboard/people/team", permission: PERMISSIONS.HRIS_PEOPLE_READ },
    ],
  },
  {
    title: "HR Tasks",
    href: "/dashboard/people/tasks",
    icon: UserCheck,
    dropdown: false,
    permission: "hris.tasks.read",
    description: "Assigned starter and leaver tasks",
    moduleSlug: "payroll",
    section: "people",
    priority: "primary",
  },
  {
    title: "Inventory",
    icon: Package2,
    dropdown: true,
    permission: PERMISSIONS.READ_ITEMS,
    description: "Items, loss control, stock movements, transfers, and units",
    moduleSlug: "inventory",
    section: "operations",
    priority: "primary",
    dropdownMenu: [
      { title: "Brands", href: "/dashboard/inventory/brands", permission: PERMISSIONS.BRANDS_READ },
      { title: "Categories", href: "/dashboard/inventory/categories", permission: PERMISSIONS.READ_CATEGORIES },
      { title: "Items", href: "/dashboard/inventory/items", permission: "inventory.items.read", aliases: ["products", "produits"], kind: "list" },
      { title: "Loss Control", href: "/dashboard/inventory/loss-control", permission: "inventory.levels.read" },
      { title: "Stock Movements", href: "/dashboard/inventory/movements", permission: PERMISSIONS.STOCK_READ, kind: "list" },
      { title: "New Item", href: "/dashboard/inventory/items/create", permission: "inventory.items.create", accessIntent: "write", kind: "create", contextualFrom: "/dashboard/inventory/items" },
      { title: "Transfers", href: "/dashboard/inventory/transfers", permission: PERMISSIONS.TRANSFERS_READ },
      { title: "Units", href: "/dashboard/inventory/units", permission: PERMISSIONS.UNITS_READ },
    ],
  },
  {
    title: "People Directory",
    href: "/dashboard/people",
    icon: UsersRound,
    dropdown: false,
    permission: PERMISSIONS.HRIS_PEOPLE_READ,
    description: "HRIS people core",
    moduleSlug: "payroll",
    section: "people",
    order: -1,
    priority: "primary",
  },
  {
    title: "Point of Sale",
    href: "/dashboard/pos",
    icon: Monitor,
    dropdown: false,
    permission: PERMISSIONS.OPERATE_POS,
    moduleSlug: "pos",
    aliases: ["POS", "checkout", "caisse", "encaissement"],
    section: "operations",
    order: -1,
    priority: "primary",
  },
  {
    title: "Purchasing",
    icon: ShoppingCart,
    dropdown: true,
    permission: "purchases.orders.read",
    description: "Purchase orders, suppliers, and supplier invoices and payments",
    moduleSlug: "purchasing",
    aliases: ["purchases", "procurement", "achats"],
    section: "operations",
    priority: "primary",
    dropdownMenu: [
      { title: "Purchase Orders", href: "/dashboard/purchase-orders", permission: "purchases.orders.read", kind: "list", aliases: ["PO", "purchase order", "bon de commande", "commandes fournisseurs", "commande fournisseur", "receiving", "receive goods", "réception", "réception marchandises"] },
      { title: "New Purchase Order", href: "/dashboard/purchase-orders/new", permission: "purchases.orders.create", kind: "create", accessIntent: "new-work", aliases: ["create PO", "create purchase order", "nouvelle commande fournisseur", "créer un bon de commande"] },
      {
        title: "Purchasing Exceptions",
        href: "/dashboard/purchase-orders/exceptions", permission: "purchases.orders.read",
        permissions: [
          "purchases.orders.read",
          "purchasing.ap.invoice.view",
          "purchasing.ap.invoice.prepare",
        ],
        permissionMode: "any",
        aliases: ["late deliveries", "receipt holds", "receiving exceptions", "écarts de réception", "réceptions bloquées"],
      },
      { title: "Suppliers", href: "/dashboard/purchases/suppliers", permission: PERMISSIONS.READ_SUPPLIERS, kind: "list", aliases: ["vendors"] },
      {
        title: "Supplier Invoices & Payments",
        href: "/dashboard/purchases/payables", permission: "purchasing.ap.invoice.view",
        description: "Purchasing workflow for supplier invoices and payments",
        aliases: ["AP", "AP Workbench", "accounts payable", "purchasing workflow", "supplier invoice", "vendor bills", "invoice and payment workflow", "facture fournisseur", "paiement fournisseur", "circuit des achats"],
      },
      {
        title: "Supplier Transaction History",
        href: "/dashboard/purchases/payables/history",
        permission: "finance.payables.read",
        permissions: [
          "purchasing.ap.invoice.view",
          "finance.payables.read",
          "purchases.suppliers.read",
        ],
        permissionMode: "any",
        description: "Supplier invoices, payments, payable movements, and AP proof",
        aliases: ["AP History", "supplier payment history", "historique fournisseurs"],
        kind: "list",
      },
      { title: "Review Supplier Payments", href: "/dashboard/purchases/payables/payments/approve", permission: "purchasing.ap.payment.approve", contextualFrom: purchasingWorkbench, kind: "list" },
      { title: "Record Supplier Payment", href: "/dashboard/purchases/payables/payments/record", permission: "purchasing.ap.payment.release", contextualFrom: purchasingWorkbench },
      { title: "Review Invoice Exceptions", href: "/dashboard/purchases/payables/exceptions/review", permission: "purchasing.ap.match.review", contextualFrom: purchasingWorkbench, kind: "list" },
      { title: "New Supplier", href: "/dashboard/purchases/suppliers/create", permission: "purchases.suppliers.create", accessIntent: "write", kind: "create", contextualFrom: "/dashboard/purchases/suppliers" },
      { title: "Purchase Analytics", href: "/dashboard/purchase-orders/analytics", permission: "purchases.orders.read", kind: "report" },
      {
        title: "Review Purchasing Access",
        href: purchasingAccessRoute,
        permission: PERMISSIONS.MANAGE_SYSTEM_SETTINGS,
        aliases: ["PO", "purchase orders", "purchasing workflow", "supplier invoices", "bon de commande", "circuit des achats", "factures fournisseurs"],
      },
    ],
  },
  {
    title: "Sales",
    icon: CircleDollarSign,
    dropdown: true,
    permission: PERMISSIONS.READ_SALES_ORDERS,
    description: "Customers and sales reports",
    moduleSlug: "sales",
    section: "operations",
    priority: "primary",
    dropdownMenu: [
      { title: "Customers", href: "/dashboard/customers", permission: PERMISSIONS.READ_CUSTOMERS, kind: "list" },
      {
        title: "New Customer",
        href: "/dashboard/customers/new", permission: "customers.create",
        permissions: ["customers.read", "customers.create"],
        permissionMode: "all",
        accessIntent: "write",
        kind: "create",
        contextualFrom: "/dashboard/customers",
      },
      { title: "Trade delivery orders", href: tradeDeliveryPath, permission: tradeDeliveryPermissions[0], permissions: tradeDeliveryPermissions, permissionMode: "any", moduleSlug: "sales", kind: "list" },
      { title: "Sales Reports", href: "/dashboard/sales", permission: PERMISSIONS.READ_SALES_ORDERS, kind: "report" },
    ],
  },
  {
    title: "Commercial Agents",
    icon: UsersRound,
    dropdown: true,
    permission: PERMISSIONS.COMMERCIAL_AGENTS_READ,
    permissions: [PERMISSIONS.COMMERCIAL_AGENTS_READ, "commercial-agents.finance.read"],
    permissionMode: "any",
    moduleSlug: "commercial_agents",
    section: "operations",
    priority: "primary",
    dropdownMenu: [
      { title: "Agent Operations", href: "/dashboard/commercial-agents", permission: PERMISSIONS.COMMERCIAL_AGENTS_READ, kind: "list" },
      { title: "Agent Finance", href: "/dashboard/commercial-agents/finance", permission: "commercial-agents.finance.read", requiredModules: ["accounting"], kind: "list" },
      {
        title: "Review Commercial Agents Access",
        href: commercialAgentsAccessRoute,
        permission: PERMISSIONS.MANAGE_SYSTEM_SETTINGS,
        aliases: ["Commercial Agents", "Agent Operations", "Agent Finance", "agents commerciaux", "opérations des agents", "finances des agents"],
      },
    ],
  },
  {
    title: "Settings",
    icon: Settings,
    dropdown: true,
    permission: PERMISSIONS.MANAGE_SYSTEM_SETTINGS,
    description: "Company, roles, locations, modules, and security",
    moduleSlug: "settings",
    section: "governance",
    priority: "utility",
    dropdownMenu: [
      { title: "Appearance", href: "/dashboard/settings/appearance", permission: PERMISSIONS.DASHBOARD_READ },
      { title: "Audit explorer", href: "/dashboard/settings/audit", permission: "controls.audit.read" },
      { title: "Change Password", href: "/dashboard/change-password", permission: "profile.password.update" },
      { title: "Company", href: "/dashboard/settings/company", permission: PERMISSIONS.COMPANY_READ },
      {
        title: "Data onboarding",
        href: MASTER_DATA_ONBOARDING_ROUTE,
        permission: MASTER_DATA_ONBOARDING_READ_PERMISSIONS[0],
        permissions: MASTER_DATA_ONBOARDING_READ_PERMISSIONS,
        permissionMode: "any",
        moduleSlug: MASTER_DATA_ONBOARDING_MODULE_SLUG,
        description: "Governed customer, supplier, and item imports",
      },
      { title: "Delivery issues", href: "/dashboard/settings/delivery-issues", permission: "users.read", permissions: ["accounting.exports.create", "users.read"], permissionMode: "any" },
      { title: "Locations", href: "/dashboard/settings/locations", permission: PERMISSIONS.READ_LOCATIONS },
      { title: "Modules", href: "/dashboard/settings/modules", permission: PERMISSIONS.MANAGE_SYSTEM_SETTINGS },
      { title: "Notifications", href: "/dashboard/settings/notifications", permission: "communication.notifications.read" },
      { title: "Roles & Permissions", href: "/dashboard/settings/roles", permission: PERMISSIONS.READ_ROLES },
      { title: "Security", href: "/dashboard/settings/security", permission: PERMISSIONS.PASSWORD_READ },
      { title: "Tax Rates", href: "/dashboard/settings/tax-rates", permission: PERMISSIONS.TAX_RATES_READ },
      { title: "Terminals", href: "/dashboard/settings/terminals", permission: PERMISSIONS.POS_STATION_READ },
      { title: "Users & Invites", href: "/dashboard/settings/users", permission: PERMISSIONS.READ_USERS },
    ],
  },
]

export type CommandCenterNavigation = {
  managerActionCenter: boolean
  ownerWarRoom: boolean
}

export function filterDashboardNavigation(
  hasPermission: (permission: string) => boolean,
  moduleNavigation: ModuleNavigationSnapshot | undefined,
  commandCenterNavigation?: CommandCenterNavigation,
): ISidebarLink[] {
  return filterSidebarLinksByPermission(sidebarLinks, hasPermission, (item) => {
    if (item.href === "/dashboard/daily-digest") return true
    if (item.href === "/dashboard/manager-action-center" && !commandCenterNavigation?.managerActionCenter) return false
    if (item.href === "/dashboard/owner-war-room" && !commandCenterNavigation?.ownerWarRoom) return false
    if (item.href === collectionsBatchReviewRoute && !hasPermission("finance.read") && !hasPermission("finance.receivables.read")) return false
    if (item.href === purchasingAccessRoute && (!moduleNavigation || moduleNavigation.visibleModules.includes("purchasing"))) return false
    if (item.href === commercialAgentsAccessRoute && (!moduleNavigation || moduleNavigation.visibleModules.includes("commercial_agents"))) return false
    return moduleVisibleInNavigation(moduleNavigation, item)
  })
}

export function filterSidebarLinksByPermission(
  links: ISidebarLink[],
  hasPermission: (permission: string) => boolean,
  canShow: (item: ModuleNavigationItem) => boolean = () => true,
): ISidebarLink[] {
  return links.flatMap((link): ISidebarLink[] => {
    const canOpen = hasSidebarPermission(link, hasPermission) && canShow(link)
    const dropdownMenu = link.dropdownMenu?.filter((item) => hasSidebarPermission(item, hasPermission) && canShow(item))
    if (!(canOpen && link.href) && !(link.dropdown && dropdownMenu?.length)) return []
    return [{ ...link, href: canOpen ? link.href : undefined, dropdownMenu }]
  })
}
function hasSidebarPermission(
  item: Pick<ISidebarLink, "permission" | "permissions" | "permissionMode">,
  hasPermission: (permission: string) => boolean,
) {
  const permissions = item.permissions?.length
    ? item.permissions
    : [item.permission]

  return item.permissionMode === "all"
    ? permissions.every(hasPermission)
    : permissions.some(hasPermission)
}

export function searchSidebarLinks(links: ISidebarLink[], searchTerm: string): ISidebarLink[] {
  if (!normalizeNavigationQuery(searchTerm)) return links
  const matches = new Set(searchSidebarDestinations(links, searchTerm).map((destination) => destination.href))
  return links.flatMap((link) => {
    if (link.href && matches.has(link.href)) return [link]
    const dropdownMenu = link.dropdownMenu?.filter((item) => matches.has(item.href))
    return dropdownMenu?.length ? [{ ...link, dropdownMenu }] : []
  })
}

export function isSidebarHrefActive(normalizedPath: string, href?: string) {
  if (!href) {
    return false
  }

  return href === "/dashboard"
    ? normalizedPath === href
    : normalizedPath === href || normalizedPath.startsWith(`${href}/`)
}
export function flattenSidebarDestinations(links: ISidebarLink[]): SidebarDestination[] {
  return links.flatMap((link) => {
    const section = sidebarSectionByKey.get(link.section) ?? sidebarSections[0]

    if (!link.dropdown && link.href) {
      return [
        {
          title: link.title,
          href: link.href,
          permission: link.permission,
          icon: link.icon,
          parentTitle: link.title,
          section,
          description: link.description,
          moduleSlug: link.moduleSlug,
          quickAccess: link.priority === "primary",
          aliases: link.aliases,
          kind: link.kind,
        },
      ]
    }

    return (link.dropdownMenu ?? []).map((item) => ({
      title: item.title,
      href: item.href,
      permission: item.permission,
      icon: link.icon,
      parentTitle: link.title,
      section,
      description: item.description ?? link.description,
      moduleSlug: item.moduleSlug ?? link.moduleSlug,
      quickAccess: item.quickAccess,
      aliases: item.aliases,
      kind: item.kind,
    }))
  })
}

function normalizeNavigationQuery(value: string) {
  return value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/œ/g, "oe").replace(/[^a-z0-9]+/g, " ").trim()
}

function navigationMatch(query: string, value: string | undefined) {
  if (!value) return 0
  const candidate = normalizeNavigationQuery(value)
  if (candidate === query) return 4
  const queryWords = query.split(" ")
  const candidateWords = candidate.split(" ")
  const matches = queryWords.every((word) =>
    candidateWords.some((candidateWord) => word.length < 3 ? candidateWord === word : candidateWord.startsWith(word)),
  )
  if (!matches) return 0
  return candidate.startsWith(query) ? 3 : 2
}

export function searchSidebarDestinations(links: ISidebarLink[], searchTerm: string): SidebarDestination[] {
  const query = normalizeNavigationQuery(searchTerm)
  if (!query) return []
  const groupByTitle = new Map(links.map((link) => [link.title, link]))
  return flattenSidebarDestinations(links)
    .map((destination) => {
      const group = groupByTitle.get(destination.parentTitle)
      const description = group?.dropdown && destination.description === group.description ? undefined : destination.description
      return {
        destination,
        score: Math.max(
          navigationMatch(query, destination.title) * 30,
          ...(destination.aliases ?? []).map((alias) => navigationMatch(query, alias) * 28),
          navigationMatch(query, description) * 12,
          navigationMatch(query, destination.parentTitle) * 10,
          ...(group?.aliases ?? []).map((alias) => navigationMatch(query, alias) * 10),
          navigationMatch(query, destination.moduleSlug) * 8,
          navigationMatch(query, destination.section.title) * 5,
        ),
      }
    })
    .filter(({ score }) => score > 0)
    .sort((first, second) => second.score - first.score)
    .map(({ destination }) => destination)
}

const ownerShortcuts = ["/dashboard", "/dashboard/daily-digest", "/dashboard/owner-war-room"]
const branchShortcuts = ["/dashboard/manager-action-center", "/dashboard/purchase-orders", "/dashboard/inventory/movements"]
const buyerShortcuts = ["/dashboard/purchase-orders", "/dashboard/purchase-orders/new", "/dashboard/purchase-orders/exceptions"]
const receiverShortcuts = ["/dashboard/purchase-orders", "/dashboard/purchase-orders/exceptions"]
const stockShortcuts = ["/dashboard/inventory/items", "/dashboard/inventory/movements", "/dashboard/inventory/transfers"]
const cashierShortcuts = ["/dashboard/pos"]
const employeeShortcuts = ["/dashboard/people/me", "/dashboard/payroll/payslips"]
const accountingShortcuts = ["/dashboard/accounting/close", "/dashboard/accounting/journals", "/dashboard/finance/payables"]
const financeShortcuts = ["/dashboard/finance/receivables", ...accountingShortcuts]
const shortcutsByRole: Readonly<Record<string, readonly string[]>> = {
  owner: ownerShortcuts, admin: ownerShortcuts, administrator: ownerShortcuts, super_admin: ownerShortcuts,
  branch_manager: branchShortcuts, manager: branchShortcuts,
  buyer: buyerShortcuts, purchaser: buyerShortcuts, maker: buyerShortcuts,
  receiver: receiverShortcuts, approver: receiverShortcuts, fulfillment_owner: receiverShortcuts,
  inventory_manager: stockShortcuts, inventory_controller: stockShortcuts,
  cashier: cashierShortcuts, cashier_pos_user: cashierShortcuts, pos_user: cashierShortcuts,
  controller_approver: ["/dashboard/purchases/payables/payments/approve"],
  treasury_owner: ["/dashboard/purchases/payables/payments/record"],
  financial_controller: ["/dashboard/purchases/payables/exceptions/review", ...financeShortcuts],
  checker: ["/dashboard/purchases/payables/payments/approve", "/dashboard/purchases/payables/exceptions/review"],
  accountant: financeShortcuts, accounting_owner: financeShortcuts,
  external_accountant: ["/dashboard/accounting/accountant-portfolio", ...accountingShortcuts],
  auditor: accountingShortcuts,
  employee_self_service: employeeShortcuts, user: employeeShortcuts, hris_user: employeeShortcuts,
  hr_manager: ["/dashboard/people", "/dashboard/people/tasks"],
  payroll_processor: ["/dashboard/payroll/runs", "/dashboard/payroll/register"],
  payroll_administrator: ["/dashboard/payroll/runs", "/dashboard/people"],
  read_only: ["/dashboard", "/dashboard/inventory/items", "/dashboard/purchase-orders"],
}

const defaultShortcuts = [
  ...cashierShortcuts,
  "/dashboard/purchases/payables/payments/approve",
  "/dashboard/purchases/payables/payments/record",
  "/dashboard/purchases/payables/exceptions/review",
  ...buyerShortcuts,
  ...stockShortcuts,
  ...employeeShortcuts,
  "/dashboard/finance/payables",
  "/dashboard",
]

function normalizeNavigationRole(role: string) {
  return role.trim().toLowerCase().replace(/[\s-]+/g, "_")
}

export function getNavigationQuickAccess(links: ISidebarLink[], roles: readonly string[] = []): SidebarDestination[] {
  const destinations = new Map(flattenSidebarDestinations(links).map((destination) => [destination.href, destination]))
  const preferences = roles.flatMap((role) => {
    const code = normalizeNavigationRole(role)
    return Object.hasOwn(shortcutsByRole, code) ? shortcutsByRole[code] : []
  })
  const routes = preferences.length ? preferences : defaultShortcuts
  return [...new Set(routes)].flatMap((href) => {
    const destination = destinations.get(href)
    return destination ? [destination] : []
  }).slice(0, 3)
}

export function getSidebarSections(links: ISidebarLink[]) {
  return sidebarSections
    .map((section) => ({
      ...section,
      links: links.filter((link) => link.section === section.key).sort((first, second) => (first.order ?? 0) - (second.order ?? 0)),
    }))
    .filter((section) => section.links.length > 0)
}

export function getDefaultSidebarLinks(links: ISidebarLink[], normalizedPath: string, roles: readonly string[] = []): ISidebarLink[] {
  const eligiblePaths = new Set(flattenSidebarDestinations(links).map((destination) => destination.href))
  const showFullPurchasingMenu = roles.some((role) => ["admin", "administrator", "super_admin"].includes(normalizeNavigationRole(role)))
  const menuLinks = links.flatMap((link) => {
    if (!link.dropdown || (showFullPurchasingMenu && link.moduleSlug === "purchasing")) return [link]
    const dropdownMenu = link.dropdownMenu?.filter((item) =>
      !item.contextualFrom || !eligiblePaths.has(item.contextualFrom) || isSidebarHrefActive(normalizedPath, item.href),
    )
    return dropdownMenu?.length || link.href ? [{ ...link, dropdownMenu }] : []
  })
  const selected = new Set<ISidebarLink>()

  for (const link of menuLinks) {
    const isActive =
      isSidebarHrefActive(normalizedPath, link.href) ||
      Boolean(link.dropdownMenu?.some((item) => isSidebarHrefActive(normalizedPath, item.href)))

    if (link.priority === "primary" || link.priority === "utility" || isActive) {
      selected.add(link)
    }
  }

  for (const section of sidebarSections) {
    const hasSelectedSectionLink = [...selected].some((link) => link.section === section.key)

    if (!hasSelectedSectionLink) {
      const firstAuthorizedSectionLink = menuLinks.find((link) => link.section === section.key)

      if (firstAuthorizedSectionLink) {
        selected.add(firstAuthorizedSectionLink)
      }
    }
  }

  return menuLinks.filter((link) => selected.has(link))
}

export function findSidebarActiveContext(links: ISidebarLink[], normalizedPath: string) {
  let selected: { link: ISidebarLink; child: ISidebarDropdownItem | undefined; section: SidebarSection } | null = null
  let matchedLength = -1
  for (const link of links) {
    const section = sidebarSectionByKey.get(link.section) ?? sidebarSections[0]
    if (link.href && isSidebarHrefActive(normalizedPath, link.href) && link.href.length > matchedLength) {
      selected = { link, child: undefined, section }
      matchedLength = link.href.length
    }
    for (const child of link.dropdownMenu ?? []) {
      if (isSidebarHrefActive(normalizedPath, child.href) && child.href.length > matchedLength) {
        selected = { link, child, section }
        matchedLength = child.href.length
      }
    }
  }
  return selected
}
