import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { trafficIdentity } from "@/lib/security/traffic-limiter"
import { quoteResponseOrigin } from "@/services/order-to-cash/trade-quote-policy"
import { openBuyerQuote, useBuyerQuote as handleBuyerQuoteCommand } from "@/services/order-to-cash/trade-quote-response.service"

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const command = z.union([
  z.object({ action: z.literal("verify"), invitation: token, proof: token }).strict(),
  z.object({ action: z.enum(["read", "close"]) }).strict(),
  z.object({ action: z.literal("respond"), decision: z.enum(["ACCEPT", "DECLINE", "REQUEST_CHANGE"]),
    commandId: z.string().uuid() }).strict(),
])
const name = "__Host-stoquify-quote"
const cookie = { secure: true, httpOnly: true, sameSite: "strict", path: "/" } as const
const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow, noarchive" }
const denied = () => NextResponse.json({ unavailable: true }, { headers, status: 403 })

export async function POST(request: NextRequest) {
  const origin = quoteResponseOrigin()
  const h = request.headers
  if (!origin || h.get("origin") !== origin || h.get("sec-fetch-site") !== "same-origin" ||
      h.get("content-type") !== "application/json" || request.nextUrl.search ||
      h.get("x-quote-request") !== "1" || Number(h.get("content-length")) > 1024) return denied()
  let responding = false
  try {
    const raw = await request.text()
    if (raw.length > 1024) return denied()
    const input = command.parse(JSON.parse(raw))
    if (input.action === "verify") {
      const trusted = process.env.STOQUIFY_TRAFFIC_IP_HEADER
      const result = await openBuyerQuote(input.invitation, input.proof, trusted ? trafficIdentity(h, trusted) : "unknown")
      if (!result) return denied()
      const { session, ...view } = result
      const response = NextResponse.json(view, { headers })
      response.cookies.set(name, session, { ...cookie, maxAge: Math.ceil(result.remaining / 1000) })
      return response
    }
    responding = input.action === "respond"
    const result = await handleBuyerQuoteCommand(request.cookies.get(name)?.value ?? "", h.get("x-quote-view") ?? "", input)
    if (!result) return denied()
    const response = NextResponse.json(result, { headers })
    if (input.action === "close") response.cookies.set(name, "", { ...cookie, maxAge: 0 })
    return response
  } catch {
    if (responding) return NextResponse.json({ unavailable: true }, { headers, status: 503 })
    return denied()
  }
}
