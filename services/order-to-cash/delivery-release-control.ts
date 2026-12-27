import "server-only"
import type { Prisma } from "@prisma/client"
import { ConflictError } from "@/services/_shared/action-errors"

/** Claiming occurs on the first committed split dispatch under the native order lock. */
export async function requireWholeDeliveryModeInTx(
  tx: Prisma.TransactionClient,
  order: { id: string; organizationId: string; shippingCost?: Prisma.Decimal; deliveryGoodsIssues: { id: string }[] },
) {
  if (order.shippingCost?.gt(0)) throw new ConflictError("Dispatch charged goods through shipments and bill their accepted proof.")
  if (!order.deliveryGoodsIssues.length) return
  const [schema] = await tx.$queryRaw<
    { installed: boolean }[]
  >`SELECT to_regclass('delivery_shipments') IS NOT NULL AS installed`
  if (!schema?.installed) return
  const [split] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM delivery_shipments WHERE "organizationId"=${order.organizationId} AND "salesOrderId"=${order.id} LIMIT 1`
  if (split)
    throw new ConflictError(
      "This order uses shipment fulfilment. Open its shipments to dispatch goods or invoice accepted quantities.",
    )
}

export function tradeDeliveryReleasesPaused() {
  return process.env.TRADE_DELIVERY_NEW_RELEASES_PAUSED === "true"
}

export function trackedTradeReservationsEnabled() {
  return process.env.TRACKED_TRADE_DELIVERIES_ENABLED === "true"
}
