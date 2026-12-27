"use server"

import { protect } from "@/services/_shared/protect"
import { commercialAgentActor } from "@/services/commercial-agents/commercial-agent-access"
import { commercialAgentFinancePermissions as finance } from "@/services/commercial-agents/commercial-agent-finance.contracts"
import { readAgentControl, requestAgentControl, reviewAgentControl } from "@/services/commercial-agents/commercial-agent-control"

function options(surface: string, write = false) {
  return {
    permission: finance.read, auditResource: surface, ...(write ? { freshAuth: { maxAgeSeconds: 300 } } : {}),
    module: { moduleSlug: "commercial_agents" as const, surface, accessIntent: write ? "write" as const : "read" as const, mode: "enforce" as const },
  }
}
const load = protect(options("commercial-agents.finance.controls"), async (input: unknown, ctx) =>
  readAgentControl(await commercialAgentActor(ctx), input))
const request = protect(options("commercial-agents.finance.controls.request", true), async (input: unknown, ctx) =>
  requestAgentControl(await commercialAgentActor(ctx), input))
const review = protect(options("commercial-agents.finance.controls.review", true), async (input: unknown, ctx) =>
  reviewAgentControl(await commercialAgentActor(ctx), input))

export async function loadAgentFinanceControl(input: unknown) { return load(input) }
export async function requestAgentFinanceControl(input: unknown) { return request(input) }
export async function reviewAgentFinanceControl(input: unknown) { return review(input) }
