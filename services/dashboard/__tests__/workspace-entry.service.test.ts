import { db } from "@/prisma/db"
import { persistenceEnabled } from "@/services/command-center/authority"
import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import type { OperatingAccessContext } from "@/services/operating-access/operating-access-scope-contracts"
import { getCommandCenterNavigation } from "@/services/operating-access/operating-access-scope.service"

import { getWorkspaceEntry } from "../workspace-entry.service"

jest.mock("server-only", () => ({}))
jest.mock("lucide-react", () => new Proxy({ __esModule: true }, { get: () => () => null }))
jest.mock("@/prisma/db", () => ({ db: { pOSCommitResult: { findFirst: jest.fn() } } }))
jest.mock("@/services/command-center/authority", () => ({ persistenceEnabled: jest.fn() }))
jest.mock("@/services/modules/module-navigation.service", () => ({ getModuleNavigationSnapshot: jest.fn() }))
jest.mock("@/services/operating-access/operating-access-scope.service", () => ({ getCommandCenterNavigation: jest.fn() }))

const context: OperatingAccessContext = {
  orgId: "pilot-tenant",
  userId: "cashier",
  isSuperUser: false,
  roles: [],
  permissions: ["pos.use", "pos.transactions.read"],
}
const modules = {
  visibleModules: ["pos"],
  writableModules: ["pos"],
  newWorkModules: ["pos"],
  routes: [{ prefix: "/dashboard/pos", moduleSlug: "pos" }],
}
const pilot = process.env.STOQUIFY_WORK_HOME_PILOT_TENANTS

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(getModuleNavigationSnapshot).mockResolvedValue(modules)
  jest.mocked(getCommandCenterNavigation).mockResolvedValue({ managerActionCenter: false, ownerWarRoom: false })
  jest.mocked(persistenceEnabled).mockReturnValue(true)
  process.env.STOQUIFY_WORK_HOME_PILOT_TENANTS = "other-tenant,pilot-tenant"
})

afterAll(() => {
  if (pilot === undefined) delete process.env.STOQUIFY_WORK_HOME_PILOT_TENANTS
  else process.env.STOQUIFY_WORK_HOME_PILOT_TENANTS = pilot
})

it("uses retained completed checkout evidence in the active cashier and tenant scope", async () => {
  ;(db.pOSCommitResult.findFirst as jest.Mock).mockResolvedValue({ id: "existing-commit" })
  await expect(getWorkspaceEntry(context)).resolves.toMatchObject({
    canStartSale: true, firstSale: "verified", saleScope: "personal", workHomePilot: true,
  })
  expect(db.pOSCommitResult.findFirst).toHaveBeenCalledWith({
    where: {
      organizationId: context.orgId, actorId: context.userId, status: "COMPLETED",
      completedAt: { not: null }, resultHash: { not: null },
      salesOrder: { organizationId: context.orgId, deletedAt: null },
    },
    select: { id: true },
  })
})

it("keeps missing proof distinct from unavailable evidence or stopped new work", async () => {
  ;(db.pOSCommitResult.findFirst as jest.Mock).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("unavailable"))
  jest.mocked(getModuleNavigationSnapshot).mockResolvedValue({ ...modules, newWorkModules: [] })
  await expect(getWorkspaceEntry(context)).resolves.toMatchObject({ firstSale: "not_recorded", canStartSale: false })
  await expect(getWorkspaceEntry(context)).resolves.toMatchObject({ firstSale: "unavailable", canStartSale: false })
  await expect(getWorkspaceEntry({ ...context, permissions: ["pos.use"] })).resolves.toMatchObject({ firstSale: "unavailable" })
  expect(db.pOSCommitResult.findFirst).toHaveBeenCalledTimes(2)
})

it("keeps the work home pilot off outside the allowlist or persistence mode", async () => {
  await expect(getWorkspaceEntry({ ...context, orgId: "non-pilot" })).resolves.toMatchObject({ workHomePilot: false })
  jest.mocked(persistenceEnabled).mockReturnValue(false)
  await expect(getWorkspaceEntry(context)).resolves.toMatchObject({ workHomePilot: false })
})
