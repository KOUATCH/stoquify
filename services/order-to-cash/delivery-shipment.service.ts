import "server-only"
import { requireBillableQuoteSplit, reviewQuoteOrderInTx } from "./trade-quote-fulfilment.service"
import { randomUUID } from "node:crypto"
import { Prisma, type SalesOrderStatus } from "@prisma/client"
import { db } from "@/prisma/db"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { markBusinessEventAppliedInTx, hashBusinessPayload } from "@/services/events/business-event.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { authorizeDeliveryInTx, type DeliveryActor } from "./delivery-authority"
import {
  activeDeliveryCreditInTx,
  lockCustomerCreditInTx,
  persistDeliveryCreditInTx,
  reviewDeliveryCreditInTx,
} from "./delivery-credit.service"
import {
  auditDeliveryCommand,
  loadDeliveryOrderInTx,
  lockAuthorizedOrder,
  recordCommandEvent,
  type GovernedDeliveryOrder,
} from "./delivery-order.service"
import { tradeDeliveryReleasesPaused } from "./delivery-release-control"
import { readDeliveryPicks } from "./delivery-tracked-picks"
import { requireChargedDispatchTermsInTx } from "./delivery-charged-shipment.service"
import { issueReviewedShipmentInTx } from "./delivery-shipment-issue"
import { readRemainingShipmentCreditInTx } from "./delivery-shipment-credit.service"
import {
  cancelShipmentCommitments,
  restockInspectedRefusal,
  retainRecipientProof,
} from "./delivery-shipment-disposition"
import { readDeliveryShipmentBalanceInTx, readShipmentRowsInTx } from "./delivery-shipment-read.service"
import {
  cancelDeliveryBackorderSchema,
  dispatchDeliveryShipmentSchema,
  receiveRefusedDeliverySchema,
  recordDeliveryProofSchema,
  type DispatchDeliveryShipment,
  type RecordDeliveryProof,
  type ReceiveRefusedDelivery,
  type CancelDeliveryBackorder,
  type DeliveryShipmentWorkbench,
} from "./delivery-shipment.schemas"

export {
  readAcceptedShipmentForBillingInTx,
  readDeliveryShipmentBalanceInTx,
} from "./delivery-shipment-read.service"
type Tx = Prisma.TransactionClient
type Command = DispatchDeliveryShipment | RecordDeliveryProof | ReceiveRefusedDelivery | CancelDeliveryBackorder
type Operation = "DISPATCH" | "PROOF" | "RESTOCK" | "CANCEL"
const permissions = {
  DISPATCH: "inventory.levels.adjust",
  PROOF: "sales.orders.update",
  RESTOCK: "inventory.levels.adjust",
  CANCEL: "sales.orders.cancel",
} as const
const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n)
const intakeEnabled = () =>
  process.env.TRADE_PARTIAL_FULFILMENT_ENABLED === "true" && !tradeDeliveryReleasesPaused()

async function available(tx: Tx) {
  const [row] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT to_regclass('delivery_shipments') IS NOT NULL
    AND to_regclass('delivery_shipment_credit_releases') IS NOT NULL AND to_regclass('delivery_shipment_pick_splits') IS NOT NULL
    AND to_regprocedure('check_split_bill_acceptance()') IS NOT NULL AS ok`
  return row.ok
}

async function mode(tx: Tx, scope: { organizationId: string; salesOrderId: string }) {
  const [row] = await tx.$queryRaw<{ isSplit: boolean; legacy: boolean }[]>`SELECT
    EXISTS(SELECT FROM delivery_shipments WHERE "organizationId"=${scope.organizationId} AND "salesOrderId"=${scope.salesOrderId}) AS "isSplit",
    EXISTS(SELECT FROM delivery_goods_issues g WHERE g."organizationId"=${scope.organizationId} AND g."salesOrderId"=${scope.salesOrderId}
    AND NOT EXISTS(SELECT FROM delivery_shipments s WHERE s."goodsIssueId"=g.id))
    OR EXISTS(SELECT FROM delivery_invoice_order_modes WHERE "organizationId"=${scope.organizationId} AND "salesOrderId"=${scope.salesOrderId} AND "wholeOrder") AS legacy`
  return row
}

export async function readDeliveryShipmentWorkbench(
  input: DeliveryActor & { salesOrderId: string },
  transaction?: Tx,
): Promise<DeliveryShipmentWorkbench | null> {
  const read = async (tx: Tx): Promise<DeliveryShipmentWorkbench | null> => {
    if (!(await available(tx))) return null
    const order = await tx.salesOrder.findFirst({
      where: {
        id: input.salesOrderId,
        organizationId: input.organizationId,
        channel: "DELIVERY",
        deletedAt: null,
      },
      select: { id: true, organizationId: true, locationId: true, status: true, version: true },
    })
    if (!order) throw new NotFoundError("Delivery order is unavailable.")
    const auth = await authorizeDeliveryInTx(tx, input, "sales.orders.read", order.locationId, "read")
    const { isSplit, legacy } = await mode(tx, input)
    if (legacy || (!isSplit && (!intakeEnabled() || order.status !== "CONFIRMED"))) return null
    const has = (grant: string) => hasRbacPermission(auth.permissions, grant)
    const mayInspect = has(permissions.RESTOCK) && has("inventory.adjust.approve")
    const maySeeCost =
      (has("accounting.journal.read") || has("accounting.journal.post")) &&
      (
        await evaluateModuleAccessInTx(tx, {
          organizationId: input.organizationId,
          userId: input.actorId,
          actorPermissions: auth.permissions,
          moduleSlug: "accounting",
          surfaceType: "action",
          surface: "sales.delivery-order",
          accessIntent: "read",
          mode: "enforce",
        })
      ).allowed
    const rows = await readShipmentRowsInTx(tx, input)
    const picks = await readDeliveryPicks(tx, order)
    return {
      enabled: intakeEnabled(),
      isSplit,
      version: order.version,
      locationId: order.locationId,
      salesOrderId: order.id,
      permissions: {
        dispatch: has(permissions.DISPATCH),
        recordProof: has(permissions.PROOF),
        inspect: mayInspect,
        cancel: has(permissions.CANCEL),
      },
      lines: await readDeliveryShipmentBalanceInTx(tx, input, rows),
      reservedPicks: picks
        .filter((p) => p.state === "RESERVED")
        .map((p) => ({
          id: p.id,
          salesOrderLineId: p.salesOrderLineId,
          quantity: p.quantity,
          serialNumber: p.serialNumber,
          batchNumber: p.batchNumber,
          expiryDate: p.expiry,
        })),
      shipments: rows.map((row) => ({
        id: row.id,
        shipmentId: row.shipmentId,
        salesOrderLineId: row.salesOrderLineId,
        itemId: row.itemId,
        inventoryTransactionId: row.inventoryTransactionId,
        trackedPickId: row.trackedPickId,
        serialNumber: row.serialNumber,
        batchNumber: row.batchNumber,
        expiryDate: row.expiryDate,
        quantity: row.quantity,
        cost: maySeeCost ? row.cost : null,
        proofId: row.proofId,
        accepted: row.accepted,
        refused: row.refused,
        returned: row.returned,
        replacementDue: row.replacementDue,
        returnDue: row.returnDue,
        returnDueValue:
          maySeeCost && row.issueCurrency && D(row.refused).gt(0)
            ? { amount: D(row.refusedCost).minus(row.returnedCost).toFixed(2), currency: row.issueCurrency }
            : null,
        refusalReason: row.refusalReason,
        recipientName: row.recipientName,
        proofReference: row.proofReference,
        dispatchedAt: row.dispatchedAt.toISOString(),
        proofAt: row.proofAt?.toISOString() ?? null,
        replacementForLineId: row.replacementForLineId,
        billingOutcomeId: row.billingOutcomeId,
        canInspect:
          mayInspect &&
          input.actorId !== row.dispatchedBy &&
          input.actorId !== row.proofActor &&
          D(row.returnDue).gt(0),
      })),
    }
  }
  return transaction
    ? read(transaction)
    : db.$transaction(read, { isolationLevel: "RepeatableRead", timeout: 30000 })
}

/** Update only after the caller has locked the order and recorded this transaction's custody or billing evidence. */
export async function advanceDeliveryShipmentOrderInTx(
  tx: Tx,
  scope: { organizationId: string; salesOrderId: string; actorId: string; eventId: string },
) {
  const order = await loadDeliveryOrderInTx(tx, scope.organizationId, scope.salesOrderId)
  const balances = await readDeliveryShipmentBalanceInTx(tx, scope)
  const open = balances.some((b) =>
    [b.unshipped, b.awaitingProof, b.replacementDue, b.returnDue].some((v) => D(v).gt(0)),
  )
  const unbilled = balances.some((b) => D(b.accepted).gt(b.billed))
  let status: SalesOrderStatus = "PROCESSING"
  if (!open && unbilled) status = "DELIVERED"
  if (!open && !unbilled) {
    const money = await readRemainingShipmentCreditInTx(tx, { ...scope, customerId: order.customerId })
    if (!money.remaining.isZero())
      throw new ConflictError("Final proof, invoice and cancelled credit do not reconcile.")
    const anyAccepted = balances.some((b) => D(b.accepted).gt(0))
    status = anyAccepted ? "COMPLETED" : "CANCELLED"
    if (money.state === "ISSUED") {
      if (anyAccepted) await persistDeliveryCreditInTx(tx, order, "CONVERTED", scope.eventId)
      else if (
        (await tx.$executeRaw`UPDATE delivery_credit_exposures SET state='RELEASED',"lastDecisionEventId"=${scope.eventId},"updatedAt"=current_timestamp AT TIME ZONE 'UTC'
        WHERE "salesOrderId"=${order.id} AND "organizationId"=${scope.organizationId} AND state='ISSUED'`) !== 1
      )
        throw new ConflictError("Original credit was already changed.")
    }
  }
  if (!order.lines.some((line) => line.reservedQuantity.gt(0)))
    await tx.deliveryReservation.updateMany({
      where: { salesOrderId: order.id, organizationId: scope.organizationId, status: "ACTIVE" },
      data: { status: "CONSUMED", consumedAt: new Date(), version: { increment: 1 } },
    })
  await tx.salesOrder.update({
    where: { id: order.id },
    data: {
      status,
      version: { increment: 1 },
      ...((status === "DELIVERED" || status === "COMPLETED") && !order.deliveredAt
        ? { deliveredAt: new Date(), deliveredById: scope.actorId }
        : {}),
    },
  })
  return status
}

async function verifyCredit(tx: Tx, order: GovernedDeliveryOrder, eventId: string, isSplit: boolean) {
  if (!order.shippingCost.isZero()) await requireChargedDispatchTermsInTx(tx, { organizationId: order.organizationId, salesOrderId: order.id })
  else if (!order.lines.reduce((sum, l) => sum.plus(l.lineTotal), D(0)).eq(order.total))
    throw new BusinessRuleError("Review the order's shipping or header prices before partial fulfilment.")
  if (!isSplit) {
    const { hold } = await reviewDeliveryCreditInTx(tx, order, "issue")
    if (hold) throw new BusinessRuleError("Shipment held for credit review: " + hold.reason)
    await persistDeliveryCreditInTx(tx, order, "ISSUED", eventId)
  } else {
    const account = await lockCustomerCreditInTx(tx, order.organizationId, order.customerId)
    const remaining = await readRemainingShipmentCreditInTx(tx, {
      organizationId: order.organizationId,
      salesOrderId: order.id,
      customerId: order.customerId,
    })
    const other = await activeDeliveryCreditInTx(tx, order.organizationId, order.customerId, order.id)
    if (
      remaining.state !== "ISSUED" ||
      !account.isActive ||
      other.mixedCurrency ||
      remaining.currency !== account.currency ||
      (account.creditLimit !== null &&
        account.currentBalance.plus(other.exposure).plus(remaining.remaining).gt(account.creditLimit))
    )
      throw new BusinessRuleError("Customer credit must be reviewed before this shipment.")
  }
}

function run<T extends Command>(
  operation: Operation,
  input: T,
  execute: (
    tx: Tx,
    order: GovernedDeliveryOrder,
    eventId: string,
    resultId: string,
    now: Date,
    isSplit: boolean,
    verified: T,
  ) => Promise<void>,
) {
  const { organizationId, actorId, sessionId, sessionToken, ...command } = input
  const schema = {
    DISPATCH: dispatchDeliveryShipmentSchema,
    PROOF: recordDeliveryProofSchema,
    RESTOCK: receiveRefusedDeliverySchema,
    CANCEL: cancelDeliveryBackorderSchema,
  }[operation]
  const parsed = schema.parse(command)
  const payload = { operation, ...parsed }
  const digest = hashBusinessPayload(payload)
  return db.$transaction(
    async (tx) => {
      const auth = await lockAuthorizedOrder(
        tx,
        { organizationId, actorId, sessionId, sessionToken },
        parsed.salesOrderId,
        permissions[operation],
      )
      if (operation === "RESTOCK" && !hasRbacPermission(auth.permissions, "inventory.adjust.approve"))
        throw new ForbiddenError("An authorized inspection supervisor must release returned stock.")
      if (!(await available(tx))) throw new ConflictError("Shipment custody is not available in this workspace.")
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId + ":" + parsed.commandId},0))::text`
      const order = await loadDeliveryOrderInTx(tx, organizationId, parsed.salesOrderId)
      const [prior] = await tx.$queryRaw<
        { resultId: string; inputHash: string; actorId: string; status: string }[]
      >`SELECT c."resultId",c."inputHash",c."actorId",e.status::text
      FROM delivery_shipment_commands c JOIN business_events e ON e.id=c.id WHERE c."organizationId"=${organizationId} AND c."commandId"=${parsed.commandId}`
      if (prior) {
        if (prior.inputHash !== digest || prior.actorId !== actorId || prior.status !== "APPLIED")
          throw new ConflictError("The retry does not match the retained shipment command.")
        return { resultId: prior.resultId, operation, replayed: true, locationId: order.locationId }
      }
      if (order.version !== parsed.expectedVersion)
        throw new ConflictError("The delivery changed. Refresh before continuing.")
      const { isSplit, legacy } = await mode(tx, input)
      if (legacy || (operation === "DISPATCH" && !intakeEnabled()) || (operation !== "DISPATCH" && !isSplit))
        throw new ConflictError("This order is not eligible for the selected shipment operation.")
      const quotation = operation === "RESTOCK" ? undefined : await reviewQuoteOrderInTx(tx, order, operation)
      // A quantity has three decimal places. At 10 per unit even 0.001 is billable.
      if (quotation && "lines" in parsed && quotation.terms.lines.some(l => D(l.taxInclusive ? l.total : l.net).lt(D(l.quantity).mul(10)))) {
        const physical = "shipmentId" in parsed || parsed.lines.some(l => "replacementForLineId" in l && l.replacementForLineId)
          ? await readShipmentRowsInTx(tx, { organizationId, salesOrderId: order.id }) : []
        for (const entry of parsed.lines) {
          const proof = "shipmentLineId" in entry
          const source = physical.find(row => row.id === (proof ? entry.shipmentLineId : entry.replacementForLineId))
          const line = order.lines.find(l => l.id === (proof ? source?.salesOrderLineId : entry.salesOrderLineId))
          const approved = quotation.terms.lines.find(l => l.itemId === line?.itemId)
          if (!line || !approved) throw new ConflictError("Review this shipment against its quotation.")
          const quantity = D(proof ? entry.acceptedQuantity : entry.quantity)
          const available = source ? D(proof ? source.quantity : source.replacementDue) : line.reservedQuantity
          requireBillableQuoteSplit(approved, quantity, available)
        }
      }
      // Match confirmation's customer → stock → event order. Business events also
      // lock the organization's close revision, including for non-quote shipments.
      if (operation === "DISPATCH" || operation === "CANCEL") {
        await lockCustomerCreditInTx(tx, organizationId, order.customerId)
        await tx.$queryRaw`SELECT id FROM inventory_levels WHERE "locationId"=${order.locationId}
          AND "itemId" IN (SELECT "itemId" FROM sales_order_lines WHERE "salesOrderId"=${order.id})
          ORDER BY "itemId" FOR UPDATE`
      }
      const resultId = randomUUID(),
        now = new Date()
      const eventType = "delivery.shipment." + operation.toLowerCase()
      const event = await recordCommandEvent(tx, {
        organizationId,
        actorId,
        locationId: order.locationId,
        salesOrderId: order.id,
        commandId: parsed.commandId,
        eventType,
        outboxEventName: eventType,
        payload,
      })
      if (!event.created)
        throw new ConflictError("The command key already belongs to another operation.")
      await tx.$executeRaw`INSERT INTO delivery_shipment_commands(id,"organizationId","salesOrderId","actorId","commandId",operation,"inputHash","resultId")
      VALUES(${event.event.id},${organizationId},${order.id},${actorId},${parsed.commandId},${operation},${digest},${resultId})`
      await execute(tx, order, event.event.id, resultId, now, isSplit, {
        ...parsed,
        organizationId,
        actorId,
        sessionId,
        sessionToken,
      } as T)
      await advanceDeliveryShipmentOrderInTx(tx, {
        organizationId,
        salesOrderId: order.id,
        actorId,
        eventId: event.event.id,
      })
      await auditDeliveryCommand(tx, {
        organizationId,
        actorId,
        salesOrderId: order.id,
        action: "DELIVERY_SHIPMENT_" + operation,
        eventId: event.event.id,
        after: { resultId, ...(quotation && { quoteId: quotation.quoteId, version: quotation.version }) },
      })
      await markBusinessEventAppliedInTx(tx, organizationId, event.event.id)
      return { resultId, operation, replayed: false, locationId: order.locationId }
    },
    { timeout: 30000 },
  )
}

export function dispatchDeliveryShipment(input: DispatchDeliveryShipment) {
  return run("DISPATCH", input, async (tx, order, event, id, now, isSplit, verified) => {
    await getOpenPeriodForDate(order.organizationId, now, tx)
    await verifyCredit(tx, order, event, isSplit)
    await issueReviewedShipmentInTx(tx, order, verified, event, id, now)
  })
}
export function recordDeliveryProof(input: RecordDeliveryProof) {
  return run("PROOF", input, (tx, order, event, id, _now, _split, verified) =>
    retainRecipientProof(tx, order, verified, event, id),
  )
}
export function receiveRefusedDelivery(input: ReceiveRefusedDelivery) {
  return run("RESTOCK", input, (tx, order, event, id, now, _split, verified) =>
    restockInspectedRefusal(tx, order, verified, event, id, now),
  )
}
export function cancelDeliveryBackorder(input: CancelDeliveryBackorder) {
  return run("CANCEL", input, (tx, order, event, _id, _now, _split, verified) =>
    cancelShipmentCommitments(tx, order, verified, event),
  )
}
