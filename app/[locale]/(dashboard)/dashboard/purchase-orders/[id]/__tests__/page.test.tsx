import { render, screen } from "@testing-library/react"

import { RbacError, requirePermission } from "@/lib/security/rbac"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import { readPurchaseOrderAPJourney } from "@/services/purchasing/purchase-order-ap-journey.service"
import { notFound } from "next/navigation"

import PurchaseOrderDetailPage from "../page"

jest.mock("next/navigation", () => ({
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND")
  }),
}))

jest.mock("@/lib/security/rbac", () => {
  class MockRbacError extends Error {
    constructor(
      message: string,
      public readonly code: "UNAUTHENTICATED" | "NO_ACTIVE_ORG" | "EMAIL_NOT_VERIFIED" | "ACCOUNT_LOCKED" | "FORBIDDEN",
      public readonly status: 401 | 403,
    ) {
      super(message)
      this.name = "RbacError"
    }
  }

  return {
    RbacError: MockRbacError,
    requirePermission: jest.fn(),
  }
})

jest.mock("@/i18n/routing", () => ({
  localizePath: (href: string, locale: string) => `/${locale}${href}`,
  pickLocale: (locale: string) => (locale === "fr" ? "fr" : "en"),
}))

jest.mock("@/services/modules/module-entitlement.service", () => ({
  observeModuleAccess: jest.fn(),
}))

jest.mock("@/services/modules/module-navigation.service", () => ({ getModuleNavigationSnapshot: jest.fn() }))
jest.mock("@/services/purchasing/purchase-order-ap-journey.service", () => ({ readPurchaseOrderAPJourney: jest.fn() }))

jest.mock("@/components/purchase-orders/ModernPurchaseOrderDetailPage", () => ({
  __esModule: true,
  default: ({
    id,
    organizationId,
    requestedAction,
    initialReceiptId,
    canPrepareInvoice,
    journey,
  }: {
    id: string
    organizationId?: string
    requestedAction?: "receive"
    initialReceiptId?: string
    canPrepareInvoice?: boolean
    journey?: { ap: string | object }
  }) => (
    <section>
      <h1>Purchase order detail rendered</h1>
      <p>{id}</p>
      <p>{organizationId}</p>
      <p>{requestedAction ?? "no-requested-action"}</p>
      <p>{initialReceiptId ?? "no-focused-receipt"}</p>
      <p>{canPrepareInvoice ? "may-prepare" : "cannot-prepare"}</p>
      <p>{typeof journey?.ap === "object" ? "ap-projection" : journey?.ap}</p>
    </section>
  ),
}))

jest.mock("@/components/dashboard/DashboardRouteState", () => ({
  DashboardRouteState: ({
    kind,
    title,
    message,
    primaryHref,
  }: {
    kind: string
    title: string
    message: string
    primaryHref: string
  }) => (
    <main data-kind={kind}>
      <h1>{title}</h1>
      <p>{message}</p>
      <a href={primaryHref}>Back to purchase orders</a>
    </main>
  ),
}))

const mockRequirePermission = requirePermission as jest.Mock
const mockObserveModuleAccess = observeModuleAccess as jest.Mock
const mockNotFound = notFound as unknown as jest.Mock

function params(locale = "en", id = "po-1") {
  return Promise.resolve({ locale, id })
}

describe("PurchaseOrderDetailPage", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockRequirePermission.mockResolvedValue({
      orgId: "org-1",
      userId: "user-1",
      permissions: ["purchases.orders.read"],
    })
    mockObserveModuleAccess.mockResolvedValue({
      allowed: true,
      wouldBlock: false,
      result: "allowed",
      mode: "enforce",
      moduleSlug: "purchasing",
    })
  })

  it("enforces detail read and module access and passes tenant scope to the detail component", async () => {
    render(await PurchaseOrderDetailPage({ params: params("en", "po-1") }))

    expect(mockRequirePermission).toHaveBeenCalledWith("purchases.orders.read", {
      resource: "PurchaseOrder",
      resourceId: "po-1",
      auditAllowed: true,
    })
    expect(mockObserveModuleAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        userId: "user-1",
        actorPermissions: ["purchases.orders.read"],
        moduleSlug: "purchasing",
        surfaceType: "page",
        surface: "/dashboard/purchase-orders/[id]",
        accessIntent: "read",
        mode: "enforce",
      }),
    )
    expect(screen.getByRole("heading", { name: "Purchase order detail rendered" })).toBeInTheDocument()
    expect(screen.getByText("po-1")).toBeInTheDocument()
    expect(screen.getByText("org-1")).toBeInTheDocument()
  })

  it("ignores searchParams organizationId and keeps tenant scope server-resolved", async () => {
    render(await PurchaseOrderDetailPage({
      params: params("en", "po-1"),
      searchParams: Promise.resolve({ organizationId: "attacker-org" }),
    }))

    expect(screen.getByText("org-1")).toBeInTheDocument()
    expect(screen.queryByText("attacker-org")).not.toBeInTheDocument()
  })

  it("passes the supported receive deep link to the capability-aware detail component", async () => {
    render(await PurchaseOrderDetailPage({
      params: params("fr", "po-1"),
      searchParams: Promise.resolve({ tab: "receive" }),
    }))

    expect(screen.getByText("receive")).toBeInTheDocument()
  })

  it("passes the exact receipt to an authorized reader and keeps the AP snapshot restricted", async () => {
    render(await PurchaseOrderDetailPage({ params: params("fr"), searchParams: Promise.resolve({ tab: "receipts", receipt: "receipt-2" }) }))

    expect(screen.getByText("receipt-2")).toBeInTheDocument()
    expect(screen.getByText("restricted")).toBeInTheDocument()
    expect(readPurchaseOrderAPJourney).not.toHaveBeenCalled()
  })

  it("uses server identity for AP stage evidence and checks the writable module for preparation", async () => {
    mockRequirePermission.mockResolvedValue({ orgId: "org-1", userId: "user-1", permissions: ["purchases.orders.read", "purchasing.ap.invoice.view", "purchasing.ap.invoice.prepare"] })
    jest.mocked(getModuleNavigationSnapshot).mockResolvedValue({ visibleModules: ["purchasing"], writableModules: [], routes: [{ prefix: "/dashboard/purchases", moduleSlug: "purchasing" }] })
    jest.mocked(readPurchaseOrderAPJourney).mockResolvedValue({ checkedAt: "2026-11-20T10:00:00.000Z", invoices: [], payments: [], moreInvoices: false, morePayments: false })
    render(await PurchaseOrderDetailPage({ params: params(), searchParams: Promise.resolve({ tab: "receipts", receipt: ["one", "two"], organizationId: "other-org" }) }))

    expect(screen.getByText("no-focused-receipt")).toBeInTheDocument()
    expect(screen.getByText("ap-projection")).toBeInTheDocument()
    expect(screen.getByText("cannot-prepare")).toBeInTheDocument()
    expect(readPurchaseOrderAPJourney).toHaveBeenCalledWith("po-1", expect.objectContaining({ orgId: "org-1", userId: "user-1" }))
  })

  it("blocks deep-linked receipt and AP stage reads when purchasing is locked", async () => {
    mockObserveModuleAccess.mockResolvedValueOnce({ allowed: false, mode: "enforce" })
    render(await PurchaseOrderDetailPage({ params: params("fr"), searchParams: Promise.resolve({ tab: "receipts", receipt: "receipt-2" }) }))

    expect(screen.getByRole("main")).toHaveAttribute("data-kind", "locked_module")
    expect(screen.queryByText("receipt-2")).not.toBeInTheDocument()
    expect(readPurchaseOrderAPJourney).not.toHaveBeenCalled()
  })

  it("stops before module observation and detail rendering when RBAC denies access", async () => {
    mockRequirePermission.mockRejectedValue(new RbacError("Forbidden", "FORBIDDEN", 403))

    render(await PurchaseOrderDetailPage({ params: params("fr", "po-1") }))

    expect(screen.getByRole("heading", { name: "Accès aux commandes fournisseurs refusé" })).toBeInTheDocument()
    expect(screen.getByRole("main")).toHaveAttribute("data-kind", "permission_denied")
    expect(screen.getByRole("link", { name: "Back to purchase orders" })).toHaveAttribute("href", "/fr/dashboard")
    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
    expect(screen.queryByRole("heading", { name: "Purchase order detail rendered" })).not.toBeInTheDocument()
  })

  it("fails closed before module observation and detail rendering when no active organization is available", async () => {
    mockRequirePermission.mockRejectedValue(new RbacError("No active organization", "NO_ACTIVE_ORG", 403))

    render(await PurchaseOrderDetailPage({ params: params("en", "po-1") }))

    expect(screen.getByRole("heading", { name: "Purchase order detail needs an active organization" })).toBeInTheDocument()
    expect(screen.getByRole("main")).toHaveAttribute("data-kind", "no_active_org")
    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
    expect(screen.queryByRole("heading", { name: "Purchase order detail rendered" })).not.toBeInTheDocument()
  })

  it("returns notFound before RBAC when the route id is missing", async () => {
    await expect(PurchaseOrderDetailPage({ params: params("en", "") })).rejects.toThrow("NEXT_NOT_FOUND")

    expect(mockNotFound).toHaveBeenCalled()
    expect(mockRequirePermission).not.toHaveBeenCalled()
    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
  })
})
