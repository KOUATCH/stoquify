import { db } from "@/prisma/db"
import type { CommercialAgentActor } from "../commercial-agent-access"
import { listAgentReversals, requestAgentReversal, reviewAgentReversal } from "../commercial-agent-reversal"
import { agentTestActor } from "./commercial-agent-actor.fixture"

export const reversalGrants = ["COMMERCIAL_AGENTS_READ", "AGENT_TRANSACTIONS_RECONCILE", "inventory.transfer.approve",
  "accounting.journal.read", "accounting.journal.post", "accounting.journal.reverse", "commercial-agents.finance.reconcile"]

export async function createController(organizationId: string) {
  const actor = await agentTestActor(organizationId, "controller")
  await db.role.update({ where: { organizationId_code: { organizationId, code: "CONTROLLER" } }, data: { permissions: reversalGrants } })
  await db.organizationAccountingSettings.upsert({ where: { organizationId }, update: {}, create: {
    organizationId, accountingEnabled: true, setupStatus: "READY", baseCurrency: "XAF", roundingScale: 2, roundingMode: "HALF_UP",
  } })
  await db.journal.create({ data: { organizationId, code: "ADJ", nameEn: "Corrections", type: "ADJUSTMENT", isDefault: true } })
  return actor
}

export const queue = (actor: CommercialAgentActor, search?: string, grants = reversalGrants, siteIds: string[] | null = null) =>
  listAgentReversals({ organizationId: actor.orgId, userId: actor.userId, review: true, readSettlements: true,
    readAllSettlements: true, siteIds }, grants, { page: 0, scope: "ALL", search })

export async function reversalRequest(actor: CommercialAgentActor, sourceId: string, reference: string) {
  const source = (await queue(actor)).rows.find(r => r.sourceId === sourceId)!
  await db.session.update({ where: { id: actor.sessionId }, data: { assuranceVerifiedAt: new Date() } })
  return { sourceId, operation: source.operation, version: source.version, reference, confirmed: true,
    reason: "Reconciled signed correction evidence", evidenceReference: "PHYSICAL-CHECK" }
}

export async function proposeReversal(actor: CommercialAgentActor, sourceId: string, reference: string) {
  return requestAgentReversal(actor, await reversalRequest(actor, sourceId, reference))
}

export const reversalDecision = (reversalId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") =>
  ({ reversalId, decision, confirmed: true, reason: "Independently verified the correction", evidenceReference: "SIGNED-CONTROL" })

export async function decideReversal(actor: CommercialAgentActor, reversalId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") {
  await db.session.update({ where: { id: actor.sessionId }, data: { assuranceVerifiedAt: new Date() } })
  return reviewAgentReversal(actor, reversalDecision(reversalId, decision))
}
