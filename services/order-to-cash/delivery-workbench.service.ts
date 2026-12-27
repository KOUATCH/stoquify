import "server-only"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { trackedTradeReservationsEnabled, tradeDeliveryReleasesPaused } from "./delivery-release-control"
import { readDeliveryPicks } from "./delivery-tracked-picks"
import { readDeliveryReturnWorkbench } from "./delivery-return-workbench.service"
import { readDeliveryShipmentWorkbench } from "./delivery-shipment.service"
import { readDeliveryInvoiceFiscalIdsInTx } from "./delivery-invoice-origin.service"
import { readRetainedTransferItemIds } from "@/services/inventory/transfer-item-custody-policy"
import { deliveryCreditHoldLabels, tradeDeliveryPermissions } from "@/config/trade-deliveries"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { authorizeDeliveryInTx, readDeliveryActorInTx, type DeliveryActor } from "./delivery-authority"
import { getDeliveryCreditSnapshotInTx } from "./delivery-credit.service"

export type DeliveryScreenFilter = { site?: string; order?: string; search?: string; customer?: string; item?: string; page?: number }

export async function readTradeDeliveries(actor: DeliveryActor, filters: DeliveryScreenFilter) {
  const organizationId = actor.organizationId
  const page = filters.page ?? 1
  return db.$transaction(async tx => {
    const { permissions, siteScope } = await readDeliveryActorInTx(tx, actor)
    const permits = (p: string) => hasRbacPermission(permissions, p)
    const role = tradeDeliveryPermissions.find(permits)
    if (!role) throw new ForbiddenError("Access to trade deliveries is required.")
    const releasesPaused = tradeDeliveryReleasesPaused()
    const trackedReservationsEnabled = trackedTradeReservationsEnabled()
    const can = { create: permits("sales.orders.create"), confirm: permits("sales.orders.update"),
      issue: permits("inventory.levels.adjust"), bill: permits("accounting.journal.post") }
    const sites = await tx.location.findMany({
      where: { organizationId, isActive: true, deletedAt: null, ...siteScope },
      orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true },
    })
    const siteId = filters.site ?? sites[0]?.id ?? null
    if (siteId && !sites.some(s => s.id === siteId)) throw new NotFoundError("Delivery site unavailable.")
    if (!siteId) return { sites, siteId, can, releasesPaused, trackedReservationsEnabled, orders: [], customers: [], items: [], detail: null, hasNext: false, page }
    await authorizeDeliveryInTx(tx, actor, role, siteId, "read")
    const siteOrders = { organizationId, channel: "DELIVERY" as const, locationId: siteId, deletedAt: null }
    const search = filters.search?.trim()
    const match = (text: string) => ({ contains: text, mode: "insensitive" as const })
    const [rows, customers, items] = await Promise.all([
      tx.salesOrder.findMany({ where: { ...siteOrders, ...(search ? { OR: [
        { orderNumber: match(search) }, { customer: { organizationId, name: match(search) } },
      ] } : {}) }, select: { id: true, orderNumber: true, status: true, customer: { select: { name: true } } },
      orderBy: [{ orderDate: "desc" }, { id: "desc" }], skip: (page - 1) * 20, take: 21 }),
      can.create ? tx.customer.findMany({ where: { organizationId, deletedAt: null, isActive: true,
        ...(siteScope ? { locationAssignments: { some: { organizationId, locationId: siteId } } } : {}),
        ...(filters.customer ? { OR: [{ name: match(filters.customer) }, { code: match(filters.customer) }] } : {}) },
        select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: 25 }) : [],
      can.create ? tx.item.findMany({ where: { organizationId, deletedAt: null, isActive: true, isDiscontinued: false,
        trackInventory: true, ...(trackedReservationsEnabled ? {} : { trackSerialNumbers: false, trackBatches: false, trackExpiry: false }),
        ...(filters.item ? { OR: [{ sku: match(filters.item) }, { nameEn: match(filters.item) }, { nameFr: match(filters.item) }] } : {}) },
        select: { id: true, sku: true, nameEn: true, nameFr: true },
        orderBy: [{ sku: "asc" }, { id: "asc" }], take: 25 }) : [],
    ])
    const selected = filters.order ? await tx.salesOrder.findFirst({ where: { ...siteOrders, id: filters.order }, select: {
      id: true, orderNumber: true, version: true, status: true, customerId: true, customer: { select: { name: true } },
      location: { select: { name: true } }, organization: { select: { currency: true } },
      subtotal: true, total: true, taxAmount: true,
      lines: { select: { id: true, itemId: true, quantity: true, item: { select: { sku: true, nameEn: true, nameFr: true,
        trackSerialNumbers: true, trackBatches: true, trackExpiry: true } } }, orderBy: { id: "asc" } },
      deliveryReservations: { where: { organizationId }, select: { status: true } },
      deliveryGoodsIssues: { where: { organizationId }, select: { issueNumber: true }, orderBy: { createdAt: "asc" } },
      deliveryBillingOutcomes: { where: { organizationId }, orderBy: [{ postedAt: "asc" }, { id: "asc" }],
        select: { id: true, invoiceSourceKey: true, invoiceNumber: true, customerReceivableDocumentId: true, journalEntryId: true } },
    } }) : null
    if (filters.order && !selected) throw new NotFoundError("Delivery order unavailable at this site.")
    const showCost = can.bill || permits("accounting.journal.read")
    const showReceivable = showCost || permits("finance.receivables.read") || permits("finance.read")
    const fiscalIds = showCost ? await readDeliveryInvoiceFiscalIdsInTx(tx, organizationId,
      (selected?.deliveryBillingOutcomes ?? []).map(row => row.id)) : new Map<string, string>()
    const invoices = (selected?.deliveryBillingOutcomes ?? []).map(row => ({
      id: row.id, number: row.invoiceNumber, arId: showReceivable ? row.customerReceivableDocumentId : null,
      finance: showCost ? { journalId: row.journalEntryId, fiscalId: fiscalIds.get(row.id) ?? null } : null,
    }))
    const wholeOrder = selected?.deliveryBillingOutcomes.length === 1 && selected.deliveryBillingOutcomes[0].invoiceSourceKey === null
    const picks = selected ? await readDeliveryPicks(tx, { id: selected.id, organizationId }) : []
    const inspectSource = selected?.status === "DRAFT"
    const itemIds = selected?.lines.map(line => line.itemId) ?? []
    const retained = inspectSource ? await readRetainedTransferItemIds(tx,
      { id: selected.id, organizationId, fromLocationId: siteId }, itemIds) : new Set<string>()
    const serialItems = retained.size ? await tx.serialNumber.findMany({
      where: { organizationId, locationId: siteId, itemId: { in: [...retained] }, status: { in: ["AVAILABLE", "RESERVED", "DAMAGED", "EXPIRED"] } },
      distinct: ["itemId"], select: { itemId: true },
    }) : []
    const hasSerials = new Set(serialItems.map(row => row.itemId))
    const showAmounts = can.create || can.confirm || can.bill || permits("sales.orders.read")
    const credit = selected ? await getDeliveryCreditSnapshotInTx(tx, organizationId, selected.id) : null
    let holdReason: keyof typeof deliveryCreditHoldLabels | null = null
    if (selected && credit?.lastDecisionEventId && (credit.state === "HELD" || credit.state === "RESERVED")) {
      const [decision] = await tx.$queryRaw<{ reason: string | null }[]>`SELECT metadata #>> '{creditHold,reason}' AS reason FROM business_events
        WHERE id=${credit.lastDecisionEventId} AND "organizationId"=${organizationId} AND "sourceId"=${selected.id}
          AND "sourceType"='DELIVERY_ORDER' AND "eventType"='delivery.order.credit_held' AND status='APPLIED'`
      if (decision?.reason && Object.prototype.hasOwnProperty.call(deliveryCreditHoldLabels, decision.reason)) {
        holdReason = decision.reason as keyof typeof deliveryCreditHoldLabels
      }
    }
    const returnWorkbench = selected && permits("sales.orders.read")
      ? await readDeliveryReturnWorkbench(actor, { salesOrderId: selected.id, locationId: siteId }, tx) : null
    const shipments = selected && permits("sales.orders.read")
      ? await readDeliveryShipmentWorkbench({ ...actor, salesOrderId: selected.id }, tx) : null
    const detail = selected ? {
      id: selected.id, number: selected.orderNumber, status: selected.status, version: selected.version,
      customer: selected.customer.name, customerId: selected.customerId, site: selected.location.name,
      amounts: showAmounts ? { subtotal: selected.subtotal.toFixed(2), tax: selected.taxAmount.toFixed(2), total: selected.total.toFixed(2), currency: credit?.currency ?? selected.organization.currency } : null,
      lines: selected.lines.map(line => {
        const history = picks.filter(pick => pick.salesOrderLineId === line.id)
        const trackSerialNumbers = line.item.trackSerialNumbers || hasSerials.has(line.itemId) || history.some(pick => pick.serialId !== null)
        return { ...line.item, id: line.id, quantity: line.quantity.toString(), trackSerialNumbers,
          tracked: trackSerialNumbers || line.item.trackBatches || line.item.trackExpiry || retained.has(line.itemId) || history.length > 0,
          picks: history.map(pick => ({ id: pick.id, serial: pick.serialNumber, lot: pick.batchNumber, expiry: pick.expiry,
            quantity: pick.quantity, state: pick.state, movementId: pick.issueMovementId, invoiceLineId: pick.billingLineId,
            cost: showCost && pick.issuedCurrency && pick.issuedValue !== null
              ? { amount: pick.issuedValue.toFixed(2), currency: pick.issuedCurrency } : null })) }
      }),
      reservation: selected.deliveryReservations[0]?.status ?? null, issues: selected.deliveryGoodsIssues.map(row => row.issueNumber),
      invoices,
      invoice: wholeOrder ? { number: invoices[0].number, arId: invoices[0].arId } : null,
      credit: credit?.state ?? null, holdReason,
    } : null
    return { ...(returnWorkbench ? { returnWorkbench } : {}), ...(shipments ? { shipments } : {}), sites, siteId, can, releasesPaused, trackedReservationsEnabled, page, hasNext: rows.length > 20, orders: rows.slice(0, 20).map(row => ({
      id: row.id, number: row.orderNumber, status: row.status, customer: row.customer.name,
    })), customers, items, detail }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

export type DeliveryWorkbenchData = Awaited<ReturnType<typeof readTradeDeliveries>>
