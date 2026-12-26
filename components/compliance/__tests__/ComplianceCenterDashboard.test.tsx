import { fireEvent, render, screen } from "@testing-library/react"
import type { SVGProps } from "react"

import { ComplianceCenterDashboard } from "../ComplianceCenterDashboard"
import { useComplianceCenter, useComplianceSubmissionQueue } from "@/hooks/compliance/useComplianceCenter"
import { usePermissions } from "@/hooks/usePermissions"
import type { ComplianceSubmissionQueueInput } from "@/services/compliance/submission-queue.contract"

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, values?: { start?: string; end?: string; total?: string }) =>
    values?.total ? `${key} ${values.start}–${values.end} of ${values.total}` : key,
}))
jest.mock("@/components/notifications/NotificationProvider", () => ({ useNotifications: () => ({}) }))
jest.mock("@/hooks/usePermissions", () => ({ usePermissions: jest.fn() }))
jest.mock("@/hooks/compliance/useComplianceCenter", () => ({
  useComplianceCenter: jest.fn(),
  useComplianceSubmissionQueue: jest.fn(),
}))
jest.mock("lucide-react", () => new Proxy({ __esModule: true }, {
  get: (_target, key) => key === "__esModule" ? true : (props: SVGProps<SVGSVGElement>) => <svg {...props} />,
}))

function row(id: string) {
  return {
    id, fiscalDocumentId: `document-${id}`, status: "FAILED", operation: "CERTIFY",
    authorityChannel: "authority", environment: "SANDBOX", attempts: 1,
    nextAttemptAt: "2026-11-20T10:00:00Z", lastError: null, payloadHash: "hash",
  }
}

const snapshotQuery = useComplianceCenter as jest.Mock
const queueQuery = useComplianceSubmissionQueue as jest.Mock
const permissions = usePermissions as jest.Mock
const scopedPermissions = {
  user: { id: "operator-1" }, organizationId: "org-1", permissionState: "ready", hasPermission: () => true,
}
const queuePage = { organizationId: "org-1", page: 1, pageSize: 50, total: 1, rows: [row("submission-1")] }
const snapshot = {
  organizationId: "org-1", asOf: "2026-11-20T10:00:00Z", filters: { limit: 50 },
  documentCounts: {}, submissionCounts: { PENDING: 50, FAILED: 1 }, recentDocuments: [], adapterConfigs: [],
}

beforeEach(() => {
  jest.resetAllMocks()
  permissions.mockReturnValue(scopedPermissions)
})

it("drills into server-scoped exception totals, searches outside loaded rows, and pages with stable focus", () => {
  snapshotQuery.mockReturnValue({ data: snapshot })
  queueQuery.mockImplementation((input: ComplianceSubmissionQueueInput) => {
    const rows = input.search ? [] : input.status === "exceptions" || input.page === 2
      ? [row("previously-unloaded")]
      : Array.from({ length: 50 }, (_, index) => row(`first-page-${index}`))
    return {
      data: { organizationId: "org-1", page: input.page, pageSize: 50, total: input.search ? 0 : input.status === "exceptions" ? 1 : 51, rows },
    }
  })

  render(<ComplianceCenterDashboard />)
  expect(screen.getByText("submissionQueue.coverage 1–50 of 51")).toBeVisible()
  expect(screen.queryByText("previously-unloaded")).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole("link", { name: "submissionQueue.showExceptions" }))
  expect(useComplianceSubmissionQueue).toHaveBeenLastCalledWith({ status: "exceptions", search: "", page: 1 },
    { actorId: "operator-1", organizationId: "org-1", enabled: true })
  expect(screen.getByText("previously-unloaded")).toBeVisible()

  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "other reference" } })
  fireEvent.click(screen.getByRole("button", { name: "submissionQueue.applySearch" }))
  expect(useComplianceSubmissionQueue).toHaveBeenLastCalledWith({ status: "exceptions", search: "other reference", page: 1 },
    expect.objectContaining({ enabled: true }))
  expect(screen.getByText("submissionQueue.noMatches")).toBeVisible()

  fireEvent.click(screen.getByRole("button", { name: "submissionQueue.clearFilters" }))
  fireEvent.click(screen.getByRole("button", { name: "submissionQueue.next" }))
  expect(screen.getByRole("heading", { name: "sections.submissions" })).toHaveFocus()
  expect(screen.getByText("submissionQueue.coverage 51–51 of 51")).toBeVisible()
  expect(screen.getByText("previously-unloaded")).toBeVisible()
})

it("keeps the summary recovery panel and displays independently authorized submissions", () => {
  snapshotQuery.mockReturnValue({ error: Object.assign(new Error("Snapshot failed"), { status: 500 }) })
  queueQuery.mockReturnValue({ data: queuePage })

  render(<ComplianceCenterDashboard initialError="Snapshot failed" initialStatus={500} />)

  expect(screen.getByText("states.errorTitle")).toBeVisible()
  expect(screen.getByRole("button", { name: "actions.retry" })).toBeEnabled()
  expect(screen.queryByText("metrics.documents")).not.toBeInTheDocument()
  expect(screen.getByText("submission-1")).toBeVisible()
  expect(queueQuery).toHaveBeenLastCalledWith({ status: "all", search: "", page: 1 },
    { actorId: "operator-1", organizationId: "org-1", enabled: true })
})

it("shows queue loading during summary recovery and displays its rows while the summary is still loading", () => {
  snapshotQuery.mockReturnValue({ isLoading: true })
  queueQuery.mockReturnValue({ isFetching: true })

  const { rerender } = render(<ComplianceCenterDashboard initialError="Snapshot failed" initialStatus={500} />)

  expect(screen.getByRole("status")).toHaveTextContent("submissionQueue.loading")
  expect(screen.queryByText("empty.submissionsTitle")).not.toBeInTheDocument()

  queueQuery.mockReturnValue({ data: queuePage })
  rerender(<ComplianceCenterDashboard />)

  expect(screen.getByText("submission-1")).toBeVisible()
  expect(screen.queryByText("metrics.documents")).not.toBeInTheDocument()
})

it("withholds cached queue rows until permissions are ready and after overall access is denied", () => {
  permissions.mockReturnValue({ ...scopedPermissions, permissionState: "loading" })
  snapshotQuery.mockReturnValue({})
  queueQuery.mockReturnValue({ data: queuePage })

  const { rerender } = render(<ComplianceCenterDashboard />)

  expect(queueQuery).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ enabled: false }))
  expect(screen.queryByText("submission-1")).not.toBeInTheDocument()

  permissions.mockReturnValue(scopedPermissions)
  snapshotQuery.mockReturnValue({ error: Object.assign(new Error("Access denied"), { status: 403 }) })
  rerender(<ComplianceCenterDashboard />)

  expect(screen.getByText("states.deniedTitle")).toBeVisible()
  expect(queueQuery).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ enabled: false }))
  expect(screen.queryByRole("heading", { name: "sections.submissions" })).not.toBeInTheDocument()
  expect(screen.queryByText("submission-1")).not.toBeInTheDocument()
})

it("keeps queue action denial closed even while the aggregate summary is unavailable", () => {
  snapshotQuery.mockReturnValue({})
  queueQuery.mockReturnValue({ data: queuePage, error: Object.assign(new Error("Access denied"), { status: 403 }) })

  render(<ComplianceCenterDashboard initialError="Snapshot failed" initialStatus={500} />)

  expect(screen.getByText("states.errorTitle")).toBeVisible()
  expect(screen.getByText("submissionQueue.restricted")).toBeVisible()
  expect(screen.queryByText("submission-1")).not.toBeInTheDocument()
  expect(screen.getAllByRole("button", { name: "actions.retry" })).toHaveLength(1)
})

it("honors the initial server denial over cached summary and queue data until a fresh summary succeeds", () => {
  snapshotQuery.mockReturnValue({ data: snapshot, isFetchedAfterMount: false })
  queueQuery.mockReturnValue({ data: queuePage })

  const { rerender } = render(<ComplianceCenterDashboard initialError="Access denied" initialStatus={403} />)

  expect(screen.getByText("states.deniedTitle")).toBeVisible()
  expect(queueQuery).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ enabled: false }))
  expect(screen.queryByText("metrics.documents")).not.toBeInTheDocument()
  expect(screen.queryByText("submission-1")).not.toBeInTheDocument()

  snapshotQuery.mockReturnValue({
    data: snapshot, isFetchedAfterMount: true, error: Object.assign(new Error("Snapshot failed"), { status: 500 }),
  })
  rerender(<ComplianceCenterDashboard initialError="Access denied" initialStatus={403} />)
  expect(screen.queryByText("submission-1")).not.toBeInTheDocument()

  snapshotQuery.mockReturnValue({ data: snapshot, isFetchedAfterMount: true, isSuccess: true })
  rerender(<ComplianceCenterDashboard initialError="Access denied" initialStatus={403} />)

  expect(screen.queryByText("states.deniedTitle")).not.toBeInTheDocument()
  expect(screen.getByText("submission-1")).toBeVisible()
})
