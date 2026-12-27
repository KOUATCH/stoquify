import { routeByKey, withPurchaseOrdersSurfaceAccess } from "../purchase-orders-route-access"
import ModernPurchaseOrderDetailPage from "@/components/purchase-orders/ModernPurchaseOrderDetailPage"
import { moduleVisibleInNavigation } from "@/lib/modules/navigation"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import { readPurchaseOrderAPJourney } from "@/services/purchasing/purchase-order-ap-journey.service"
import { notFound } from "next/navigation"

interface PurchaseOrderDetailPageProps {
  params: Promise<{
    locale: string
    id: string
  }>
  searchParams?: Promise<{
    organizationId?: string
    tab?: string
    receipt?: string | string[]
  }>
}

export default async function PurchaseOrderDetailPage({ params, searchParams }: PurchaseOrderDetailPageProps) {
  const { id, locale } = await params
  const { tab, receipt } = (await searchParams) ?? {}
  const initialReceiptId = tab === "receipts" && typeof receipt === "string" && receipt.length > 0 && receipt.length <= 191
    ? receipt
    : undefined

  if (!id) {
    notFound()
  }

  const surface = routeByKey("purchase-orders-detail")

  if (!surface) {
    throw new Error("Missing purchase orders route surface definition: purchase-orders-detail")
  }

  return withPurchaseOrdersSurfaceAccess({
    params: Promise.resolve({ locale }),
    surface,
    permissionOptions: {
      resourceId: id,
    },
    onAllowed: async (ctx) => {
      const canPrepare = hasRbacPermission(ctx.permissions, "purchasing.ap.invoice.prepare")
      const canReadAP = hasRbacPermission(ctx.permissions, "purchasing.ap.invoice.view")
      const canReadPaymentEvidence = hasRbacPermission(ctx.permissions, "payments.reconciliation.read")
        && hasRbacPermission(ctx.permissions, "accounting.journal.read")
      const [modules, ap] = await Promise.all([
        canPrepare || canReadPaymentEvidence ? getModuleNavigationSnapshot(ctx.orgId).catch(() => null) : null,
        canReadAP ? readPurchaseOrderAPJourney(id, ctx).catch(() => null) : null,
      ])
      const canPrepareInvoice = canPrepare && modules !== null && moduleVisibleInNavigation(modules, {
        href: "/dashboard/purchases/payables/prepare",
        accessIntent: "write",
      })
      return (
        <ModernPurchaseOrderDetailPage
          key={`${id}:${tab ?? ""}:${initialReceiptId ?? ""}`}
          id={id}
          organizationId={ctx.orgId}
          requestedAction={tab === "receive" ? "receive" : undefined}
          {...(tab === "receipts" ? { initialTab: "receipts" as const } : {})}
          initialReceiptId={initialReceiptId}
          canPrepareInvoice={canPrepareInvoice}
          journey={{
            ap: ap ?? (canReadAP ? "unavailable" : "restricted"),
            canReviewMismatch: hasRbacPermission(ctx.permissions, "purchasing.ap.match.review"),
            canReadReconciliation: canReadPaymentEvidence && modules !== null && moduleVisibleInNavigation(modules, {
              href: "/dashboard/purchases/payables/payments/reconcile",
              requiredModules: ["purchasing", "payment_reconciliation"],
            }),
          }}
        />
      )
    },
  })
}
