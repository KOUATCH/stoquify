import { getLocale } from "next-intl/server"

import { createPurchaseOrder } from "@/actions/purchaseOrderWorkflow/purchaseOrderSystemAction"
import { ModernCreatePurchaseOrderForm } from "@/components/purchase-orders/ModernCreatePurchaseOrderForm"
import { DurableCreatePurchaseOrderForm } from "@/components/purchase-orders/DurableCreatePurchaseOrderForm"
import { PurchaseOrderCreateEntry } from "@/components/purchase-orders/PurchaseOrderCreateEntry"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { getAuthenticatedUser } from "@/config/useAuth"
import { pickLocale } from "@/i18n/routing"
import { getPurchaseOrderCurrency, getPurchaseOrderFormOptions } from "@/services/purchase-order/purchase-order.service"
import { routeByKey, withPurchaseOrdersSurfaceAccess } from "../purchase-orders-route-access"

async function handleCreatePurchaseOrder(formData: FormData) {
  "use server"

  const user = await getAuthenticatedUser()
  if (!user?.organizationId) {
    throw new Error("Organization ID is required")
  }

  const result = await createPurchaseOrder({
    organizationId: user.organizationId,
    requestId: String(formData.get("requestId") || "") || undefined,
    supplierId: String(formData.get("supplierId") ?? ""),
    locationId: String(formData.get("locationId") ?? ""),
    date: String(formData.get("date") ?? ""),
    expectedDeliveryDate: String(formData.get("expectedDeliveryDate") ?? ""),
    paymentTerms: String(formData.get("paymentTerms") || "Net 30 days"),
    notes: String(formData.get("notes") || ""),
    shippingCost: Number.parseFloat(String(formData.get("shippingCost") || "0")) || 0,
    orderLines: JSON.parse(String(formData.get("orderLines") || "[]")),
  })

  return result.success
    ? { success: true as const, orderId: result.data.id, orderNumber: result.data.orderNumber }
    : { success: false as const, error: result.error, code: result.code, reason: result.reason }
}

export default async function CreatePurchaseOrderPage() {
  const locale = pickLocale(await getLocale())
  const surface = routeByKey("purchase-orders-new")

  if (!surface) {
    throw new Error("Missing purchase orders route surface definition: purchase-orders-new")
  }

  return withPurchaseOrdersSurfaceAccess({
    params: Promise.resolve({ locale }),
    surface,
    onAllowed: async (_ctx, _ctxLocale) => {
      const [options, currency] = await Promise.all([getPurchaseOrderFormOptions(_ctx.orgId), getPurchaseOrderCurrency(_ctx.orgId)])

      const canReadOrders = hasRbacPermission(_ctx.permissions, "purchases.orders.read")

      return (
        <PurchaseOrderCreateEntry
          key={`${_ctx.orgId}:${_ctx.userId}`}
          organizationId={_ctx.orgId}
          actorId={_ctx.userId}
          useAuthoring={process.env.PURCHASE_ORDER_AUTHORING_UI_ENABLED === "true"}
          form={<ModernCreatePurchaseOrderForm action={handleCreatePurchaseOrder} locale={locale} currency={currency} canReadOrders={canReadOrders}
            organizationId={_ctx.orgId} actorId={_ctx.userId} suppliers={options.suppliers} locations={options.locations} items={options.items} />}
          authoring={<DurableCreatePurchaseOrderForm actorId={_ctx.userId} locale={locale} currency={currency} canReadOrders={canReadOrders}
            organizationId={_ctx.orgId} suppliers={options.suppliers} locations={options.locations} items={options.items} />}
        />
      )
    },
  })
}
