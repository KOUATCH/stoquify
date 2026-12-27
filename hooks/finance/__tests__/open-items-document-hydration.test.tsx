/** @jest-environment jsdom */
import { renderHook, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { hydrateRoot, type Root } from "react-dom/client"
import { useClientAuth } from "@/hooks/useClientAuth"
import { usePermissions } from "@/hooks/usePermissions"
import { getOpenItemsDashboardAction } from "@/actions/finance/open-items-dashboard.actions"
import type { OpenItemsDocument } from "@/lib/finance/open-items-query-key"
import { useOpenItemsDashboard } from "../useOpenItemsDashboard"

jest.mock("@/hooks/useClientAuth", () => ({ useClientAuth: jest.fn() }))
jest.mock("@/hooks/usePermissions", () => ({ usePermissions: jest.fn() }))
jest.mock("@/actions/finance/open-items-dashboard.actions", () => ({ getOpenItemsDashboardAction: jest.fn() }))

it("renders the signed document, then requires verified browser identity for every subsequent view", async () => {
  const initial: OpenItemsDocument = {
    userId: "reader", permissionKey: "finance.receivables.read", scope: { view: "receivables" },
    verifiedAt: Date.now(), report: { organization: { id: "org1" } } as OpenItemsDocument["report"],
  }
  const loading = { permissionState: "loading", permissions: [], organizationId: undefined }
  ;(usePermissions as jest.Mock).mockReturnValue(loading)
  ;(useClientAuth as jest.Mock).mockReturnValue({ user: undefined, isLoading: true })
  ;(getOpenItemsDashboardAction as jest.Mock).mockImplementation(() => new Promise(() => {}))
  function Report() {
    const { data } = useOpenItemsDashboard(initial.scope, initial)
    return <span>{data?.organization.id ?? "unavailable"}</span>
  }
  const tree = (client: QueryClient) => <QueryClientProvider client={client}><Report /></QueryClientProvider>
  const { renderToString } = require("react-dom/server.node") as typeof import("react-dom/server")
  const container = document.createElement("div")
  container.innerHTML = renderToString(tree(new QueryClient()))
  expect(container.textContent).toBe("org1")
  const client = new QueryClient()
  let root!: Root
  await act(async () => { root = hydrateRoot(container, tree(client)) })
  expect(container.textContent).toBe("org1")
  ;(usePermissions as jest.Mock).mockReturnValue({ organizationId: "org1", permissions: ["finance.receivables.read"], permissionState: "ready" })
  ;(useClientAuth as jest.Mock).mockReturnValue({ organizationId: "org1", user: { id: "reader" }, isLoading: false })
  await act(async () => { root.render(tree(client)) })
  expect(container.textContent).toBe("org1")
  ;(usePermissions as jest.Mock).mockReturnValue(loading)
  await act(async () => { root.render(tree(client)) })
  expect(container.textContent).toBe("unavailable")
  await act(async () => { root.unmount() })
  client.clear()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const navigation = renderHook(() => useOpenItemsDashboard(initial.scope, initial), { wrapper })
  expect(navigation.result.current.data).toBeUndefined()
  ;(usePermissions as jest.Mock).mockReturnValue({ organizationId: "org1", permissions: ["finance.receivables.read"], permissionState: "ready" })
  navigation.rerender()
  expect(navigation.result.current.data).toEqual(initial.report)
  expect(getOpenItemsDashboardAction).not.toHaveBeenCalled()
})
