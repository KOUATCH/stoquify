import { configureOperationalPostingAction, getAccountingControlCenterAction, getAccountingSetupDataAction, installAccountingSetupPostingRuleDefaultsAction } from "../settings.actions"
import { requirePermission, RbacError } from "@/lib/security/rbac"
import { requireFreshAuth } from "@/lib/security/auth-session"
import { getAccountingControlCenterData } from "@/services/accounting/control-center.service"
import {
  installAccountingSetupPostingRuleDefaults,
  listAccountingSetupPostingRuleDefaults,
} from "@/services/accounting/default-posting-rules.service"
import { installOperationalPostingRule, listOperationalPostingSetup } from "@/services/accounting/operational-posting-setup.service"

jest.mock("@/lib/security/rbac", () => {
  class MockRbacError extends Error {
    constructor(
      message: string,
      public readonly code: "UNAUTHENTICATED" | "NO_ACTIVE_ORG" | "FORBIDDEN",
      public readonly status: 401 | 403,
    ) {
      super(message)
      this.name = "RbacError"
    }
  }

  return {
    RbacError: MockRbacError,
    isRbacError: (error: unknown) => error instanceof MockRbacError,
    requirePermission: jest.fn(),
  }
})

jest.mock("@/lib/security/auth-session", () => ({
  FreshAuthRequiredError: class extends Error {},
  requireFreshAuth: jest.fn(),
}))

jest.mock("@/lib/logger", () => ({
  logger: {
    error: jest.fn(),
    warn: jest.fn(),
  },
}))

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}))

jest.mock("@/services/accounting/control-center.service", () => ({
  getAccountingControlCenterData: jest.fn(),
}))

jest.mock("@/services/accounting/accounting-settings.service", () => ({
  ensureAccountingSettings: jest.fn(),
  markAccountingSetupReady: jest.fn(),
  updateAccountingSettings: jest.fn(),
}))

jest.mock("@/services/accounting/default-posting-rules.service", () => ({
  installAccountingSetupPostingRuleDefaults: jest.fn(),
  listAccountingSetupPostingRuleDefaults: jest.fn(),
}))

jest.mock("@/services/accounting/operational-posting-setup.service", () => ({
  installOperationalPostingRule: jest.fn(),
  listOperationalPostingSetup: jest.fn(),
}))

jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn() }))

jest.mock("@/services/accounting/periods.service", () => ({
  closeAccountingPeriod: jest.fn(),
  createFiscalYearWithPeriods: jest.fn(),
  listAccountingPeriods: jest.fn(),
  listFiscalYears: jest.fn(),
}))

jest.mock("@/services/accounting/journals.service", () => ({
  ensureDefaultJournals: jest.fn(),
  listJournals: jest.fn(),
}))

const mockRequirePermission = requirePermission as jest.Mock
const mockGetAccountingControlCenterData = getAccountingControlCenterData as jest.Mock

describe("accounting settings actions", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(listOperationalPostingSetup).mockResolvedValue([])
  })

  it("returns a client-safe forbidden response when control-center access is denied", async () => {
    mockRequirePermission.mockRejectedValue(new RbacError("Forbidden", "FORBIDDEN", 403))

    const result = await getAccountingControlCenterAction({})

    expect(result).toEqual(expect.objectContaining({
      success: false,
      data: null,
      error: "Forbidden",
      status: 403,
      code: "FORBIDDEN",
      retryable: false,
    }))
    expect(result).toHaveProperty("correlationId")
    expect(mockGetAccountingControlCenterData).not.toHaveBeenCalled()
  })

  it("returns the control-center data when the actor has setup access", async () => {
    mockRequirePermission.mockResolvedValue({
      orgId: "org-1",
      userId: "user-1",
      permissions: ["accounting.setup.manage"],
    })
    mockGetAccountingControlCenterData.mockResolvedValue({
      organizationId: "org-1",
      status: "ready_to_lock",
    })

    const result = await getAccountingControlCenterAction({})

    expect(result).toEqual({
      success: true,
      data: { organizationId: "org-1", status: "ready_to_lock" },
      error: null,
      status: 200,
    })
    expect(mockGetAccountingControlCenterData).toHaveBeenCalledWith("org-1", {
      actorPermissions: ["accounting.setup.manage"],
    })
  })

  describe("reviewed posting rule defaults", () => {
    const candidate = { code: "PO_GOODS_RECEIPT_DEFAULT", nameEn: "Goods receipt", nameFr: "Réception", descriptionEn: "Records goods received", descriptionFr: "Comptabilise la réception" }

    beforeEach(() => {
      mockRequirePermission.mockResolvedValue({ orgId: "org-1", userId: "user-1" })
      jest.mocked(requireFreshAuth).mockResolvedValue({
        claims: { userId: "user-1", tenantId: "org-1", lastAuthAt: Date.now() },
      } as Awaited<ReturnType<typeof requireFreshAuth>>)
    })

    it("lists defaults for the authenticated organization without installing them", async () => {
      jest.mocked(listAccountingSetupPostingRuleDefaults).mockResolvedValue([candidate])

      await expect(getAccountingSetupDataAction()).resolves.toMatchObject({
        success: true,
        data: { postingRuleDefaults: [candidate] },
      })
      expect(listAccountingSetupPostingRuleDefaults).toHaveBeenCalledWith("org-1")
      expect(listOperationalPostingSetup).toHaveBeenCalledWith("org-1")
      expect(installAccountingSetupPostingRuleDefaults).not.toHaveBeenCalled()
      expect(requireFreshAuth).not.toHaveBeenCalled()
    })

    it("uses fresh authentication and server-owned organization and actor for installation", async () => {
      jest.mocked(installAccountingSetupPostingRuleDefaults).mockResolvedValue([candidate.code])

      await expect(installAccountingSetupPostingRuleDefaultsAction({ reviewedCodes: [candidate.code] })).resolves.toMatchObject({
        success: true,
        data: [candidate.code],
      })
      expect(requireFreshAuth).toHaveBeenCalledWith(300)
      expect(requirePermission).toHaveBeenCalledWith("accounting.setup.manage", { resource: "AccountingSetup" })
      expect(installAccountingSetupPostingRuleDefaults).toHaveBeenCalledWith("org-1", "user-1", [candidate.code])
    })

    it("denies installation if the fresh session does not match the accounting role's tenant", async () => {
      mockRequirePermission.mockResolvedValue({ orgId: "org-2", userId: "user-1" })

      await expect(installAccountingSetupPostingRuleDefaultsAction({ reviewedCodes: [candidate.code] })).resolves.toMatchObject({
        success: false,
        code: "FRESH_AUTH_REQUIRED",
      })
      expect(installAccountingSetupPostingRuleDefaults).not.toHaveBeenCalled()
    })

    it("uses the verified current actor and tenant for operational posting configuration", async () => {
      const input = { kind: "drawer-close", firstAccountId: "expense", secondAccountId: "income" } as const
      jest.mocked(installOperationalPostingRule).mockResolvedValue({ code: "CASH-DRAWER-VARIANCE" })

      await expect(configureOperationalPostingAction(input)).resolves.toMatchObject({ success: true })
      expect(requireFreshAuth).toHaveBeenCalledWith(300)
      expect(requirePermission).toHaveBeenCalledWith("accounting.setup.manage", { resource: "AccountingSetup" })
      expect(installOperationalPostingRule).toHaveBeenCalledWith("org-1", "user-1", input)
    })
  })
})
