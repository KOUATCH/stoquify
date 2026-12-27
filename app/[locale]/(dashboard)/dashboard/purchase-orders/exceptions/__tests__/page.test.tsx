import { render, screen } from "@testing-library/react"

import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import { loadPurchaseExceptions } from "@/services/purchase-order/purchase-exceptions.service"

import PurchaseExceptionsPage from "../page"

let mockPermissions: string[]

jest.mock("../../purchase-orders-route-access", () => ({
  routeByKey: () => ({ key: "purchase-orders-exceptions" }),
  withPurchaseOrdersSurfaceAccess: ({ onAllowed }: {
    onAllowed: (context: { orgId: string; userId: string; permissions: string[] }, locale: "en") => unknown
  }) => onAllowed({ orgId: "org-1", userId: "actor-1", permissions: mockPermissions }, "en"),
}))

jest.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string, params?: { action?: string; reference?: string }) =>
    params?.action ? `${params.action} ${params.reference}` : key,
}))

jest.mock("@/i18n/navigation", () => ({
  Link: ({ href, ...props }: React.ComponentProps<"a">) => <a href={`/en${href}`} {...props} />,
}))
jest.mock("@/i18n/routing", () => ({
  localizePath: (href: string, locale: string) => `/${locale}${href}`,
}))
jest.mock("@/components/dashboard/DashboardRouteState", () => ({
  DashboardRouteState: ({ title }: { title: string }) => <h1>{title}</h1>,
}))

jest.mock("@/services/modules/module-navigation.service", () => ({
  getModuleNavigationSnapshot: jest.fn(),
}))

jest.mock("@/services/purchase-order/purchase-exceptions.service", () => ({
  loadPurchaseExceptions: jest.fn(),
}))

const mockGetModuleNavigationSnapshot = getModuleNavigationSnapshot as jest.Mock
const mockLoadPurchaseExceptions = loadPurchaseExceptions as jest.Mock

const row = {
  kind: "receiptToInvoice",
  id: "receipt-line-1",
  receiptId: "receipt+1",
  supplierId: "supplier&1",
  reference: "GR-001",
  supplierName: "Scoped supplier",
}

function setQueue(rows: Array<Record<string, unknown>> = [row], kind = "receiptToInvoice") {
  mockLoadPurchaseExceptions.mockResolvedValue({
    asOf: "2026-11-20T12:00:00.000Z",
    queues: [{ kind, hasMore: false, unverifiedCount: 0, rows }],
  })
}

function setPurchasingWrite(writable: boolean) {
  mockGetModuleNavigationSnapshot.mockResolvedValue({
    visibleModules: ["purchasing"], writableModules: writable ? ["purchasing"] : [],
    routes: [{ prefix: "/dashboard/purchases", moduleSlug: "purchasing" }],
  })
}

describe("purchase exception invoice handoff", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPermissions = ["purchasing.ap.invoice.prepare"]
    setPurchasingWrite(true)
    setQueue()
  })

  it("opens invoice preparation with both IDs from the organization-scoped receipt evidence", async () => {
    render(await PurchaseExceptionsPage({ params: Promise.resolve({ locale: "en" }) }))

    expect(mockLoadPurchaseExceptions).toHaveBeenCalledWith({ organizationId: "org-1", actorId: "actor-1", permissions: mockPermissions })
    expect(screen.getByRole("link", { name: "prepareInvoice GR-001" })).toHaveAttribute(
      "href", "/en/dashboard/purchases/payables/prepare?supplier=supplier%261&receipt=receipt%2B1",
    )
    expect(screen.queryByRole("link", { name: "openPayables" })).not.toBeInTheDocument()
  })

  it("links an inspection hold to the exact order and receipt", async () => {
    mockPermissions = ["purchases.orders.read"]
    setQueue([{ ...row, kind: "heldReceipt", orderId: "order/1" }], "heldReceipt")
    render(await PurchaseExceptionsPage({ params: Promise.resolve({ locale: "en" }) }))

    expect(screen.getByRole("link", { name: "openReceiving GR-001" })).toHaveAttribute("href", "/en/dashboard/purchase-orders/order%2F1?tab=receipts&receipt=receipt%2B1")
  })

  it.each([
    { permissions: ["purchasing.ap.invoice.view"], reviewRequested: true, canReview: false, canRequestReview: false, label: "Open invoice evidence GR-001", path: "/history?lane=invoice&invoiceId=inv%2B1&selected=supplier-invoice%3Ainv%2B1" },
    { permissions: ["purchasing.ap.invoice.view", "purchasing.ap.invoice.prepare"], reviewRequested: false, canReview: false, canRequestReview: true, label: "Request a match review GR-001", path: "/exceptions/request?invoice=inv%2B1" },
    { permissions: ["purchasing.ap.invoice.view", "purchasing.ap.match.review"], reviewRequested: true, canReview: true, canRequestReview: false, label: "openMatchReview GR-001", path: "/exceptions/review?invoice=inv%2B1" },
    { permissions: ["purchasing.ap.invoice.view", "purchasing.ap.match.review", "purchasing.ap.invoice.prepare"], reviewRequested: true, canReview: false, canRequestReview: false, label: "Open invoice evidence GR-001", path: "/history?lane=invoice&invoiceId=inv%2B1&selected=supplier-invoice%3Ainv%2B1" },
    { permissions: ["purchasing.ap.invoice.view", "purchasing.ap.match.review", "purchasing.ap.invoice.prepare"], reviewRequested: false, canReview: false, canRequestReview: false, label: "Open invoice evidence GR-001", path: "/history?lane=invoice&invoiceId=inv%2B1&selected=supplier-invoice%3Ainv%2B1" },
  ])("opens the permitted invoice mismatch destination for $permissions", async ({ permissions, reviewRequested, canReview, canRequestReview, label, path }) => {
    mockPermissions = permissions
    setQueue([{ ...row, kind: "invoiceMismatch", invoiceId: "inv+1", reviewRequested, canReview, canRequestReview }], "invoiceMismatch")
    render(await PurchaseExceptionsPage({ params: Promise.resolve({ locale: "en" }) }))

    expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", `/en/dashboard/purchases/payables${path}`)
  })

  it.each(["read-only purchasing", "missing preparation grant", "missing supplier reference"])(
    "keeps receipt evidence visible without advertising invoice preparation for %s",
    async (reason) => {
      if (reason === "read-only purchasing") setPurchasingWrite(false)
      if (reason === "missing preparation grant") mockPermissions = ["purchases.orders.read"]
      if (reason === "missing supplier reference") setQueue([{ ...row, supplierId: "" }])

      render(await PurchaseExceptionsPage({ params: Promise.resolve({ locale: "en" }) }))

      expect(screen.getByText("Scoped supplier")).toBeInTheDocument()
      expect(screen.queryByRole("link", { name: /prepareInvoice/ })).not.toBeInTheDocument()
    },
  )
})
