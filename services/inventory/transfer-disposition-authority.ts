import "server-only"
import { Prisma } from "@prisma/client"
import { ApplicationError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { custodyAuthority, type CustodyScope } from "./transfer-custody-authority"

type Tx = Prisma.TransactionClient
export type TransferSite = {
  id: string
  transferNumber: string
  updatedAt: Date
  status: string
  fromLocationId: string
  toLocationId: string
  sourceManager: string | null
  destinationManager: string | null
}

export async function loadTransferDispositionScope(
  tx: Tx,
  organizationId: string,
  transferId: string,
  scope: CustodyScope,
  write: boolean,
) {
  if (scope.organizationId !== organizationId) throw new ForbiddenError("Organization mismatch.")
  const [t] = await tx.$queryRaw<TransferSite[]>(Prisma.sql`
    SELECT t.id, t."transferNumber", t."updatedAt", t.status, t."fromLocationId", t."toLocationId",
      src."managerId" AS "sourceManager", dst."managerId" AS "destinationManager"
    FROM stock_transfers t
    JOIN locations src ON src.id = t."fromLocationId" AND src."organizationId" = t."organizationId"
    JOIN locations dst ON dst.id = t."toLocationId" AND dst."organizationId" = t."organizationId"
    WHERE t."organizationId" = ${organizationId} AND t.id = ${transferId} AND t."deletedAt" IS NULL
      AND src."isActive" AND src."deletedAt" IS NULL AND dst."isActive" AND dst."deletedAt" IS NULL
    ${write ? Prisma.sql`FOR UPDATE OF t` : Prisma.sql`FOR SHARE OF t`} FOR SHARE OF src, dst
  `)
  if (!t) throw new NotFoundError("Active transfer unavailable.")
  const auth = await custodyAuthority(tx, scope, write)
  const dest = !auth.site || auth.site.managerId === t.destinationManager
  if (!dest && auth.site?.managerId !== t.sourceManager)
    throw new ForbiddenError("This transfer is outside your assigned sites.")
  return { t, auth, dest }
}

export async function requireTransferFinanceSession(tx: Tx, scope: CustodyScope) {
  const now = new Date()
  const session = await tx.session.findFirst({
    where: {
      id: scope.sessionId,
      token: scope.sessionToken,
      userId: scope.actorId,
      expiresAt: { gt: now },
      assuranceOrganizationId: scope.organizationId,
      assuranceMethod: { not: null },
      assuranceLevel: { gte: 1 },
      assuranceVerifiedAt: { lte: now, gte: new Date(now.getTime() - 300000) },
      OR: [{ assuranceLockedUntil: null }, { assuranceLockedUntil: { lte: now } }],
    },
    select: { assuranceVerifiedAt: true, assuranceMethod: true },
  })
  if (!session?.assuranceVerifiedAt || !session.assuranceMethod)
    throw new ApplicationError(
      "FRESH_AUTH_REQUIRED",
      "Verify your identity before posting a transfer write-off.",
      403,
    )
  return session.assuranceVerifiedAt
}
