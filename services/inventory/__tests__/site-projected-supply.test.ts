/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { readSiteProjectedSupply } from "../site-projected-supply.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ evaluateModuleAccessInTx: jest.fn() }))
const query = { organizationId: "org", itemId: "item", locationId: "site" }
const scope = { organizationId: "org", actorId: "viewer", sessionId: "session", sessionToken: "token" }
const d = (n: number) => new Prisma.Decimal(n)
const snapshot = {
  available: d(1.2), reserved: d(1), transfer: d(0.1), transferUncertain: d(2), due: d(0.2),
  accepted: d(7), held: d(4), rejected: d(2), overdue: d(0.1), unassigned: d(3), total: 2, rows: [
    { kind: "TRANSFER", linkId: "transfer/id", quantity: 0.1 },
    { kind: "GOODS_RECEIPT", linkId: null, quantity: 2 },
  ],
}
const defaultActor = {
  isActive: true, isVerified: true, emailVerified: true, isLocked: false, lockedUntil: null,
  organization: { timezone: "Africa/Douala" }, roles: [{ code: "administrator", permissions: ["inventory.levels.read", "purchases.orders.read"] }],
}
const original = process.env.SITE_SUPPLY_PROJECTION_ENABLED
afterAll(() => {
  if (original === undefined) delete process.env.SITE_SUPPLY_PROJECTION_ENABLED
  else process.env.SITE_SUPPLY_PROJECTION_ENABLED = original
})
function transaction() {
  const tx = {
    user: { findFirst: jest.fn().mockResolvedValue(defaultActor) },
    location: { findFirst: jest.fn().mockResolvedValue({ id: "site" }) },
    item: { findFirst: jest.fn().mockResolvedValue({ id: "item" }) }, $queryRaw: jest.fn().mockResolvedValue([snapshot]),
  }
  ;(db.$transaction as jest.Mock).mockImplementation(run => run(tx))
  return tx
}
beforeEach(() => {
  jest.clearAllMocks()
  process.env.SITE_SUPPLY_PROJECTION_ENABLED = "true"
  ;(evaluateModuleAccessInTx as jest.Mock).mockResolvedValue({ allowed: true })
})

it("uses exact decimal quantities and excludes held, rejected, overdue subsets and uncertain transit from the projected sum", async () => {
  const tx = transaction()
  const result = await readSiteProjectedSupply(query, scope)
  expect(result.summary).toMatchObject({ available: 1.2, reserved: 1, transferInTransit: 0.1, purchaseDue: 0.2,
    projectedAvailable: 1.5, uncertain: 5 })
  expect(result.rows.map(row => row.href)).toEqual(["/dashboard/inventory/transfers/transfer%2Fid", null])
  expect(tx.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ organizationId: scope.organizationId, sessions: { some: {
      id: scope.sessionId, userId: scope.actorId, token: scope.sessionToken, expiresAt: { gt: expect.any(Date) },
    } } }),
  }))
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" })
})

it("keeps missing starting stock unknown and preserves known inbound", async () => {
  const tx = transaction()
  tx.$queryRaw.mockResolvedValue([{ ...snapshot, available: null, reserved: null }])
  expect((await readSiteProjectedSupply(query, scope)).summary).toMatchObject({ available: null, reserved: null, purchaseDue: 0.2, projectedAvailable: null })
})

it.each(["missing grant", "purchasing module denied"])("omits purchasing evidence from the database statement when %s", async mode => {
  const tx = transaction()
  if (mode === "missing grant") tx.user.findFirst.mockResolvedValue({ ...defaultActor,
    roles: [{ code: "planner", permissions: ["inventory.levels.read"] }] })
  else (evaluateModuleAccessInTx as jest.Mock).mockImplementation((_tx, input) => ({ allowed: input.moduleSlug !== "purchasing" }))
  const result = await readSiteProjectedSupply(query, scope)
  expect(result.purchaseVisible).toBe(false)
  expect(result.summary).toMatchObject({ purchaseDue: null, rejected: null, held: null, projectedAvailable: null })
  const statement = tx.$queryRaw.mock.calls[0].slice(1).find((part: unknown) => part && typeof part === "object" && "sql" in part && String(part.sql).includes("purchase_order_lines"))
  expect(statement).toBeUndefined()
})

it("enforces managed sites before reading balances and rejects revoked sessions", async () => {
  const tx = transaction()
  tx.user.findFirst.mockResolvedValue({ ...defaultActor, roles: [{ code: "planner", permissions: ["inventory.levels.read"] }] })
  tx.location.findFirst.mockResolvedValue(null)
  await expect(readSiteProjectedSupply(query, scope)).rejects.toThrow()
  expect(tx.location.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "site", managerId: scope.actorId }) }))
  tx.user.findFirst.mockResolvedValue(null)
  await expect(readSiteProjectedSupply(query, scope)).rejects.toThrow()
  expect(tx.$queryRaw).not.toHaveBeenCalled()
})

it("rejects out-of-scope tenants, oversized or invalid pages and a paused read before querying stock", async () => {
  transaction()
  await expect(readSiteProjectedSupply(query, { ...scope, organizationId: "other" })).rejects.toThrow()
  await expect(readSiteProjectedSupply({ ...query, pageSize: 51 }, scope)).rejects.toThrow()
  await expect(readSiteProjectedSupply({ ...query, page: -1 }, scope)).rejects.toThrow()
  delete process.env.SITE_SUPPLY_PROJECTION_ENABLED
  await expect(readSiteProjectedSupply(query, scope)).rejects.toThrow("paused")
  expect(db.$transaction).not.toHaveBeenCalled()
})
