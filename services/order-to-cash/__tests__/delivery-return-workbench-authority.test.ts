import type { Prisma } from "@prisma/client"
import { authorizeDeliveryInTx, hasDeliveryModuleAccessInTx } from "../delivery-authority"
import { readDeliveryReturnWorkbench } from "../delivery-return-workbench.service"

jest.mock("@/prisma/db", () => ({ db: {} }))
jest.mock("../delivery-authority", () => ({ authorizeDeliveryInTx: jest.fn(), hasDeliveryModuleAccessInTx: jest.fn() }))

const actor = { organizationId: "org", actorId: "operator", sessionId: "session", sessionToken: "token" }
const scope = { salesOrderId: "order", locationId: "site" }
const installed = { charges: true, chargedBilling: true, creditReady: true, returnRevisionReady: true, returns: true }
const raw = jest.fn()
const tx = { $queryRaw: raw } as unknown as Prisma.TransactionClient

beforeEach(() => {
  jest.resetAllMocks()
  raw.mockResolvedValueOnce([{ status: "DRAFT" }]).mockResolvedValueOnce([installed]).mockImplementation(async (sql: TemplateStringsArray) =>
    sql.join("?").includes(" AS id") ? [{ id: null }] : [])
})

it("locks the sales reader once and separately checks only the operation modules their role can use", async () => {
  const permissions = ["sales.orders.read", "sales.orders.update", "inventory.levels.adjust", "accounting.journal.post"]
  jest.mocked(authorizeDeliveryInTx).mockResolvedValue({ permissions, siteScope: null })
  jest.mocked(hasDeliveryModuleAccessInTx).mockResolvedValue(false)
  await expect(readDeliveryReturnWorkbench(actor, scope, tx)).resolves.toMatchObject({ canReceive: false, canApproveCharges: false, returns: [], eligibleLines: [] })
  expect(authorizeDeliveryInTx).toHaveBeenCalledTimes(1)
  expect(authorizeDeliveryInTx).toHaveBeenCalledWith(tx, actor, "sales.orders.read", scope.locationId, "read")
  expect(jest.mocked(hasDeliveryModuleAccessInTx).mock.calls).toEqual([
    [tx, actor, permissions, "inventory.levels.adjust", "read"],
    [tx, actor, permissions, "accounting.journal.post", "read"],
  ])
})

it("retains the tenant and site denial and never checks sensitive modules for a read-only role", async () => {
  jest.mocked(authorizeDeliveryInTx).mockRejectedValueOnce(new Error("Access denied")).mockResolvedValueOnce({ permissions: ["sales.orders.read"], siteScope: null })
  await expect(readDeliveryReturnWorkbench(actor, scope, tx)).rejects.toThrow("Access denied")
  expect(raw).not.toHaveBeenCalled()
  await expect(readDeliveryReturnWorkbench(actor, scope, tx)).resolves.toMatchObject({ canReceive: false, canPrepareCharges: false, canApproveCredit: false, chargePlans: [], returns: [] })
  expect(hasDeliveryModuleAccessInTx).not.toHaveBeenCalled()
})
