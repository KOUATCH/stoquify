import { InvoicePreparationWorkbench } from "@/components/purchasing/InvoicePreparationWorkbench"
import { invoiceCaptureEnabledForOrganization } from "@/services/purchasing/invoice-capture-config"
import { invoicePreparationQuerySchema } from "@/services/purchasing/invoice-preparation-contracts"
import { routeByKey, withPurchasesSurfaceAccess } from "../../purchases-route-access"

export default async function PrepareSupplierInvoicePage({ params, searchParams }: {
  params: Promise<{ locale: string }>
  searchParams?: Promise<{ supplier?: string | string[]; receipt?: string | string[] }>
}) {
  const surface = routeByKey("purchases-invoice-prepare")
  if (!surface) throw new Error("Missing invoice preparation route definition")
  const query = await searchParams
  const linked = invoicePreparationQuerySchema.safeParse({ supplierId: query?.supplier, receiptId: query?.receipt })
  const initialSource = linked.success && linked.data.supplierId && linked.data.receiptId
    ? { supplierId: linked.data.supplierId, receiptId: linked.data.receiptId }
    : undefined
  return withPurchasesSurfaceAccess({ params, surface, onAllowed: (context, locale) => {
    const captureEnabled = invoiceCaptureEnabledForOrganization(context.orgId)
    return <div className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
      <div className="dashboard-landing-content mx-auto w-full min-w-0 max-w-5xl space-y-3 px-4 py-5 sm:px-6">
        {!captureEnabled && <p role="status" className="rounded-lg border border-[var(--dash-border)] p-3 text-sm text-[var(--dash-text)]">
          {locale === "fr" ? "L’import de factures PDF est en pause. Vous pouvez préparer une facture à partir d’une réception."
            : "PDF invoice upload is paused. You can prepare an invoice from an existing receipt."}
        </p>}
        <InvoicePreparationWorkbench organizationId={context.orgId} actorId={context.userId} initialSource={initialSource} captureEnabled={captureEnabled} />
      </div>
    </div>
  } })
}
