import "server-only"
import { randomUUID } from "node:crypto"
import type { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { assertReceiptDrainInTx, isTransformationEnabledInTx } from "@/services/modules/transformation-access.service"
import { readDeliveryActorInTx, type DeliveryActor } from "@/services/order-to-cash/delivery-authority"

type Receipt = DeliveryActor & { locationId: string; messageId: string; recovery?: boolean }
type Client = Prisma.TransactionClient
const denied = () => new ForbiddenError("Receipt unavailable.")

// An internal reconciliation receipt acknowledges durable inbox custody only.
// It cannot send a notification, reconcile money or change an invoice.
async function lockReceipt(tx: Client, input: Receipt) {
  const { organizationId, locationId, messageId } = input
  if (input.recovery) {
    await assertReceiptDrainInTx(tx, input)
  } else {
    if (!await isTransformationEnabledInTx(tx, { organizationId, locationId, capability: "external_commands" })) throw denied()
    const { permissions, siteScope } = await readDeliveryActorInTx(tx, input)
    if (!hasRbacPermission(permissions, "payments.reconciliation.run") ||
        (siteScope && !await tx.location.findFirst({ where: { organizationId, id: locationId, AND: [siteScope] }, select: { id: true } })))
      throw denied()
  }
  const [row] = await tx.$queryRaw<{
    businessEventId: string; correlationId: string; payloadHash: string; payload: Prisma.JsonValue
    status: string; attempts: number; maxAttempts: number; lockedBy: string | null
  }[]>`
    SELECT m."businessEventId", m."correlationId", m."payloadHash", m.payload, m.status::text,
      m.attempts,m."maxAttempts",m."lockedBy" FROM business_event_outbox m
    JOIN business_events b ON b.id=m."businessEventId" AND b."organizationId"=m."organizationId"
    JOIN provider_events e ON e.id=b."sourceId" AND e."organizationId"=b."organizationId"
    JOIN provider_accounts a ON a.id=e."providerAccountId" AND a."organizationId"=e."organizationId"
    JOIN payment_reconciliation_inbox_items i ON i.id=m.payload->>'inboxItemId' AND i."organizationId"=e."organizationId"
    WHERE m.id=${messageId} AND m."organizationId"=${organizationId}
      AND m."eventName"='payment.provider_event.scoped_receipt' AND m.channel='NOTIFICATION'
      AND b."eventSource"='PROVIDER_WEBHOOK' AND b."eventType"='payment.provider_event.captured'
      AND b."locationId"=${locationId} AND m.payload->>'locationId'=b."locationId"
      AND m.payload->>'providerEventRecordId'=e.id AND m.payload->>'providerAccountId'=a.id
      AND m.payload->>'providerEventId'=e."providerEventId" AND m.payload->>'correlationId'=m."correlationId"
      AND e."rawPayload"->>'locationId'=b."locationId" AND e."rawPayload"->>'providerAccountId'=a.id
      AND e."rawPayload"->>'providerCode'=a."providerCode"
      AND a.status='ACTIVE' AND a."archivedAt" IS NULL AND e."signatureValid" AND e.status IN ('VERIFIED','PROCESSED')
      AND e."rawPayloadHash"=b."documentHash" AND i."payloadHash"=e."rawPayloadHash"
      AND i.source='PROVIDER_EVENT' AND i."providerAccountId"=a.id AND i."externalId"=e."providerEventId"
      AND m."correlationId"=b."correlationId" AND e."correlationId"=b."correlationId" AND i."correlationId"=b."correlationId"
    FOR UPDATE OF m FOR SHARE OF a,e,i,b`
  if (!row || hashBusinessPayload(row.payload) !== row.payloadHash) throw denied()
  return row
}

async function audit(tx: Client, input: Receipt, row: Awaited<ReturnType<typeof lockReceipt>>,
  action: "OUTBOX_DELIVERED" | "OUTBOX_RETRY" | "OUTBOX_DEAD_LETTERED") {
  await tx.businessEventAudit.create({ data: {
    organizationId: input.organizationId, businessEventId: row.businessEventId, actorId: input.actorId,
    action, eventSource: "PROVIDER_WEBHOOK", correlationId: row.correlationId, payloadHash: row.payloadHash,
    reason: "Internal provider inbox receipt.", metadata: {
      messageId: input.messageId, locationId: input.locationId, recovery: !!input.recovery, attempt: row.attempts,
    },
  } })
}

export async function leaseProviderReceiptInTx(tx: Client, input: Receipt) {
  const row = await lockReceipt(tx, input)
  const lease = randomUUID()
  const exhausted = row.attempts >= row.maxAttempts
  const updated = await tx.$executeRaw`
    UPDATE business_event_outbox SET
      status=CASE WHEN ${exhausted} THEN 'DEAD_LETTER'::"BusinessOutboxStatus" ELSE 'LOCKED'::"BusinessOutboxStatus" END,
      attempts=attempts+${exhausted ? 0 : 1}::int,"lockedBy"=${exhausted ? null : input.actorId + ":" + lease},
      "lockedAt"=CASE WHEN ${exhausted} THEN NULL ELSE clock_timestamp() AT TIME ZONE 'UTC' END
    WHERE id=${input.messageId} AND "organizationId"=${input.organizationId} AND
      ((status IN ('PENDING','FAILED') AND "availableAt"<=clock_timestamp() AT TIME ZONE 'UTC')
       OR (status='LOCKED' AND "lockedAt" < (clock_timestamp() AT TIME ZONE 'UTC')-interval '60 seconds'))`
  if (updated !== 1) return null
  if (exhausted || row.attempts) await audit(tx, input, row, exhausted ? "OUTBOX_DEAD_LETTERED" : "OUTBOX_RETRY")
  return exhausted ? null : lease
}

export async function acknowledgeProviderReceiptInTx(tx: Client, input: Receipt & { lease: string }) {
  const row = await lockReceipt(tx, input)
  if (row.status !== "LOCKED" || row.lockedBy !== input.actorId + ":" + input.lease) return false
  const written = await tx.$executeRaw`
    UPDATE business_event_outbox SET status='SENT',"processedAt"=clock_timestamp() AT TIME ZONE 'UTC',
      "lockedBy"=NULL,"lockedAt"=NULL,"failedAt"=NULL,"lastErrorCode"=NULL,"lastErrorMessage"=NULL
    WHERE id=${input.messageId} AND "organizationId"=${input.organizationId}
      AND "lockedAt">=(clock_timestamp() AT TIME ZONE 'UTC')-interval '60 seconds'`
  if (written !== 1) return false
  await audit(tx, input, row, "OUTBOX_DELIVERED")
  return true
}
