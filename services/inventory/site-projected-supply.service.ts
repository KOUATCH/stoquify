import "server-only"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { expandPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { isUsableAccount } from "@/services/roles/role-custodian-policy"
import type { SiteProjectedSupply, SiteProjectedSupplyInput, SiteSupplyRow } from "@/types/siteProjectedSupply"
import { siteSupplyProjectionEnabled } from "./site-shortage-feature"
import { readableStockLocation, stockSiteAccess } from "./site-shortage-scope"
import { projectedPurchaseSql } from "./site-projected-purchase.sql"
import { projectedTransferSql } from "./site-projected-transfer.sql"

const id = z.string().trim().min(1).max(191)
const query = z.object({
  organizationId: id, itemId: id, locationId: id,
  page: z.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.number().int().min(1).max(50).default(20),
}).strict()

export type SiteSupplyScope = { organizationId: string; actorId: string; sessionId: string; sessionToken: string }
type Scope = SiteSupplyScope
export type SiteSupplySnapshot = {
  available: Prisma.Decimal | null; reserved: Prisma.Decimal | null
  transfer: Prisma.Decimal; transferUncertain: Prisma.Decimal; due: Prisma.Decimal
  accepted: Prisma.Decimal; held: Prisma.Decimal; rejected: Prisma.Decimal
  overdue: Prisma.Decimal; unassigned: Prisma.Decimal; total: number; evidenceRevision: string | null
  supplyAfterCutoff?: Prisma.Decimal
  rows: (Omit<SiteSupplyRow, "href"> & { linkId: string | null })[]
}

export async function readSiteSupplyScopeInTx(tx: Prisma.TransactionClient, scope: Scope, now: Date) {
  const { actorId, organizationId } = scope
  const actor = await tx.user.findFirst({
    where: { id: actorId, organizationId, organization: { isActive: true, deletedAt: null },
      sessions: { some: { id: scope.sessionId, userId: actorId, token: scope.sessionToken, expiresAt: { gt: now } } } },
    select: { isActive: true, isVerified: true, emailVerified: true, isLocked: true, lockedUntil: true,
      organization: { select: { timezone: true, currency: true } },
      roles: { where: { organizationId }, select: { code: true, permissions: true } } },
  })
  if (!actor || !isUsableAccount(actor, now)) throw new ForbiddenError("Current inventory access is required.")
  const permissions = expandPermissions(actor.roles.flatMap(role => role.permissions))
  const sites = stockSiteAccess({ userId: actorId, roles: actor.roles, permissions, isSuperUser: hasRbacPermission(permissions, "*") })
  const moduleAccess = (moduleSlug: "purchasing" | "inventory") => evaluateModuleAccessInTx(tx, {
    organizationId, userId: actorId, actorPermissions: permissions, moduleSlug, accessIntent: "read",
    surface: "inventory.replenishment.projected-supply", surfaceType: "action", mode: "enforce",
  })
  if (!sites.visible || !(await moduleAccess("inventory")).allowed) throw new ForbiddenError("Current inventory access is required.")
  const purchaseVisible = hasRbacPermission(permissions, "purchases.orders.read") && (await moduleAccess("purchasing")).allowed
  return { sites, purchaseVisible, permissions, roles: actor.roles, canPlan: hasRbacPermission(permissions, "inventory.replenishment.manage"),
    timeZone: actor.organization.timezone, currency: actor.organization.currency }
}

export function siteProjection(snapshot: SiteSupplySnapshot, purchaseVisible: boolean, tenantWide: boolean): SiteProjectedSupply["summary"] {
  const po = (value: Prisma.Decimal) => purchaseVisible ? value.toNumber() : null
  return {
    available: snapshot.available?.toNumber() ?? null, reserved: snapshot.reserved?.toNumber() ?? null,
    transferInTransit: snapshot.transfer.toNumber(), transferUncertain: snapshot.transferUncertain.toNumber(),
    purchaseDue: po(snapshot.due), accepted: po(snapshot.accepted), held: po(snapshot.held),
    rejected: po(snapshot.rejected), overdue: po(snapshot.overdue),
    unassignedPurchase: tenantWide ? po(snapshot.unassigned) : null,
    uncertain: tenantWide ? po(snapshot.unassigned.plus(snapshot.transferUncertain)) : null,
    projectedAvailable: purchaseVisible && snapshot.available !== null
      ? snapshot.available.plus(snapshot.transfer).plus(snapshot.due).toNumber() : null,
  }
}

function validateQuery(input: SiteProjectedSupplyInput, scope: Scope) {
  if (!siteSupplyProjectionEnabled()) throw new BusinessRuleError("Site supply projections are paused.")
  const parsed = query.parse(input)
  if (scope.organizationId !== parsed.organizationId) throw new ForbiddenError("Organization mismatch.")
  return parsed
}

export function siteSupplySnapshotSql({
  organizationId, itemId, locationId, managerId, purchaseVisible, businessDay, asOf, review, page, cutoff,
}: {
  organizationId: string; itemId: string | Prisma.Sql; locationId: string; managerId: string | null
  purchaseVisible: boolean; businessDay: string; asOf: Date; review: boolean
  page?: { size: number; offset: number }; cutoff?: string
}) {
  const purchases = purchaseVisible ? Prisma.sql`UNION ALL SELECT * FROM (${projectedPurchaseSql(organizationId, itemId, locationId, managerId, businessDay)}) p` : Prisma.empty
  // Firming reviews must also detect a replacement commitment with the same quantity, even on another page.
  // Historical postings are covered by the stock version. Unassigned supply has no claim on this site.
  const revision = review ? Prisma.sql`encode(sha256(convert_to(coalesce(string_agg(
    jsonb_build_array(id, reason, status, quantity, due_at, occurred_at)::text, chr(10) ORDER BY id)
    FILTER (WHERE reason NOT IN ('ACCEPTED','PURCHASE_CANCELLED','RECEIPT_CANCELLED','DESTINATION_UNCERTAIN')), ''), 'UTF8')), 'hex')` : Prisma.sql`NULL::text`
  const afterCutoff = cutoff ? Prisma.sql`, coalesce(sum(quantity) FILTER (
    WHERE reason IN ('TRANSFER_IN_TRANSIT','PURCHASE_DUE','PURCHASE_OVERDUE') AND due_at::date > ${cutoff}::date
  ),0) AS "supplyAfterCutoff"` : Prisma.empty
  return Prisma.sql`
    WITH site AS (
      SELECT "quantityAvailable" AS available, "quantityReserved" AS reserved, "quantityInTransit" AS transit, "updatedAt"
      FROM inventory_levels WHERE "itemId" = ${itemId} AND "locationId" = ${locationId}
    ), transfers AS (${projectedTransferSql(organizationId, itemId, locationId, asOf)}),
    evidence AS (
      SELECT * FROM transfers
      ${purchases}
      UNION ALL
      SELECT 'site:unexplained', 'SITE_BALANCE', NULL, NULL, NULL, 'UNVERIFIED', 'UNEXPLAINED_TRANSIT',
        gap, NULL::timestamp, s."updatedAt"
      FROM site s CROSS JOIN LATERAL (
        SELECT s.transit - coalesce(sum(t.quantity), 0) AS gap FROM transfers t
      ) difference WHERE gap > 0
    ), page_rows AS (
      SELECT * FROM evidence ORDER BY occurred_at DESC, id ASC LIMIT ${page?.size ?? 0} OFFSET ${page?.offset ?? 0}
    )
    SELECT (SELECT available FROM site) AS available, (SELECT reserved FROM site) AS reserved,
      coalesce(sum(quantity) FILTER (WHERE reason = 'TRANSFER_IN_TRANSIT'),0) AS transfer,
      coalesce(sum(quantity) FILTER (WHERE kind IN ('TRANSFER','SITE_BALANCE') AND reason <> 'TRANSFER_IN_TRANSIT'),0) AS "transferUncertain",
      coalesce(sum(quantity) FILTER (WHERE reason IN ('PURCHASE_DUE','PURCHASE_OVERDUE')),0) AS due,
      coalesce(sum(quantity) FILTER (WHERE reason = 'PURCHASE_OVERDUE'),0) AS overdue,
      coalesce(sum(quantity) FILTER (WHERE reason = 'DESTINATION_UNCERTAIN'),0) AS unassigned,
      coalesce(sum(quantity) FILTER (WHERE reason = 'ACCEPTED'),0) AS accepted,
      coalesce(sum(quantity) FILTER (WHERE reason = 'HELD'),0) AS held,
      coalesce(sum(quantity) FILTER (WHERE reason = 'REJECTED'),0) AS rejected,
      count(*)::integer AS total, ${revision} AS "evidenceRevision", (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',p.id,'kind',p.kind,'documentId',p.document_id,'reference',p.reference,'linkId',p.link_id,
        'status',p.status,'reason',p.reason,'quantity',p.quantity,
        'contributes',p.reason IN ('TRANSFER_IN_TRANSIT','PURCHASE_DUE','PURCHASE_OVERDUE'),
        'dueDate',to_char(p.due_at,'YYYY-MM-DD'),
        'occurredAt',to_char(p.occurred_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) ORDER BY p.occurred_at DESC, p.id ASC), '[]'::jsonb) FROM page_rows p) AS rows
      ${afterCutoff}
    FROM evidence
  `
}

async function siteSupplyInTx(tx: Prisma.TransactionClient, selection: z.output<typeof query>, scope: Scope, review: boolean, cutoff?: string) {
  const { organizationId, itemId, locationId, page, pageSize } = selection
  const asOf = new Date()
  const { sites, purchaseVisible, canPlan, timeZone } = await readSiteSupplyScopeInTx(tx, scope, asOf)
  if (review && !canPlan) throw new ForbiddenError("Current replenishment planning access is required.")
  const location = await tx.location.findFirst({ where: { ...readableStockLocation(organizationId, sites), id: locationId }, select: { id: true } })
  const item = await tx.item.findFirst({ where: { id: itemId, organizationId, isActive: true, isDiscontinued: false, trackInventory: true, deletedAt: null }, select: { id: true } })
  if (!location || !item) throw new NotFoundError("This inventory site or item is unavailable.")
  // PO promises are business dates. Custody expiry uses UTC just like the stock-receipt writer.
  const businessDay = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(asOf)
  const [snapshot] = await tx.$queryRaw<SiteSupplySnapshot[]>`${siteSupplySnapshotSql({
    organizationId, itemId, locationId, managerId: sites.managerId, purchaseVisible, businessDay, asOf, review, cutoff,
    page: { size: pageSize, offset: (page - 1) * pageSize },
  })}`
  const projection: SiteProjectedSupply = {
    asOf: asOf.toISOString(), itemId, locationId, purchaseVisible,
    summary: siteProjection(snapshot, purchaseVisible, sites.managerId === null),
    rows: snapshot.rows.map(({ linkId, ...row }) => ({
      ...row,
      href: linkId === null ? null : (row.kind === "TRANSFER" ? "/dashboard/inventory/transfers/" : "/dashboard/purchase-orders/") + encodeURIComponent(linkId)
        + (row.kind === "GOODS_RECEIPT" ? "?tab=receipts" : ""),
    })),
    page, pageSize, totalRows: snapshot.total,
  }
  return { projection, evidenceRevision: snapshot.evidenceRevision,
    supplyAfterCutoff: purchaseVisible ? snapshot.supplyAfterCutoff?.toNumber() ?? null : null }
}

export async function readSiteProjectedSupply(input: SiteProjectedSupplyInput, scope: Scope): Promise<SiteProjectedSupply> {
  const selection = validateQuery(input, scope)
  return db.$transaction(async tx => (await siteSupplyInTx(tx, selection, scope, false)).projection,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export async function readSiteSupplyForReviewInTx(tx: Prisma.TransactionClient, input: Pick<SiteProjectedSupplyInput, "organizationId" | "itemId" | "locationId">, scope: Scope, cutoff?: string) {
  const selection = validateQuery({ ...input, page: 1, pageSize: 1 }, scope)
  const { projection, evidenceRevision, supplyAfterCutoff } = await siteSupplyInTx(tx, selection, scope, true, cutoff)
  if (!evidenceRevision) throw new Error("Missing supply review evidence.")
  return { projection, evidenceRevision, supplyAfterCutoff }
}
