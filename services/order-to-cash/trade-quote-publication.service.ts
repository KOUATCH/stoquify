import "server-only"
import { createHash, randomBytes } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { ForbiddenError, ConflictError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { issueQuoteInvitationInTx, recipientInTx, revokeQuoteInvitationsInTx } from "./trade-buyer-session.service"
import { quoteAuthorityInTx } from "./trade-quote-pricing.service"
import { lockTradeQuoteInTx } from "./trade-quote.service"
import { quoteResponseOrigin } from "./trade-quote-policy"
import { renderTradeQuotePdf } from "./trade-quote-pdf"
import type { PublishedQuote } from "./trade-quote-publication.types"
import type { QuoteTarget } from "./trade-quote-workbench.types"

type Client = Prisma.TransactionClient
type Target = DeliveryActor & QuoteTarget
type Recipient = NonNullable<Awaited<ReturnType<typeof recipientInTx>>>
type Operation = { operation: "ISSUE" | "REVOKE" | "PDF_EN" | "PDF_FR" } |
  { operation: "VERIFY"; confirmed: true; evidence: string }
const unavailable = () => new ConflictError("Refresh the current quotation.")
const deny = () => new ForbiddenError("Quotation unavailable.")

async function publish(tx: Client, input: Target, recipient: Recipient) {
  const { organizationId, locationId, quoteId, version, actorId } = input
  const { pricingHash, recipientHash, pricingSnapshot: terms } = recipient
  const [prior] = await tx.$queryRaw<{ documentHash: string; pricingHash: string; recipientHash: string }[]>`
    SELECT "documentHash","pricingHash","recipientHash" FROM trade_quote_publications
    WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId} AND version=${version}`
  if (prior) {
    if (prior.pricingHash !== pricingHash || prior.recipientHash !== recipientHash) throw unavailable()
    return prior.documentHash
  }
  const [names] = await tx.$queryRaw<{
    merchantName: string; branchName: string; customerName: string; timezone: string; issuedAt: Date
  }[]>`SELECT o.name AS "merchantName",l.name AS "branchName",c.name AS "customerName",o.timezone,
      clock_timestamp()::timestamptz(3) AS "issuedAt" FROM organizations o
    JOIN locations l ON l."organizationId"=o.id AND l.id=${locationId}
    JOIN customers c ON c."organizationId"=o.id AND c.id=${terms.customerId}
    WHERE o.id=${organizationId} FOR SHARE OF o,l,c`
  if (!names) throw unavailable()
  const items = await tx.item.findMany({ where: { organizationId, id: { in: terms.lines.map(l => l.itemId) } },
    select: { id: true, sku: true, nameEn: true, nameFr: true } })
  const document: PublishedQuote = {
    ...names, quoteId, version, issuedAt: names.issuedAt.toISOString(), expiresAt: recipient.expiresAt.toISOString(),
    currency: terms.currency, subtotal: terms.subtotal, tax: terms.tax, total: terms.total,
    lines: terms.lines.map(({ itemId, quantity, unitPrice, net, tax, total, taxRate, taxInclusive, unitSymbol }) => {
      const item = items.find(i => i.id === itemId)
      if (!item) throw unavailable()
      return { sku: item.sku, nameEn: item.nameEn, nameFr: item.nameFr, unitSymbol,
        quantity, unitPrice, net, tax, total, taxRate, taxInclusive }
    }),
  }
  const documentHash = hashBusinessPayload(document)
  const en = Buffer.from(renderTradeQuotePdf(document, "en"))
  const fr = Buffer.from(renderTradeQuotePdf(document, "fr"))
  await tx.$executeRaw`INSERT INTO trade_quote_publications
    ("organizationId","quoteId",version,document,"documentHash","pricingHash","recipientHash","issuedById","issuedAt","pdfEn","pdfFr")
    VALUES (${organizationId},${quoteId},${version},${JSON.stringify(document)}::jsonb,${documentHash},
      ${pricingHash},${recipientHash},${actorId},${names.issuedAt},${en},${fr})`
  return documentHash
}

async function verify(tx: Client, input: Target & Extract<Operation, { operation: "VERIFY" }>, recipient: Recipient) {
  const { organizationId, quoteId, version, actorId, evidence, confirmed } = input
  // Only the independent reviewer can attest to the in-person check. The seller has the link.
  if (actorId === recipient.issuerId || actorId !== recipient.approvedBy || confirmed !== true ||
      !/^[A-Za-z0-9_-]{6,64}$/.test(evidence)) throw deny()
  const proof = randomBytes(32).toString("base64url")
  const proofHash = createHash("sha256").update(proof).digest("hex")
  const evidenceHash = hashBusinessPayload([organizationId, quoteId, version, actorId, recipient.recipientHash, evidence])
  const inserted = await tx.$executeRaw`
    INSERT INTO trade_recipient_proofs ("proofHash","inviteHash","recipientHash","expiresAt",
      "verifierId","verifierRevision","verifiedAt","evidenceHash")
    SELECT ${proofHash},g."inviteHash",g."recipientHash",LEAST(g."expiresAt",clock_timestamp()+interval '5 minutes'),
      ${actorId},${recipient.authorityRevision},clock_timestamp(),${evidenceHash}
    FROM trade_buyer_grants g WHERE g."organizationId"=${organizationId} AND g."quoteId"=${quoteId} AND g.version=${version}
      AND g."publicationHash" IS NOT NULL AND g."recipientHash"=${recipient.recipientHash} AND g."sessionHash" IS NULL
      AND g."revokedAt" IS NULL AND g."expiresAt">clock_timestamp() ON CONFLICT DO NOTHING`
  if (inserted !== 1) throw unavailable()
  return { kind: "verified" as const, proof }
}

export async function runQuotePublicationInTx(tx: Client, input: Target & Operation) {
  const { organizationId, quoteId, version, actorId, locationId, operation } = input
  await authorizeDeliveryInTx(tx, input, "sales.orders.read", locationId, "read")
  await authorizeDeliveryInTx(tx, input, "sales.orders.update", locationId)
  if (operation === "REVOKE") {
    const head = await lockTradeQuoteInTx(tx, input)
    if (head?.actorId !== actorId || (await revokeQuoteInvitationsInTx(tx, input)).status !== "revoked") throw deny()
    return { kind: "revoked" as const }
  }
  const origin = quoteResponseOrigin()
  if (!origin) throw deny()
  const recipient = await recipientInTx(tx, input)
  if (!recipient) throw unavailable()
  const [response] = await tx.$queryRaw<{ decision: string }[]>`
    SELECT decision FROM trade_quote_responses WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId} AND version=${version}`
  if (response) throw unavailable()
  if (input.operation === "VERIFY") return verify(tx, input, recipient)
  if (actorId !== recipient.issuerId) throw deny()
  await quoteAuthorityInTx(tx, input, actorId, "PROPOSE", 2)
  if (operation === "PDF_EN" || operation === "PDF_FR") {
    const [row] = await tx.$queryRaw<{ pdf: Uint8Array }[]>`
      SELECT CASE WHEN ${operation === "PDF_FR"} THEN "pdfFr" ELSE "pdfEn" END AS pdf
      FROM trade_quote_publications WHERE "organizationId"=${organizationId} AND "quoteId"=${quoteId}
        AND version=${version} AND "pricingHash"=${recipient.pricingHash} AND "recipientHash"=${recipient.recipientHash}
        AND clock_timestamp()<${recipient.expiresAt}`
    if (!row) throw unavailable()
    return { kind: "pdf" as const, bytes: Buffer.from(row.pdf).toString("base64") }
  }
  if (operation !== "ISSUE") throw deny()
  const documentHash = await publish(tx, input, recipient)
  if ((await revokeQuoteInvitationsInTx(tx, input)).status !== "revoked") throw unavailable()
  const grant = await issueQuoteInvitationInTx(tx, input, documentHash)
  if (grant.status !== "issued") throw unavailable()
  return { kind: "issued" as const, url: origin + "/quote-response#" + grant.invitation }
}
