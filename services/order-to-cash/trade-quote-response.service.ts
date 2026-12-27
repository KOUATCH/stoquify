import "server-only"
import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { enforcePublicIdentityAbuseLimits } from "@/services/security/public-identity-abuse.service"
import { exchangeQuoteInvitationInTx, verifiedSessionInTx, respondToQuoteInTx } from "./trade-buyer-session.service"
import type { PublishedQuote, QuoteDecision } from "./trade-quote-publication.types"
import { quoteResponseOrigin } from "./trade-quote-policy"

type Target = { organizationId: string; locationId: string; quoteId: string; version: number; recipientHash: string }
type Client = Prisma.TransactionClient
type Command = { action: "read" } | { action: "close" } | { action: "respond"; decision: QuoteDecision; commandId: string }
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const viewKey = (session: string) => digest("quote-view:" + session)

// The browser never chooses a quote, site, organization or recipient. Legacy X08 grants
// and proofs without a recorded independent check cannot reach this public flow.
async function resolve(tx: Client, selector: Prisma.Sql) {
  const [target] = await tx.$queryRaw<Target[]>`
    SELECT g."organizationId",v."locationId",g."quoteId",g.version,g."recipientHash"
    FROM trade_buyer_grants g JOIN trade_quote_versions v USING ("organizationId","quoteId",version)
    JOIN trade_quote_approvals a USING ("organizationId","quoteId",version)
    JOIN trade_quote_publications d USING ("organizationId","quoteId",version)
    JOIN trade_recipient_proofs p ON p."inviteHash"=g."inviteHash"
    WHERE ${selector} AND g."publicationHash"=d."documentHash" AND d."pricingHash"=a."pricingHash"
      AND d."issuedById"=v."actorId" AND p."verifierId"=a."approvedBy" AND p."verifierRevision"=a."authorityRevision"
      AND p."recipientHash"=g."recipientHash" AND g."revokedAt" IS NULL AND p."revokedAt" IS NULL`
  return target
}

async function read(tx: Client, target: Target, session: string) {
  const verified = await verifiedSessionInTx(tx, { ...target, session })
  if (!verified) return
  const [row] = await tx.$queryRaw<{ document: PublishedQuote; documentHash: string; remaining: number }[]>`
    SELECT d.document,d."documentHash",floor(extract(epoch FROM (g."sessionExpiresAt"-clock_timestamp()))*1000)::int AS remaining
    FROM trade_buyer_grants g JOIN trade_quote_publications d USING ("organizationId","quoteId",version)
    WHERE g."inviteHash"=${verified.inviteHash} AND d."pricingHash"=${verified.recipient.pricingHash}
      AND NOT EXISTS (SELECT 1 FROM trade_quote_responses r WHERE r."organizationId"=g."organizationId"
        AND r."quoteId"=g."quoteId" AND r.version=g.version)`
  if (!row || row.remaining <= 0 || hashBusinessPayload(row.document) !== row.documentHash) return
  const { quoteId, version, merchantName, branchName, currency, timezone, expiresAt, lines, subtotal, tax, total } = row.document
  return { quote: { quoteId, version, merchantName, branchName, currency, timezone, expiresAt, lines, subtotal, tax, total },
    remaining: row.remaining }
}

export async function openBuyerQuote(invitation: string, proof: string, address: string) {
  if (!quoteResponseOrigin()) return
  const limit = async (operation: "quote_origin" | "quote_recipient" | "quote_merchant", subject: string) =>
    (await enforcePublicIdentityAbuseLimits({ operation, subject })).allowed
  if (!await limit("quote_origin", address)) return
  const selector = Prisma.sql`g."inviteHash"=${digest(invitation)}`
  const target = await resolve(db, selector)
  if (!target || !await limit("quote_merchant", target.organizationId) ||
      !await limit("quote_recipient", target.recipientHash)) return
  return db.$transaction(async tx => {
    const grant = await exchangeQuoteInvitationInTx(tx, { ...target, invitation, proof })
    if (grant.status !== "verified") return
    const view = await read(tx, target, grant.session)
    if (!view) throw new Error("Quotation unavailable")
    return { ...view, session: grant.session, viewKey: viewKey(grant.session) }
  })
}

export async function useBuyerQuote(session: string, key: string, command: Command) {
  if (!quoteResponseOrigin() || !/^[A-Za-z0-9_-]{43}$/.test(session) || viewKey(session) !== key) return
  return db.$transaction(async tx => {
    const hash = digest(session)
    const target = await resolve(tx, Prisma.sql`g."sessionHash"=${hash} AND p."proofHash"=g."verifiedProofHash"`)
    if (!target) return
    if (command.action === "close") {
      await tx.$executeRaw`UPDATE trade_buyer_grants SET "revokedAt"=clock_timestamp()
        WHERE "sessionHash"=${hash} AND "revokedAt" IS NULL`
      return { closed: true }
    }
    if (command.action === "read") return read(tx, target, session)
    const receipt = await respondToQuoteInTx(tx, { ...target, ...command, session })
    if (receipt.status === "recorded") return receipt
  })
}
