/** @jest-environment node */
import { assertTransferSiteAuthorityInTx, transferSiteWhere } from "../transfer-site-authority"

jest.mock("@/prisma/db", () => ({ db: {} }))

const account = (code: string, permissions: string[]) => ({
  isActive: true, isVerified: true, emailVerified: true, isLocked: false, lockedUntil: null, roles: [{ code, permissions }],
})
const check = (tx: any, side: "source" | "destination" | "either") =>
  assertTransferSiteAuthorityInTx(tx, "org", "actor", "site-a", "site-b", side)

it("keeps tenant-wide warehouse grants and canonical tenant administrators eligible at either site", () => {
  expect(transferSiteWhere({ userId: "actor", roles: [{ code: "warehouse" }], isSuperUser: false })).toBeNull()
  expect(transferSiteWhere({ userId: "actor", roles: [{ code: "ADMIN" }, { code: "branch_manager" }], isSuperUser: false })).toBeNull()
  expect(transferSiteWhere({ userId: "actor", roles: [{ code: "location_manager" }], isSuperUser: false })).toEqual({
    managerId: "actor", isActive: true, deletedAt: null,
  })
})

it("rechecks site assignment under lock and rejects the command after reassignment", async () => {
  const tx = { user: { findFirst: jest.fn().mockResolvedValue(account("branch_manager", ["inventory.stock.transfer"])) },
    $queryRaw: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "site-a" }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]) }
  await expect(check(tx, "source")).resolves.toBeUndefined()
  expect(tx.$queryRaw.mock.calls[2][0].values).toEqual(["site-a", "org", "actor"])
  await expect(check(tx, "destination")).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(tx.$queryRaw.mock.calls[5][0].values).toEqual(["site-b", "org", "actor"])
})

it("rechecks a revoked grant before a replay or new write even for an unrestricted warehouse operator", async () => {
  const tx = { user: { findFirst: jest.fn().mockResolvedValue(account("warehouse", ["inventory.levels.read"])) },
    $queryRaw: jest.fn().mockResolvedValue([]) }
  await expect(check(tx, "source")).rejects.toMatchObject({ code: "FORBIDDEN" })
  await expect(check(tx, "either")).resolves.toBeUndefined()
})
