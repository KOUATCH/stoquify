"use server"

import { hasAllRbacPermissions } from "@/lib/security/rbac-permissions"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { protect, type ProtectedActionContext } from "@/services/_shared/protect"
import { commercialAgentFinancePermissions as permissions } from "@/services/commercial-agents/commercial-agent-finance.contracts"
import {
  calculateAgentFinanceCommission, postAgentFinanceSale, prepareAgentFinanceReceipt, readAgentFinanceWorkspace,
  readAgentReceiptEvidence, receiptPermissions, reconcileAgentFinanceDeposit, type AgentFinancePage,
} from "@/services/commercial-agents/commercial-agent-finance-workspace"

function actionOptions(permission: string, surface: string, write = false) {
  return {
    permission, auditResource: surface, ...(write ? { freshAuth: { maxAgeSeconds: 300 } } : {}),
    module: { moduleSlug: "commercial_agents" as const, surface, accessIntent: write ? "write" as const : "read" as const },
  }
}

function verifiedActor(ctx: ProtectedActionContext, required: readonly string[] = []) {
  const proof = ctx.freshAuth?.claims
  if (!proof?.sessionId || !proof.sessionToken || proof.userId !== ctx.userId || proof.tenantId !== ctx.orgId ||
      !hasAllRbacPermissions(ctx.permissions, [permissions.read, ...required])) {
    throw new ForbiddenError("Commercial agent accounting write access is required.")
  }
  return { orgId: ctx.orgId, userId: ctx.userId, sessionId: proof.sessionId, sessionToken: proof.sessionToken }
}

const load = protect(actionOptions(permissions.read, "commercial-agents.finance.read"),
  async (input: unknown, ctx) => readAgentFinanceWorkspace(ctx, input))
const findReceipts = protect(actionOptions(permissions.reconcile, "commercial-agents.finance.receipts"),
  async (input: unknown, ctx) => readAgentReceiptEvidence(ctx, input))
const post = protect(actionOptions(permissions.post, "commercial-agents.finance.post", true),
  async (input: unknown, ctx) => postAgentFinanceSale(verifiedActor(ctx), input))
const prepareReceipt = protect(actionOptions("accounting.journal.create", "commercial-agents.finance.prepare-receipt", true),
  async (input: unknown, ctx) => prepareAgentFinanceReceipt(verifiedActor(ctx, receiptPermissions), input))
const reconcile = protect(actionOptions(permissions.reconcile, "commercial-agents.finance.reconcile", true),
  async (input: unknown, ctx) => reconcileAgentFinanceDeposit(verifiedActor(ctx), input))
const calculate = protect(actionOptions(permissions.commission, "commercial-agents.finance.commission", true),
  async (input: unknown, ctx) => calculateAgentFinanceCommission(verifiedActor(ctx), input))

export async function loadCommercialAgentFinanceWorkspace(locale: "en" | "fr", page?: AgentFinancePage) { return load({ locale, page }) }
export async function findCommercialAgentReceiptEvidence(input: unknown) { return findReceipts(input) }
export async function postCommercialAgentSale(input: unknown) { return post(input) }
export async function prepareCommercialAgentReceipt(input: unknown) { return prepareReceipt(input) }
export async function reconcileCommercialAgentDeposit(input: unknown) { return reconcile(input) }
export async function calculateCommercialAgentMonthlyCommission(input: unknown) { return calculate(input) }
