import type { Prisma } from "@prisma/client"
import {
  getTradeQuoteWorkbenchInTx, loseTradeQuoteInTx, quoteState, reviewWorkbenchQuoteInTx,
} from "../trade-quote-workbench.service"

jest.mock("@/prisma/db", () => ({ db: {} }))
jest.mock("../delivery-authority", () => ({
  readDeliveryActorInTx: jest.fn(async () => ({ permissions: ["sales.orders.read", "sales.orders.update"], siteScope: null })),
  authorizeDeliveryInTx: jest.fn(async () => ({})),
}))
jest.mock("@/services/modules/transformation-access.service", () => ({ isTransformationEnabledInTx: jest.fn(async () => true) }))

const now = new Date("2030-01-01T00:00:00Z")
const approved = { priced: true, revoked: false, expiresAt: new Date("2030-01-03T00:00:00Z"), decision: null, lossReason: null }

it("reminds staff only for open approvals in the next 48 hours", () => {
  expect(quoteState(approved, now)).toEqual({ stage: "APPROVED", expiringSoon: true })
  expect(quoteState({ ...approved, expiresAt: new Date("2030-01-03T00:00:01Z") }, now).expiringSoon).toBe(false)
  expect(quoteState(approved, approved.expiresAt)).toEqual({ stage: "EXPIRED", expiringSoon: false })
  expect(quoteState({ ...approved, expiresAt: null }, now).stage).toBe("PENDING")
  expect(quoteState({ ...approved, priced: false }, now).stage).toBe("REPRICE")
})

it.each([
  [{ revoked: true }, "REVOKED"],
  [{ decision: "ACCEPT" }, "ACCEPTED"],
  [{ decision: "DECLINE" }, "DECLINED"],
  [{ decision: "REQUEST_CHANGE" }, "CHANGES_REQUESTED"],
  [{ revoked: true, decision: "DECLINE", lossReason: "PRICE" }, "LOST"],
] as const)("suppresses reminders after disposition %s", (change, stage) => {
  expect(quoteState({ ...approved, ...change }, now)).toEqual({ stage, expiringSoon: false })
})

const actor = { actorId: "seller", sessionId: "s", sessionToken: "t", organizationId: "org", locationId: "site" }
const target = { ...actor, quoteId: "q", version: 2 }
const loss = { ...target, commandId: "lost", reason: "PRICE" as const }
const priorSwitch = process.env.STOQUIFY_TRANSFORMATION_ENABLED

function fixture() {
  const query = jest.fn(), execute = jest.fn()
  const tx = { $queryRaw: query, $executeRaw: execute } as unknown as Prisma.TransactionClient
  return { tx, query, execute }
}

beforeEach(() => { process.env.STOQUIFY_TRANSFORMATION_ENABLED = "1" })
afterEach(() => {
  if (priorSwitch === undefined) delete process.env.STOQUIFY_TRANSFORMATION_ENABLED
  else process.env.STOQUIFY_TRANSFORMATION_ENABLED = priorSwitch
})

it("does not query the workbench with the runtime switch off", async () => {
  delete process.env.STOQUIFY_TRANSFORMATION_ENABLED
  const { tx, query } = fixture()
  await expect(getTradeQuoteWorkbenchInTx(tx, actor)).rejects.toThrow()
  expect(query).not.toHaveBeenCalled()
})

it("never selects another site when the requested branch is not authorized", async () => {
  const { tx, query } = fixture()
  query.mockResolvedValueOnce([{ id: "another", name: "Other", propose: true, approve: true }])
  await expect(getTradeQuoteWorkbenchInTx(tx, actor)).rejects.toThrow()
  expect(query).toHaveBeenCalledTimes(1)
})

it("does not expose a private review to its own author", async () => {
  const { tx, query } = fixture()
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([target])
  await expect(reviewWorkbenchQuoteInTx(tx, target)).rejects.toThrow()
  expect(query).toHaveBeenCalledTimes(2)
})

it("denies a loss against someone else's quote", async () => {
  const { tx, query, execute } = fixture()
  query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...target, actorId: "other" }])
  await expect(loseTradeQuoteInTx(tx, loss)).rejects.toThrow()
  expect(execute).not.toHaveBeenCalled()
})
