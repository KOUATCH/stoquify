"use client";

import { useEffect, useId, useRef, useState } from "react";
import { SiteShortageReviewPanel } from "./SiteShortageReviewPanel";
import { Link } from "@/i18n/navigation";
import { Button } from "@/components/ui/button";
import { getSiteProjectedSupply } from "@/actions/inventory/siteProjectedSupplyActions";
import type { Locale } from "@/types/bilingual";
import type {
  SiteProjectedSupply,
  SiteSupplyReason,
} from "@/types/siteProjectedSupply";

const reasons: Record<SiteSupplyReason, [string, string]> = {
  PURCHASE_DUE: ["Purchase order due", "Commande attendue"],
  PURCHASE_OVERDUE: ["Purchase order overdue", "Commande en retard"],
  DESTINATION_UNCERTAIN: [
    "Delivery site undetermined",
    "Site de livraison indéterminé",
  ],
  PURCHASE_CANCELLED: ["Purchase order cancelled", "Commande annulée"],
  ACCEPTED: ["Accepted receipt", "Réception acceptée"],
  HELD: ["Held for inspection", "En attente de contrôle"],
  REJECTED: ["Rejected at inspection", "Refusé au contrôle"],
  RECEIPT_CANCELLED: ["Receipt cancelled", "Réception annulée"],
  RECEIPT_UNVERIFIED: ["Receipt under review", "Réception à vérifier"],
  TRANSFER_IN_TRANSIT: ["Transfer en route", "Transfert en cours"],
  TRANSFER_SHORTAGE: ["Missing in transit", "Manquant en transit"],
  TRANSFER_EXPIRED: ["Expired in transit", "Périmé en transit"],
  TRANSFER_CURRENCY_CHANGED: [
    "Transfer currency changed",
    "Devise du transfert modifiée",
  ],
  TRANSFER_UNVERIFIED: [
    "Transfer custody under review",
    "Transfert à vérifier",
  ],
  UNEXPLAINED_TRANSIT: [
    "Unexplained transit balance",
    "Solde en transit inexpliqué",
  ],
};

type SummaryKey = keyof SiteProjectedSupply["summary"];
const labels: Record<SummaryKey, [string, string]> = {
  projectedAvailable: ["Projected available", "Disponible prévisionnel"],
  available: ["Available now", "Disponible actuellement"],
  reserved: ["Reserved", "Réservé"],
  transferInTransit: ["Expected from transfers", "Attendu des transferts"],
  transferUncertain: ["Transfers under review", "Transferts à vérifier"],
  purchaseDue: ["Expected from purchase orders", "Attendu des commandes"],
  overdue: ["Of which overdue", "Dont en retard"],
  held: ["Held for inspection", "En attente de contrôle"],
  rejected: ["Rejected", "Refusé"],
  accepted: ["Accepted on receipts", "Accepté à la réception"],
  unassignedPurchase: [
    "Orders awaiting a site",
    "Commandes sans site attribué",
  ],
  uncertain: ["Supply under review", "Approvisionnements à vérifier"],
};

export function SiteSupplyProjection({
  organizationId,
  itemId,
  locationId,
  locale,
  unit,
  canReview = false,
}: {
  organizationId: string;
  itemId: string;
  locationId: string;
  locale: Locale;
  unit: string | null;
  canReview?: boolean;
}) {
  const fr = locale === "fr",
    lang = fr ? 1 : 0;
  const id = useId();
  const [interactive, setInteractive] = useState(false);
  useEffect(() => setInteractive(true), []);
  const sequence = useRef(0);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [data, setData] = useState<SiteProjectedSupply | null>(null);
  const [requestedPage, setRequestedPage] = useState(1);
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
  const quantity = (value: number | null) =>
    value == null
      ? fr
        ? "Indisponible"
        : "Unavailable"
      : format.format(value);
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeZone: "UTC",
    }).format(new Date(value));
  const title = fr ? "Approvisionnement prévisionnel" : "Projected supply";
  async function load(page: number) {
    const current = ++sequence.current;
    setRequestedPage(page);
    setLoading(true);
    setData(null);
    setError("");
    try {
      const result = await getSiteProjectedSupply({
        organizationId,
        itemId,
        locationId,
        page,
        pageSize: 10,
      });
      if (current !== sequence.current) return;
      if (
        result.success &&
        result.data &&
        result.data.itemId === itemId &&
        result.data.locationId === locationId
      ) {
        setData(result.data);
      } else {
        setError(
          fr
            ? "Les données de ce site sont indisponibles."
            : "Supply data for this site is unavailable.",
        );
      }
    } catch {
      if (current === sequence.current)
        setError(
          fr
            ? "Impossible de charger les données."
            : "The supply records could not be loaded.",
        );
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }
  const metrics: SummaryKey[] = [
    "projectedAvailable",
    "available",
    "reserved",
    "transferInTransit",
    "transferUncertain",
  ];
  if (data?.purchaseVisible)
    metrics.push("purchaseDue", "overdue", "accepted", "held", "rejected");
  if (data?.summary.unassignedPurchase != null)
    metrics.push("unassignedPurchase", "uncertain");
  return (
    <div className="border-t border-[var(--dash-border-subtle)] px-5 py-3">
      <Button
        variant="outline"
        disabled={!interactive}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (!open) void load(1);
          else sequence.current++;
          setOpen(!open);
        }}
      >
        {title}
      </Button>
      {open && (
        <section
          id={id}
          aria-label={title}
          aria-busy={loading}
          className="mt-3 space-y-3"
        >
          {loading && <p role="status">{fr ? "Chargement…" : "Loading…"}</p>}
          {error && (
            <div role="alert">
              <p>{error}</p>
              <Button variant="outline" onClick={() => load(requestedPage)}>
                {fr ? "Réessayer" : "Retry"}
              </Button>
            </div>
          )}
          {data && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-[var(--dash-text-soft)]">
                  {fr ? "Vérifié le" : "Checked"}{" "}
                  <time dateTime={data.asOf}>
                    {new Intl.DateTimeFormat(locale, {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone: "UTC",
                    }).format(new Date(data.asOf))}{" "}
                    UTC
                  </time>
                  {unit && " · " + unit}
                </p>
                <Button variant="ghost" onClick={() => load(data.page)}>
                  {fr ? "Actualiser" : "Refresh"}
                </Button>
              </div>
              {!data.purchaseVisible && (
                <p className="text-sm">
                  {fr
                    ? "Les approvisionnements d’achat et la projection complète nécessitent un accès aux achats."
                    : "Purchase supply and the full projection require purchasing access."}
                </p>
              )}
              <dl className="grid grid-cols-2 gap-3 text-sm">
                {metrics.map((key) => (
                  <div key={key}>
                    <dt className="text-[var(--dash-text-soft)]">
                      {labels[key][lang]}
                    </dt>
                    <dd className="font-medium tabular-nums">
                      {quantity(data.summary[key])}
                    </dd>
                  </div>
                ))}
              </dl>
              {data.rows.length ? (
                <ul className="divide-y divide-[var(--dash-border-subtle)]">
                  {data.rows.map((row) => (
                    <li className="space-y-1 py-2 text-sm" key={row.id}>
                      <p className="font-medium">
                        {row.href && row.reference ? (
                          <Link className="underline" href={row.href}>
                            {row.reference}
                          </Link>
                        ) : (
                          row.reference
                        )}{" "}
                        {reasons[row.reason][lang]}
                      </p>
                      <p>
                        {quantity(row.quantity)} {unit} ·{" "}
                        {row.contributes
                          ? fr
                            ? "Inclus dans la projection"
                            : "Included in projection"
                          : fr
                            ? "Hors projection"
                            : "Excluded from projection"}
                      </p>
                      <p className="text-xs text-[var(--dash-text-soft)]">
                        {date(row.occurredAt)}
                        {row.dueDate &&
                          " · " +
                            (fr ? "Échéance " : "Due ") +
                            date(row.dueDate)}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>
                  {fr
                    ? "Aucun document pour ce site."
                    : "No supply documents for this site."}
                </p>
              )}
              {data.totalRows > data.pageSize && (
                <nav
                  className="flex flex-wrap gap-2"
                  aria-label={
                    fr ? "Pages des approvisionnements" : "Supply pages"
                  }
                >
                  <Button
                    variant="outline"
                    disabled={data.page <= 1}
                    onClick={() => load(data.page - 1)}
                  >
                    {fr ? "Précédent" : "Previous"}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={data.page * data.pageSize >= data.totalRows}
                    onClick={() => load(data.page + 1)}
                  >
                    {fr ? "Suivant" : "Next"}
                  </Button>
                </nav>
              )}
              {canReview && <SiteShortageReviewPanel key={data.asOf} organizationId={organizationId} itemId={itemId} locationId={locationId} locale={locale} />}
            </>
          )}
        </section>
      )}
    </div>
  );
}
