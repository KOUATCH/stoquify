import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { ForbiddenError } from "@/services/_shared/action-errors"
import {
  access,
  ensureSite,
  installed,
  pilotEnabled,
  mappedAccounts,
  remaining,
  type CreditActor,
  type CreditEvent,
  type CreditRow,
  type ApplicationRow,
  type Tx,
} from "./customer-receipt-credit-data"

export async function readCustomerReceiptCreditWorkbench(
  actor: CreditActor,
  input: { customerId: string; documentId: string; after?: string },
) {
  return db.$transaction(async (tx) => {
    const auth = await access(tx, actor, false)
    if (!auth.canCollect && !auth.canPost && !auth.canRead && !auth.canReverse)
      throw new ForbiddenError("Current receivables access is required.")
    const available = await installed(tx),
      enabled = available && pilotEnabled()
    const format = (d: Date) => d.toISOString().slice(0, 10)
    const lookup = async () => {
      const [doc] = await tx.$queryRaw<
        { currency: string; locationId: string; open: boolean }[]
      >`SELECT d.currency,o."locationId", (s.status IN('ISSUED','PARTIALLY_PAID') AND s."unpaidAmount">0) AS open FROM customer_receivable_documents d
      JOIN LATERAL (SELECT status,"unpaidAmount" FROM customer_receivable_document_states WHERE "documentId"=d.id AND "organizationId"=d."organizationId" ORDER BY version DESC LIMIT 1) s ON true
      JOIN sales_orders o ON o.id=d."sourceSalesOrderId" AND o."organizationId"=d."organizationId" AND o."customerId"=d."customerId" AND o."deletedAt" IS NULL
      WHERE d.id=${input.documentId} AND d."organizationId"=${actor.organizationId} AND d."customerId"=${input.customerId}`
      return doc
    }
    const doc = available ? await lookup() : null
    if (doc) await ensureSite(tx, actor, auth, doc.locationId)
    const org = actor.organizationId
    const page = doc
      ? await tx.$queryRaw<
          CreditRow[]
        >`SELECT c.* FROM customer_receipt_credits c WHERE c."organizationId"=${org} AND c."customerId"=${input.customerId}
      AND c."locationId"=${doc.locationId} AND c.currency=${doc.currency}
      AND (${input.after ?? null}::text IS NULL OR (c."createdAt",c.id)<(SELECT a."createdAt",a.id FROM customer_receipt_credits a WHERE a.id=${input.after ?? null}::text AND a."organizationId"=c."organizationId" AND a."customerId"=c."customerId" AND a."locationId"=c."locationId" AND a.currency=c.currency)) ORDER BY c."createdAt" DESC,c.id DESC LIMIT 101`
      : []
    const rows = page.slice(0, 100)
    const nextCursor = page.length > rows.length ? rows[rows.length - 1].id : null
    const ids = rows.map((c) => c.id)
    const changes = ids.length
      ? await tx.$queryRaw<(CreditEvent & { actorName: string | null })[]>(Prisma.sql`
      SELECT e.*,nullif(trim(concat_ws(' ',u."firstName",u."lastName")),'') AS "actorName" FROM customer_receipt_credit_events e
      JOIN users u ON u.id=e."actorId" AND u."organizationId"=e."organizationId"
      WHERE e."organizationId"=${org} AND e."creditId" IN (${Prisma.join(ids)}) ORDER BY e."createdAt",e.id`)
      : []
    const appRows = ids.length
      ? await tx.$queryRaw<(ApplicationRow & { creditId: string })[]>(Prisma.sql`
      SELECT * FROM customer_receipt_credit_applications WHERE "organizationId"=${org} AND "creditId" IN (${Prisma.join(ids)}) ORDER BY "effectiveAt",id`)
      : []
    let accounts: Awaited<ReturnType<typeof mappedAccounts>> | undefined
    if (doc && (enabled || rows.length > 0)) {
      try {
        accounts = await mappedAccounts(tx, org, doc.currency)
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("Finance must configure")) throw error
      }
    }
    const configured = Boolean(enabled && accounts)
    const credits = rows.map((c) => {
      const history = changes.filter((e) => e.creditId === c.id)
      const approved = history.find((e) => e.operation === "APPROVE"),
        reversed = history.some((e) => e.operation === "REVERSE")
      const balance = remaining(history),
        status: "PROPOSED" | "APPROVED" | "REVERSED" | "DECLINED" = history.some(
          (e) => e.operation === "DECLINE",
        )
          ? "DECLINED"
          : reversed
            ? "REVERSED"
            : approved
              ? "APPROVED"
              : "PROPOSED"
      const applications = appRows
        .filter((a) => a.creditId === c.id)
        .map((a) => {
          const undone = history.some((e) => e.operation === "UNDO" && e.applicationId === a.id)
          return {
            id: a.id,
            documentId: a.documentId,
            documentNumber: a.documentNumber,
            amount: a.amount.toFixed(2),
            effectiveDate: format(a.effectiveAt),
            reason: a.reason,
            undone,
            canUndo: auth.canPost && !reversed && !undone && a.appliedById !== actor.actorId,
          }
        })
      return {
        id: c.id,
        status,
        currency: c.currency,
        receiptReference: c.receiptReference,
        amount: c.amount.toFixed(2),
        allocatedAmount: c.allocatedAmount.toFixed(2),
        originalCredit: c.originalCredit.toFixed(2),
        remainingCredit: balance.toFixed(2),
        effectiveDate: format(c.effectiveAt),
        settlementId: approved?.settlementId ?? null,
        reason: c.reason,
        allocations: c.allocations,
        canApprove: configured && auth.canPost && status === "PROPOSED" && c.preparedById !== actor.actorId,
        canDecline: auth.canPost && status === "PROPOSED" && c.preparedById !== actor.actorId,
        canApply:
          accounts?.arAccountId === c.arAccountId &&
          accounts?.liabilityAccountId === c.liabilityAccountId &&
          doc?.open === true &&
          auth.canPost &&
          status === "APPROVED" &&
          balance.gt(0),
        canReverse:
          auth.canPost &&
          auth.canReverse &&
          status === "APPROVED" &&
          c.preparedById !== actor.actorId &&
          approved?.actorId !== actor.actorId &&
          balance.eq(c.originalCredit),
        applications,
        history: history.map((e) => ({
          operation: e.operation,
          actorId: e.actorId,
          actorName: e.actorName,
          reason: e.reason,
          effectiveDate: format(e.effectiveAt),
          recordedAt: e.createdAt.toISOString(),
          amount: e.amount.toFixed(2),
        })),
      }
    })
    return {
      nextCursor,
      enabled: configured,
      canPropose: configured && doc?.open === true && auth.canCollect,
      credits,
    }
  })
}
export type CustomerReceiptCreditWorkbench = Awaited<ReturnType<typeof readCustomerReceiptCreditWorkbench>>

export async function listPendingCustomerReceiptCredits(
  actor: CreditActor,
  options: { after?: string } = {},
) {
  return db.$transaction(async (tx: Tx) => {
    const auth = await access(tx, actor, false)
    if (!auth.canPost || !(await installed(tx))) return []
    return tx.$queryRaw<
      {
        creditId: string
        customerId: string
        documentId: string
        documentNumber: string
        receiptReference: string
        originalCredit: string
        currency: string
      }[]
    >`
      SELECT c.id AS "creditId", c."customerId", c.allocations->0->>'documentId' AS "documentId",c.allocations->0->>'documentNumber' AS "documentNumber",
      c."receiptReference",c."originalCredit"::text AS "originalCredit",c.currency FROM customer_receipt_credits c
      JOIN locations l ON l."organizationId"=c."organizationId" AND l.id=c."locationId" AND l."isActive" AND l."deletedAt" IS NULL
      WHERE c."organizationId"=${actor.organizationId} AND (${auth.siteScope?.managerId ?? null}::text IS NULL OR l."managerId"=${auth.siteScope?.managerId ?? null}::text)
      AND (${options.after ?? null}::text IS NULL OR (c."createdAt",c.id) > (SELECT a."createdAt",a.id FROM customer_receipt_credits a JOIN locations al ON al.id=a."locationId" AND al."organizationId"=a."organizationId" WHERE a.id=${options.after ?? null}::text AND a."organizationId"=c."organizationId" AND (${auth.siteScope?.managerId ?? null}::text IS NULL OR al."managerId"=${auth.siteScope?.managerId ?? null}::text)))
      AND NOT EXISTS(SELECT FROM customer_receipt_credit_events e WHERE e."creditId"=c.id AND e.operation IN('APPROVE','DECLINE')) ORDER BY c."createdAt",c.id LIMIT 101`
  })
}
