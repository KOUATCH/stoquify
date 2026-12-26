import "server-only"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { hasAnyRbacPermission, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { getCustomerAROpenItems } from "@/services/accounting/ar-open-item.service"
import { readVerifiedStatementResponseInTx } from "@/services/accounting/customer-statement-response.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { readDeliveryActorInTx } from "@/services/order-to-cash/delivery-authority"
import type { CollectionsFollowupScope } from "./collections-followup.contract"
import { collectionsDay } from "./collections-followup-evidence"

const id = z.string().trim().min(1).max(191)
export const collectionsBatchPreviewSchema = z.object({
  locationId: id,
  currency: z.string().regex(/^[A-Z]{3}$/),
  customerIds: z.array(id).min(1).max(25).refine(ids => new Set(ids).size === ids.length, "Select each customer once."),
}).strict()
type Selection = z.infer<typeof collectionsBatchPreviewSchema>
type Tx = Prisma.TransactionClient
type Hold = "BALANCE_UNVERIFIED" | "STATEMENT_SCOPE_UNVERIFIED" | "NO_OVERDUE_BALANCE" | "RESPONSE_UNVERIFIED" | "ACTIVE_DISPUTE" | "ACTIVE_PROMISE"
const batchOptionsSchema = z.object({ locationId: id, search: z.string().trim().max(80).default("") }).strict().optional()
const siteLimit = 100
const customerLimit = 30

async function authorizeCollectionsBatchInTx(tx: Tx, scope: CollectionsFollowupScope) {
  const { organizationId, actorId } = scope
  const actor = await readDeliveryActorInTx(tx, scope)
  if (actor.siteScope || !hasRbacPermission(actor.permissions, "accounting.exports.create")
    || !hasAnyRbacPermission(actor.permissions, ["finance.read", "finance.receivables.read"])
    || !hasRbacPermission(actor.permissions, "finance.receivables.update")) {
    throw new ForbiddenError("Tenant-wide Accounting export and collections management authority are required.")
  }
  const [finance, accounting] = await Promise.all([
    evaluateModuleAccessInTx(tx, { organizationId, userId: actorId, actorPermissions: actor.permissions, moduleSlug: "finance", surface: "finance.collections.batch-preview", surfaceType: "action", accessIntent: "read", mode: "enforce" }),
    evaluateModuleAccessInTx(tx, { organizationId, userId: actorId, actorPermissions: actor.permissions, moduleSlug: "accounting", surface: "finance.collections.batch-preview", surfaceType: "action", accessIntent: "export", mode: "enforce" }),
  ])
  if (!finance.allowed || !accounting.allowed) throw new ForbiddenError("Collections preview is unavailable.")
}

export async function readCollectionsBatchOptions(raw: unknown, scope: CollectionsFollowupScope) {
  const input = batchOptionsSchema.parse(raw)
  const { organizationId } = scope
  return db.$transaction(async tx => {
    await authorizeCollectionsBatchInTx(tx, scope)
    const siteScope = { organizationId, isActive: true, deletedAt: null }
    if (!input) {
      const [sites, organization] = await Promise.all([
        tx.location.findMany({ where: siteScope, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: siteLimit + 1 }),
        tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { currency: true } }),
      ])
      return { kind: "sites" as const, organizationId, actorId: scope.actorId, sites: sites.slice(0, siteLimit), truncated: sites.length > siteLimit, currency: organization.currency }
    }

    const { locationId, search } = input
    const location = await tx.location.findFirst({ where: { ...siteScope, id: locationId }, select: { id: true } })
    if (!location) throw new NotFoundError("Collections preview location unavailable.")
    const matches = { contains: search, mode: "insensitive" as const }
    const customers = await tx.customer.findMany({
      where: { organizationId, deletedAt: null, locationAssignments: {
        some: { organizationId, locationId }, every: { organizationId, locationId },
      }, ...(search ? { OR: [{ name: matches }, { code: matches }] } : {}) },
      select: { id: true, name: true, code: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: customerLimit + 1,
    })
    return { kind: "customers" as const, organizationId, actorId: scope.actorId, locationId, customers: customers.slice(0, customerLimit), truncated: customers.length > customerLimit }
  }, { isolationLevel: "RepeatableRead", timeout: 15000 })
}

async function previewCustomer(tx: Tx, scope: CollectionsFollowupScope, selection: Selection, customerId: string, now: Date, timezone: string, businessDate: string) {
  const organizationId = scope.organizationId
  const holds = new Set<Hold>()
  let overdue: { invoiceCount: number; amount: string } | null = null

  try {
    const { items } = await getCustomerAROpenItems({
      organizationId, customerId, asOf: now, recordedThrough: now, maxDocuments: 100, includeAllocations: false, client: tx,
    })
    const locations = await tx.customerLocation.findMany({ where: { organizationId, customerId }, select: { locationId: true }, take: 2 })
    const documentIds = items.map(item => item.referenceId)
    const linked = await tx.customerReceivableDocument.count({ where: {
      organizationId, customerId, id: { in: documentIds }, currency: selection.currency,
      sourceSalesOrder: { organizationId, customerId, locationId: selection.locationId },
    } })
    // Tenant-level receipt credits can appear on the full customer statement without invoice-site evidence.
    const hasCredit = await tx.customerReceiptCredit.findFirst({ where: { organizationId, customerId }, select: { id: true } })
    if (locations.length !== 1 || locations[0].locationId !== selection.locationId || linked !== documentIds.length || hasCredit) {
      holds.add("STATEMENT_SCOPE_UNVERIFIED")
    } else {
      const open = items.filter(item => item.status === "open" || item.status === "partial")
      if (open.some(item => !item.dueDate || !Number.isFinite(Date.parse(item.dueDate)))) {
        holds.add("BALANCE_UNVERIFIED")
      } else {
        const due = open.filter(item => collectionsDay(new Date(item.dueDate!), timezone) < businessDate)
        const amount = due.reduce((total, item) => total.plus(item.openAmount), new Prisma.Decimal(0))
        overdue = { invoiceCount: due.length, amount: amount.toFixed(2) }
        if (!amount.gt(0)) holds.add("NO_OVERDUE_BALANCE")
      }
    }
  } catch (error) {
    if (!(error instanceof ConflictError || error instanceof BusinessRuleError)) throw error
    holds.add("BALANCE_UNVERIFIED")
  }

  if (overdue && overdue.invoiceCount > 0) {
    const responses = await tx.customerStatementRecipientAction.findMany({
      where: { organizationId, statementSnapshot: { organizationId, customerId } },
      select: { id: true }, orderBy: { id: "asc" }, take: 101,
    })
    if (responses.length > 100) holds.add("RESPONSE_UNVERIFIED")
    else for (const { id: responseId } of responses) {
      try {
        const response = await readVerifiedStatementResponseInTx(tx, organizationId, customerId, responseId)
        if (response.current.status !== "OPEN" && response.current.status !== "ACKNOWLEDGED") continue
        if (response.actionType === "DISPUTE") holds.add("ACTIVE_DISPUTE")
        else if (!response.promisedFor) holds.add("RESPONSE_UNVERIFIED")
        else if (collectionsDay(new Date(response.promisedFor), timezone) >= businessDate) holds.add("ACTIVE_PROMISE")
      } catch (error) {
        if (!(error instanceof ConflictError || error instanceof NotFoundError)) throw error
        holds.add("RESPONSE_UNVERIFIED")
      }
    }
  }

  // There is no approved live consent source at this boundary. A retained delivery
  // consent hash does not establish that a future reminder remains permitted.
  return {
    customerId,
    overdue,
    holds: [...holds],
    consentStatus: "UNVERIFIED" as const,
    dispatchEligible: false as const,
  }
}

export async function previewCollectionsBatchEligibility(raw: unknown, scope: CollectionsFollowupScope) {
  const selection = collectionsBatchPreviewSchema.parse(raw)
  const { organizationId, actorId } = scope
  return db.$transaction(async tx => {
    await authorizeCollectionsBatchInTx(tx, scope)
    const location = await tx.location.findFirst({
      where: { id: selection.locationId, organizationId, isActive: true, deletedAt: null }, select: { id: true, organization: { select: { timezone: true } } },
    })
    if (!location) throw new NotFoundError("Collections preview location unavailable.")
    const customers = await tx.customer.findMany({
      where: { organizationId, id: { in: selection.customerIds }, deletedAt: null }, select: { id: true },
    })
    if (customers.length !== selection.customerIds.length) throw new NotFoundError("One or more customers are unavailable.")
    const now = new Date()
    const timezone = location.organization.timezone
    const businessDate = collectionsDay(now, timezone)
    const candidates = []
    for (const customerId of selection.customerIds) {
      candidates.push(await previewCustomer(tx, scope, selection, customerId, now, timezone, businessDate))
    }
    return { organizationId, actorId, locationId: selection.locationId, currency: selection.currency, businessDate, checkedAt: now.toISOString(), candidates }
  }, { isolationLevel: "RepeatableRead", timeout: 15000 })
}
