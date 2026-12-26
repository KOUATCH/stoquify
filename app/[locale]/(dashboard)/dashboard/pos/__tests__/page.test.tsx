import { render, screen } from "@testing-library/react"

import { requirePermission } from "@/lib/security/rbac"
import { posOfflineRecoveryHref, type POSRecoveryRegister } from "@/lib/pos/offline-recovery-navigation"

import POSPage from "../page"

jest.mock("@/lib/security/rbac", () => ({
  RbacError: class MockRbacError extends Error {},
  requireAllPermissions: jest.fn(),
  requireAnyPermission: jest.fn(),
  requirePermission: jest.fn(),
}))

jest.mock("@/i18n/routing", () => ({
  localizePath: (href: string, locale: string) => `/${locale}${href}`,
  pickLocale: (locale: string) => (locale === "fr" ? "fr" : "en"),
}))

jest.mock("@/components/dashboard/DashboardRouteState", () => ({
  DashboardRouteState: () => <main />,
}))

const mockProfessionalPOSSystem = jest.fn((_props: { recoveryRegister?: POSRecoveryRegister }) => <section>POS shell rendered</section>)

jest.mock("@/components/pos/ProfessionalPOSSystem", () => ({
  __esModule: true,
  default: (props: { recoveryRegister?: POSRecoveryRegister }) => mockProfessionalPOSSystem(props),
}))

const mockRequirePermission = requirePermission as jest.Mock

describe("POSPage", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRequirePermission.mockResolvedValue({ orgId: "org-1" })
  })

  it("requires POS operation permission before rendering the POS shell", async () => {
    render(await POSPage({ params: Promise.resolve({ locale: "en" }) }))

    expect(mockRequirePermission).toHaveBeenCalledWith("OPERATE_POS", {
      resource: "POSPage",
      resourceId: undefined,
      auditAllowed: true,
    })
    expect(mockProfessionalPOSSystem).toHaveBeenCalledTimes(1)
    expect(screen.getByText("POS shell rendered")).toBeInTheDocument()
  })

  it("stops before rendering the POS shell when the permission guard denies access", async () => {
    mockRequirePermission.mockRejectedValue(new Error("Forbidden"))

    await expect(POSPage({ params: Promise.resolve({ locale: "en" }) })).rejects.toThrow("Forbidden")

    expect(mockRequirePermission).toHaveBeenCalledWith("OPERATE_POS", expect.objectContaining({
      resource: "POSPage",
    }))
    expect(mockProfessionalPOSSystem).not.toHaveBeenCalled()
  })

  it("round-trips only the exact location and terminal from Activity to the authorized POS shell", async () => {
    const href = posOfflineRecoveryHref("/fr/dashboard/pos", { locationId: "branch A", terminalId: "till&2" })
    const url = new URL(href, "https://test.invalid")
    expect(url.pathname).toBe("/fr/dashboard/pos")
    expect(Object.fromEntries(url.searchParams)).toEqual({ recovery: "offline", locationId: "branch A", terminalId: "till&2" })

    render(await POSPage({
      params: Promise.resolve({ locale: "fr" }),
      searchParams: Promise.resolve({ ...Object.fromEntries(url.searchParams), sessionId: "historical-shift" }),
    }))

    expect(mockProfessionalPOSSystem).toHaveBeenCalledWith({ recoveryRegister: { locationId: "branch A", terminalId: "till&2" } })
  })

  it("falls back to standard POS for a broad Activity scope or repeated register values", async () => {
    expect(posOfflineRecoveryHref("/en/dashboard/pos", { locationId: "branch", terminalId: null })).toBe("/en/dashboard/pos")
    render(await POSPage({
      params: Promise.resolve({ locale: "en" }),
      searchParams: Promise.resolve({ recovery: "offline", locationId: "branch", terminalId: ["one", "two"] }),
    }))
    expect(mockProfessionalPOSSystem).toHaveBeenCalledWith({ recoveryRegister: undefined })
  })
})
