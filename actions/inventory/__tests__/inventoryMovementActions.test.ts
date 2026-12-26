import {
  approveTransfer,
  createLocationTransfer,
  getInventoryTransactionsMovement,
  getStockMovementSummary,
  getTransfers,
} from "../inventoryMovementActions"
import { requirePermission } from "@/lib/security/rbac"
import { getStockTransfers } from "../inventoryActions"
import {
  getStockMovementSummary as readStockMovementSummary,
  listInventoryTransactionMovements,
  listStockTransfers,
  listStockTransferRecords,
} from "@/services/inventory/inventory-read.service"
import { createStockTransfer, postStockTransfer } from "@/services/inventory/inventory-transfer.service"
import { loadTransferDetail } from "@/services/inventory/inventory-transfer-lifecycle.service"
import { executeTransferCommand } from "../transferLifecycleActions"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"

jest.mock("@/lib/error-handling", () => ({
  inventoryAction: (handler: unknown) => handler,
}))

jest.mock("@/lib/security/rbac", () => ({
  requirePermission: jest.fn(),
  hasRbacPermission: jest.requireActual("@/lib/security/rbac-permissions").hasRbacPermission,
}))

jest.mock("@/services/inventory/inventory-transfer.service", () => ({
  createStockTransfer: jest.fn(),
  postStockTransfer: jest.fn(),
}))
jest.mock("@/services/inventory/inventory-transfer-lifecycle.service", () => ({ loadTransferDetail: jest.fn() }))
jest.mock("../transferLifecycleActions", () => ({ executeTransferCommand: jest.fn() }))

jest.mock("@/services/inventory/inventory-read.service", () => ({
  getStockMovementSummary: jest.fn(),
  listInventoryTransactionMovements: jest.fn(),
  listStockTransfers: jest.fn(),
  listStockTransferRecords: jest.fn(),
  toLocationTransferDTO: jest.fn((value: unknown) => value),
}))
jest.mock("@/services/inventory/inventory-adjustment.service", () => ({}))
jest.mock("@/services/item/item.service", () => ({}))

jest.mock("@/services/modules/module-entitlement.service", () => ({
  observeModuleAccess: jest.fn(),
}))

jest.mock("@/services/inventory/inventory-stock-event.service", () => ({
  postInventoryReservation: jest.fn(),
}))

jest.mock("@/lib/auth-server", () => ({
  getAuthenticatedUser: jest.fn(),
}))

jest.mock("@/prisma/db", () => ({
  db: {
    stockTransfer: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
    inventoryTransaction: {
      findMany: jest.fn(),
      aggregate: jest.fn(),
      count: jest.fn(),
    },
  },
}))

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}))

const mockRequirePermission = requirePermission as jest.Mock
const mockCreateStockTransfer = createStockTransfer as jest.Mock
const mockPostStockTransfer = postStockTransfer as jest.Mock
const mockObserveModuleAccess = observeModuleAccess as jest.Mock
const mockListStockTransfers = listStockTransfers as jest.Mock
const mockListInventoryTransactionMovements = listInventoryTransactionMovements as jest.Mock
const mockReadStockMovementSummary = readStockMovementSummary as jest.Mock

const transfer = {
  id: "transfer-1",
  transferNumber: "TR-000001",
  status: "DRAFT",
  transferDate: new Date("2026-06-16T10:00:00Z"),
  expectedDate: null,
  actualDate: null,
  approvedAt: null,
  notes: "",
  organizationId: "org-session",
  fromLocationId: "loc-source",
  toLocationId: "loc-dest",
  createdById: "user-session",
  approvedById: null,
  createdBy: null,
  approvedBy: null,
  fromLocation: { id: "loc-source", name: "Warehouse" },
  toLocation: { id: "loc-dest", name: "Shop" },
  lines: [
    {
      id: "line-1",
      itemId: "item-1",
      requestedQuantity: 5,
      shippedQuantity: 0,
      receivedQuantity: 0,
      unitCost: 100,
      item: {
        id: "item-1",
        sku: "SKU-1",
        nameEn: "Item 1",
        nameFr: null,
        descriptionEn: null,
        costPrice: 100,
        trackSerialNumbers: false,
        trackBatches: false,
        trackExpiry: false,
      },
    },
  ],
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRequirePermission.mockResolvedValue({
    orgId: "org-session",
    userId: "user-session",
    roles: [],
    isSuperUser: false,
    permissions: ["inventory.stock.transfer"],
  })
  mockCreateStockTransfer.mockResolvedValue({ transfer })
  mockObserveModuleAccess.mockResolvedValue({ allowed: true })
  mockListStockTransfers.mockResolvedValue([])
  mockListInventoryTransactionMovements.mockResolvedValue([])
  mockReadStockMovementSummary.mockResolvedValue({ transactionCount: 0 })
})

describe("inventory movement transfer actions", () => {
  it("creates transfers through the service using the RBAC tenant and actor", async () => {
    const result = await createLocationTransfer({
      data: {
        organizationId: "client-org",
        createdById: "client-user",
        fromLocationId: "loc-source",
        toLocationId: "loc-dest",
        notes: "Move stock",
        lines: [{ itemId: "item-1", requestedQuantity: 5 }],
      },
    })

    expect(mockRequirePermission).toHaveBeenCalledWith("inventory.stock.transfer", {
      resource: "StockTransfer",
      auditAllowed: true,
    })
    expect(mockCreateStockTransfer).toHaveBeenCalledWith({
      organizationId: "org-session",
      createdById: "user-session",
      fromLocationId: "loc-source",
      toLocationId: "loc-dest",
      requestedDate: undefined,
      notes: "Move stock",
      lines: [{ itemId: "item-1", requestedQuantity: 5 }],
    })
    expect(result.success).toBe(true)
    expect(result.data.transfer.organizationId).toBe("org-session")
  })

  it("routes compatibility approval through the lifecycle without posting stock", async () => {
    mockRequirePermission.mockResolvedValue({
      orgId: "org-session", userId: "user-session", permissions: ["inventory.stock.transfer", "inventory.transfer.approve"],
    })
    const revision = new Date("2026-06-16T11:00:00Z")
    ;(loadTransferDetail as jest.Mock).mockResolvedValue({ ...transfer, updatedAt: revision })
    ;(executeTransferCommand as jest.Mock).mockResolvedValue({ success: true, data: { transfer: { ...transfer, status: "APPROVED" } } })
    const result = await approveTransfer({
      transferId: "transfer-1",
      organizationId: "org-session",
      approvedById: "client-user",
    })

    expect(mockRequirePermission).toHaveBeenCalledWith("inventory.stock.transfer", {
      resource: "StockTransfer",
      resourceId: "transfer-1",
      auditAllowed: true,
    })
    expect(loadTransferDetail).toHaveBeenCalledWith("org-session", "transfer-1")
    expect(executeTransferCommand).toHaveBeenCalledWith({
      transferId: "transfer-1",
      organizationId: "org-session",
      operation: "APPROVE",
      requestId: "approve:transfer-1:user-session",
      expectedUpdatedAt: revision.toISOString(),
    })
    expect(mockPostStockTransfer).not.toHaveBeenCalled()
    expect(result.data.transfer.status).toBe("APPROVED")
  })
  it("rejects compatibility approval across tenants before looking up the transfer", async () => {
    await expect(approveTransfer({ transferId: "transfer-1", organizationId: "client-org", approvedById: "client-user" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(loadTransferDetail).not.toHaveBeenCalled()
    expect(executeTransferCommand).not.toHaveBeenCalled()
    expect(mockPostStockTransfer).not.toHaveBeenCalled()
  })
  it("requires the approval grant before the compatibility action reads a transfer", async () => {
    await expect(approveTransfer({ transferId: "transfer-1", organizationId: "org-session", approvedById: "client-user" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(loadTransferDetail).not.toHaveBeenCalled()
    expect(executeTransferCommand).not.toHaveBeenCalled()
  })
})

describe("inventory history read authorization", () => {
  it("derives the same managed location filter for the workbench and legacy list", async () => {
    mockRequirePermission.mockResolvedValue({
      orgId: "org-session", userId: "manager", roles: [{ code: "location_manager" }],
      isSuperUser: false, permissions: ["TRANSFERS_READ", "inventory.levels.read"],
    })
    const managedSite = { managerId: "manager", isActive: true, deletedAt: null }
    await getTransfers({ organizationId: "org-session" })
    await getStockTransfers({ organizationId: "org-session" })
    expect(mockListStockTransfers).toHaveBeenCalledWith(expect.objectContaining({ managedSite }))
    expect(listStockTransferRecords).toHaveBeenCalledWith("org-session", managedSite)
    mockObserveModuleAccess.mockResolvedValue({ allowed: false })
    await expect(getStockTransfers({ organizationId: "org-session" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(listStockTransferRecords).toHaveBeenCalledTimes(1)
  })

  it("uses RBAC tenant scope and enforced inventory entitlement for every history read", async () => {
    await getTransfers({ organizationId: "org-session" })
    await getInventoryTransactionsMovement({ organizationId: "org-session" })
    await getStockMovementSummary({ organizationId: "org-session" })

    expect(mockRequirePermission).toHaveBeenNthCalledWith(1, "inventory.levels.read", {
      resource: "StockTransferHistory",
      auditAllowed: true,
    })
    expect(mockRequirePermission).toHaveBeenNthCalledWith(2, "inventory.levels.read", {
      resource: "InventoryTransactionHistory",
      auditAllowed: true,
    })
    expect(mockRequirePermission).toHaveBeenNthCalledWith(3, "inventory.levels.read", {
      resource: "InventoryTransactionHistorySummary",
      auditAllowed: true,
    })
    expect(mockObserveModuleAccess).toHaveBeenCalledTimes(3)
    expect(mockObserveModuleAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-session",
        moduleSlug: "inventory",
        mode: "enforce",
        accessIntent: "read",
      }),
    )
    expect(mockListStockTransfers).toHaveBeenCalledWith({
      organizationId: "org-session",
      filters: undefined,
    })
    expect(mockListInventoryTransactionMovements).toHaveBeenCalledWith({
      organizationId: "org-session",
      filters: undefined,
    })
    expect(mockReadStockMovementSummary).toHaveBeenCalledWith({
      organizationId: "org-session",
      filters: {
        itemId: undefined,
        locationId: undefined,
        dateFrom: undefined,
        dateTo: undefined,
      },
    })
  })

  it("does not call history services when permission is denied", async () => {
    mockRequirePermission.mockRejectedValueOnce(new Error("permission denied"))

    await expect(getInventoryTransactionsMovement({ organizationId: "org-session" })).rejects.toThrow(
      "permission denied",
    )

    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
    expect(mockListInventoryTransactionMovements).not.toHaveBeenCalled()
  })

  it("rejects caller organization mismatch before reading history", async () => {
    await expect(getInventoryTransactionsMovement({ organizationId: "other-org" })).rejects.toThrow(
      "Organization mismatch",
    )

    expect(mockObserveModuleAccess).not.toHaveBeenCalled()
    expect(mockListInventoryTransactionMovements).not.toHaveBeenCalled()
  })

  it("does not call history services when the inventory module is unavailable", async () => {
    mockObserveModuleAccess.mockResolvedValueOnce({ allowed: false })

    await expect(getInventoryTransactionsMovement({ organizationId: "org-session" })).rejects.toThrow(
      "Inventory module is not available",
    )

    expect(mockListInventoryTransactionMovements).not.toHaveBeenCalled()
  })
})

it("scopes the transfer history query to both endpoints of the branch manager's site responsibility", async () => {
  mockRequirePermission.mockResolvedValue({ userId: "manager", orgId: "org-session", roles: [{ code: "branch_manager" }], permissions: ["inventory.levels.read"], isSuperUser: false })
  await getTransfers({ organizationId: "org-session", filters: { page: 2 } })
  expect(mockListStockTransfers).toHaveBeenCalledWith({
    organizationId: "org-session", filters: { page: 2 },
    managedSite: { managerId: "manager", isActive: true, deletedAt: null },
  })
})
