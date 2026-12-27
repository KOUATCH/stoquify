import "server-only"

import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import { trackedTradeReservationsEnabled } from "./delivery-release-control"
import {
  createDeliveryOrderInTx, loadDeliveryOrderInTx, lockDeliveryCommandReceiptInTx, lockDeliveryCustomerAssignmentInTx,
} from "./delivery-order.service"
import {
  DeliveryBulkFormatError,
  deliveryBulkDraftInput,
  deliveryBulkRecoveryInput,
  deliveryBulkInput,
  groupDeliveryBulkRows,
  parseDeliveryBulkTable,
  type DeliveryBulkIssue,
  type DeliveryBulkDraftResult,
  type DeliveryBulkExclusion,
  type DeliveryBulkPreview,
  type DeliveryBulkRow,
} from "./delivery-bulk-intake.contracts"

export function deliveryBulkIntakeEnabled() {
  return process.env.STOQUIFY_DELIVERY_BULK_INTAKE_ENABLED === "true"
}

function bulkDraftsEnabled() {
  return deliveryBulkIntakeEnabled() && process.env.STOQUIFY_DELIVERY_BULK_DRAFTS_ENABLED === "true"
}

function readSource(text: string) {
  try { return groupDeliveryBulkRows(parseDeliveryBulkTable(text)) }
  catch (error) {
    if (error instanceof DeliveryBulkFormatError) throw new BusinessRuleError(error.message)
    throw error
  }
}

async function lockCatalogInTx(tx: Prisma.TransactionClient, organizationId: string, customerCodes: string[], skus: string[]) {
  await tx.$queryRaw`SELECT id FROM customers WHERE "organizationId"=${organizationId} AND code IN (${Prisma.join(customerCodes)}) ORDER BY id FOR SHARE`
  if (!skus.length) return
  const rows = await tx.$queryRaw<{ unitId: string | null; taxRateId: string | null }[]>`
    SELECT "unitId", "taxRateId" FROM items WHERE "organizationId"=${organizationId} AND sku IN (${Prisma.join(skus)}) ORDER BY id FOR SHARE`
  const unitIds = [...new Set(rows.flatMap(row => row.unitId ? [row.unitId] : []))]
  const taxRateIds = [...new Set(rows.flatMap(row => row.taxRateId ? [row.taxRateId] : []))]
  if (unitIds.length) await tx.$queryRaw`SELECT id FROM units WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(unitIds)}) ORDER BY id FOR SHARE`
  if (taxRateIds.length) await tx.$queryRaw`SELECT id FROM tax_rates WHERE "organizationId"=${organizationId} AND id IN (${Prisma.join(taxRateIds)}) ORDER BY id FOR SHARE`
}

function countSkus(rows: DeliveryBulkRow[]) {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.sku, (counts.get(row.sku) ?? 0) + 1)
  return counts
}

type Source = ReturnType<typeof readSource>
type SiteScope = Awaited<ReturnType<typeof authorizeDeliveryInTx>>["siteScope"]
async function reviewOrdersInTx(tx: Prisma.TransactionClient, scope: DeliveryActor, locationId: string, siteScope: SiteScope,
  { groups, unassigned }: Source, sourceHash: string, exclusions: DeliveryBulkExclusion[], lockCatalog = false) {
    const { organizationId } = scope
    const rows = groups.flat()
    const exclusionByLine = new Map(exclusions.map(exclusion => [exclusion.line, exclusion.reason]))
    const applicableLines = new Set(rows.map(row => row.line))
    if (exclusions.some(exclusion => !applicableLines.has(exclusion.line)))
      throw new BusinessRuleError("An excluded line could not be assigned to the selected order.")
    const customerCodes = [...new Set(groups.map(group => group[0].customerCode))]
    const skus = [...new Set(rows.filter(row => !row.issues.length).map(row => row.sku))]
    if (lockCatalog && customerCodes.length) await lockCatalogInTx(tx, organizationId, customerCodes, skus)
    const [organization, customers, items] = await Promise.all([
      tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { currency: true } }),
      tx.customer.findMany({ where: { organizationId, isActive: true, deletedAt: null,
        code: { in: customerCodes },
        ...(siteScope ? { locationAssignments: { some: { organizationId, locationId } } } : {}),
      }, select: { id: true, code: true, name: true, paymentTerms: true }, take: groups.length }),
      tx.item.findMany({ where: { organizationId, isActive: true, isDiscontinued: false, deletedAt: null, trackInventory: true,
        sku: { in: skus },
        ...(trackedTradeReservationsEnabled() ? {} : { trackSerialNumbers: false, trackBatches: false, trackExpiry: false }),
      }, select: { id: true, sku: true, sellingPrice: true, trackSerialNumbers: true,
        unit: { select: { id: true, symbol: true, organizationId: true, isActive: true } },
        taxRate: { select: { rate: true, organizationId: true, isActive: true } },
      }, take: rows.length }),
    ])
    const customersByCode = new Map(customers.map(customer => [customer.code, customer]))
    const itemsBySku = new Map(items.map(item => [item.sku, item]))
    const orders = groups.map(group => {
      const { reference, customerCode } = group[0]
      const customer = customersByCode.get(customerCode)
      const occurrences = countSkus(group)
      const selected = countSkus(group.filter(row => !exclusionByLine.has(row.line)))
      const reviewed = group.map((row): DeliveryBulkPreview["orders"][number]["rows"][number] => {
        const issues: DeliveryBulkIssue[] = [...row.issues]
        const exclusionReason = exclusionByLine.get(row.line)
        if (!customer) issues.push("CUSTOMER")
        if (((exclusionReason ? occurrences : selected).get(row.sku) ?? 0) > 1) issues.push("DUPLICATE_ITEM")
        const item = itemsBySku.get(row.sku)
        if (!row.issues.length && (!item || item.sellingPrice.isNegative() || (item.taxRate &&
          (!item.taxRate.isActive || item.taxRate.organizationId !== organizationId || item.taxRate.rate.lt(0) || item.taxRate.rate.gt(100))))) issues.push("ITEM")
        else if (item && !row.issues.length) {
          if (!item.unit?.isActive || item.unit.organizationId !== organizationId || row.unit !== item.unit.symbol) issues.push("UNIT")
          if (!issues.includes("QUANTITY") && item.trackSerialNumbers && !new Prisma.Decimal(row.quantity).isInteger()) issues.push("QUANTITY")
        }
        if (exclusionReason && !issues.length) throw new BusinessRuleError("Exclude only a line that needs correction.")
        return { ...row, issues, ...(exclusionReason ? { exclusionReason } : {}), ...(item && customer && !issues.length ? {
          itemId: item.id, unitPrice: item.sellingPrice.toFixed(2), taxRate: new Prisma.Decimal(item.taxRate?.rate ?? 0).toFixed(3),
        } : {}) }
      })
      const included = reviewed.filter(row => !row.exclusionReason)
      const excluded = reviewed.flatMap(row => row.exclusionReason ? [{ line: row.line, reason: row.exclusionReason, issues: row.issues }] : [])
      const ready = !!customer && unassigned.length === 0 && included.length > 0 && included.every(row => row.issues.length === 0)
      return { reference, customerCode, customerId: customer?.id, customerName: customer?.name ?? null, ready, rows: reviewed,
        priceRevision: ready && customer ? hashBusinessPayload({ organizationId, locationId, currency: organization.currency,
          customerId: customer.id, customerCode, paymentTerms: customer.paymentTerms, reference, sourceHash, excluded,
          rows: included.map(row => ({ line: row.line, itemId: row.itemId, sku: row.sku, unit: row.unit,
            quantity: new Prisma.Decimal(row.quantity).toFixed(3), unitPrice: row.unitPrice, taxRate: row.taxRate })),
        }) : null,
      }
    })
    return { currency: organization.currency, locationId, unassigned, orders, draftCreationEnabled: bulkDraftsEnabled() }
}

export async function previewDeliveryBulkIntake(raw: unknown, scope: DeliveryActor): Promise<DeliveryBulkPreview> {
  if (!deliveryBulkIntakeEnabled()) throw new ForbiddenError("Bulk delivery order review is unavailable.")
  const parsed = deliveryBulkInput.safeParse(raw)
  if (!parsed.success) throw new BusinessRuleError("Use a selected delivery site and a bounded order table.")
  const { locationId, text, exclusions = [] } = parsed.data
  const source = readSource(text)
  const sourceHash = hashBusinessPayload(text)
  return db.$transaction(async tx => {
    const { siteScope } = await authorizeDeliveryInTx(tx, scope, "sales.orders.create", locationId, "read")
    const preview = await reviewOrdersInTx(tx, scope, locationId, siteScope, source, sourceHash, exclusions)
    return { ...preview, orders: preview.orders.map(({ customerId: _customerId, ...order }) => order) }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

function retainedRequestHash(payload: Prisma.JsonValue) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null
  const evidence = payload.bulkReview
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return null
  return evidence.requestHash
}

async function loadRetainedDraft(tx: Prisma.TransactionClient, scope: DeliveryActor, locationId: string, siteScope: SiteScope,
  existing: NonNullable<Awaited<ReturnType<typeof lockDeliveryCommandReceiptInTx>>>, requestHash?: string): Promise<DeliveryBulkDraftResult> {
  const conflict = () => new ConflictError("The saved order request does not match this review.")
  const retainedHash = retainedRequestHash(existing.payload)
  if (existing.eventType !== "delivery.order.created" || existing.status !== "APPLIED" || existing.actorId !== scope.actorId ||
    existing.locationId !== locationId || !existing.sourceId || typeof retainedHash !== "string" ||
    (requestHash !== undefined && retainedHash !== requestHash)) throw conflict()
  const order = await loadDeliveryOrderInTx(tx, scope.organizationId, existing.sourceId)
  if (order.locationId !== locationId) throw conflict()
  if (siteScope) await lockDeliveryCustomerAssignmentInTx(tx, scope.organizationId, locationId, order.customerId)
  return { orderId: order.id, orderNumber: order.orderNumber, replayed: true }
}

export async function recoverReviewedDeliveryBulkDraft(raw: unknown, scope: DeliveryActor): Promise<DeliveryBulkDraftResult | null> {
  const { locationId, commandId } = deliveryBulkRecoveryInput.parse(raw)
  return db.$transaction(async tx => {
    const { siteScope } = await authorizeDeliveryInTx(tx, scope, "sales.orders.create", locationId, "read")
    const existing = await lockDeliveryCommandReceiptInTx(tx, scope.organizationId, commandId)
    return existing ? loadRetainedDraft(tx, scope, locationId, siteScope, existing) : null
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function createReviewedDeliveryBulkDraft(raw: unknown, scope: DeliveryActor): Promise<DeliveryBulkDraftResult> {
  const parsed = deliveryBulkDraftInput.safeParse(raw)
  if (!parsed.success) throw new BusinessRuleError("Review one delivery order before creating its draft.")
  const { locationId, text, commandId, customerCode, reference, expectedPriceRevision } = parsed.data
  const sourceHash = hashBusinessPayload(text)
  const exclusions = [...(parsed.data.exclusions ?? [])].sort((a, b) => a.line - b.line)
  const requestHash = hashBusinessPayload({ locationId, sourceHash, customerCode, reference, expectedPriceRevision, exclusions })
  const { organizationId } = scope
  return db.$transaction(async tx => {
    const { siteScope } = await authorizeDeliveryInTx(tx, scope, "sales.orders.create", locationId)
    const existing = await lockDeliveryCommandReceiptInTx(tx, organizationId, commandId)
    if (existing) return loadRetainedDraft(tx, scope, locationId, siteScope, existing, requestHash)
    if (!bulkDraftsEnabled()) throw new ForbiddenError("New bulk delivery drafts are paused.")
    const { groups, unassigned } = readSource(text)
    const group = groups.find(rows => rows[0].reference === reference && rows[0].customerCode === customerCode)
    if (!group) throw new ConflictError("The saved order request does not match this review.")
    const review = await reviewOrdersInTx(tx, scope, locationId, siteScope, { groups: [group], unassigned }, sourceHash, exclusions, true)
    const [order] = review.orders
    if (!order.ready || !order.customerId || order.priceRevision !== expectedPriceRevision)
      throw new ConflictError("The order details or catalog terms changed. Review the source rows again.")
    const includedRows = order.rows.flatMap(row => !row.exclusionReason && row.itemId && row.unitPrice !== undefined && row.taxRate !== undefined ? [{
      line: row.line, itemId: row.itemId, quantity: new Prisma.Decimal(row.quantity).toFixed(3), unit: row.unit,
      unitPrice: row.unitPrice, taxRate: row.taxRate,
    }] : [])
    const result = await createDeliveryOrderInTx(tx, { ...scope, locationId, commandId, customerId: order.customerId,
      externalReference: reference, lines: includedRows.map(({ itemId, quantity }) => ({ itemId, quantity })),
    }, { requestHash, sourceHash, priceRevision: expectedPriceRevision, includedRows,
      excludedRows: order.rows.flatMap(row => row.exclusionReason ? [{ line: row.line, reason: row.exclusionReason, issues: row.issues }] : []),
    })
    return { orderId: result.order.id, orderNumber: result.order.orderNumber, replayed: result.replayed }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}
