/** @jest-environment node */
import { requirePermission } from "@/lib/security/rbac"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { setSiteReorderPointInOrganization } from "@/services/inventory/site-reorder-point.service"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import { ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { setSiteReorderPoint } from "../siteReorderPointActions"

jest.mock("@/lib/security/rbac", () => ({
  requirePermission: jest.fn(), hasRbacPermission: jest.requireActual("@/lib/security/rbac-permissions").hasRbacPermission,
}))
jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn() }))
jest.mock("@/services/inventory/site-reorder-point.service", () => ({ setSiteReorderPointInOrganization: jest.fn() }))
jest.mock("@/services/_shared/cache-revalidation", () => ({ revalidateAfterCommit: jest.fn() }))

const permission = "inventory.replenishment.manage"
const input = { organizationId: "tenant", levelId: "level", requestId: "req", expectedRevision: 0, mode: "OVERRIDE" as const, reorderPoint: "0.000" }
const actor = { orgId: "tenant", userId: "server-actor", permissions: [permission, "inventory.levels.read"] }

beforeEach(() => {
  jest.clearAllMocks()
  ;(requirePermission as jest.Mock).mockResolvedValue(actor)
  ;(observeModuleAccess as jest.Mock).mockResolvedValue({ allowed: true })
  ;(setSiteReorderPointInOrganization as jest.Mock).mockResolvedValue({ itemId: "item", levelId: "level", revision: 1, replayed: false })
})

it("uses the authenticated actor and enforced inventory module before invalidating affected item and inventory reads", async () => {
  const untrusted = { ...input, actorId: "impostor" }
  expect(await setSiteReorderPoint(untrusted)).toMatchObject({ success: true, data: { revision: 1 } })
  expect(requirePermission).toHaveBeenCalledWith(permission, expect.objectContaining({ resource: "InventoryLevel" }))
  expect(observeModuleAccess).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "tenant", accessIntent: "write", mode: "enforce" }))
  expect(setSiteReorderPointInOrganization).toHaveBeenCalledWith({ ...input, actorId: actor.userId })
  expect(revalidateAfterCommit).toHaveBeenCalledWith(expect.objectContaining({
    tags: expect.arrayContaining(["inventory-tenant", "item-item", "org-tenant-items"]),
    paths: expect.arrayContaining(["/[locale]/dashboard/inventory", "/[locale]/dashboard/inventory/items/[id]"]),
  }))
})

it("denies cross-tenant, read-revoked, write-revoked, and module-disabled writes before any service call", async () => {
  expect(await setSiteReorderPoint({ ...input, organizationId: "other" })).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  ;(requirePermission as jest.Mock).mockResolvedValueOnce({ ...actor, permissions: [permission] })
  expect(await setSiteReorderPoint(input)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  ;(requirePermission as jest.Mock).mockRejectedValueOnce(new ForbiddenError())
  expect(await setSiteReorderPoint(input)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  ;(observeModuleAccess as jest.Mock).mockResolvedValueOnce({ allowed: false })
  expect(await setSiteReorderPoint(input)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } })
  expect(setSiteReorderPointInOrganization).not.toHaveBeenCalled()
  expect(revalidateAfterCommit).not.toHaveBeenCalled()
})

it("keeps stale revisions actionable and withholds refresh after rejection", async () => {
  ;(setSiteReorderPointInOrganization as jest.Mock).mockRejectedValueOnce(new ConflictError("Refresh the threshold."))
  expect(await setSiteReorderPoint(input)).toMatchObject({ success: false, error: { code: "CONFLICT", userMessage: "Refresh the threshold." } })
  expect(revalidateAfterCommit).not.toHaveBeenCalled()
})

it("requires a dedicated grant and excludes the ordinary inventory and wildcard grants", () => {
  expect(hasRbacPermission([permission], permission)).toBe(true)
  expect(hasRbacPermission(["*", "inventory.levels.adjust", "inventory.items.update"], permission)).toBe(false)
})
