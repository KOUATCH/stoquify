/** @jest-environment node */
import { db } from "@/prisma/db"
import { siteShortagePolicyEnabled } from "../site-shortage-feature"
import { setSiteReorderPointInOrganization } from "../site-reorder-point.service"

jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("../site-shortage-feature", () => ({ siteShortagePolicyEnabled: jest.fn() }))

const input = { actorId: "planner", organizationId: "tenant", levelId: "level", expectedRevision: 0, requestId: "req" }
beforeEach(() => {
  jest.clearAllMocks()
  ;(siteShortagePolicyEnabled as jest.Mock).mockReturnValue(true)
})

it.each(["-1", "0.0005", "1e2", "NaN", "1000000000", "", " 5"])("rejects invalid site threshold %j before a transaction", async reorderPoint => {
  await expect(setSiteReorderPointInOrganization({ ...input, mode: "OVERRIDE", reorderPoint })).rejects.toMatchObject({ name: "ZodError" })
  expect(db.$transaction).not.toHaveBeenCalled()
})

it("requires distinct reviewed inputs for override and inheritance", async () => {
  await expect(setSiteReorderPointInOrganization({ ...input, mode: "OVERRIDE" })).rejects.toMatchObject({ name: "ZodError" })
  await expect(setSiteReorderPointInOrganization({ ...input, mode: "INHERIT", reorderPoint: "0" })).rejects.toMatchObject({ name: "ZodError" })
  await expect(setSiteReorderPointInOrganization({ ...input, expectedRevision: -1, mode: "INHERIT" })).rejects.toMatchObject({ name: "ZodError" })
  expect(db.$transaction).not.toHaveBeenCalled()
})

it("pauses policy writes without touching history when the feature is off", async () => {
  ;(siteShortagePolicyEnabled as jest.Mock).mockReturnValue(false)
  await expect(setSiteReorderPointInOrganization({ ...input, mode: "INHERIT" })).rejects.toMatchObject({ code: "BUSINESS_RULE_VIOLATION" })
  expect(db.$transaction).not.toHaveBeenCalled()
})
