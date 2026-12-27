"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { deliveryCreditHoldLabels, tradeDeliveryPath } from "@/config/trade-deliveries"
import type { DeliveryScreenFilter, DeliveryWorkbenchData } from "@/services/order-to-cash/delivery-workbench.service"
import { TradeDeliveryCommands } from "./TradeDeliveryCommands"
import { TradeDeliveryBulkIntake } from "./TradeDeliveryBulkIntake"
import { TradeCustomerReturns } from "./TradeCustomerReturns"
import { TradeShipmentWorkbench } from "./TradeShipmentWorkbench"
import type { DeliveryShipmentWorkbench } from "@/services/order-to-cash/delivery-shipment.schemas"

const states: Record<string, [string, string]> = {
  PROCESSING: ["Fulfilment in progress", "Livraison en cours"], DRAFT: ["Draft", "Brouillon"], CONFIRMED: ["Confirmed", "Confirmée"], DELIVERED: ["Goods issued", "Sortie comptabilisée"],
  COMPLETED: ["Invoiced", "Facturée"], CANCELLED: ["Cancelled", "Annulée"], ACTIVE: ["Active", "Active"],
  CONSUMED: ["Consumed", "Consommée"], RELEASED: ["Released", "Libérée"], HELD: ["Credit hold", "Crédit bloqué"],
  RESERVED: ["Credit reserved", "Crédit réservé"], ISSUED: ["Issued and unbilled", "Livrée à facturer"], CONVERTED: ["Posted to receivables", "Créance comptabilisée"],
}

export function TradeDeliveryWorkspace({ data, filters, locale, organizationId, actorId, shipments = null, bulkIntakeEnabled = false, openBulkIntake = false }: {
  shipments?: DeliveryShipmentWorkbench | null; data: DeliveryWorkbenchData; filters: DeliveryScreenFilter; locale: "en" | "fr"; organizationId: string; actorId: string; bulkIntakeEnabled?: boolean; openBulkIntake?: boolean
}) {
  const fr = locale === "fr"
  const router = useRouter()
  const state = (value: string) => states[value]?.[fr ? 1 : 0] ?? value
  const url = (next: DeliveryScreenFilter, keepBulk = false) => {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(next)) if (value != null && value !== "") query.set(key, String(value))
    if (keepBulk) query.set("workflow", "bulk")
    return "/" + locale + tradeDeliveryPath + (query.size ? "?" + query : "") + (keepBulk ? "#bulk-order-intake" : "")
  }
  const dir = { ...filters, site: data.siteId ?? undefined }
  const detail = data.detail
  const canReviewBulk = Boolean(data.siteId && data.can.create && bulkIntakeEnabled && !data.releasesPaused)
  const bulkIntake = (openBulkIntake || (data.siteId && data.can.create)) ? (
    <div id="bulk-order-intake" tabIndex={-1} className="scroll-mt-24 space-y-2 empty:hidden">
      {openBulkIntake && !canReviewBulk && <>
        <h2 className="text-xl font-semibold">{fr ? "Saisie groupée des commandes" : "Bulk order intake"}</h2>
        <p role="status">{data.siteId
          ? (fr ? "La saisie groupée est indisponible pour ce site ou ce rôle." : "Bulk order intake is unavailable for this site or role.")
          : (fr ? "Un site d’expédition accessible est nécessaire." : "An accessible dispatch site is required.")}</p>
      </>}
      {data.siteId && data.can.create && <TradeDeliveryBulkIntake key={JSON.stringify([organizationId, actorId, data.siteId])}
        locationId={data.siteId} locale={locale} organizationId={organizationId} actorId={actorId}
        openFromNavigation={openBulkIntake} intakeEnabled={canReviewBulk} />}
    </div>
  ) : null
  return <main className="dashboard-landing-theme dark min-h-screen p-4 text-[var(--dash-text)] sm:p-6">
    <div className="mx-auto max-w-5xl space-y-5">
      <h1 className="text-2xl font-semibold">{fr ? "Commandes de livraison" : "Trade delivery orders"}</h1>
      <label className="grid max-w-sm gap-1">{fr ? "Site d’expédition" : "Dispatch site"}
        <select value={data.siteId ?? ""} onChange={e=>router.push(url({ site:e.target.value }, openBulkIntake))} className="rounded-md border bg-[var(--dash-surface)] p-2">
          {data.sites.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </label>
      {openBulkIntake && !detail && bulkIntake}
      {!data.siteId ? <p role="status">{fr ? "Aucun site d’expédition accessible." : "No dispatch sites are available."}</p> : <>
        {detail ? <section className="space-y-3 rounded-lg border border-[var(--dash-border)] p-4">
          <Link className="underline" href={url({ ...dir, order:undefined })}>{fr ? "Toutes les commandes du site" : "All orders at this site"}</Link>
          <h2 className="text-xl font-semibold">{detail.number}</h2>
          <p>{detail.customer} · {detail.site} · {state(detail.status)}</p>
          <ul>{detail.lines.map(line=><li key={line.id}>{line.sku} · {(fr && line.nameFr) || line.nameEn} · {line.quantity}
            {line.picks.length > 0 && <ul aria-label={(fr ? "Traçabilité de " : "Custody history for ") + line.sku} className="ml-3 space-y-2">
              {line.picks.map(pick => <li key={pick.id} className="border-l pl-2">
                <p>{[pick.serial, pick.lot, pick.expiry].filter(Boolean).join(" · ")} · {pick.quantity} · {
                  pick.state === "RESERVED" ? (fr ? "Réservé" : "Reserved") : pick.state === "ISSUED" ? (fr ? "Sorti" : "Issued") : state(pick.state)}</p>
                {pick.cost && <p>{fr ? "Coût de sortie" : "Issued cost"} · {pick.cost.amount} {pick.cost.currency}</p>}
                {pick.movementId && <p className="break-all">{fr ? "Mouvement de stock" : "Stock movement"} · {pick.movementId}</p>}
                {pick.invoiceLineId && <p className="break-all">{fr ? "Ligne de facture" : "Invoice line"} · {pick.invoiceLineId}</p>}
              </li>)}
            </ul>}
          </li>)}</ul>
          {detail.amounts && <dl className="grid gap-2 sm:grid-cols-3">
            {[[fr ? "Sous-total" : "Subtotal", detail.amounts.subtotal],
              [fr ? "Taxe" : "Tax", detail.amounts.tax], ["Total", detail.amounts.total]].map(([label,n])=>
              <div key={label}><dt>{label}</dt><dd className="tabular-nums">{n} {detail.amounts!.currency}</dd></div>)}
          </dl>}
          <dl className="space-y-1">
            {detail.credit && <div><dt>{fr ? "Crédit client" : "Customer credit"}</dt><dd>{state(detail.credit)}</dd></div>}
            {detail.holdReason && <div><dt>{fr ? "Motif du blocage" : "Hold reason"}</dt><dd>{deliveryCreditHoldLabels[detail.holdReason][fr ? 1 : 0]}</dd></div>}
            {detail.reservation && <div><dt>{fr ? "Réservation de stock" : "Stock reservation"}</dt><dd>{state(detail.reservation)}</dd></div>}
            {detail.issues.length > 0 && <div><dt>{fr ? "Sorties de stock" : "Goods issues"}</dt><dd>{detail.issues.join(", ")}</dd></div>}
            {detail.invoices.length > 0 && <div>
              <dt>{fr ? "Factures client" : "Customer invoices"}</dt>
              <dd><ul>{detail.invoices.map(invoice => <li key={invoice.id}>{invoice.number}
                {(invoice.arId || invoice.finance) && <details className="text-sm">
                  <summary className="cursor-pointer">{fr ? "Pièces de la facture" : "Invoice records"}</summary>
                  {invoice.arId && <p className="break-all">{fr ? "Créance client" : "Receivable"} · {invoice.arId}</p>}
                  {invoice.finance?.journalId && <p className="break-all">{fr ? "Écriture comptable" : "Journal entry"} · {invoice.finance.journalId}</p>}
                  {invoice.finance?.fiscalId && <p className="break-all">{fr ? "Document fiscal" : "Fiscal document"} · {invoice.finance.fiscalId}</p>}
                </details>}
              </li>)}</ul></dd>
            </div>}
          </dl>
        </section> : <>
          <form key={filters.search} className="flex flex-wrap items-end gap-2" onSubmit={e=>{e.preventDefault();router.push(url({ ...dir, page:1, search:String(new FormData(e.currentTarget).get("search") ?? "").trim() }))}}>
            <label className="grid gap-1">{fr ? "Numéro de commande ou client" : "Order number or customer"}<Input name="search" maxLength={100} defaultValue={filters.search}/></label>
            <Button type="submit" variant="outline">{fr ? "Rechercher les commandes" : "Find orders"}</Button>
          </form>
          <section aria-label={fr ? "Commandes du site" : "Site orders"} className="space-y-2">
            {data.orders.length ? <ul className="divide-y">{data.orders.map(order=><li key={order.id} className="flex flex-wrap gap-3 py-2">
              <Link className="font-medium underline" href={url({ ...dir, order: order.id })}>{order.number}</Link>
              <span>{order.customer}</span><span>{state(order.status)}</span>
            </li>)}</ul> : <p>{fr ? "Aucune commande pour cette recherche." : "No orders match this search."}</p>}
            {(data.page>1 || data.hasNext) && <nav aria-label={fr ? "Pages de commandes" : "Order pages"} className="flex gap-4">
              {data.page>1 && <Link href={url({ ...dir, page:data.page-1 })}>{fr ? "Précédent" : "Previous"}</Link>}
              {data.hasNext && <Link href={url({ ...dir, page:data.page+1 })}>{fr ? "Suivant" : "Next"}</Link>}
            </nav>}
          </section>
          {data.can.create && !data.releasesPaused && <details>
            <summary className="cursor-pointer py-2">{fr ? "Rechercher un client ou un article" : "Find a customer or item"}</summary>
            <form className="flex flex-wrap items-end gap-3" onSubmit={e=>{
              e.preventDefault(); const fields=new FormData(e.currentTarget)
              router.replace(url({ ...dir, customer:String(fields.get("customer") ?? "").trim(), item:String(fields.get("item") ?? "").trim() }), { scroll:false })
            }}>
              <label className="grid gap-1">{fr ? "Nom ou code client" : "Customer name or code"}<Input name="customer" defaultValue={filters.customer} maxLength={100}/></label>
              <label className="grid gap-1">{fr ? "Nom ou référence article" : "Item name or SKU"}<Input name="item" defaultValue={filters.item} maxLength={100}/></label>
              <Button variant="outline" type="submit">{fr ? "Actualiser les choix" : "Update choices"}</Button>
            </form>
          </details>}
          {!openBulkIntake && bulkIntake}
        </>}
        {detail && shipments && <TradeShipmentWorkbench key={JSON.stringify([organizationId, actorId, detail.id])} data={shipments} order={detail} locale={locale}
          organizationId={organizationId} actorId={actorId} canBill={data.can.bill}/>}
        {detail && data.siteId && data.returnWorkbench && <TradeCustomerReturns key={JSON.stringify([organizationId, actorId, data.siteId, detail.id])}
          data={data.returnWorkbench} order={detail} locationId={data.siteId} organizationId={organizationId} actorId={actorId} locale={locale}/>}
        <TradeDeliveryCommands shipmentMode={shipments ? (shipments.isSplit ? "existing" : "new") : undefined} key={JSON.stringify([organizationId, actorId, data.siteId, detail?.id])} data={data} locale={locale} organizationId={organizationId} actorId={actorId} />
      </>}
    </div>
  </main>
}
