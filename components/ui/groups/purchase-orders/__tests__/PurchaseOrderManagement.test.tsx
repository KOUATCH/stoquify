jest.mock("@/components/purchase-orders/PurchaseOrderLifecycleDialog", () => ({ PurchaseOrderLifecycleDialog: () => null }))
jest.mock("@/components/purchase-orders/PurchaseOrderDecisionHistory", () => ({ PurchaseOrderDecisionHistory: () => null }))
import type { ReactNode, SVGProps } from "react"
import { Component } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"

import PurchaseOrdersError from "@/app/[locale]/(dashboard)/dashboard/purchase-orders/error"
import { usePurchaseOrders } from "@/hooks/useRecentPurchaseOrderQueries"

import PurchaseOrderManagement from "../PurchaseOrderManagement"
jest.mock("@/components/purchase-orders/PurchaseOrderApprovalDialog", () => ({ PurchaseOrderApprovalDialog: () => null }))
jest.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }))

jest.mock("lucide-react", () => {
  const createIcon = (name: string) => {
    const Icon = (props: SVGProps<SVGSVGElement>) => <svg data-testid={`icon-${name}`} {...props} />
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

jest.mock("xlsx", () => ({
  utils: {
    json_to_sheet: jest.fn(),
    book_new: jest.fn(),
    book_append_sheet: jest.fn(),
  },
  writeFile: jest.fn(),
}))

jest.mock("@/components/DataTableComponents/TableDateRangePicker", () => ({
  TableDateRangePicker: ({
    onChange,
    ariaLabel,
    className,
  }: {
    onChange: (value: { from?: string; to?: string }) => void
    ariaLabel: string
    className?: string
  }) => (
    <div className={className}>
      <button
        type="button"
        aria-label={ariaLabel}
        onClick={() => onChange({ from: "2026-08-01", to: "2026-08-31" })}
      >
        Choose test range
      </button>
    </div>
  ),
}))

jest.mock("@/lib/notifications/notify", () => ({
  notify: {
    error: jest.fn(),
    info: jest.fn(),
    success: jest.fn(),
  },
}))

jest.mock("@/i18n/routing", () => ({
  getLocaleFromPathname: jest.fn(() => "en"),
  localizePath: jest.fn((href: string) => `/en${href}`),
}))

jest.mock("@/hooks/useRecentPurchaseOrderQueries", () => {
  const mutation = () => ({
    isPending: false,
    mutate: jest.fn(),
  })

  return {
    useApprovePurchaseOrder: jest.fn(mutation),
    useCancelPurchaseOrder: jest.fn(mutation),
    useDeletePurchaseOrder: jest.fn(mutation),
    usePurchaseOrders: jest.fn(),
    useReceiveItems: jest.fn(mutation),
  }
})

const mockUsePurchaseOrders = usePurchaseOrders as jest.Mock
const mockRouter = { push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }
jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => "/en/dashboard/purchase-orders",
  useSearchParams: () => new URLSearchParams(),
}))

function purchaseOrder(orderNumber: string, orderDate: string, canReceive = false) {
  return {
    id: orderNumber,
    orderNumber,
    status: canReceive ? "APPROVED" : "DRAFT",
    orderDate,
    expectedDeliveryDate: orderDate,
    createdAt: orderDate,
    total: 100,
    lines: [],
    supplier: { name: `${orderNumber} supplier`, email: null },
    location: { name: "Main location", address: null },
    capabilities: {
      edit: { allowed: false },
      approve: { allowed: false },
      receive: { allowed: canReceive },
      cancel: { allowed: false },
      archive: { allowed: false },
    },
  } as never
}

class PurchaseOrdersRouteBoundary extends Component<
  { children: ReactNode; reset: () => void },
  { error: Error | null }
> {
  state = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return <PurchaseOrdersError error={this.state.error} reset={this.props.reset} />
    }

    return this.props.children
  }
}

describe("PurchaseOrderManagement error surface", () => {
  let consoleError: jest.SpyInstance

  beforeEach(() => {
    consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleError.mockRestore()
    jest.clearAllMocks()
  })

  it("routes purchase-order query failures to the shared platform error page", () => {
    const reset = jest.fn()
    const queryError = new Error("raw supplier database token should stay out of the UI")

    mockUsePurchaseOrders.mockReturnValue({
      data: undefined,
      error: queryError,
      isLoading: false,
      refetch: jest.fn(),
    })

    render(
      <PurchaseOrdersRouteBoundary reset={reset}>
        <PurchaseOrderManagement
          title="Purchase orders"
          organizationId="org-1"
          initialPurchaseOrderData={[]}
          initialSupplierData={[]}
          initialLocationData={[]}
          currency="XAF"
          canCreate={false}
        />
      </PurchaseOrdersRouteBoundary>,
    )

    expect(screen.getByRole("heading", { name: "Purchase orders could not load" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument()
    expect(screen.queryByText(/supplier database token/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    expect(reset).toHaveBeenCalledTimes(1)
  })
})

describe("PurchaseOrderManagement table controls", () => {
  afterEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  it("links straight to receiving only for rows the server marked eligible", () => {
    mockUsePurchaseOrders.mockReturnValue({ data: undefined, error: null, isLoading: false, refetch: jest.fn() })
    const day = "2026-08-31T12:00:00.000Z"
    const props = {
      title: "Purchase orders", organizationId: "org-1",
      initialPurchaseOrderData: [purchaseOrder("PO-READY", day, true), purchaseOrder("PO-DRAFT", day)],
      initialSupplierData: [], initialLocationData: [], currency: "XAF", canCreate: false,
    }
    const { rerender } = render(<PurchaseOrderManagement {...props} />)

    expect(screen.getByRole("link", { name: "Receive goods" })).toHaveAttribute(
      "href", "/en/dashboard/purchase-orders/PO-READY?tab=receive",
    )
    rerender(<PurchaseOrderManagement {...props} receivingEnabled={false} />)
    expect(screen.queryByRole("link", { name: "Receive goods" })).not.toBeInTheDocument()
  })

  it("does not navigate on initial display but still updates an edited search", () => {
    jest.useFakeTimers()
    mockUsePurchaseOrders.mockReturnValue({ data: undefined, error: null, isLoading: false, refetch: jest.fn() })
    render(<PurchaseOrderManagement title="Purchase orders" organizationId="org-1" initialPurchaseOrderData={[purchaseOrder("PO-AUG", "2026-08-31T12:00:00.000Z")]} initialSupplierData={[]} initialLocationData={[]} currency="XAF" canCreate={false} />)
    act(() => jest.advanceTimersByTime(1000))
    expect(mockRouter.replace).not.toHaveBeenCalled()
    fireEvent.change(screen.getByPlaceholderText("Search purchase orders..."), { target: { value: "PO-AUG" } })
    act(() => jest.advanceTimersByTime(1000))
    expect(mockRouter.replace).toHaveBeenCalledWith(expect.stringContaining("PO-AUG"), { scroll: false })
  })

  it("keeps desktop controls on one row and filters by an inclusive order-date range", () => {
    mockUsePurchaseOrders.mockReturnValue({
      data: undefined,
      error: null,
      isLoading: false,
      refetch: jest.fn(),
    })

    const { container } = render(
      <PurchaseOrderManagement
        title="Purchase orders"
        organizationId="org-1"
        initialPurchaseOrderData={[
          purchaseOrder("PO-JUL", "2026-07-31T12:00:00.000Z"),
          purchaseOrder("PO-AUG", "2026-08-31T12:00:00.000Z"),
        ]}
        initialSupplierData={[]}
        initialLocationData={[]}
        currency="XAF"
        canCreate={false}
      />,
    )

    expect(container.querySelector(".dashboard-table-toolbar")).toHaveClass("xl:flex-nowrap")
    expect(container.querySelector('[data-slot="purchase-order-table-filter-controls"]')).toHaveClass(
      "flex-wrap",
      "xl:flex-nowrap",
      "xl:flex-none",
    )
    expect(screen.getByText("PO-JUL")).toBeInTheDocument()
    expect(screen.getByText("PO-AUG")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Order date range" }))

    expect(screen.queryByText("PO-JUL")).not.toBeInTheDocument()
    expect(screen.getByText("PO-AUG")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }))

    expect(screen.getByText("PO-JUL")).toBeInTheDocument()
    expect(screen.getByText("PO-AUG")).toBeInTheDocument()
  })
})

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    namespace === "purchaseReceiving" && key === "open" ? "Receive goods" : key,
}))
