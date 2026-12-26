/** @jest-environment node */
import { NextRequest } from "next/server"
import { POST } from "../route"
import { GET } from "../../../quote-response/route"
import { openBuyerQuote, useBuyerQuote } from "@/services/order-to-cash/trade-quote-response.service"

jest.mock("@/services/order-to-cash/trade-quote-response.service", () => ({
  openBuyerQuote: jest.fn(), useBuyerQuote: jest.fn(),
}))
const origin = "https://merchant.test"
const token = "a".repeat(43)
const proof = "b".repeat(43)
const session = "c".repeat(43)
const body = { action: "verify", invitation: token, proof }
const headers = { origin, "sec-fetch-site": "same-origin", "content-type": "application/json", "x-quote-request": "1" }
function submit(input: object, extra = {}) {
  return POST(new NextRequest(origin + "/api/quote-response", {
    method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(input),
  }))
}
const previous = process.env
beforeEach(() => {
  jest.resetAllMocks()
  process.env = { ...previous, STOQUIFY_TRANSFORMATION_ENABLED: "1", STOQUIFY_QUOTE_ORIGIN: origin,
    STOQUIFY_QUOTE_VERIFICATION: "in_person" }
})
afterEach(() => { process.env = previous })

it("renders only an anonymous, non-cacheable GET without consuming an invitation", async () => {
  const response = GET()
  expect(response.headers.get("Cache-Control")).toContain("no-store")
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer")
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'")
  expect(await response.text()).not.toMatch(/customerName|merchantName|analytics|https?:\/\//)
  expect(openBuyerQuote).not.toHaveBeenCalled()
})

it.each([{ origin: "https://another.test" }, { "sec-fetch-site": "same-site" },
  { "content-type": "text/plain" }, { "x-quote-request": "" }, { "content-length": "2000" }])(
  "denies untrusted requests before lookup %j", async extra => {
    expect((await submit(body, extra)).status).toBe(403)
    expect(openBuyerQuote).not.toHaveBeenCalled()
  })

it("denies disabled policy, client-supplied identity, malformed proof and changed destination", async () => {
  for (const extra of [{ organizationId: "org" }, { version: 1 }, { verified: true }, { email: "buyer@example.invalid" }, { proof: token.slice(1) }]) {
    expect((await submit({ ...body, ...extra })).status).toBe(403)
  }
  delete process.env.STOQUIFY_QUOTE_VERIFICATION
  expect((await submit(body)).status).toBe(403)
  expect(openBuyerQuote).not.toHaveBeenCalled()
})

it("only places the opaque session in a short secure host cookie", async () => {
  const view = { quote: { version: 1 }, remaining: 44000, viewKey: "check" }
  jest.mocked(openBuyerQuote).mockResolvedValueOnce({ ...view, session } as NonNullable<Awaited<ReturnType<typeof openBuyerQuote>>>)
  const response = await submit(body)
  expect(await response.json()).toEqual(view)
  expect(response.cookies.get("__Host-stoquify-quote")).toMatchObject({
    value: session, maxAge: 44, sameSite: "strict", secure: true, httpOnly: true, path: "/",
  })
  expect(response.headers.get("Cache-Control")).toContain("no-store")
})

it("returns a retryable failure without exposing an uncertain transaction", async () => {
  jest.mocked(useBuyerQuote).mockRejectedValueOnce(new Error("internal"))
  const response = await submit({ action: "respond", decision: "REQUEST_CHANGE",
    commandId: "3f5e8c04-e9d7-4aa7-8684-9535e9d3e93a" })
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({ unavailable: true })
  expect(response.headers.has("set-cookie")).toBe(false)
})

it("rejects arbitrary decisions and keeps errors and failed verification indistinguishable", async () => {
  jest.mocked(openBuyerQuote).mockRejectedValueOnce(new Error("private"))
  for (const input of [body, body, { action: "respond", decision: "PAY", commandId: "1" }]) {
    const response = await submit(input)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ unavailable: true })
    expect(response.headers.has("set-cookie")).toBe(false)
  }
  expect(useBuyerQuote).not.toHaveBeenCalled()
})
