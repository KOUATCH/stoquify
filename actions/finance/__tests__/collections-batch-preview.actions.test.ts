import { requirePermission } from "@/lib/security/rbac"
import { requireSession } from "@/lib/security/auth-session"
import { previewCollectionsBatchEligibility } from "@/services/finance/collections-batch-preview.service"
import { previewCollectionsBatchEligibilityAction } from "../collections-batch-preview.actions"

jest.mock("@/lib/security/rbac", () => ({ requirePermission: jest.fn() }))
jest.mock("@/lib/security/auth-session", () => ({ requireSession: jest.fn() }))
jest.mock("@/services/finance/collections-batch-preview.service", () => ({ previewCollectionsBatchEligibility: jest.fn() }))

const input = { locationId: "site-a", currency: "XAF", customerIds: ["customer-a"] }
const identity = { userId: "staff", tenantId: "tenant-a", sessionId: "session", sessionToken: "test-token" }

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(requirePermission).mockResolvedValue({ userId: "staff", orgId: "tenant-a" } as Awaited<ReturnType<typeof requirePermission>>)
  jest.mocked(requireSession).mockResolvedValue({ claims: identity } as Awaited<ReturnType<typeof requireSession>>)
})

it("derives the actor and tenant from current server identity", async () => {
  await previewCollectionsBatchEligibilityAction(input)
  expect(requirePermission).toHaveBeenCalledWith("finance.receivables.update", { resource: "CollectionsBatchPreview" })
  expect(previewCollectionsBatchEligibility).toHaveBeenCalledWith(input, {
    organizationId: "tenant-a", actorId: "staff", sessionId: "session", sessionToken: "test-token",
  })
})

it("fails closed if the current session changed tenants", async () => {
  jest.mocked(requireSession).mockResolvedValue({ claims: { ...identity, tenantId: "tenant-b" } } as Awaited<ReturnType<typeof requireSession>>)
  await expect(previewCollectionsBatchEligibilityAction(input)).resolves.toMatchObject({ success: false })
  expect(previewCollectionsBatchEligibility).not.toHaveBeenCalled()
})
