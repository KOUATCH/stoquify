import { createHash, randomBytes } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { authorizeDeliveryInTx } from "../delivery-authority"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { lockTradeQuoteInTx } from "../trade-quote.service"
import { quoteAuthorityInTx, recheckTradePricingInTx } from "../trade-quote-pricing.service"
import {
  exchangeQuoteInvitationInTx, issueQuoteInvitationInTx, respondToQuoteInTx,
} from "../trade-buyer-session.service"

jest.mock("server-only", () => ({}))
jest.mock("../delivery-authority", () => ({ authorizeDeliveryInTx: jest.fn() }))
jest.mock("../trade-quote.service", () => ({ lockTradeQuoteInTx: jest.fn() }))
jest.mock("../trade-quote-pricing.service", () => ({ quoteAuthorityInTx: jest.fn(), recheckTradePricingInTx: jest.fn() }))
jest.mock("@/services/modules/transformation-access.service", () => ({ isTransformationEnabledInTx: jest.fn() }))

const key = { organizationId: "org", locationId: "site", quoteId: "offer", version: 2 }
const unavailable = { status: "unavailable" }
const credential = () => randomBytes(32).toString("base64url")
const digest = (s: string) => createHash("sha256").update(s).digest("hex")
const invite = { ...key, invitation: credential(), proof: credential() }
const response = { ...key, session: credential(), decision: "ACCEPT" as const, commandId: "accept" }
const query = jest.fn()
const execute = jest.fn()
const tx = { $queryRaw: query, $executeRaw: execute } as unknown as Prisma.TransactionClient
const head = { version: 2, locationId: key.locationId, actorId: "seller", customerId: "customer" }
const expiresAt = new Date(Date.now() + 60000)
beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(isTransformationEnabledInTx).mockResolvedValue(true)
  jest.mocked(lockTradeQuoteInTx).mockResolvedValue(head)
  jest.mocked(quoteAuthorityInTx).mockResolvedValue({ revision: 1, expiresAt, revokedAt: null })
  jest.mocked(recheckTradePricingInTx).mockResolvedValue({
    pricingHash: "current", validUntil: expiresAt,
    pricingSnapshot: {} as Awaited<ReturnType<typeof recheckTradePricingInTx>>["pricingSnapshot"],
  })
  query.mockResolvedValueOnce([{ email: "buyer@example.invalid", assignment: "a", assignmentVersion: "1", customerVersion: "2" }])
    .mockResolvedValueOnce([{ expiresAt, approvedBy: "reviewer", pricingHash: "current", authorityRevision: 1 }])
})

it("cannot revive an old approval by giving the reviewer a new grant", async () => {
  jest.mocked(quoteAuthorityInTx).mockResolvedValueOnce({ revision: 2, expiresAt, revokedAt: null })
  expect(await respondToQuoteInTx(tx, response)).toEqual(unavailable)
  expect(execute).not.toHaveBeenCalled()
})

it("refuses a session if the approved price no longer matches", async () => {
  jest.mocked(recheckTradePricingInTx).mockResolvedValueOnce({
    pricingHash: "changed", validUntil: expiresAt,
    pricingSnapshot: {} as Awaited<ReturnType<typeof recheckTradePricingInTx>>["pricingSnapshot"],
  })
  expect(await respondToQuoteInTx(tx, response)).toEqual(unavailable)
  expect(execute).not.toHaveBeenCalled()
})

it("checks seller authority before looking up a buyer", async () => {
  jest.mocked(authorizeDeliveryInTx).mockRejectedValueOnce(new Error("denied"))
  await expect(issueQuoteInvitationInTx(tx, { ...key, actorId: "staff", sessionId: "id", sessionToken: "token" })).rejects.toThrow("denied")
  expect(query).not.toHaveBeenCalled()
})

it("requires both branch capabilities", async () => {
  jest.mocked(isTransformationEnabledInTx).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  expect(await exchangeQuoteInvitationInTx(tx, invite)).toEqual(unavailable)
  expect(lockTradeQuoteInTx).not.toHaveBeenCalled()
})

it("cannot exchange a forwarded invitation without the separate proof", async () => {
  query.mockResolvedValueOnce([])
  expect(await exchangeQuoteInvitationInTx(tx, invite)).toEqual(unavailable)
  expect(execute).not.toHaveBeenCalled()
})

it("stores only digests of credentials", async () => {
  query.mockResolvedValueOnce([{ expiresAt }])
  execute.mockResolvedValueOnce(1)
  const result = await exchangeQuoteInvitationInTx(tx, invite)
  if (result.status !== "verified") throw Error("Expected a verified exchange")
  const calls = JSON.stringify([query.mock.calls, execute.mock.calls])
  for (const secret of [invite.invitation, invite.proof, result.session]) {
    expect(calls).toContain(digest(secret))
    expect(calls).not.toContain(secret)
  }
})

it.each([{ version: 3 }, { locationId: "other" }])("hides superseded and reassigned offers", async change => {
  jest.mocked(lockTradeQuoteInTx).mockResolvedValueOnce({ ...head, ...change })
  expect(await respondToQuoteInTx(tx, response)).toEqual(unavailable)
  expect(query).not.toHaveBeenCalled()
})

it("rechecks expiration after the grant lock", async () => {
  query.mockResolvedValueOnce([{ inviteHash: "digest" }]).mockResolvedValueOnce([])
  expect(await respondToQuoteInTx(tx, response)).toEqual(unavailable)
  expect(execute).not.toHaveBeenCalled()
})

it("returns only a receipt for the exact eligible retry", async () => {
  query.mockResolvedValueOnce([{ inviteHash: "digest" }]).mockResolvedValueOnce([{ id: "digest" }])
    .mockResolvedValueOnce([{ receiptId: "original" }])
  execute.mockResolvedValueOnce(0)
  expect(await respondToQuoteInTx(tx, response)).toEqual({ status: "recorded", receiptId: "original" })
  expect(query.mock.calls.at(-1)).toEqual(expect.arrayContaining([key.organizationId, key.quoteId, key.version,
    "digest", response.commandId, response.decision]))
})
