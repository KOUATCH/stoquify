import type { TenantModuleEntitlement } from "../module-control-contracts"

jest.mock("@/prisma/db", () => ({
  db: {
    organization: { findFirst: jest.fn(), update: jest.fn() },
    tenantModuleConfiguration: { findUnique: jest.fn() },
    tenantModuleGrant: { findMany: jest.fn().mockResolvedValue([]) },
    tenantModuleConfigurationCommand: { count: jest.fn().mockResolvedValue(0) },
    auditLog: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock("@/lib/logger", () => ({
  logger: {
    error: jest.fn(),
  },
}))

import { db } from "@/prisma/db"

import { normalizeModuleSlug } from "../module-catalog.service"
import {
  deriveLegacyEntitlements,
  activateTenantModule,
  evaluateModuleEntitlement,
  observeModuleAccess,
} from "../module-entitlement.service"

const mockDb = db as unknown as {
  organization: { findFirst: jest.Mock; update: jest.Mock }
  auditLog: { create: jest.Mock }
  $transaction: jest.Mock
}

describe("module entitlement service", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDb.$transaction.mockImplementation((handler: (tx: typeof mockDb) => unknown) => handler(mockDb))
  })

  it("normalizes registration module labels into canonical module slugs", () => {
    expect(normalizeModuleSlug("Payment reconciliation")).toBe("payment_reconciliation")
    expect(normalizeModuleSlug("POS")).toBe("pos")
    expect(normalizeModuleSlug("Stock")).toBe("inventory")
    expect(normalizeModuleSlug("Purchasing/AP")).toBe("purchasing")
    expect(normalizeModuleSlug("purchasing_ap")).toBe("purchasing")
    expect(normalizeModuleSlug("unknown module")).toBeNull()
  })

  it("derives legacy full-suite observe entitlements when no requested modules exist", () => {
    const result = deriveLegacyEntitlements({ requestedModules: [] })

    expect(result.entitlements.length).toBeGreaterThan(10)
    expect(result.entitlements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ moduleSlug: "inventory", status: "legacy_default" }),
        expect.objectContaining({ moduleSlug: "settings", status: "system_default" }),
      ]),
    )
  })

  it("keeps the core dashboard entitled under enforcement without requested modules", () => {
    const decision = evaluateModuleEntitlement({
      organizationId: "org-1",
      moduleSlug: "dashboard",
      requestedModules: [],
      surfaceType: "action",
      surface: "agent:command-agent:daily-digest",
      accessIntent: "read",
      actorPermissions: ["dashboard.read"],
      mode: "enforce",
    })

    expect(decision.allowed).toBe(true)
    expect(decision.result).toBe("allow")
    expect(decision.entitlement).toEqual(
      expect.objectContaining({
        moduleSlug: "dashboard",
        status: "system_default",
      }),
    )
  })

  it("keeps observe mode allowed while marking non-entitled modules as would-block even for wildcard RBAC", () => {
    const decision = evaluateModuleEntitlement({
      organizationId: "org-1",
      userId: "user-1",
      moduleSlug: "payroll",
      requestedModules: ["POS", "Inventory"],
      surfaceType: "page",
      surface: "/dashboard/payroll",
      actorPermissions: ["*"],
    })

    expect(decision.allowed).toBe(true)
    expect(decision.result).toBe("would_block")
    expect(decision.wouldBlock).toBe(true)
    expect(decision.rbacWildcardPresent).toBe(true)
    expect(decision.rbacWildcardBypassedEntitlement).toBe(false)
  })

  it("flags required dependency gaps without hard denial in observe mode", () => {
    const decision = evaluateModuleEntitlement({
      organizationId: "org-1",
      moduleSlug: "payment_reconciliation",
      requestedModules: ["Payment reconciliation", "Accounting"],
      surfaceType: "page",
      surface: "/dashboard/finance/reconciliation",
    })

    expect(decision.allowed).toBe(true)
    expect(decision.wouldBlock).toBe(true)
    expect(decision.missingDependencies).toEqual(
      expect.arrayContaining([expect.objectContaining({ dependsOnSlug: "finance" })]),
    )
  })

  it("denies write access for read-only entitlements only when enforcement is requested", () => {
    const readOnly: TenantModuleEntitlement = {
      moduleSlug: "inventory",
      status: "read_only",
      source: "manual_override",
      startsAt: null,
      endsAt: null,
      readOnly: true,
      trial: false,
    }

    const observeDecision = evaluateModuleEntitlement({
      organizationId: "org-1",
      moduleSlug: "inventory",
      explicitEntitlements: [readOnly],
      surfaceType: "action",
      surface: "inventory.stock.adjust",
      accessIntent: "write",
    })
    const enforceDecision = evaluateModuleEntitlement({
      organizationId: "org-1",
      moduleSlug: "inventory",
      explicitEntitlements: [readOnly],
      surfaceType: "action",
      surface: "inventory.stock.adjust",
      accessIntent: "write",
      mode: "enforce",
    })

    expect(observeDecision.allowed).toBe(true)
    expect(observeDecision.result).toBe("would_block")
    expect(enforceDecision.allowed).toBe(false)
    expect(enforceDecision.result).toBe("deny")
  })

  it("writes observe-mode would-block audit logs without denying the request", async () => {
    mockDb.organization.findFirst.mockResolvedValue({
      id: "org-1",
      requestedModules: ["Inventory"],
    })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const decision = await observeModuleAccess({
      organizationId: "org-1",
      userId: "user-1",
      moduleSlug: "payroll",
      surfaceType: "page",
      surface: "/dashboard/payroll",
      actorPermissions: ["*"],
    })

    expect(decision.allowed).toBe(true)
    expect(decision.wouldBlock).toBe(true)
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entityType: "ModuleEntitlementDecision",
          action: "MODULE_ENTITLEMENT_OBSERVED",
          organizationId: "org-1",
          userId: "user-1",
        }),
      }),
    )
  })

  it("activates payment reconciliation with only its missing required dependencies", async () => {
    mockDb.organization.findFirst.mockResolvedValue({
      id: "org-1",
      requestedModules: ["Accounting", "Payment reconciliation"],
    })
    mockDb.organization.update.mockResolvedValue({ id: "org-1" })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const result = await activateTenantModule({
      organizationId: "org-1",
      actorId: "user-1",
      moduleSlug: "payment_reconciliation",
    })

    expect(result.addedModules).toEqual(["finance"])
    expect(result.alreadyActive).toBe(false)
    expect(mockDb.organization.update).toHaveBeenCalledWith({
      where: { id: "org-1" },
      data: {
        requestedModules: {
          set: ["Accounting", "Payment reconciliation", "finance"],
        },
      },
    })
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entityType: "OrganizationModuleEntitlement",
          action: "MODULE_ENTITLEMENT_ACTIVATED",
          organizationId: "org-1",
          userId: "user-1",
          changes: expect.objectContaining({
            moduleSlug: "payment_reconciliation",
            addedModules: ["finance"],
            requiredDependencies: ["finance", "accounting"],
          }),
        }),
      }),
    )
    expect(mockDb.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { isolationLevel: "Serializable" },
    )
  })

  it("does not duplicate already active modules but still records the admin decision", async () => {
    mockDb.organization.findFirst.mockResolvedValue({
      id: "org-1",
      requestedModules: ["finance", "Accounting", "Payment reconciliation"],
    })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const result = await activateTenantModule({
      organizationId: "org-1",
      actorId: "user-1",
      moduleSlug: "payment_reconciliation",
    })

    expect(result.alreadyActive).toBe(true)
    expect(result.addedModules).toEqual([])
    expect(mockDb.organization.update).not.toHaveBeenCalled()
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "MODULE_ENTITLEMENT_ALREADY_ACTIVE",
        }),
      }),
    )
  })
})

