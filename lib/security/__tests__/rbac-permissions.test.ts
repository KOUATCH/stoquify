import { getAllPermissions } from "@/config/permissions"
import { PERMISSION_GROUPS, ROLE_TEMPLATES } from "@/lib/permissions"
import {
  PERMISSION_ALIASES,
  expandPermissions,
  hasAllRbacPermissions,
  hasAnyRbacPermission,
  hasRbacPermission,
  isKnownPermission,
  permissionCandidates,
  permissionRisk,
} from "@/lib/security/rbac-permissions"

describe("rbac permission compatibility", () => {
  it("permits only directly declared compatibility between canonical operations, never shared-alias escalation", () => {
    const table: Record<string, readonly string[]> = PERMISSION_ALIASES
    const canonical = Object.keys(table)
    for (const [granted, aliases] of Object.entries(table)) {
      const direct = canonical.filter(required => required === granted || aliases.includes(required) || table[required]!.includes(granted))
      expect(canonical.filter(required => hasRbacPermission([granted], required))).toEqual(direct)
      for (const legacy of aliases) {
        expect(hasRbacPermission([legacy], granted)).toBe(true)
        expect(hasRbacPermission([granted], legacy)).toBe(true)
      }
    }
  })
  it.each([
    ["payments.reconciliation.read", "accounting.close.read"],
    ["accounting.close.read", "fraud.cases.manage"],
    ["roles.permissions.assign", "roles.permissions.remove"],
    ["payroll.runs.calculate", "payroll.payments.request"],
    ["accounting.close.run", "payroll.payments.release"],
  ])("does not manufacture %s sibling authority for %s through a shared legacy alias", (granted, required) => {
    expect(hasRbacPermission([granted], required)).toBe(false)
    const effective = expandPermissions([granted])
    expect(effective).toEqual([granted])
    expect(expandPermissions(effective)).toEqual(effective)
    expect(hasRbacPermission(effective, required)).toBe(false)
    expect(hasRbacPermission([...effective, required], required)).toBe(true)
  })

  it("preserves directly stored legacy grants without inventing other legacy grants on repeated expansion", () => {
    const effective = expandPermissions(["VIEW_FINANCIAL_AUDIT_TRAIL"])
    expect(hasRbacPermission(effective, "accounting.close.read")).toBe(true)
    expect(hasRbacPermission(effective, "payments.reconciliation.read")).toBe(true)
    expect(effective).not.toContain("MANAGE_FINANCIAL_CONTROLS")
    expect(expandPermissions(effective)).toEqual(effective)
  })

  it("keeps new invoice preparation and approval grants separate from each other and from legacy posting", () => {
    const prepare = "purchasing.ap.invoice.prepare"
    const approve = "purchasing.ap.invoice.approve"
    const post = "purchasing.ap.invoice.post"
    for (const [granted, sibling] of [[prepare, approve], [approve, prepare]]) {
      expect(isKnownPermission(granted)).toBe(true)
      expect(hasRbacPermission([granted], granted)).toBe(true)
      expect(hasRbacPermission([granted], sibling)).toBe(false)
      expect(hasRbacPermission([granted], post)).toBe(false)
      expect(hasRbacPermission(["*"], granted)).toBe(false)
      expect(hasRbacPermission([post], granted)).toBe(true)
      for (const legacy of [...PERMISSION_ALIASES[post], "POST_INVOICE"]) {
        expect(hasRbacPermission([legacy], granted)).toBe(true)
      }
    }
    expect(hasRbacPermission([prepare, approve], post)).toBe(false)
  })

  it("recognizes explicit transfer-read grants without granting transfer operations", () => {
    expect(isKnownPermission("TRANSFERS_READ")).toBe(true)
    expect(isKnownPermission("inventory.transfers.read")).toBe(true)
    expect(hasRbacPermission(["TRANSFERS_READ"], "inventory.transfers.read")).toBe(true)
    expect(hasRbacPermission(["inventory.transfers.read"], "TRANSFERS_READ")).toBe(true)
    expect(hasRbacPermission([], "TRANSFERS_READ")).toBe(false)
    expect(hasRbacPermission(["inventory.items.read"], "TRANSFERS_READ")).toBe(false)
    expect(hasRbacPermission(["*"], "TRANSFERS_READ")).toBe(false)
    expect(hasRbacPermission(["TRANSFERS_READ"], "inventory.stock.transfer")).toBe(false)
    expect(hasRbacPermission(["TRANSFERS_READ"], "inventory.transfer.approve")).toBe(false)
    expect(hasRbacPermission(["TRANSFERS_CREATE"], "TRANSFERS_READ")).toBe(false)
  })

  it("allows old uppercase role permissions to satisfy canonical dot-style checks", () => {
    expect(hasRbacPermission(["READ_ROLES"], "roles.read")).toBe(true)
    expect(hasRbacPermission(["CREATE_USERS"], "users.create")).toBe(true)
    expect(hasRbacPermission(["READ_SUPPLIERS"], "purchases.suppliers.read")).toBe(true)
  })

  it("allows canonical dot-style permissions to satisfy older uppercase checks", () => {
    expect(hasRbacPermission(["roles.update"], "UPDATE_ROLES")).toBe(true)
    expect(hasRbacPermission(["customers.read"], "READ_CUSTOMERS")).toBe(true)
  })

  it("keeps customer order read permission compatible with legacy sales order grants", () => {
    expect(isKnownPermission("customers.orders.read")).toBe(true)
    expect(permissionCandidates("customers.orders.read")).toEqual(
      expect.arrayContaining(["customers.orders.read", "READ_SALES_ORDERS"]),
    )
    expect(hasRbacPermission(["READ_SALES_ORDERS"], "customers.orders.read")).toBe(true)
    expect(hasRbacPermission(["customers.read"], "customers.orders.read")).toBe(false)
  })
  it("does not let wildcard grants bypass high-risk or critical permissions", () => {
    expect(hasRbacPermission(["*"], "dashboard.read")).toBe(true)
    expect(hasRbacPermission(["*"], "roles.permissions.assign")).toBe(false)
    expect(hasRbacPermission(["*"], "branch.daily-close.sign")).toBe(false)
    expect(hasRbacPermission(["*"], "accounting.period.close")).toBe(false)
    expect(hasRbacPermission(["*"], "pos.receipts.revoke")).toBe(false)
    expect(hasAnyRbacPermission(["*"], ["users.delete", "roles.delete"])).toBe(false)
    expect(hasAllRbacPermissions(["*"], ["users.delete", "roles.delete"])).toBe(false)
    expect(hasRbacPermission(["*", "roles.permissions.assign"], "roles.permissions.assign")).toBe(true)
    expect(hasRbacPermission(["*", "branch.daily-close.sign"], "branch.daily-close.sign")).toBe(true)
    expect(hasRbacPermission(["*", "pos.receipts.revoke"], "pos.receipts.revoke")).toBe(true)
  })

  it("stores canonical grants explicitly for the full tenant Super Admin template", () => {
    const { permissions } = ROLE_TEMPLATES.SUPER_ADMIN

    expect(permissions).toEqual(expect.arrayContaining([...getAllPermissions()]))
    expect(hasAllRbacPermissions(permissions.filter(permission => permission !== "*"), [
      "purchases.orders.create",
      "purchases.orders.approve",
      "purchases.orders.receive",
      "COMMERCIAL_AGENTS_CREATE",
      "commercial-agents.finance.post",
      "commercial-agents.finance.reconcile",
      "agent.release.security.approve",
    ])).toBe(true)
  })

  it("registers branch daily-close sign-off as canonical critical authority", () => {
    expect(isKnownPermission("branch.daily-close.sign")).toBe(true)
    expect(permissionRisk("branch.daily-close.sign")).toBe("crit")
    expect(hasRbacPermission(["branch.daily-close.sign"], "branch.daily-close.sign")).toBe(true)
  })

  it("fails closed for unknown permission keys", () => {
    expect(isKnownPermission("purchases.orders.receive")).toBe(true)
    expect(isKnownPermission("pos.receipts.revoke")).toBe(true)
    expect(isKnownPermission("unknown.module.action")).toBe(false)
    expect(hasRbacPermission(["unknown.module.action"], "unknown.module.action")).toBe(false)
    expect(hasRbacPermission(["*"], "unknown.module.action")).toBe(false)
  })

  it("expands stored permissions into effective permission candidates", () => {
    expect(expandPermissions(["ASSIGN_ROLES"])).toEqual(
      expect.arrayContaining(["ASSIGN_ROLES", "roles.permissions.assign"]),
    )
    expect(permissionCandidates("roles.read")).toEqual(
      expect.arrayContaining(["roles.read", "READ_ROLES"]),
    )
  })

  it("keeps accounting permissions compatible with legacy finance grants", () => {
    expect(hasRbacPermission(["POST_JOURNAL_ENTRIES"], "accounting.journal.post")).toBe(true)
    expect(hasRbacPermission(["accounting.reports.read"], "VIEW_FINANCIAL_REPORTS")).toBe(true)
  })

  it("registers missing-proof requests as explicit high-risk accounting authority", () => {
    expect(isKnownPermission("accounting.close.evidence.request")).toBe(true)
    expect(permissionRisk("accounting.close.evidence.request")).toBe("high")
    expect(
      hasRbacPermission(
        ["MANAGE_FINANCIAL_CONTROLS"],
        "accounting.close.evidence.request",
      ),
    ).toBe(true)
    expect(
      hasRbacPermission(["*"], "accounting.close.evidence.request"),
    ).toBe(false)
  })

  it("does not let reconciliation run permission imply certified evidence powers", () => {
    expect(hasRbacPermission(["payments.reconciliation.run"], "payments.reconciliation.import")).toBe(false)
    expect(hasRbacPermission(["payments.reconciliation.run"], "payments.reconciliation.sign")).toBe(false)
    expect(hasRbacPermission(["payments.reconciliation.run"], "payments.reconciliation.suspense.post")).toBe(false)
  })

  it("allows reconciliation read without granting elevated reconciliation operations", () => {
    const elevatedPermissions = [
      "payments.reconciliation.import",
      "payments.reconciliation.run",
      "payments.reconciliation.match",
      "payments.reconciliation.override",
      "payments.reconciliation.exception.assign",
      "payments.reconciliation.exception.resolve",
      "payments.reconciliation.suspense.propose",
      "payments.reconciliation.suspense.post",
      "payments.reconciliation.sign",
      "payments.reconciliation.certificate.export",
    ]

    expect(hasRbacPermission(["payments.reconciliation.read"], "payments.reconciliation.read")).toBe(true)
    for (const permission of elevatedPermissions) {
      expect(hasRbacPermission(["payments.reconciliation.read"], permission)).toBe(false)
    }
  })
  it("keeps AP controls compatible with legacy purchasing and supplier payment grants", () => {
    expect(hasRbacPermission(["SUPPLIER_PAYABLES_READ"], "purchasing.ap.invoice.view")).toBe(true)
    expect(hasRbacPermission(["SUPPLIER_PAYMENTS_MANAGE"], "purchasing.ap.payment.release")).toBe(true)
    expect(hasRbacPermission(["MANAGE_FINANCIAL_CONTROLS"], "purchasing.supplier.bank.approve")).toBe(true)
  })

  it("recognizes enterprise sensitive workflow permissions through existing grants", () => {
    expect(hasRbacPermission(["ASSIGN_ROLES"], "admin.role.assign")).toBe(true)
    expect(hasRbacPermission(["CREATE_USERS"], "admin.user.invite")).toBe(true)
    expect(hasRbacPermission(["MANAGE_CASH_TRANSACTIONS"], "pos.cash.adjust")).toBe(true)
    expect(hasRbacPermission(["PROCESS_REFUNDS"], "pos.sale.refund")).toBe(true)
    expect(hasRbacPermission(["PROCESS_REFUNDS"], "pos.sale.void")).toBe(true)
    expect(hasRbacPermission(["APPROVE_STOCK_ADJUSTMENTS"], "inventory.adjust.approve")).toBe(true)
    expect(hasRbacPermission(["APPROVE_STOCK_TRANSFERS"], "inventory.transfer.approve")).toBe(true)
    expect(hasRbacPermission(["APPROVE_PURCHASE_ORDERS"], "purchasing.purchaseOrder.approve")).toBe(true)
    expect(hasRbacPermission(["SUPPLIER_PAYMENTS_MANAGE"], "purchasing.payment.record")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_APPROVE"], "payroll.run.approve")).toBe(true)
    expect(hasRbacPermission(["FINANCIAL_REPORTS_EXPORT"], "reports.financial.export")).toBe(true)
    expect(hasRbacPermission(["VIEW_AUDIT_LOGS"], "reports.audit.view")).toBe(true)
  })

  it("requires the canonical purchase order receiving permission without aliases", () => {
    expect(hasRbacPermission(["purchases.orders.receive"], "purchases.orders.receive")).toBe(true)
    expect(hasRbacPermission(["RECEIVE_GOODS"], "purchases.orders.receive")).toBe(false)
    expect(hasRbacPermission(["po:receive"], "purchases.orders.receive")).toBe(false)
    expect(hasRbacPermission(["purchases.orders.receive"], "po:receive")).toBe(false)
    expect(hasRbacPermission(["READ_PURCHASE_ORDERS"], "purchases.orders.receive")).toBe(false)
    expect(hasRbacPermission(["UPDATE_PURCHASE_ORDERS"], "purchases.orders.receive")).toBe(false)
    expect(hasRbacPermission(["APPROVE_PURCHASE_ORDERS"], "purchases.orders.receive")).toBe(false)
  })

  it("keeps payroll controls compatible with legacy payroll and finance grants", () => {
    expect(hasRbacPermission(["PAYROLL_READ"], "payroll.command.read")).toBe(false)
    expect(hasRbacPermission(["PAYROLL_REPORTS_READ"], "payroll.command.read")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_READ"], "payroll.payslips.self.read")).toBe(true)
    expect(hasRbacPermission(["EMPLOYEE_SALARY_READ"], "payroll.payslips.self.read")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_APPROVE"], "payroll.runs.approve")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_PROCESS"], "payroll.runs.calculate")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_PROCESS"], "payroll.payments.request")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_APPROVE"], "payroll.payments.approve")).toBe(true)
    expect(hasRbacPermission(["MANAGE_FINANCIAL_CONTROLS"], "payroll.payments.release")).toBe(true)
    expect(hasRbacPermission(["MANAGE_FINANCIAL_CONTROLS"], "payroll.payments.reconcile")).toBe(true)
    expect(hasRbacPermission(["PAYROLL_APPROVE"], "payroll.declarations.manage")).toBe(true)
    expect(hasRbacPermission(["EMPLOYEE_SALARY_READ"], "payroll.payslips.read")).toBe(true)
  })

  it("keeps HRIS people permissions independent from payroll permissions", () => {
    expect(isKnownPermission("hris.self_service.read")).toBe(true)
    expect(isKnownPermission("hris.self_service.request")).toBe(true)
    expect(hasRbacPermission(["hris.self_service.read"], "hris.self_service.read")).toBe(true)
    expect(hasRbacPermission(["hris.self_service.read"], "hris.people.read")).toBe(false)
    expect(isKnownPermission("hris.people.read")).toBe(true)
    expect(isKnownPermission("hris.people.manage")).toBe(true)
    expect(hasRbacPermission(["hris.people.read"], "hris.people.read")).toBe(true)
    expect(hasRbacPermission(["hris.people.read"], "hris.people.manage")).toBe(false)
    expect(hasRbacPermission(["payroll.employees.read", "payroll.command.read"], "hris.people.read")).toBe(false)
    expect(hasRbacPermission(["hris.people.read"], "payroll.employees.read")).toBe(false)
    expect(hasRbacPermission(["*"], "hris.people.read")).toBe(false)
    expect(hasRbacPermission(["*", "hris.people.read"], "hris.people.read")).toBe(true)
  })

  it("keeps legacy role templates aligned with the own-record permission catalog", () => {
    for (const role of ["ADMIN", "MANAGER", "SUPERVISOR", "EMPLOYEE", "CASHIER", "VIEWER"] as const) {
      expect(ROLE_TEMPLATES[role].permissions).toEqual(expect.arrayContaining([
        "hris.self_service.read",
        "hris.self_service.request",
      ]))
    }
    expect(PERMISSION_GROUPS.HRIS_PEOPLE_CORE.permissions).toEqual(expect.arrayContaining([
      "hris.self_service.read",
      "hris.self_service.request",
    ]))
  })

  it("classifies role mutation permissions as critical", () => {
    expect(permissionRisk("roles.permissions.assign")).toBe("crit")
  })

  it("classifies critical accounting and export permissions explicitly", () => {
    expect(permissionRisk("accounting.journal.post")).toBe("crit")
    expect(permissionRisk("POST_JOURNAL_ENTRIES")).toBe("crit")
    expect(permissionRisk("accounting.period.close")).toBe("crit")
    expect(permissionRisk("accounting.exports.create")).toBe("crit")
    expect(permissionRisk("FINANCIAL_REPORTS_EXPORT")).toBe("crit")
    expect(permissionRisk("purchasing.ap.payment.release")).toBe("crit")
    expect(permissionRisk("purchasing.supplier.bank.approve")).toBe("crit")
    expect(permissionRisk("payroll.runs.approve")).toBe("crit")
    expect(permissionRisk("admin.role.assign")).toBe("crit")
    expect(permissionRisk("inventory.adjust.approve")).toBe("crit")
    expect(permissionRisk("reports.financial.export")).toBe("crit")
    expect(permissionRisk("reports.audit.view")).toBe("high")
    expect(permissionRisk("payroll.payments.release")).toBe("crit")
    expect(permissionRisk("payroll.payments.request")).toBe("crit")
    expect(permissionRisk("payroll.payments.approve")).toBe("crit")
    expect(permissionRisk("payroll.payments.reconcile")).toBe("crit")
    expect(permissionRisk("payroll.declarations.manage")).toBe("crit")
    expect(permissionRisk("hris.self_service.read")).toBe("low")
    expect(permissionRisk("hris.self_service.request")).toBe("high")
    expect(permissionRisk("hris.people.read")).toBe("high")
    expect(permissionRisk("hris.people.manage")).toBe("crit")
    expect(permissionRisk("pos.receipts.revoke")).toBe("high")
  })
  it("requires explicit organization management authority for cross-org resolver permission", () => {
    expect(permissionRisk("system.organization.update")).toBe("high")
    expect(hasRbacPermission(["COMPANY_READ"], "system.organization.read")).toBe(true)
    expect(hasRbacPermission(["*"], "system.organization.update")).toBe(false)
    expect(hasRbacPermission(["MANAGE_ORGANIZATION"], "system.organization.update")).toBe(true)
    expect(hasRbacPermission(["system.organization.update"], "system.organization.update")).toBe(true)
  })
})
