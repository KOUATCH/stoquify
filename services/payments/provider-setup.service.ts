import "server-only"

import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"

import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { assertSensitiveActionAllowed, auditSensitiveActionDecision, evaluateSensitiveAction } from "@/services/controls/sensitive-action.service"
import { lockReconciliationProviderInTx } from "@/services/reconciliation/reconciliation-source-locks"

export const providerSetupPath = "/dashboard/settings/modules/provider-setup"
export const providerSetupPermission = "payments.provider-account.manage"

const evidenceHash = z.string().regex(/^[a-f0-9]{64}$/i).transform((hash) => hash.toLowerCase())
const settlementReference = z.string().trim().regex(/^\*{4}\d{4}$/)
const choiceId = z.string().trim().min(1).max(191)
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const proposeProviderSetupSchema = z.object({
  settlementId: choiceId,
  settlementLedgerId: choiceId,
  suspenseLedgerId: choiceId,
  maskedReference: settlementReference,
  evidenceHash,
  effectiveFrom: isoDate,
}).strict()

export const reviewProviderSetupSchema = z.object({
  settlementId: choiceId,
  proposalHash: evidenceHash,
  reviewed: z.literal(true),
}).strict()

const storedProposalSchema = proposeProviderSetupSchema.omit({ settlementId: true }).extend({
  providerRevision: z.string(),
  railRevision: z.string(),
  settlementLedgerRevision: z.string(),
  suspenseLedgerRevision: z.string(),
  proposalHash: evidenceHash,
})

type ProviderSetupActor = {
  organizationId: string
  actorId: string
  actorPermissions: readonly string[]
  lastAuthAt?: Date
}

function asMetadata(value: Prisma.JsonValue) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {}
}

function parseProposal(metadata: Prisma.JsonValue) {
  return storedProposalSchema.safeParse(asMetadata(metadata).providerSetupProposal)
}

const settlementInclude = {
  providerAccount: { include: { paymentRail: true } },
} satisfies Prisma.SettlementAccountInclude

const postableAccounts = {
  isActive: true, deletedAt: null, children: { none: {} },
} satisfies Prisma.ChartOfAccountWhereInput

const accountOption = {
  id: true, code: true, nameEn: true, nameFr: true, type: true, normalBalance: true,
  currency: true, updatedAt: true,
} satisfies Prisma.ChartOfAccountSelect

export async function getProviderSetupData(actor: Pick<ProviderSetupActor, "organizationId" | "actorId">) {
  const [settlements, accounts] = await Promise.all([
    db.settlementAccount.findMany({
      where: {
        organizationId: actor.organizationId, approvalStatus: { in: ["PENDING", "APPROVED"] },
        providerAccount: { organizationId: actor.organizationId, status: { in: ["DRAFT", "ACTIVE"] }, paymentRail: { organizationId: actor.organizationId, isActive: true } },
      },
      include: settlementInclude,
      orderBy: [{ providerAccount: { providerCode: "asc" } }, { id: "asc" }],
    }),
    db.chartOfAccount.findMany({
      where: { organizationId: actor.organizationId, ...postableAccounts, type: { in: ["ASSET", "LIABILITY"] } },
      select: accountOption,
      orderBy: { code: "asc" },
    }),
  ])

  return {
    candidates: settlements.flatMap((settlement) => {
      const provider = settlement.providerAccount
      if (provider.currencyCode !== provider.paymentRail.currencyCode) return []
      const proposal = parseProposal(settlement.metadata)
      const pending = provider.status === "DRAFT" && settlement.approvalStatus === "PENDING" && !settlement.approvedById
      const canPropose = pending && !settlement.requestedById && !settlement.ledgerAccountId && !settlement.accountReferenceMasked && !settlement.accountReferenceHash
      const submitted = pending && proposal.success && Boolean(settlement.requestedById)
      const approved = provider.status === "ACTIVE" && settlement.approvalStatus === "APPROVED" && proposal.success &&
        Boolean(settlement.requestedById && settlement.approvedById && settlement.approvedAt && settlement.approvedById !== settlement.requestedById)
      if (!canPropose && !submitted && !approved) return []
      return [{
        id: settlement.id,
        providerCode: provider.providerCode,
        railCode: provider.paymentRail.code,
        railType: provider.paymentRail.type,
        currency: provider.currencyCode,
        canPropose,
        canApprove: submitted && settlement.requestedById !== actor.actorId,
        approved,
        proposal: proposal.success ? proposal.data : null,
      }]
    }),
    accounts: accounts.map(({ updatedAt: _revision, ...account }) => account),
  }
}

async function loadDraftSettlement(tx: Prisma.TransactionClient, organizationId: string, settlementId: string) {
  const row = await tx.settlementAccount.findFirst({
    where: { id: settlementId, organizationId, approvalStatus: "PENDING", approvedById: null },
    include: settlementInclude,
  })
  if (!row || row.providerAccount.organizationId !== organizationId) throw new NotFoundError("Pending provider settlement account not found.")
  const provider = row.providerAccount
  await lockReconciliationProviderInTx(tx, organizationId, provider.id)
  if (provider.status !== "DRAFT" || provider.paymentRail.organizationId !== organizationId || !provider.paymentRail.isActive || provider.currencyCode !== provider.paymentRail.currencyCode) {
    throw new BusinessRuleError("Select a draft provider with a same-currency active payment rail.")
  }
  return row
}

async function validateLedgerChoices(tx: Prisma.TransactionClient, organizationId: string, currency: string, choices: { settlementLedgerId: string; suspenseLedgerId: string }) {
  if (choices.settlementLedgerId === choices.suspenseLedgerId) throw new BusinessRuleError("Select separate settlement and suspense ledger accounts.")
  const accounts = await tx.chartOfAccount.findMany({
    where: {
      organizationId, ...postableAccounts, id: { in: [choices.settlementLedgerId, choices.suspenseLedgerId] },
      OR: [{ currency: null }, { currency }],
    },
    select: accountOption,
  })
  const settlement = accounts.find((account) => account.id === choices.settlementLedgerId)
  const suspense = accounts.find((account) => account.id === choices.suspenseLedgerId)
  if (settlement?.type !== "ASSET" || settlement.normalBalance !== "DEBIT" || !suspense || !["ASSET", "LIABILITY"].includes(suspense.type)) {
    throw new BusinessRuleError("Select a debit asset settlement account and an asset or liability suspense account in the provider currency.")
  }
  return { settlementLedgerRevision: settlement.updatedAt.toISOString(), suspenseLedgerRevision: suspense.updatedAt.toISOString() }
}

function proposalHash(organizationId: string, settlementId: string, providerId: string, requesterId: string, proposal: Omit<z.infer<typeof storedProposalSchema>, "proposalHash">) {
  const { settlementLedgerId, suspenseLedgerId, maskedReference, evidenceHash, effectiveFrom, providerRevision, railRevision, settlementLedgerRevision, suspenseLedgerRevision } = proposal
  return createHash("sha256").update(JSON.stringify([organizationId, settlementId, providerId, requesterId, settlementLedgerId, suspenseLedgerId, maskedReference, evidenceHash, effectiveFrom, providerRevision, railRevision, settlementLedgerRevision, suspenseLedgerRevision])).digest("hex")
}

function effectiveDate(value: string) {
  const date = new Date(`${value}T00:00:00Z`)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new BusinessRuleError("Enter a valid settlement effective date.")
  if (date.getTime() > Date.now()) throw new BusinessRuleError("The settlement effective date must be today or earlier (UTC).")
  return date
}

export async function proposeProviderSetup(actor: ProviderSetupActor, input: z.infer<typeof proposeProviderSetupSchema>) {
  const result = await db.$transaction(async (tx) => {
    const row = await loadDraftSettlement(tx, actor.organizationId, input.settlementId)
    const decision = evaluateSensitiveAction({ ...actor, action: "payment.provider-account.manage", resourceType: "SettlementAccount", resourceId: row.id, metadata: { stage: "PROPOSE" } })
    await auditSensitiveActionDecision(tx, decision)
    if (!decision.allowed) return { denied: decision }
    if (row.requestedById || row.ledgerAccountId || row.accountReferenceMasked || row.accountReferenceHash) throw new ConflictError("This settlement account already has a setup request or account evidence.")
    effectiveDate(input.effectiveFrom)
    const provider = row.providerAccount
    const { settlementId, ...choices } = input
    const ledgers = await validateLedgerChoices(tx, actor.organizationId, provider.currencyCode, choices)
    const details = { ...choices, ...ledgers, providerRevision: provider.updatedAt.toISOString(), railRevision: provider.paymentRail.updatedAt.toISOString() }
    const proposal = { ...details, proposalHash: proposalHash(actor.organizationId, settlementId, provider.id, actor.actorId, details) }
    const updated = await tx.settlementAccount.updateMany({
      where: { id: settlementId, organizationId: actor.organizationId, updatedAt: row.updatedAt, approvalStatus: "PENDING" },
      data: { requestedById: actor.actorId, metadata: { ...asMetadata(row.metadata), providerSetupProposal: proposal } },
    })
    if (updated.count !== 1) throw new ConflictError("Settlement setup changed. Refresh and review again.")
    return { proposalHash: proposal.proposalHash }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
  if (result.denied) assertSensitiveActionAllowed(result.denied)
  return result.proposalHash!
}

export async function approveProviderSetup(actor: ProviderSetupActor, input: z.infer<typeof reviewProviderSetupSchema>) {
  const result = await db.$transaction(async (tx) => {
    const row = await loadDraftSettlement(tx, actor.organizationId, input.settlementId)
    const parsed = parseProposal(row.metadata)
    if (!parsed.success || !row.requestedById) throw new BusinessRuleError("A reviewed provider setup proposal is required.")
    const proposal = parsed.data
    const provider = row.providerAccount
    const decision = evaluateSensitiveAction({ ...actor, action: "payment.provider-account.manage", resourceType: "SettlementAccount", resourceId: row.id, subjectActorId: row.requestedById, metadata: { stage: "APPROVE", proposalHash: input.proposalHash } })
    await auditSensitiveActionDecision(tx, decision)
    if (!decision.allowed) return { denied: decision }

    const ledgers = await validateLedgerChoices(tx, actor.organizationId, provider.currencyCode, proposal)
    if (input.proposalHash !== proposal.proposalHash ||
        proposal.proposalHash !== proposalHash(actor.organizationId, row.id, provider.id, row.requestedById, proposal) ||
        proposal.providerRevision !== provider.updatedAt.toISOString() || proposal.railRevision !== provider.paymentRail.updatedAt.toISOString() ||
        proposal.settlementLedgerRevision !== ledgers.settlementLedgerRevision || proposal.suspenseLedgerRevision !== ledgers.suspenseLedgerRevision) {
      throw new ConflictError("Provider setup changed after review. Refresh and review the current proposal.")
    }

    const approvedAt = new Date()
    const updated = await tx.settlementAccount.updateMany({
      where: { id: row.id, organizationId: actor.organizationId, updatedAt: row.updatedAt, approvalStatus: "PENDING" },
      data: { approvalStatus: "APPROVED", approvedById: actor.actorId, approvedAt, effectiveFrom: effectiveDate(proposal.effectiveFrom), effectiveTo: null, accountReferenceMasked: proposal.maskedReference, ledgerAccountId: proposal.settlementLedgerId },
    })
    const activated = await tx.providerAccount.updateMany({
      where: { id: provider.id, organizationId: actor.organizationId, status: "DRAFT", updatedAt: provider.updatedAt },
      data: { status: "ACTIVE", settlementLedgerAccountId: proposal.settlementLedgerId, suspenseLedgerAccountId: proposal.suspenseLedgerId },
    })
    if (updated.count !== 1 || activated.count !== 1) throw new ConflictError("Provider setup changed. No approval could be recorded.")
    return { approved: true as const }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
  if (result.denied) assertSensitiveActionAllowed(result.denied)
  return { approved: true as const }
}
