import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import type { CommercialAgentActor } from "../commercial-agent-access"

const permissions: Record<string, string[]> = {
  dispatcher: ["COMMERCIAL_AGENTS_READ", "COMMERCIAL_AGENTS_CREATE", "COMMERCIAL_AGENTS_UPDATE", "AGENT_TRANSACTIONS_CREATE"],
  cashier: ["COMMERCIAL_AGENTS_READ", "AGENT_SETTLEMENTS_CREATE", "pos.use"],
  reviewer: ["COMMERCIAL_AGENTS_READ", "COMMERCIAL_AGENTS_UPDATE", "AGENT_TRANSACTIONS_RECONCILE", "AGENT_SETTLEMENTS_READ", "inventory.transfer.approve"],
}

/** Create a real session and tenant-specific role, including for direct service tests. */
export async function agentTestActor(orgId: string, role: string): Promise<CommercialAgentActor> {
  const user = await db.user.create({
    data: {
      email: `${role}-${randomUUID()}@commercial-agent.invalid`, organizationId: orgId, emailVerified: true, mfaBackupCodes: [],
      roles: { create: { organizationId: orgId, code: role.toUpperCase(), nameEn: role, permissions: permissions[role] ?? [] } },
      sessions: { create: { token: randomUUID(), expiresAt: new Date(Date.now() + 366 * 86400000) } },
    },
    select: { id: true, sessions: { select: { id: true, token: true } } },
  })
  return { orgId, userId: user.id, sessionId: user.sessions[0].id, sessionToken: user.sessions[0].token }
}
