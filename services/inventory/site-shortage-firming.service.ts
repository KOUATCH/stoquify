import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError, IdempotencyConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { assertPurchaseAuthoringWriteInTx, purchaseAuthoringWritesEnabled } from "@/services/purchase-order/purchase-order-authoring.service"
import { createPurchaseOrderInTx } from "@/services/purchase-order/purchase-order.service"
import type { SiteShortageDraft, SiteShortageFirmCommand, SiteShortageFirmingInput, SiteShortageFirmResult, SiteShortageFirmingView, SiteShortageGroupCommand, SiteShortageGroupResult } from "@/types/siteShortageFirming"
import type { SiteShortageReviewInput } from "@/types/siteShortageReview"
import { branchReplenishmentPurchaseConfirmationEnabled, branchReplenishmentTransferConfirmationEnabled } from "./branch-replenishment-feature"
import { assertReplenishmentDonorCapacityInTx } from "./branch-replenishment-donor"
import { branchReplenishmentSupplyExceptions } from "./branch-replenishment-preview"
import { createStockTransfer } from "./inventory-transfer.service"
import { readSiteSupplyScopeInTx, type SiteSupplyScope } from "./site-projected-supply.service"
import { reviewSiteShortageInTx } from "./site-shortage-review.service"
import { readableStockLocation } from "./site-shortage-scope"
import { transferSiteWhere, assertTransferSiteAuthorityInTx } from "./transfer-site-authority"

const id = z.string().trim().min(1).max(191)
const target = z.object({ organizationId: id, itemId: id, locationId: id })
const search = z.string().trim().max(100).optional()
const viewInput = target.extend({ supplierSearch: search, sourceSearch: search }).strict()
const expectedDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s =>
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s, "Enter a valid delivery date.")
const base = target.extend({
  requestId: z.string().uuid(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), previousDecisionId: z.string().uuid().nullable(),
  quantity: z.string().regex(/^\d{1,9}(?:\.\d{1,3})?$/).refine(s => new Prisma.Decimal(s).gt(0)), expectedDate,
})
const commands = z.discriminatedUnion("kind", [
  base.extend({ kind: z.literal("PURCHASE_ORDER"), supplierId: id, expectedCurrency: z.string().regex(/^[A-Z]{3}$/),
    unitPrice: z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/), taxRate: z.string().regex(/^\d{1,3}(?:\.\d{1,3})?$/).refine(s => new Prisma.Decimal(s).lte(100)) }).strict(),
  base.extend({ kind: z.literal("TRANSFER"), fromLocationId: id }).strict(),
])
const groupBase = base.pick({ organizationId: true, locationId: true, requestId: true, expectedDate: true }).extend({ planningCutoff: expectedDate })
const groupLine = base.pick({ itemId: true, expectedRevision: true, previousDecisionId: true, quantity: true })
const groupPurchaseLine = groupLine.extend(commands.options[0].pick({ unitPrice: true, taxRate: true }).shape).strict()
const groupCommands = z.discriminatedUnion("kind", [
  groupBase.extend({ kind: z.literal("PURCHASE_ORDER"), supplierId: id, expectedCurrency: commands.options[0].shape.expectedCurrency,
    lines: z.array(groupPurchaseLine).min(1).max(100) }).strict(),
  groupBase.extend({ kind: z.literal("TRANSFER"), fromLocationId: id,
    lines: z.array(groupLine.strict()).min(1).max(100) }).strict(),
])
type Tx = Prisma.TransactionClient
type Decision = SiteShortageDraft & { generation: number; requestHash: string }
const enabled = () => process.env.SITE_SHORTAGE_FIRMING_ENABLED === "true"

async function authorize(tx: Tx, site: Pick<SiteShortageReviewInput, "organizationId" | "locationId">, scope: SiteSupplyScope, write: boolean) {
  const { organizationId, actorId, sessionId } = scope
  if (site.organizationId !== organizationId) throw new ForbiddenError("Organization mismatch.")
  if (write) {
    await tx.$queryRaw`SELECT id FROM users WHERE id=${actorId} AND "organizationId"=${organizationId} FOR SHARE`
    await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" m ON m."A"=r.id
      WHERE m."B"=${actorId} AND r."organizationId"=${organizationId} ORDER BY r.id FOR SHARE OF r,m`
    await tx.$queryRaw`SELECT id FROM sessions WHERE id=${sessionId} AND "userId"=${actorId} FOR SHARE`
  }
  const access = await readSiteSupplyScopeInTx(tx, scope, new Date())
  if (!access.canPlan) throw new ForbiddenError("Replenishment planning permission is required.")
  const location = await tx.location.findFirst({ where: { ...readableStockLocation(organizationId, access.sites), id: site.locationId }, select: { id: true } })
  if (!location) throw new NotFoundError("Site unavailable.")
  const organization = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { currency: true } })
  const canBuy = access.purchaseVisible && hasRbacPermission(access.permissions, "purchases.orders.create")
  const canMove = hasRbacPermission(access.permissions, "inventory.stock.transfer")
  return { ...access, canBuy, canMove, currency: organization.currency, transferSites: transferSiteWhere({
    userId: actorId, roles: access.roles, isSuperUser: hasRbacPermission(access.permissions, "*"),
  }) }
}

async function moduleWrite(tx: Tx, scope: SiteSupplyScope, permissions: string[], moduleSlug: "inventory" | "purchasing") {
  return (await evaluateModuleAccessInTx(tx, { organizationId: scope.organizationId, userId: scope.actorId, actorPermissions: permissions,
    moduleSlug, surfaceType: "action", surface: "inventory.replenishment.firm", accessIntent: "write", mode: "enforce" })).allowed
}

async function decisions(tx: Tx, t: SiteShortageReviewInput, requestId?: string): Promise<Decision[]> {
  // Read live states under the same snapshot as supply. A pending native document does not itself count as inbound stock.
  return tx.$queryRaw<Decision[]>(Prisma.sql`
    SELECT d.id,d.generation,d."requestHash",d.kind,coalesce(d."purchaseOrderId",d."stockTransferId") AS "documentId",
      d."documentNumber",coalesce(p.status::text,s.status::text) AS "documentStatus",d.quantity::text,d."actorId",
      to_char(d."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      CASE WHEN coalesce(p.status::text,s.status::text)='CANCELLED' OR p."deletedAt" IS NOT NULL OR s."deletedAt" IS NOT NULL THEN 'CANCELLED'
        WHEN p.status IN ('DRAFT','SUBMITTED') AND (p."locationId" IS DISTINCT FROM d."locationId" OR d.quantity IS DISTINCT FROM
          (SELECT SUM(l."orderedQuantity") FROM purchase_order_lines l WHERE l."purchaseOrderId"=p.id AND l."itemId"=d."itemId")
          OR d.review ? 'groupTerms' AND (
            p."supplierId" IS DISTINCT FROM d.review->'groupTerms'->>'supplierId'
            OR p."expectedDeliveryDate"::date::text IS DISTINCT FROM d.review->'groupTerms'->>'expectedDate'
            OR NOT EXISTS (SELECT 1 FROM purchase_order_lines l WHERE l."purchaseOrderId"=p.id
              AND l.id=d.review->'groupTerms'->>'nativeLineId' AND l."itemId"=d."itemId"
              AND l."unitCost"=(d.review->'groupTerms'->>'unitPrice')::numeric
              AND l."taxRate"=(d.review->'groupTerms'->>'taxRate')::numeric AND l.discount=0))) THEN 'CHANGED'
        WHEN s.status IN ('DRAFT','SUBMITTED','APPROVED') AND (s."toLocationId"<>d."locationId" OR d.quantity IS DISTINCT FROM
          (SELECT SUM(l."requestedQuantity") FROM stock_transfer_lines l WHERE l."transferId"=s.id AND l."itemId"=d."itemId")
          OR d.review ? 'groupTerms' AND (
            s."fromLocationId" IS DISTINCT FROM d.review->'groupTerms'->>'fromLocationId'
            OR s."expectedDate"::date::text IS DISTINCT FROM d.review->'groupTerms'->>'expectedDate'
            OR NOT EXISTS (SELECT 1 FROM stock_transfer_lines l WHERE l."transferId"=s.id
              AND l.id=d.review->'groupTerms'->>'nativeLineId' AND l."itemId"=d."itemId" AND l."requestedQuantity"=d.quantity))) THEN 'CHANGED'
        WHEN p.status IN ('DRAFT','SUBMITTED') OR s.status IN ('DRAFT','SUBMITTED','APPROVED') THEN 'PENDING'
        ELSE 'COMMITTED' END AS state
    FROM site_shortage_decisions d
    LEFT JOIN purchase_orders p ON p.id=d."purchaseOrderId" AND p."organizationId"=d."organizationId"
    LEFT JOIN stock_transfers s ON s.id=d."stockTransferId" AND s."organizationId"=d."organizationId"
    WHERE d."organizationId"=${t.organizationId} AND ${requestId
      ? Prisma.sql`d."requestId"=${requestId}`
      : Prisma.sql`d."itemId"=${t.itemId} AND d."locationId"=${t.locationId}`}
    ORDER BY d.generation DESC LIMIT 25`)
}
function publicDecision(row: Decision): SiteShortageDraft {
  const { generation: _generation, requestHash: _hash, ...dto } = row
  return dto
}

export async function getSiteShortageFirming(input: SiteShortageFirmingInput, scope: SiteSupplyScope): Promise<SiteShortageFirmingView> {
  const selection = viewInput.parse(input), t = target.parse(selection)
  return db.$transaction(async tx => {
    const access = await authorize(tx, t, scope, false)
    const review = await reviewSiteShortageInTx(tx, t, scope)
    const isEnabled = enabled()
    const result = { enabled: isEnabled, currency: access.currency, review, previousDecisionId: null, active: null,
      history: [], canPurchase: false, canTransfer: false, suppliers: [], sources: [] }
    if (!access.purchaseVisible) return result
    if (!isEnabled) {
      const [storage] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('site_shortage_decisions') IS NOT NULL AS ready`
      if (!storage.ready) return result
    }
    const history = (await decisions(tx,t)).map(publicDecision)
    const newWork = isEnabled && await moduleWrite(tx, scope, access.permissions, "inventory")
    const canPurchase = newWork && access.canBuy && purchaseAuthoringWritesEnabled() && await moduleWrite(tx, scope, access.permissions, "purchasing")
    const canTransfer = newWork && access.canMove
    const find = (s: string) => ({ contains: s, mode: "insensitive" as const })
    const suppliers = canPurchase ? await tx.supplier.findMany({ where: { organizationId: t.organizationId, isActive: true, deletedAt: null,
      ...(selection.supplierSearch ? { OR: [{ name: find(selection.supplierSearch) }, { code: find(selection.supplierSearch) }] } : {}) },
      select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: 30 }) : []
    const sourceLevels = canTransfer ? await tx.inventoryLevel.findMany({ where: { itemId: t.itemId, quantityAvailable: { gt: 0 },
      location: { ...readableStockLocation(t.organizationId, access.sites), ...access.transferSites, id: { not: t.locationId },
        ...(selection.sourceSearch ? { OR: [{ name: find(selection.sourceSearch) }, { code: find(selection.sourceSearch) }] } : {}) } },
      select: { quantityAvailable: true, location: { select: { id: true, name: true } } },
      orderBy: [{ location: { name: "asc" } }, { locationId: "asc" }], take: 30 }) : []
    const latest = history[0]
    const active = latest && (latest.state === "PENDING" || latest.state === "CHANGED") ? latest : null
    return { ...result, history, previousDecisionId: latest?.id ?? null, active,
      canPurchase, canTransfer, suppliers, sources: sourceLevels.map(l => ({ ...l.location, available: l.quantityAvailable.toNumber() })) }
  }, { isolationLevel: "RepeatableRead", timeout: 15000 })
}

function retryable(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false
  return error.code === "P2034" || error.code === "P2002" || (error.code === "P2010" && ["40001","40P01","23505"].includes(String(error.meta?.code)))
}

async function lockDraftRequest(tx: Tx, organizationId: string, requestId: string, itemIds: string[], locationIds: string[]) {
  const requestKey = JSON.stringify(["site-shortage-request", organizationId, requestId])
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestKey},0))`
  const keys = new Set(itemIds.flatMap(itemId => locationIds.map(locationId =>
    JSON.stringify(["site-shortage-draft", organizationId, itemId, locationId]),
  )))
  for (const key of [...keys].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`
}

export async function firmSiteShortage(input: SiteShortageFirmCommand, scope: SiteSupplyScope): Promise<SiteShortageFirmResult> {
  const cmd = commands.parse(input), t = target.parse(cmd)
  const quantity = new Prisma.Decimal(cmd.quantity)
  const requestHash = hashBusinessPayload({ ...cmd, actorId: scope.actorId })
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async tx => {
        const { organizationId, actorId } = scope
        const access = await authorize(tx, t, scope, true)
        if (!access.purchaseVisible || !(cmd.kind === "TRANSFER" ? access.canMove : access.canBuy))
          throw new ForbiddenError("Current planning and document authority are required.")
        if (cmd.kind === "TRANSFER") {
          const readableSource = await tx.location.findFirst({ where: { ...readableStockLocation(organizationId, access.sites),
            id: cmd.fromLocationId }, select: { id: true } })
          if (!readableSource) throw new NotFoundError("Source site unavailable.")
          await assertTransferSiteAuthorityInTx(tx, organizationId, actorId, cmd.fromLocationId, t.locationId, "source")
        }
        await lockDraftRequest(tx, organizationId, cmd.requestId, [t.itemId],
          cmd.kind === "TRANSFER" ? [t.locationId, cmd.fromLocationId] : [t.locationId])
        if (!enabled()) {
          const [table] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('site_shortage_decisions') IS NOT NULL AS ready`
          if (!table.ready) throw new BusinessRuleError("Creating replenishment drafts is paused.")
        }
        const [prior] = await decisions(tx, t, cmd.requestId)
        if (prior) {
          if (prior.requestHash !== requestHash || prior.actorId !== actorId) throw new IdempotencyConflictError()
          return { decision: { ...publicDecision(prior), state: "PENDING", documentStatus: "DRAFT" }, replayed: true }
        }
        if (!enabled()) throw new BusinessRuleError("Creating replenishment drafts is paused.")
        if (!await moduleWrite(tx, scope, access.permissions, "inventory")) throw new ForbiddenError("Inventory writes are unavailable.")
        const review = await reviewSiteShortageInTx(tx, t, scope)
        const [head] = await decisions(tx,t)
        if (head?.state === "PENDING") throw new ConflictError("A replenishment draft already exists. Refresh to open it.")
        if (head?.state === "CHANGED") throw new ConflictError("The linked draft was edited. Resolve or cancel it before creating a replacement.")
        if (review.revision !== cmd.expectedRevision || (head?.id ?? null) !== cmd.previousDecisionId)
          throw new ConflictError("The shortage or linked document changed. Refresh and review it again.")
        if (review.state !== "SHORTFALL") throw new BusinessRuleError("A current, verified shortfall is required.")
        const siteItem = await tx.item.findFirstOrThrow({ where: { id: t.itemId, organizationId }, select: { trackSerialNumbers: true } })
        if (siteItem.trackSerialNumbers && !quantity.isInteger()) throw new BusinessRuleError("Serialized items require whole units.")
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: access.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
        if (cmd.expectedDate < today) throw new BusinessRuleError("Select a delivery date on or after the current business date.")
        let documentId: string, documentNumber: string
        if (cmd.kind === "PURCHASE_ORDER") {
          if (cmd.expectedCurrency !== access.currency) throw new ConflictError("The purchasing currency changed. Review the price again.")
          await assertPurchaseAuthoringWriteInTx(tx, { orgId: organizationId, userId: actorId, permissions: access.permissions,
            sessionId: scope.sessionId, sessionToken: scope.sessionToken })
          const po = await createPurchaseOrderInTx(tx, { organizationId, createdById: actorId, locationId: t.locationId,
            supplierId: cmd.supplierId, date: today, expectedDeliveryDate: cmd.expectedDate, shippingCost: 0,
            orderLines: [{ itemId: t.itemId, quantity: quantity.toNumber(), unitPrice: Number(cmd.unitPrice), taxRate: Number(cmd.taxRate), discount: 0 }] })
          documentId = po.id
          documentNumber = po.orderNumber
        } else {
          const { transfer } = await createStockTransfer({ organizationId, createdById: actorId, fromLocationId: cmd.fromLocationId,
            toLocationId: t.locationId, requestedDate: new Date(cmd.expectedDate), lines: [{ itemId: t.itemId, requestedQuantity: cmd.quantity }] }, tx)
          documentId = transfer.id
          documentNumber = transfer.transferNumber
        }
        const decisionId = randomUUID()
        await tx.$executeRaw`INSERT INTO site_shortage_decisions
          (id,"organizationId","itemId","locationId","actorId","requestId","requestHash","reviewRevision",review,generation,
           "previousDecisionId",kind,"purchaseOrderId","stockTransferId","documentNumber",quantity)
          VALUES (${decisionId},${organizationId},${t.itemId},${t.locationId},${actorId},${cmd.requestId},${requestHash},${review.revision},
            ${JSON.stringify(review)}::jsonb,${(head?.generation ?? 0)+1},${head?.id ?? null},${cmd.kind},
            ${cmd.kind === "PURCHASE_ORDER" ? documentId : null},${cmd.kind === "TRANSFER" ? documentId : null},${documentNumber},${quantity})`
        const [created] = await decisions(tx,t,cmd.requestId)
        return { decision: publicDecision(created), replayed: false }
      }, { isolationLevel: "Serializable", timeout: 20000, maxWait: 5000 })
    } catch (error) {
      if (!retryable(error)) throw error
      if (attempt >= 3) throw new ConflictError("The shortage changed concurrently. Reopen it and retry the original request.")
    }
  }
}

type GroupReceipt = Omit<SiteShortageGroupResult, "lines" | "replayed"> & {
  id: string
  grouped: boolean
  requestHash: string
  actorId: string
  locationId: string
}

export async function firmSiteShortageGroup(input: SiteShortageGroupCommand, scope: SiteSupplyScope): Promise<SiteShortageGroupResult> {
  const cmd = groupCommands.parse(input)
  const { organizationId, actorId } = scope
  const itemIds = cmd.lines.map(line => line.itemId).sort()
  if (new Set(itemIds).size !== itemIds.length) throw new BusinessRuleError("Review one line per product.")
  cmd.lines.sort((first, second) => first.itemId.localeCompare(second.itemId, "en"))
  const requestHash = hashBusinessPayload({ ...cmd, actorId })
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async tx => {
        const access = await authorize(tx, cmd, scope, true)
        if (!access.purchaseVisible || !(cmd.kind === "PURCHASE_ORDER" ? access.canBuy : access.canMove))
          throw new ForbiddenError("Current planning and document authority are required.")
        if (cmd.kind === "TRANSFER") {
          const readableSource = await tx.location.findFirst({ where: { ...readableStockLocation(organizationId, access.sites),
            id: cmd.fromLocationId }, select: { id: true } })
          if (!readableSource) throw new NotFoundError("Source site unavailable.")
          await assertTransferSiteAuthorityInTx(tx, organizationId, actorId, cmd.fromLocationId, cmd.locationId, "source")
        }
        const [storage] = await tx.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('site_shortage_draft_requests') IS NOT NULL AS ready`
        if (!storage.ready) throw new BusinessRuleError("Grouped replenishment is unavailable.")
        await lockDraftRequest(tx, organizationId, cmd.requestId, itemIds,
          cmd.kind === "TRANSFER" ? [cmd.locationId, cmd.fromLocationId] : [cmd.locationId])
        const [prior] = await tx.$queryRaw<GroupReceipt[]>`SELECT id,kind,grouped,"documentId","documentNumber","requestHash","actorId","locationId"
          FROM site_shortage_draft_requests WHERE "organizationId"=${organizationId} AND "requestId"=${cmd.requestId}`
        if (prior) {
          if (!prior.grouped || prior.requestHash !== requestHash || prior.actorId !== actorId || prior.locationId !== cmd.locationId)
            throw new IdempotencyConflictError()
          const lines = await tx.$queryRaw<SiteShortageGroupResult["lines"]>`SELECT "itemId",id AS "decisionId","nativeLineId"
            FROM site_shortage_decisions WHERE "draftRequestId"=${prior.id} ORDER BY "itemId"`
          return { kind: prior.kind, documentId: prior.documentId, documentNumber: prior.documentNumber, lines, replayed: true }
        }
        const admitsGroup = cmd.kind === "PURCHASE_ORDER"
          ? branchReplenishmentPurchaseConfirmationEnabled(organizationId, cmd.locationId)
          : branchReplenishmentTransferConfirmationEnabled(organizationId, cmd.locationId)
        if (!admitsGroup)
          throw new BusinessRuleError("Creating grouped replenishment drafts is paused.")
        if (!await moduleWrite(tx, scope, access.permissions, "inventory")) throw new ForbiddenError("Inventory writes are unavailable.")
        if (cmd.kind === "PURCHASE_ORDER") {
          if (cmd.expectedCurrency !== access.currency) throw new ConflictError("The purchasing currency changed. Review the group again.")
          await assertPurchaseAuthoringWriteInTx(tx, { orgId: organizationId, userId: actorId, permissions: access.permissions,
            sessionId: scope.sessionId, sessionToken: scope.sessionToken })
        }
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: access.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
        if (cmd.expectedDate < today || cmd.expectedDate > cmd.planningCutoff)
          throw new BusinessRuleError("Select a delivery date within the reviewed planning window.")
        const items = await tx.item.findMany({ where: { organizationId, id: { in: itemIds }, isActive: true, isDiscontinued: false,
          trackInventory: true, deletedAt: null }, select: { id: true, unit: { select: { isActive: true, organizationId: true } },
            trackSerialNumbers: true, trackBatches: true, trackExpiry: true } })
        if (items.length !== itemIds.length || items.some(item => !item.unit?.isActive || item.unit.organizationId !== organizationId ||
          item.trackSerialNumbers || item.trackBatches || item.trackExpiry))
          throw new BusinessRuleError("The group includes a product that needs individual review.")
        const mappings = cmd.kind === "PURCHASE_ORDER" ? await tx.itemSupplier.findMany({ where: { itemId: { in: itemIds }, supplierId: cmd.supplierId,
          supplier: { organizationId, isActive: true, deletedAt: null } },
          select: { itemId: true, minOrderQuantity: true, leadTimeDays: true, unitCost: true, lastPurchaseDate: true } }) : []
        const mappingByItem = new Map(mappings.map(mapping => [mapping.itemId, mapping]))
        const purchaseLines = new Map(cmd.kind === "PURCHASE_ORDER" ? cmd.lines.map(line => [line.itemId, line]) : [])
        const overlapping = await tx.$queryRaw<{ found: boolean }[]>(Prisma.sql`SELECT EXISTS (
          SELECT 1 FROM purchase_order_lines l JOIN purchase_orders p ON p.id=l."purchaseOrderId"
          WHERE p."organizationId"=${organizationId} AND p."locationId"=${cmd.locationId}
            AND p."deletedAt" IS NULL AND p.status IN ('DRAFT','SUBMITTED') AND l."itemId" IN (${Prisma.join(itemIds)})
          UNION ALL SELECT 1 FROM stock_transfer_lines l JOIN stock_transfers t ON t.id=l."transferId"
          WHERE t."organizationId"=${organizationId} AND t."toLocationId"=${cmd.locationId}
            AND t."deletedAt" IS NULL AND t.status IN ('DRAFT','SUBMITTED','APPROVED') AND l."itemId" IN (${Prisma.join(itemIds)})
        ) AS found`)
        if (overlapping[0].found) throw new ConflictError("A reviewed product is on an open draft. Recheck the group before confirming.")
        const reviewed = []
        for (const line of cmd.lines) {
          const target = { organizationId, locationId: cmd.locationId, itemId: line.itemId }
          const review = await reviewSiteShortageInTx(tx, target, scope, { cutoff: cmd.planningCutoff })
          const [head] = await decisions(tx, target)
          if (head?.state === "PENDING" || head?.state === "CHANGED" || review.revision !== line.expectedRevision ||
            (head?.id ?? null) !== line.previousDecisionId) throw new ConflictError("A reviewed product changed. Refresh the whole group.")
          const quantity = new Prisma.Decimal(line.quantity)
          if (review.state !== "SHORTFALL" || review.shortfall === null || quantity.gt(review.shortfall))
            throw new BusinessRuleError("Every group quantity must be within its current verified shortage.")
          if (branchReplenishmentSupplyExceptions(review, review.overdue, review.supplyAfterCutoff).length > 0)
            throw new BusinessRuleError("A reviewed product has incoming stock that needs individual review.")
          const purchaseLine = purchaseLines.get(line.itemId)
          if (purchaseLine) {
            const mapping = mappingByItem.get(line.itemId)
            if (!mapping?.unitCost?.gt(0) || !mapping.lastPurchaseDate || !new Prisma.Decimal(purchaseLine.unitPrice).gt(0) || mapping.minOrderQuantity?.gt(quantity))
              throw new BusinessRuleError("A reviewed product needs individual supplier or price review.")
            const leadTime = mapping.leadTimeDays
            if (leadTime === null || leadTime < 0 || leadTime > 365 || Date.parse(cmd.expectedDate) - Date.parse(today) < leadTime * 86_400_000)
              throw new BusinessRuleError("A reviewed delivery date does not meet the current supplier lead time.")
          }
          reviewed.push({ line, review, head, quantity })
        }
        let documentId: string, documentNumber: string
        let nativeLines: Map<string, string>
        if (cmd.kind === "PURCHASE_ORDER") {
          const order = await createPurchaseOrderInTx(tx, { organizationId, createdById: actorId, locationId: cmd.locationId,
            supplierId: cmd.supplierId, date: today, expectedDeliveryDate: cmd.expectedDate, shippingCost: 0,
            orderLines: cmd.lines.map(line => ({ itemId: line.itemId, quantity: Number(line.quantity),
              unitPrice: Number(line.unitPrice), taxRate: Number(line.taxRate), discount: 0 })) })
          documentId = order.id
          documentNumber = order.orderNumber
          nativeLines = new Map(order.lines.map(line => [line.itemId, line.id]))
        } else {
          await assertReplenishmentDonorCapacityInTx(tx, { organizationId, donorLocationId: cmd.fromLocationId,
            lines: reviewed.map(({ line, quantity }) => ({ itemId: line.itemId, quantity })) })
          const { transfer } = await createStockTransfer({ organizationId, createdById: actorId, fromLocationId: cmd.fromLocationId,
            toLocationId: cmd.locationId, requestedDate: new Date(cmd.expectedDate),
            lines: cmd.lines.map(line => ({ itemId: line.itemId, requestedQuantity: line.quantity })) }, tx)
          documentId = transfer.id
          documentNumber = transfer.transferNumber
          nativeLines = new Map(transfer.lines.map(line => [line.itemId, line.id]))
        }
        const ownerId = randomUUID()
        const reviewedInput = JSON.stringify({ ...cmd, planningDate: today })
        await tx.$executeRaw`INSERT INTO site_shortage_draft_requests (id,"organizationId","locationId","actorId","requestId","requestHash",
          kind,"documentId","documentNumber",grouped,"lineCount","reviewedInput")
          VALUES (${ownerId},${organizationId},${cmd.locationId},${actorId},${cmd.requestId},${requestHash},${cmd.kind},
            ${documentId},${documentNumber},TRUE,${reviewed.length},${reviewedInput}::jsonb)`
        const lines: SiteShortageGroupResult["lines"] = []
        for (const { line, review, head, quantity } of reviewed) {
          const nativeLineId = nativeLines.get(line.itemId)
          if (!nativeLineId) throw new ConflictError("The native draft did not retain every reviewed line.")
          const decisionId = randomUUID()
          const purchaseLine = purchaseLines.get(line.itemId)
          const groupTerms = cmd.kind === "PURCHASE_ORDER" && purchaseLine
            ? { supplierId: cmd.supplierId, currency: cmd.expectedCurrency, unitPrice: purchaseLine.unitPrice, taxRate: purchaseLine.taxRate }
            : { fromLocationId: cmd.kind === "TRANSFER" ? cmd.fromLocationId : null }
          const reviewSnapshot = { ...review, groupTerms: { ...groupTerms, nativeLineId, expectedDate: cmd.expectedDate } }
          await tx.$executeRaw`INSERT INTO site_shortage_decisions
            (id,"organizationId","itemId","locationId","actorId","requestId","requestHash","reviewRevision",review,generation,
             "previousDecisionId",kind,"purchaseOrderId","stockTransferId","documentNumber",quantity,"draftRequestId","nativeLineId")
            VALUES (${decisionId},${organizationId},${line.itemId},${cmd.locationId},${actorId},${decisionId},${requestHash},${review.revision},
              ${JSON.stringify(reviewSnapshot)}::jsonb,${(head?.generation ?? 0) + 1},${head?.id ?? null},${cmd.kind},
              ${cmd.kind === "PURCHASE_ORDER" ? documentId : null},${cmd.kind === "TRANSFER" ? documentId : null},${documentNumber},
              ${quantity},${ownerId},${nativeLineId})`
          lines.push({ itemId: line.itemId, decisionId, nativeLineId })
        }
        return { kind: cmd.kind, documentId, documentNumber, lines, replayed: false }
      }, { isolationLevel: "Serializable", timeout: 30000, maxWait: 5000 })
    } catch (error) {
      if (!retryable(error)) throw error
      if (attempt >= 3) throw new ConflictError("The group changed concurrently. Refresh or retry the original request.")
    }
  }
}
