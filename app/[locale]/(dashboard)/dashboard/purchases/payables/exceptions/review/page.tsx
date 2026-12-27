import { InvoiceMatchExceptionWorkbench } from "@/components/purchasing/InvoiceMatchExceptionWorkbench"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { invoiceMatchExceptionQuerySchema } from "@/services/purchasing/invoice-match-exception-contracts"
import { routeByKey, withPurchasesSurfaceAccess } from "../../../purchases-route-access"
export default async function InvoiceExceptionPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ invoice?: string | string[] }> }) {
  const surface = routeByKey("purchases-exception-review")
  if (!surface) throw new Error("Missing invoice exception route definition")
  const focused = invoiceMatchExceptionQuerySchema.shape.invoiceId.safeParse((await searchParams).invoice)
  return withPurchasesSurfaceAccess({ params, surface, onAllowed: context => <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden"><div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-5xl px-4 py-5 sm:px-6"><InvoiceMatchExceptionWorkbench organizationId={context.orgId} actorId={context.userId} kind="review" canViewWorkbench={hasRbacPermission(context.permissions, "purchasing.ap.invoice.view")} canApproveInvoice={hasRbacPermission(context.permissions, "purchasing.ap.invoice.approve")} initialInvoiceId={focused.success ? focused.data : undefined} /></div></div> })
}
