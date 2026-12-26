import "server-only"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { lockTradeQuoteInTx, type QuoteKey } from "./trade-quote.service"
import { quoteAuthorityInTx, recheckTradePricingInTx } from "./trade-quote-pricing.service"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"

import type { QuoteDecision } from "./trade-quote-publication.types"

type Client = Prisma.TransactionClient
type Target = QuoteKey & { version: number }
const unavailable = { status: "unavailable" } as const
const token = () => randomBytes(32).toString("base64url")
const valid = (value: string) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value)
const digest = (value: string) => createHash("sha256").update(value).digest("hex")

// The site assignment, contact and customer version must still match at exchange and response.
// Never return customer data or accept client-supplied identity/verification booleans.
export async function recipientInTx(tx: Client, target: Target, issuer?: string) {
  if (!await isTransformationEnabledInTx(tx, { ...target, capability: "buyer_session" }) ||
      !await isTransformationEnabledInTx(tx, { ...target, capability: "trade_quotes" })) return
  const head = await lockTradeQuoteInTx(tx, target)
  if (!head || head.version !== target.version || head.locationId !== target.locationId ||
      (issuer !== undefined && head.actorId !== issuer)) return
  const [binding] = await tx.$queryRaw<{ email: string; customerVersion: string; assignment: string; assignmentVersion: string }[]>`
    SELECT c.email,c."updatedAt"::text AS "customerVersion",a.id AS assignment,a."updatedAt"::text AS "assignmentVersion"
    FROM customers c JOIN customer_locations a ON a."customerId"=c.id AND a."organizationId"=c."organizationId"
    WHERE c.id=${head.customerId} AND c."organizationId"=${target.organizationId} AND a."locationId"=${target.locationId}
      AND c."isActive" AND c."deletedAt" IS NULL AND btrim(c.email)<>'' FOR SHARE OF c,a`
  if (!binding) return
  const [approval] = await tx.$queryRaw<{ expiresAt: Date; pricingHash: string; approvedBy: string; authorityRevision: number }[]>`
    SELECT "expiresAt","pricingHash","approvedBy","authorityRevision" FROM trade_quote_approvals
    WHERE "organizationId"=${target.organizationId} AND "quoteId"=${target.quoteId} AND version=${head.version}
      AND "approvedBy"<>${head.actorId} AND "pricingHash" IS NOT NULL AND "revokedAt" IS NULL
      AND "expiresAt">clock_timestamp() FOR SHARE`
  if (!approval?.pricingHash) return
  let current: Awaited<ReturnType<typeof recheckTradePricingInTx>>
  try {
    const grant = await quoteAuthorityInTx(tx, target, approval.approvedBy, "APPROVE", target.version)
    if (grant.revision !== approval.authorityRevision) return
    current = await recheckTradePricingInTx(tx, target)
    if (current.pricingHash !== approval.pricingHash || approval.expiresAt > grant.expiresAt ||
        approval.expiresAt > current.validUntil) return
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof ConflictError || error instanceof BusinessRuleError) return
    throw error
  }
  const recipientHash = digest(JSON.stringify(["QUOTE_RESPONSE", target.organizationId, target.locationId, head.customerId,
    binding.assignment, binding.assignmentVersion, binding.customerVersion, binding.email.trim().toLowerCase()]))
  return { recipientHash, ...current, expiresAt: approval.expiresAt, approvedBy: approval.approvedBy,
    authorityRevision: approval.authorityRevision, issuerId: head.actorId }
}

export async function issueQuoteInvitationInTx(tx: Client, input: Target & DeliveryActor, publicationHash?: string) {
  await authorizeDeliveryInTx(tx, input, "sales.orders.update", input.locationId)
  const recipient = await recipientInTx(tx, input, input.actorId)
  if (!recipient) return unavailable
  const invitation = token()
  const created = await tx.$executeRaw`
    INSERT INTO trade_buyer_grants ("inviteHash","organizationId","quoteId",version,"recipientHash","expiresAt","publicationHash","issuedAt")
    SELECT ${digest(invitation)},${input.organizationId},${input.quoteId},${input.version},${recipient.recipientHash},
      LEAST(${recipient.expiresAt},clock_timestamp()+interval '15 minutes'),${publicationHash ?? null},
      CASE WHEN ${!!publicationHash} THEN clock_timestamp() END
    WHERE clock_timestamp()<${recipient.expiresAt} AND NOT EXISTS (
      SELECT 1 FROM trade_quote_responses WHERE "organizationId"=${input.organizationId}
        AND "quoteId"=${input.quoteId} AND version=${input.version})`
  return created === 1 ? { status: "issued" as const, invitation } : unavailable
}

// Only an independent, invitation-bound proof can create a session. The verifier
// owns proof creation and revocation. No route here can mint its own proof.
export async function exchangeQuoteInvitationInTx(tx: Client, input: Target & { invitation: string; proof: string }) {
  if (!valid(input.invitation) || !valid(input.proof)) return unavailable
  const recipient = await recipientInTx(tx, input)
  if (!recipient) return unavailable
  const inviteHash = digest(input.invitation)
  const proofHash = digest(input.proof)
  const [proof] = await tx.$queryRaw<{ expiresAt: Date }[]>`
    SELECT p."expiresAt" FROM trade_recipient_proofs p JOIN trade_buyer_grants g USING ("inviteHash")
    WHERE g."inviteHash"=${inviteHash} AND p."proofHash"=${proofHash} AND p."recipientHash"=${recipient.recipientHash}
      AND g."recipientHash"=p."recipientHash" AND g."organizationId"=${input.organizationId}
      AND g."quoteId"=${input.quoteId} AND g.version=${input.version}
      AND (g."publicationHash" IS NULL OR
        (p."verifierId"=${recipient.approvedBy} AND p."verifierRevision"=${recipient.authorityRevision}))
      AND p."revokedAt" IS NULL FOR UPDATE OF g FOR SHARE OF p`
  if (!proof) return unavailable
  const session = token()
  const count = await tx.$executeRaw`
    UPDATE trade_buyer_grants SET "sessionHash"=${digest(session)},"verifiedProofHash"=${proofHash},
      "sessionExpiresAt"=LEAST("expiresAt",${proof.expiresAt},${recipient.expiresAt},clock_timestamp()+interval '5 minutes')
    WHERE "inviteHash"=${inviteHash} AND "sessionHash" IS NULL AND "revokedAt" IS NULL
      AND LEAST("expiresAt",${proof.expiresAt},${recipient.expiresAt})>clock_timestamp()`
  return count === 1 ? { status: "verified" as const, session } : unavailable
}

export async function verifiedSessionInTx(tx: Client, input: Target & { session: string }) {
  if (!valid(input.session)) return
  const recipient = await recipientInTx(tx, input)
  if (!recipient) return
  const { organizationId, quoteId, version } = input
  const [grant] = await tx.$queryRaw<{ inviteHash: string }[]>`
    SELECT g."inviteHash" FROM trade_buyer_grants g JOIN trade_recipient_proofs p
      ON p."proofHash"=g."verifiedProofHash" AND p."inviteHash"=g."inviteHash" AND p."recipientHash"=g."recipientHash"
    WHERE g."organizationId"=${organizationId} AND g."quoteId"=${quoteId} AND g.version=${version}
      AND g."sessionHash"=${digest(input.session)} AND g."recipientHash"=${recipient.recipientHash}
      AND (g."publicationHash" IS NULL OR
        (p."verifierId"=${recipient.approvedBy} AND p."verifierRevision"=${recipient.authorityRevision}))
      AND g."revokedAt" IS NULL AND p."revokedAt" IS NULL FOR UPDATE OF g FOR SHARE OF p`
  if (!grant) return
  const [live] = await tx.$queryRaw<{ id: string }[]>`
    SELECT g."inviteHash" AS id FROM trade_buyer_grants g JOIN trade_recipient_proofs p ON p."proofHash"=g."verifiedProofHash"
    WHERE g."inviteHash"=${grant.inviteHash} AND g."sessionExpiresAt" IS NOT NULL
      AND LEAST(g."sessionExpiresAt",g."expiresAt",p."expiresAt",${recipient.expiresAt})>clock_timestamp()`
  if (live) return { ...grant, recipient }
}

export async function respondToQuoteInTx(
  tx: Client, input: Target & { session: string; commandId: string; decision: QuoteDecision },
) {
  const { organizationId, quoteId, version, commandId, decision } = input
  if (!["ACCEPT", "DECLINE", "REQUEST_CHANGE"].includes(decision) ||
      typeof commandId !== "string" || !/^[\w.-]{1,128}$/.test(commandId)) return unavailable
  const grant = await verifiedSessionInTx(tx, input)
  if (!grant) return unavailable
  const receiptId = randomUUID()
  const recorded = await tx.$executeRaw`
    INSERT INTO trade_quote_responses ("organizationId","quoteId",version,"inviteHash","commandId",decision,"receiptId","createdAt")
    SELECT ${organizationId},${quoteId},${version},${grant.inviteHash},${commandId},${decision},${receiptId},clock_timestamp()
    FROM trade_buyer_grants WHERE "inviteHash"=${grant.inviteHash} AND "sessionExpiresAt">clock_timestamp()
    ON CONFLICT DO NOTHING`
  if (recorded === 1) return { status: "recorded" as const, receiptId }
  const [prior] = await tx.$queryRaw<{ receiptId: string }[]>`
    SELECT "receiptId" FROM trade_quote_responses WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId}
      AND version=${version} AND "inviteHash"=${grant.inviteHash} AND "commandId"=${commandId} AND decision=${decision}`
  return prior ? { status: "recorded" as const, receiptId: prior.receiptId } : unavailable
}

export async function revokeQuoteInvitationsInTx(tx: Client, input: Target & DeliveryActor) {
  await authorizeDeliveryInTx(tx, input, "sales.orders.update", input.locationId)
  const head = await lockTradeQuoteInTx(tx, input)
  if (!head || head.locationId !== input.locationId || head.version !== input.version) return unavailable
  await tx.$executeRaw`UPDATE trade_buyer_grants SET "revokedAt"=clock_timestamp()
    WHERE "organizationId"=${input.organizationId} AND "quoteId"=${input.quoteId} AND version=${input.version}
      AND "revokedAt" IS NULL`
  return { status: "revoked" as const }
}
