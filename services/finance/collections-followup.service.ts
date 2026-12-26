import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service"
import {
  collectionsFollowupCommandSchema,
  collectionsFollowupDocumentSchema,
  collectionsFollowupQueueSchema,
  type CollectionsFollowupScope,
  type CollectionsFollowupCommand,
  type CollectionsFollowupDocument,
  type CollectionsFollowupReceipt,
  type CollectionsFollowupQueueInput,
  type CollectionsFollowupView,
  type CollectionsFollowupQueue,
} from "./collections-followup.contract"
import {
  checkCollectionSite,
  collectionSiteSql,
  collectionsAuthority,
  collectors,
  denyPortfolio,
} from "./collections-followup-authority"
import {
  collectionsCash,
  collectionsDay,
  collectionsDocument,
  collectionsResponse,
} from "./collections-followup-evidence"
export type * from "./collections-followup.contract"

type Tx = Prisma.TransactionClient
const writesPaused = () => process.env.COLLECTIONS_FOLLOWUP_ENABLED !== "true"
async function available(tx: Tx) {
  const [s] = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('collections_followup_revisions') IS NOT NULL AS installed`
  return s?.installed === true
}
type Revision = {
  id: string
  revision: number
  ownerId: string
  ownerName: string
  nextContactDate: string
  responseId: string | null
  note: string
  actorName: string
  recordedAt: Date
}
const userLabel = (alias: "a" | "o") =>
  Prisma.raw(
    `coalesce(nullif(trim(concat_ws(' ',${alias}."firstName",${alias}."lastName")),''),nullif(${alias}.name,''),'Collections operator')`,
  )
async function revisions(tx: Tx, org: string, doc: string, limit: number) {
  return tx.$queryRaw<
    Revision[]
  >`SELECT r."caseId" id,r.revision,r."ownerId",${userLabel("o")} AS "ownerName",
    r."nextContactDate"::text AS "nextContactDate",r."responseId",r.note,r."recordedAt",${userLabel("a")} AS "actorName"
    FROM collections_followup_revisions r JOIN users o ON o.id=r."ownerId" AND o."organizationId"=r."organizationId"
    JOIN users a ON a.id=r."actorId" AND a."organizationId"=r."organizationId"
    WHERE r."organizationId"=${org} AND r."documentId"=${doc} ORDER BY r.revision DESC LIMIT ${limit}`
}
export async function listCollectionsFollowups(
  input: CollectionsFollowupQueueInput,
  scope: CollectionsFollowupScope,
): Promise<CollectionsFollowupQueue> {
  const query = collectionsFollowupQueueSchema.parse(input)
  return db.$transaction(
    async (tx) => {
      const auth = await collectionsAuthority(tx, scope),
        limit = query.limit ?? 25
      if (!(await available(tx)))
        return {
          available: false,
          writesPaused: true,
          canManage: false,
          businessDate: collectionsDay(new Date(), auth.timezone),
          nextCursor: null,
          rows: [],
        }
      const rows = await tx.$queryRaw<(CollectionsFollowupQueue["rows"][number] & { caseId: string })[]>`
      WITH latest AS (SELECT DISTINCT ON ("documentId") * FROM collections_followup_revisions
        WHERE "organizationId"=${scope.organizationId} ORDER BY "documentId",revision DESC),
      visible AS (SELECT r."caseId",r."customerId",r."documentId",d."documentNumber",c.name AS "customerName",
        r."ownerId",${userLabel("o")} AS "ownerName",r."nextContactDate",r.revision FROM latest r
        JOIN customer_receivable_documents d ON d.id=r."documentId" AND d."organizationId"=r."organizationId" AND d."customerId"=r."customerId"
        JOIN customers c ON c.id=d."customerId" AND c."organizationId"=d."organizationId"
        JOIN users o ON o.id=r."ownerId" AND o."organizationId"=r."organizationId"
        WHERE (${auth.canManage} OR r."ownerId"=${scope.actorId}) ${collectionSiteSql(auth.siteManager)})
      SELECT "caseId","customerId","documentId","documentNumber","customerName","ownerId","ownerName","nextContactDate"::text AS "nextContactDate",revision
      FROM visible WHERE ${query.after ? Prisma.sql`("nextContactDate","caseId")>(SELECT "nextContactDate","caseId" FROM visible WHERE "caseId"=${query.after})` : Prisma.sql`TRUE`}
      ORDER BY "nextContactDate","caseId" LIMIT ${limit + 1}`
      return {
        available: true,
        writesPaused: writesPaused(),
        canManage: auth.canManage,
        businessDate: collectionsDay(new Date(), auth.timezone),
        nextCursor: rows.length > limit ? rows[limit - 1].caseId : null,
        rows: rows.slice(0, limit).map(({ caseId: _, ...row }) => row),
      }
    },
    { isolationLevel: "RepeatableRead" },
  )
}
export async function readCollectionsFollowup(
  input: CollectionsFollowupDocument & { collectorSearch?: string },
  scope: CollectionsFollowupScope,
): Promise<CollectionsFollowupView> {
  const { collectorSearch, ...selection } = input,
    key = collectionsFollowupDocumentSchema.parse(selection)
  if (collectorSearch !== undefined && (typeof collectorSearch !== "string" || collectorSearch.length > 120))
    throw new BusinessRuleError("Enter a shorter collector search.")
  return db.$transaction(
    async (tx) => {
      const auth = await collectionsAuthority(tx, scope),
        org = scope.organizationId,
        now = new Date()
      if (!(await available(tx))) {
        if (!auth.canManage) throw denyPortfolio()
        await checkCollectionSite(tx, org, key.documentId, auth.siteManager)
        const doc = await collectionsDocument(tx, { ...key, organizationId: org }, now)
        return {
          ...key,
          customerName: doc.customer.name,
          documentNumber: doc.documentNumber,
          currency: doc.currency,
          openAmount: doc.openAmount.toFixed(2),
          invoicePaidByCash: doc.invoicePaidByCash,
          available: false,
          writesPaused: true,
          canManage: false,
          timezone: auth.timezone,
          businessDate: collectionsDay(now, auth.timezone),
          collectors: [],
          responses: [],
          history: [],
          cash: null,
          followup: null,
        }
      }
      const history = await revisions(tx, org, key.documentId, 40),
        latest = history[0]
      if (!auth.canManage && latest?.ownerId !== scope.actorId) throw denyPortfolio()
      await checkCollectionSite(tx, org, key.documentId, auth.siteManager)
      const identity = { organizationId: org, ...key },
        doc = await collectionsDocument(tx, identity, now)
      const choices = auth.canManage
        ? await tx.customerStatementRecipientAction.findMany({
            where: {
              organizationId: org,
              statementSnapshot: { organizationId: org, customerId: key.customerId },
              OR: [{ customerReceivableDocumentId: key.documentId }, { customerReceivableDocumentId: null }],
            },
            select: { id: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 15,
          })
        : []
      const ids = new Set([...choices.map((c) => c.id), ...(latest?.responseId ? [latest.responseId] : [])])
      const responses = []
      for (const responseId of ids) responses.push(await collectionsResponse(tx, identity, responseId))
      const linked = responses.find((r) => r.id === latest?.responseId)
      const cash =
        linked?.eligible && linked.type === "PROMISE_TO_PAY"
          ? await collectionsCash(tx, identity, linked.id, linked.amount, auth.timezone, now)
          : null
      return {
        ...key,
        available: true,
        writesPaused: writesPaused(),
        customerName: doc.customer.name,
        documentNumber: doc.documentNumber,
        currency: doc.currency,
        openAmount: doc.openAmount.toFixed(2),
        invoicePaidByCash: doc.invoicePaidByCash,
        businessDate: collectionsDay(now, auth.timezone),
        timezone: auth.timezone,
        canManage: auth.canManage,
        collectors: auth.canManage
          ? await collectors(tx, org, key.documentId, undefined, collectorSearch)
          : [],
        followup: latest
          ? {
              id: latest.id,
              revision: latest.revision,
              ownerId: latest.ownerId,
              ownerName: latest.ownerName,
              nextContactDate: latest.nextContactDate,
              responseId: latest.responseId,
              note: latest.note,
            }
          : null,
        responses,
        cash,
        history: history.map((r) => ({
          revision: r.revision,
          actorName: r.actorName,
          ownerName: r.ownerName,
          nextContactDate: r.nextContactDate,
          note: r.note,
          recordedAt: r.recordedAt.toISOString(),
        })),
      }
    },
    { isolationLevel: "RepeatableRead", timeout: 30000 },
  )
}
export async function saveCollectionsFollowup(
  input: CollectionsFollowupCommand,
  scope: CollectionsFollowupScope,
): Promise<CollectionsFollowupReceipt> {
  const cmd = collectionsFollowupCommandSchema.parse(input),
    org = scope.organizationId
  return db.$transaction(
    async (tx) => {
      const auth = await collectionsAuthority(tx, scope, true)
      if (!(await available(tx)))
        throw new BusinessRuleError("Collections assignments are awaiting their database upgrade.")
      await checkCollectionSite(tx, org, cmd.documentId, auth.siteManager)
      const lock = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM customer_receivable_documents WHERE id=${cmd.documentId} AND "customerId"=${cmd.customerId} AND "organizationId"=${org} FOR UPDATE`
      if (!lock.length) throw new NotFoundError("Invoice not found for this customer.")
      const [last] = await revisions(tx, org, cmd.documentId, 1)
      if (
        !auth.canManage &&
        (!last ||
          last.ownerId !== scope.actorId ||
          cmd.ownerId !== scope.actorId ||
          cmd.responseId !== last.responseId)
      )
        throw denyPortfolio()
      const payload = { ...cmd, actorId: scope.actorId, organizationId: org },
        digest = hashBusinessPayload(payload)
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${org + ":collections:" + cmd.requestId},0))::text`
      const [prior] = await tx.$queryRaw<
        { id: string; revision: number; payloadHash: string }[]
      >`SELECT "caseId" id,revision,"payloadHash" FROM collections_followup_revisions WHERE "organizationId"=${org} AND "requestId"=${cmd.requestId}`
      if (prior) {
        if (prior.payloadHash !== digest)
          throw new ConflictError("This retry refers to a different follow-up revision.")
        return { id: prior.id, revision: prior.revision, replayed: true }
      }
      if (writesPaused())
        throw new BusinessRuleError(
          "New collections follow-up changes are paused. Existing history remains available.",
        )
      if ((last?.revision ?? 0) !== cmd.expectedRevision)
        throw new ConflictError("The assignment changed. Refresh its current owner and revision.")
      if (!(await collectors(tx, org, cmd.documentId, cmd.ownerId)).length)
        throw new BusinessRuleError("Choose an eligible collector for this invoice.")
      const identity = { organizationId: org, customerId: cmd.customerId, documentId: cmd.documentId }
      const doc = await collectionsDocument(tx, identity, new Date())
      if (!last && doc.openAmount.lte(0))
        throw new BusinessRuleError("Only an open receivable can start a collections follow-up.")
      if (cmd.responseId && cmd.responseId !== last?.responseId) {
        const response = await collectionsResponse(tx, identity, cmd.responseId)
        if (!response.eligible)
          throw new BusinessRuleError(response.reviewReason ?? "Review the original customer response.")
      }
      const revision = (last?.revision ?? 0) + 1,
        caseId = last?.id ?? randomUUID()
      const { note, ...eventPayload } = payload
      const event = await recordBusinessEventInTx(tx, {
        organizationId: org,
        actorId: scope.actorId,
        eventSource: "INTERNAL",
        eventType: "collections.followup.saved",
        schemaVersion: 1,
        idempotencyKey: "collections-followup:" + cmd.requestId,
        sourceType: "CUSTOMER_RECEIVABLE_DOCUMENT",
        sourceId: cmd.documentId,
        payload: { ...eventPayload, noteHash: hashBusinessPayload(note) },
        metadata: { caseId, revision },
        outboxMessages: [],
      })
      if (!event.created) throw new ConflictError("The original collection command is missing its revision.")
      await tx.$executeRaw`INSERT INTO collections_followup_revisions(id,"caseId","organizationId","customerId","documentId",revision,"actorId","ownerId","nextContactDate","responseId",note,"requestId","payloadHash","eventId")
      VALUES(${randomUUID()},${caseId},${org},${cmd.customerId},${cmd.documentId},${revision},${scope.actorId},${cmd.ownerId},${cmd.nextContactDate}::date,${cmd.responseId},${cmd.note},${cmd.requestId},${digest},${event.event.id})`
      await markBusinessEventAppliedInTx(tx, org, event.event.id)
      await tx.auditLog.create({
        data: {
          organizationId: org,
          userId: scope.actorId,
          action: "COLLECTIONS_FOLLOWUP_SAVED",
          entityType: "CollectionsFollowup",
          entityId: caseId,
          changes: {
            documentId: cmd.documentId,
            previousOwnerId: last?.ownerId ?? null,
            ownerId: cmd.ownerId,
            revision,
            eventId: event.event.id,
            requestId: cmd.requestId,
          },
        },
      })
      return { id: caseId, revision, replayed: false }
    },
    { timeout: 30000 },
  )
}
