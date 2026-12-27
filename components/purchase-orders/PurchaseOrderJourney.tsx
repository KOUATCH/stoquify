import type { ReactNode } from "react"
import Link from "next/link"
import { purchaseReceiptHref, supplierInvoiceExceptionHref, supplierInvoiceHistoryHref } from "@/lib/purchasing/purchase-handoffs"
import type { PurchaseReceivingWorkbench } from "@/services/purchase-order/purchase-receiving-contracts"
import type { PurchaseOrderAPJourney } from "@/services/purchasing/purchase-order-ap-journey.service"

export type PurchaseOrderJourneyAccess = {
  ap: PurchaseOrderAPJourney | "restricted" | "unavailable"
  canReviewMismatch: boolean
  canReadReconciliation: boolean
}

const copy = {
  en: {
    title: "Follow this purchase",
    description: "Recorded milestones for this order, based on the evidence available to your role.",
    order: "Purchase order",
    receiving: "Receiving and inspection",
    invoicing: "Supplier invoices and matching",
    payment: "Supplier payments",
    checked: "Checked",
    loading: "Checking receipt evidence…",
    unavailable: "Evidence is unavailable for this purchase.",
    restricted: "Your role does not have access to this stage.",
    noReceipts: "No receipt records are visible for this order.",
    noInvoices: "No linked supplier invoice records were found.",
    noPayments: "No linked supplier payment records were found.",
    mismatch: "Match discrepancy recorded",
    requestPending: "Independent match review requested",
    reviewApproved: "Match exception approved. The invoice still needs separate approval.",
    review: "Open the match review",
    request: "Request a match review",
    invoiceEvidence: "Open invoice evidence",
    paymentEvidence: "Open payment and reconciliation evidence",
    settlement: "Payment status does not establish bank settlement. Check the linked evidence for posting and reconciliation.",
    more: "Older records are outside this summary.",
    other: "Recorded status unavailable",
    stock: { recorded: "Stock recorded", unverified: "Stock evidence unverified", unavailable: "Stock evidence unavailable" },
    accounting: { posted: "Receipt posted", review_required: "Accounting review required", not_required: "Posting not required", not_started: "Posting not started", unverified: "Posting evidence unverified" },
    orderStatuses: { DRAFT: "Draft", SUBMITTED: "Submitted", APPROVED: "Approved", PARTIALLY_RECEIVED: "Partially received", RECEIVED: "Received", COMPLETED: "Completed", CANCELLED: "Cancelled" },
    receiptStatuses: { HELD: "Held for inspection", RECEIVED: "Received", COMPLETED: "Completed", REJECTED: "Rejected", CANCELLED: "Cancelled" },
    invoiceStatuses: { DRAFT: "Draft", MATCHED: "Matched", POSTED: "Posting recorded", PAYMENT_PENDING: "Payment pending", PAID: "Covered by payments or credits", CANCELLED: "Cancelled", DISPUTED: "Disputed" },
    paymentStatuses: { DRAFT: "Draft request", APPROVED: "Approved for execution", RELEASED: "Execution recorded", POSTED: "Posting recorded", CANCELLED: "Cancelled", FAILED: "Failed" },
  },
  fr: {
    title: "Suivre cet achat",
    description: "Étapes enregistrées pour cette commande, selon les justificatifs accessibles à votre rôle.",
    order: "Commande fournisseur",
    receiving: "Réception et contrôle",
    invoicing: "Factures fournisseurs et rapprochement",
    payment: "Paiements fournisseurs",
    checked: "Vérifié le",
    loading: "Vérification des justificatifs de réception…",
    unavailable: "Les justificatifs sont indisponibles pour cet achat.",
    restricted: "Votre rôle ne donne pas accès à cette étape.",
    noReceipts: "Aucune réception visible pour cette commande.",
    noInvoices: "Aucune facture fournisseur liée trouvée.",
    noPayments: "Aucun paiement fournisseur lié trouvé.",
    mismatch: "Écart de rapprochement enregistré",
    requestPending: "Examen indépendant de l’écart demandé",
    reviewApproved: "Exception de rapprochement approuvée. La facture doit encore être approuvée séparément.",
    review: "Ouvrir l’examen de l’écart",
    request: "Demander un examen de l’écart",
    invoiceEvidence: "Ouvrir les justificatifs de la facture",
    paymentEvidence: "Ouvrir les preuves de paiement et de rapprochement",
    settlement: "Le statut du paiement ne prouve pas le règlement bancaire. Consultez les justificatifs pour la comptabilisation et le rapprochement.",
    more: "Les enregistrements plus anciens ne figurent pas dans ce résumé.",
    other: "Statut enregistré indisponible",
    stock: { recorded: "Stock enregistré", unverified: "Preuve de stock non vérifiée", unavailable: "Preuve de stock indisponible" },
    accounting: { posted: "Réception comptabilisée", review_required: "Examen comptable requis", not_required: "Comptabilisation non requise", not_started: "Comptabilisation non démarrée", unverified: "Preuve comptable non vérifiée" },
    orderStatuses: { DRAFT: "Brouillon", SUBMITTED: "Soumise", APPROVED: "Approuvée", PARTIALLY_RECEIVED: "Partiellement réceptionnée", RECEIVED: "Réceptionnée", COMPLETED: "Terminée", CANCELLED: "Annulée" },
    receiptStatuses: { HELD: "En attente de contrôle", RECEIVED: "Réceptionnée", COMPLETED: "Terminée", REJECTED: "Rejetée", CANCELLED: "Annulée" },
    invoiceStatuses: { DRAFT: "Brouillon", MATCHED: "Rapprochée", POSTED: "Comptabilisation enregistrée", PAYMENT_PENDING: "Paiement en attente", PAID: "Couverte par paiements ou avoirs", CANCELLED: "Annulée", DISPUTED: "Contestée" },
    paymentStatuses: { DRAFT: "Demande en brouillon", APPROVED: "Approuvé pour exécution", RELEASED: "Exécution enregistrée", POSTED: "Comptabilisation enregistrée", CANCELLED: "Annulé", FAILED: "Échec" },
  },
} as const

function Stage({ title, children }: { title: string; children: ReactNode }) {
  return <li className="min-w-0 space-y-2 rounded-lg border border-[var(--dash-border-subtle)] p-3">
    <h3 className="font-semibold">{title}</h3>
    {children}
  </li>
}

const linkStyle = "inline-flex min-h-10 items-center whitespace-normal text-[var(--dash-brand)] underline underline-offset-4 focus-visible:outline focus-visible:outline-2"

export function PurchaseOrderJourney({ locale, receiving, loading, access, canPrepareInvoice }: {
  locale: "en" | "fr"
  receiving: PurchaseReceivingWorkbench | null
  loading: boolean
  access: PurchaseOrderJourneyAccess
  canPrepareInvoice: boolean
}) {
  const t = copy[locale]
  const label = (statuses: Record<string, string>, status: string) => statuses[status] ?? t.other
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value))
  const local = (path: string) => `/${locale}${path}`
  const unavailable = <p>{access.ap === "restricted" ? t.restricted : t.unavailable}</p>
  const ap = typeof access.ap === "string" ? undefined : access.ap

  return <details className="dashboard-glass-panel min-w-0 space-y-3 rounded-lg p-4 text-[var(--dash-text)] [overflow-wrap:anywhere] sm:p-6">
    <summary className="min-h-10 cursor-pointer font-semibold focus-visible:outline focus-visible:outline-2">{t.title}</summary>
    <p className="text-sm text-[var(--dash-text-soft)]">{t.description}</p>
    <ol className="grid gap-3 text-sm md:grid-cols-2">
      <Stage title={t.order}>
        {receiving ? <p>{receiving.orderNumber} · {label(t.orderStatuses, receiving.orderStatus)}</p> : <p>{loading ? t.loading : t.unavailable}</p>}
      </Stage>
      <Stage title={t.receiving}>
        {receiving ? <>
          <p className="text-[var(--dash-text-soft)]">{t.checked} {date(receiving.checkedAt)}</p>
          {receiving.receipts.length ? <ul className="space-y-2">
            {receiving.receipts.slice(0, 4).map(row => <li key={row.id}>
              <Link prefetch={false} className={linkStyle} href={local(purchaseReceiptHref(receiving.orderId, row.id))}>{row.number}</Link>
              <p>{row.location} · {label(t.receiptStatuses, row.status)} · {row.quantity}</p>
              <p>{t.stock[row.stockStatus]} · {t.accounting[row.accountingStatus]}</p>
            </li>)}
          </ul> : <p>{t.noReceipts}</p>}
          {(receiving.olderReceipts || receiving.receipts.length > 4) && <p>{t.more}</p>}
        </> : <p>{loading ? t.loading : t.unavailable}</p>}
      </Stage>
      <Stage title={t.invoicing}>
        {ap ? <>
          <p className="text-[var(--dash-text-soft)]">{t.checked} {date(ap.checkedAt)}</p>
          {ap.invoices.length ? <ul className="space-y-2">
            {ap.invoices.map(invoice => <li key={invoice.id}>
              <p>{invoice.number} · {label(t.invoiceStatuses, invoice.status)}</p>
              {invoice.mismatch && <p>{invoice.reviewApproved ? t.reviewApproved : invoice.reviewRequested ? t.requestPending : t.mismatch}</p>}
              <div className="flex flex-wrap gap-x-3">
                <Link prefetch={false} className={linkStyle} aria-label={`${t.invoiceEvidence} (${invoice.number})`} href={local(supplierInvoiceHistoryHref(invoice.id))}>{t.invoiceEvidence}</Link>
                {invoice.mismatch && invoice.canReview && access.canReviewMismatch &&
                  <Link prefetch={false} className={linkStyle} aria-label={`${t.review} (${invoice.number})`} href={local(supplierInvoiceExceptionHref(invoice.id, "review"))}>{t.review}</Link>}
                {invoice.mismatch && !invoice.reviewRequested && invoice.canRequestReview && canPrepareInvoice &&
                  <Link prefetch={false} className={linkStyle} aria-label={`${t.request} (${invoice.number})`} href={local(supplierInvoiceExceptionHref(invoice.id, "request"))}>{t.request}</Link>}
              </div>
            </li>)}
          </ul> : <p>{t.noInvoices}</p>}
          {ap.moreInvoices && <p>{t.more}</p>}
        </> : unavailable}
      </Stage>
      <Stage title={t.payment}>
        {ap ? <>
          <p className="text-[var(--dash-text-soft)]">{t.checked} {date(ap.checkedAt)}</p>
          {ap.payments.length ? <>
            <ul className="space-y-2">
              {ap.payments.map(payment => <li key={payment.id}>
                <p>{payment.number} · {label(t.paymentStatuses, payment.status)}</p>
                {access.canReadReconciliation && ["RELEASED", "POSTED"].includes(payment.status) &&
                  <Link prefetch={false} className={linkStyle} aria-label={`${t.paymentEvidence} (${payment.number})`} href={local(`/dashboard/purchases/payables/payments/reconcile?payment=${encodeURIComponent(payment.id)}`)}>{t.paymentEvidence}</Link>}
              </li>)}
            </ul>
            <p>{t.settlement}</p>
          </> : <p>{t.noPayments}</p>}
          {ap.morePayments && <p>{t.more}</p>}
        </> : unavailable}
      </Stage>
    </ol>
  </details>
}
