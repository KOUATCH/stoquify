/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { readBranchReplenishment } from "../branch-replenishment.service"
import { reviewSiteShortageInTx } from "../site-shortage-review.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ evaluateModuleAccessInTx: jest.fn() }))

const decimal = (value: number) => new Prisma.Decimal(value)
const scope = { organizationId: "tenant", actorId: "planner", sessionId: "session", sessionToken: "token" }
const destination = { id: "branch", name: "Central" }
const flags = ["BRANCH_REPLENISHMENT_REVIEW_ENABLED", "SITE_SHORTAGE_POLICY_ENABLED", "SITE_SUPPLY_PROJECTION_ENABLED"] as const
const oldFlags = Object.fromEntries(flags.map(flag => [flag, process.env[flag]]))
const permissions = ["inventory.items.read", "inventory.levels.read", "inventory.replenishment.manage", "purchases.orders.read"]
const actor = { isActive: true, isVerified: true, emailVerified: true, isLocked: false, lockedUntil: null,
  organization: { timezone: "Africa/Douala", currency: "XAF" }, roles: [{ code: "branch_manager", permissions }] }

function fixture(count = 100) {
  const products = Array.from({ length: count }, (_, i) => ({
    id: `item-${String(i).padStart(3, "0")}`, sku: `SKU-${i}`, nameEn: `Item ${i}`, nameFr: null,
    unit: { symbol: "pc", isActive: true, organizationId: scope.organizationId }, reorderLevel: decimal(8), reorderQuantity: null,
    trackSerialNumbers: false, trackBatches: false, trackExpiry: false,
  }))
  const levels = products.slice(1).map(item => ({ id: `level-${item.id}`, itemId: item.id, version: 1,
    reorderPoint: decimal(0), reorderPointMode: "INHERIT" as const, reorderPointRevision: 1 }))
  const supply = products.map((item, i) => ({
    itemId: item.id, evidenceRevision: `evidence-${i}`, available: i === 0 ? null : decimal(i === 1 ? 2 : 10),
    reserved: i === 0 ? null : decimal(1), transfer: decimal(1), transferUncertain: decimal(0),
    due: decimal(2), accepted: decimal(0), held: decimal(0), rejected: decimal(0),
    overdue: decimal(0), unassigned: decimal(0), total: 0, supplyAfterCutoff: decimal(0), rows: [],
  }))
  const tx = {
    user: { findFirst: jest.fn().mockResolvedValue(actor) },
    location: { findMany: jest.fn().mockResolvedValue([destination]), findFirst: jest.fn().mockResolvedValue(destination) },
    item: { findMany: jest.fn().mockResolvedValue(products), findFirst: jest.fn().mockResolvedValue(products[1]),
      findFirstOrThrow: jest.fn().mockResolvedValue(products[1]) },
    inventoryLevel: { findMany: jest.fn().mockResolvedValue(levels), findUnique: jest.fn().mockResolvedValue(levels[0]) },
    $queryRaw: jest.fn().mockResolvedValue(supply),
  }
  jest.mocked(db.$transaction).mockImplementation((run: unknown) => (run as (client: unknown) => unknown)(tx) as never)
  return { tx, products, supply }
}

beforeEach(() => {
  jest.clearAllMocks()
  for (const flag of flags) process.env[flag] = "true"
  jest.mocked(evaluateModuleAccessInTx).mockResolvedValue({ allowed: true } as never)
})
afterAll(() => {
  for (const flag of flags) {
    if (oldFlags[flag] === undefined) delete process.env[flag]
    else process.env[flag] = oldFlags[flag]
  }
})

it("accounts for all 100 selected products including missing balances, with a single set-based supply query", async () => {
  const { tx, products, supply } = fixture()
  const result = await readBranchReplenishment({ locationId: "branch", itemIds: products.map(item => item.id) }, scope)
  expect(result.rows).toHaveLength(100)
  expect(result.counts).toMatchObject({ MISSING_SITE_LEVEL: 1, SHORTFALL: 1, COVERED: 98 })
  expect(result.rows[0].review).toMatchObject({ available: null, projectedAvailable: null, shortfall: null })
  expect(result.rows[1].review).toMatchObject({ available: 2, reserved: 1, projectedAvailable: 5, shortfall: 3 })
  expect(tx.inventoryLevel.findMany).toHaveBeenCalledTimes(1)
  expect(tx.item.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100, where: expect.objectContaining({ organizationId: "tenant" }) }))
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
  expect(tx.$queryRaw.mock.calls[0][0].join("")).toContain("CROSS JOIN LATERAL")

  tx.$queryRaw.mockResolvedValueOnce([supply[1]])
  const native = await reviewSiteShortageInTx(tx as unknown as Prisma.TransactionClient, {
    organizationId: scope.organizationId, itemId: products[1].id, locationId: destination.id,
  }, scope)
  expect(result.rows[1].review.revision).toBe(native.revision)
})

it("returns a cursor after 100 catalogue rows and does not project the extra sentinel", async () => {
  const { tx, products } = fixture(101)
  const review = await readBranchReplenishment({ locationId: "branch" }, scope)
  expect(review.rows).toHaveLength(100)
  expect(review.next).toBe(products[99].id)
  expect(tx.item.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 101, orderBy: { id: "asc" } }))
  expect(tx.inventoryLevel.findMany.mock.calls[0][0].where.itemId.in).toHaveLength(100)
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
})

it("keeps purchasing unknown and never queries it after access is revoked", async () => {
  const { tx } = fixture(2)
  jest.mocked(evaluateModuleAccessInTx).mockImplementation(async (_tx, request) => ({ allowed: request.moduleSlug === "inventory" }) as never)
  const review = await readBranchReplenishment({ locationId: "branch" }, scope)
  expect(review.rows[1].review).toMatchObject({ state: "PURCHASING_UNAVAILABLE", purchaseDue: null, projectedAvailable: null })
  expect(review.rows[1].supplyAfterCutoff).toBeNull()
  expect(review.groups).toEqual([])
  expect(tx.$queryRaw.mock.calls[0].slice(1).filter((fragment: unknown) => fragment && typeof fragment === "object" && "sql" in fragment)
    .map((fragment: { sql: string }) => fragment.sql).join(" ")).not.toContain("purchase_order_lines")
})

it.each(["foreign", "inactive"])("keeps the review but holds a shortage with a %s unit", async reason => {
  const { products, tx } = fixture(2)
  products[1].unit = { symbol: "private-unit", isActive: reason !== "inactive", organizationId: reason === "foreign" ? "other-tenant" : scope.organizationId }
  const review = await readBranchReplenishment({ locationId: "branch" }, scope)
  expect(review.rows[1]).toMatchObject({ unit: null, proposal: null, exceptions: ["NO_SOURCE"], review: { state: "SHORTFALL" } })
  expect(review.groups).toEqual([])
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
})

it("denies a foreign location before product data and rejects duplicate cohort IDs", async () => {
  const { tx } = fixture()
  tx.location.findFirst.mockResolvedValueOnce(null)
  await expect(readBranchReplenishment({ locationId: "foreign" }, scope)).rejects.toThrow("site is unavailable")
  expect(tx.location.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "foreign", managerId: "planner", organizationId: "tenant" }),
  }))
  expect(tx.item.findMany).not.toHaveBeenCalled()
  await expect(readBranchReplenishment({ locationId: "branch", itemIds: ["id", "id"] }, scope)).rejects.toThrow()
  delete process.env.BRANCH_REPLENISHMENT_REVIEW_ENABLED
  await expect(readBranchReplenishment({ locationId: "branch" }, scope)).rejects.toThrow("paused")
  expect(tx.$queryRaw).not.toHaveBeenCalled()
})
