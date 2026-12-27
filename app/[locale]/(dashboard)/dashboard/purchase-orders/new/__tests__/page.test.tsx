import { render, screen } from "@testing-library/react"

import { RbacError, requirePermission } from "@/lib/security/rbac"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { getPurchaseOrderFormOptions } from "@/services/purchase-order/purchase-order.service"

import CreatePurchaseOrderPage from "../page"
import { getAuthenticatedUser } from "@/config/useAuth"
import { createPurchaseOrder } from "@/actions/purchaseOrderWorkflow/purchaseOrderSystemAction"
import { localizedRedirect } from "@/i18n/server-routing"
import { purchaseOrderCreateRequestKey } from "@/components/purchase-orders/purchase-order-create-request-storage"
let mockFormAction: (formData: FormData) => Promise<unknown>
jest.mock("@/components/purchase-orders/DurableCreatePurchaseOrderForm", () => ({
  DurableCreatePurchaseOrderForm: ({ actorId, organizationId, locale, canReadOrders }: { actorId: string; organizationId: string; locale: string; canReadOrders: boolean }) => <div data-testid="durable" data-actor={actorId} data-org={organizationId} data-locale={locale} data-read={String(canReadOrders)}>Durable authoring</div>,
}))

jest.mock("next-intl/server", () => ({
  getLocale: jest.fn(),
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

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

jest.mock("@/i18n/server-routing", () => ({
  localizedRedirect: jest.fn(),
}))

jest.mock("@/config/useAuth", () => ({
  getAuthenticatedUser: jest.fn(),
}))

jest.mock("@/actions/purchaseOrderWorkflow/purchaseOrderSystemAction", () => ({
  createPurchaseOrder: jest.fn(),
}))

jest.mock("@/services/modules/module-entitlement.service", () => ({
  observeModuleAccess: jest.fn(),
}))

jest.mock("@/services/purchase-order/purchase-order.service", () => ({
  getPurchaseOrderFormOptions: jest.fn(),
  getPurchaseOrderCurrency: jest.fn().mockResolvedValue("XAF"),
}))

jest.mock("@/components/purchase-orders/ModernCreatePurchaseOrderForm", () => ({
  ModernCreatePurchaseOrderForm: ({
    organizationId,
    suppliers,
    locations,
    items,
    action,
  }: {
    organizationId: string
    suppliers: Array<{ id: string }>
    locations: Array<{ id: string }>
    items: Array<{ id: string }>
    action: (formData: FormData) => Promise<void>
  }) => { mockFormAction = action; return (
    <section>
      <h1>Purchase order create form rendered</h1>
      <p>{organizationId}</p>
      <p>{suppliers.length} suppliers</p>
      <p>{locations.length} locations</p>
      <p>{items.length} items</p>
      <p>{typeof action}</p>
    </section>
  ) },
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

const { getLocale } = jest.requireMock("next-intl/server") as {
  getLocale: jest.Mock
}

const mockRequirePermission = requirePermission as jest.Mock
const mockObserveModuleAccess = observeModuleAccess as jest.Mock
const mockGetPurchaseOrderFormOptions = getPurchaseOrderFormOptions as jest.Mock

describe("CreatePurchaseOrderPage", () => {
  afterEach(() => { delete process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED })
  it("opts into durable authoring only with the explicit rollout flag and server identity", async () => {
    process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED = "true"
    render(await CreatePurchaseOrderPage())
    expect(screen.getByTestId("durable")).toHaveAttribute("data-actor", "user-1")
    expect(screen.getByTestId("durable")).toHaveAttribute("data-org", "org-1")
    expect(screen.getByTestId("durable")).toHaveAttribute("data-read", "false")
    expect(screen.queryByText("Purchase order create form rendered")).not.toBeInTheDocument()
  })
  it.each([
    ["true", "form", "Purchase order create form rendered"],
    ["false", "authoring", "Durable authoring"],
  ] as const)("reopens a pending %s flag handoff through the retained %s form", async (flag, kind, rendered) => {
    process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED = flag
    sessionStorage.setItem(purchaseOrderCreateRequestKey("org-1", "user-1", kind), "pending-request")
    render(await CreatePurchaseOrderPage())
    expect(screen.getByText(rendered)).toBeInTheDocument()
  })
  it("returns a stopped-work failure to the form instead of throwing or redirecting", async () => {
    ;(getAuthenticatedUser as jest.Mock).mockResolvedValue({ organizationId: "org-1" })
    ;(createPurchaseOrder as jest.Mock).mockResolvedValue({ success: false, data: null, code: "FORBIDDEN", reason: "MODULE_NEW_WORK_STOPPED", error: "New work is stopped" })
    render(await CreatePurchaseOrderPage())
    const result = await mockFormAction(new FormData())
    expect(result).toEqual({ success: false, code: "FORBIDDEN", reason: "MODULE_NEW_WORK_STOPPED", error: "New work is stopped" })
    expect(localizedRedirect).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    sessionStorage.clear()
    getLocale.mockResolvedValue("en")
    mockRequirePermission.mockResolvedValue({
      orgId: "org-1",
      userId: "user-1",
      permissions: ["purchases.orders.create"],
    })
    mockObserveModuleAccess.mockResolvedValue({
      allowed: false,
      wouldBlock: true,
      result: "would_block",
      mode: "observe",
      moduleSlug: "purchasing",
    })
    mockGetPurchaseOrderFormOptions.mockResolvedValue({
      suppliers: [{ id: "supplier-1" }],
      locations: [{ id: "location-1" }],
      items: [{ id: "item-1" }, { id: "item-2" }],
    })
  })

  it("enforces create RBAC, observes purchasing in report mode, and loads tenant-scoped form options", async () => {
    render(await CreatePurchaseOrderPage())

    expect(mockRequirePermission).toHaveBeenCalledWith("purchases.orders.create", {
      resource: "PurchaseOrder",
      auditAllowed: true,
    })
    expect(mockObserveModuleAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        userId: "user-1",
        actorPermissions: ["purchases.orders.create"],
        moduleSlug: "purchasing",
        surfaceType: "page",
        surface: "/dashboard/purchase-orders/new",
        accessIntent: "write",
        mode: "observe",
      }),
    )
    expect(mockGetPurchaseOrderFormOptions).toHaveBeenCalledWith("org-1")
    expect(screen.getByRole("heading", { name: "Purchase order create form rendered" })).toBeInTheDocument()
    expect(screen.getByText("org-1")).toBeInTheDocument()
    expect(screen.getByText("2 items")).toBeInTheDocument()
  })

  it("stops before module observation and form-option service access when RBAC denies access", async () => {
    getLocale.mockResolvedValue("fr")
    mockRequirePermission.mockRejectedValue(new RbacError("Forbidden", "FORBIDDEN", 403))

    render(await CreatePurchaseOrderPage())

    expect(screen.getByRole("heading", { name: "Accès aux commandes fournisseurs refusé" })).toBeInTheDocument()
    expect(screen.getByRole("main")).toHaveAttribute("data-kind", "permission_denied")
    expect(screen.getByRole("link", { name: "Back to purchase orders" })).toHaveAttribute("href", "/fr/dashboard")
    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
    expect(mockGetPurchaseOrderFormOptions).not.toHaveBeenCalled()
  })

  it("fails closed without form-option service access when no active organization is available", async () => {
    mockRequirePermission.mockRejectedValue(new RbacError("No active organization", "NO_ACTIVE_ORG", 403))

    render(await CreatePurchaseOrderPage())

    expect(screen.getByRole("heading", { name: "Create purchase order needs an active organization" })).toBeInTheDocument()
    expect(screen.getByRole("main")).toHaveAttribute("data-kind", "no_active_org")
    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
    expect(mockGetPurchaseOrderFormOptions).not.toHaveBeenCalled()
  })
})
