"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Link } from "@/i18n/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  createReviewedShortageDraft,
  getShortageDraftOptions,
} from "@/actions/inventory/siteShortageReviewActions";
import type { Locale } from "@/types/bilingual";
import type { SiteShortageReview } from "@/types/siteShortageReview";
import type {
  SiteShortageDraft,
  SiteShortageFirmCommand,
  SiteShortageFirmingView,
} from "@/types/siteShortageFirming";

type Props = {
  review: SiteShortageReview;
  locale: Locale;
  onReview: (review: SiteShortageReview) => void;
};
type DraftKind = SiteShortageFirmCommand["kind"];
const selectClass =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const stateLabels: Record<SiteShortageDraft["state"], [string, string]> = {
  PENDING: ["Draft awaiting approval", "Brouillon en attente d’approbation"],
  COMMITTED: ["Approved or processed", "Approuvé ou traité"],
  CANCELLED: ["Cancelled", "Annulé"],
  CHANGED: [
    "Document changed after review",
    "Document modifié depuis la vérification",
  ],
};

function DraftRecord({
  draft,
  locale,
}: {
  draft: SiteShortageDraft;
  locale: Locale;
}) {
  const fr = locale === "fr";
  const href =
    (draft.kind === "TRANSFER"
      ? "/dashboard/inventory/transfers/"
      : "/dashboard/purchase-orders/") + encodeURIComponent(draft.documentId);
  const type =
    draft.kind === "TRANSFER"
      ? fr
        ? "Transfert"
        : "Transfer"
      : fr
        ? "Bon de commande"
        : "Purchase order";
  return (
    <p>
      {type}{" "}
      <Link className="font-medium underline" href={href} locale={locale}>
        {draft.documentNumber}
      </Link>
      {" · "}
      {stateLabels[draft.state][fr ? 1 : 0]}
      {" · "}
      {fr ? "Quantité" : "Quantity"}{" "}
      {new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }).format(
        Number(draft.quantity),
      )}
    </p>
  );
}

export function SiteShortageDraftPanel({ review, locale, onReview }: Props) {
  const { organizationId, locationId, itemId, reviewedBy } = review;
  const storageKey = JSON.stringify([
    "shortage-draft",
    organizationId,
    reviewedBy,
    itemId,
    locationId,
  ]);
  const fr = locale === "fr";
  const [view, setView] = useState<SiteShortageFirmingView | null>(null);
  const [pending, setPending] = useState<SiteShortageFirmCommand | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const title = fr
    ? "Brouillons de réapprovisionnement"
    : "Replenishment drafts";
  const reloadLabel = fr
    ? "Vérifier les options de brouillon"
    : "Review draft options";

  function remember(command: SiteShortageFirmCommand | null) {
    setPending(command);
    try {
      if (command) sessionStorage.setItem(storageKey, JSON.stringify(command));
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* The linked decision is also recoverable from its site and item. */
    }
  }

  async function load(search?: {
    supplierSearch?: string;
    sourceSearch?: string;
  }) {
    if (!search) setView(null);
    const result = await getShortageDraftOptions({
      organizationId,
      itemId,
      locationId,
      ...search,
    });
    const next = result.data;
    if (
      !result.success ||
      !next ||
      next.review.organizationId !== organizationId ||
      next.review.itemId !== itemId ||
      next.review.locationId !== locationId ||
      next.review.reviewedBy !== reviewedBy
    ) {
      throw new Error(
        fr
          ? "Les options de brouillon sont indisponibles pour ce site."
          : "Draft options are unavailable for this site.",
      );
    }
    setView(next);
    onReview(next.review);
    try {
      const stored = JSON.parse(
        sessionStorage.getItem(storageKey) || "null",
      ) as SiteShortageFirmCommand | null;
      if (
        stored &&
        stored.organizationId === organizationId &&
        stored.itemId === itemId &&
        stored.locationId === locationId &&
        stored.requestId
      )
        setPending(stored);
    } catch {
      /* An invalid browser entry cannot authorize a command. */
    }
  }

  async function refresh(search?: {
    supplierSearch?: string;
    sourceSearch?: string;
  }) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await load(search);
    } catch {
      setView(null);
      setError(
        fr
          ? "Impossible de charger les brouillons de ce site."
          : "The drafts for this site could not be loaded.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function submit(command: SiteShortageFirmCommand) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    remember(command);
    try {
      const result = await createReviewedShortageDraft(command);
      if (result.success && result.data) {
        remember(null);
        setNotice(
          (fr ? "Brouillon retrouvé ou créé " : "Draft confirmed ") +
            result.data.decision.documentNumber,
        );
        try {
          await load();
        } catch {
          setError(
            fr
              ? "Actualisez pour consulter le brouillon."
              : "Refresh to view the draft.",
          );
        }
      } else if (
        result.error?.status &&
        result.error.status >= 400 &&
        result.error.status < 500 &&
        ![408, 429].includes(result.error.status)
      ) {
        remember(null);
        setView(null);
        setError(
          result.error.status === 409
            ? fr
              ? "Le besoin ou le brouillon a changé. Vérifiez à nouveau les options."
              : "The shortage or draft has changed. Review the draft options again."
            : result.error.status === 403
              ? fr
                ? "Votre accès ne permet pas de créer ce brouillon."
                : "Your current access does not allow this draft."
              : result.error.userMessage ||
                (fr
                  ? "Vérifiez les données du brouillon."
                  : "Check the draft details."),
        );
      } else {
        throw new Error("Unconfirmed");
      }
    } catch {
      setError(
        fr
          ? "La confirmation manque. Réessayez la demande d’origine."
          : "The confirmation did not arrive. Retry the original request.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-label={title} aria-busy={busy} className="mt-4 space-y-3">
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={() => refresh()}
      >
        {reloadLabel}
      </Button>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {view && (
        <>
          {view.active && (
            <div>
              <h4 className="font-medium">
                {fr ? "Brouillon lié" : "Linked draft"}
              </h4>
              <DraftRecord draft={view.active} locale={locale} />
            </div>
          )}
          {view.history.some((draft) => draft.id !== view.active?.id) && (
            <div>
              <h4 className="font-medium">
                {fr ? "Décisions antérieures" : "Earlier decisions"}
              </h4>
              <ul>
                {view.history
                  .filter((draft) => draft.id !== view.active?.id)
                  .map((draft) => (
                    <li key={draft.id}>
                      <DraftRecord draft={draft} locale={locale} />
                    </li>
                  ))}
              </ul>
            </div>
          )}
          {pending && (
            <div>
              <p>
                {fr
                  ? "Demande en attente de confirmation"
                  : "Request awaiting confirmation"}{" "}
                ·{" "}
                {pending.kind === "TRANSFER"
                  ? fr
                    ? "Transfert"
                    : "Transfer"
                  : fr
                    ? "Bon de commande"
                    : "Purchase order"}{" "}
                · {fr ? "Quantité" : "Quantity"} {pending.quantity}
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => submit(pending)}
              >
                {fr
                  ? "Réessayer la demande d’origine"
                  : "Retry original request"}
              </Button>
            </div>
          )}
          {!view.enabled && (
            <p>
              {fr
                ? "La création de brouillons est suspendue."
                : "Draft creation is paused."}
            </p>
          )}
          {view.enabled &&
            !view.active &&
            !pending &&
            view.review.state === "SHORTFALL" &&
            (view.canPurchase || view.canTransfer ? (
              <DraftForm
                key={[
                  view.review.revision,
                  view.previousDecisionId,
                  view.canPurchase,
                  view.canTransfer,
                  view.currency,
                ].join(":")}
                view={view}
                locale={locale}
                busy={busy}
                onSubmit={submit}
                onSearch={refresh}
              />
            ) : (
              <p>
                {fr
                  ? "Votre accès permet de consulter le besoin. La création d’un brouillon nécessite un droit supplémentaire."
                  : "You can review this shortage. Creating a draft requires additional access."}
              </p>
            ))}
        </>
      )}
    </section>
  );
}

function DraftForm({
  view,
  locale,
  busy,
  onSubmit,
  onSearch,
}: {
  view: SiteShortageFirmingView;
  locale: Locale;
  busy: boolean;
  onSubmit: (command: SiteShortageFirmCommand) => void;
  onSearch: (search: {
    supplierSearch?: string;
    sourceSearch?: string;
  }) => void;
}) {
  const fr = locale === "fr";
  const [kind, setKind] = useState<DraftKind>(
    view.canPurchase ? "PURCHASE_ORDER" : "TRANSFER",
  );
  const [query, setQuery] = useState("");
  const fieldId = useId();
  const buying = kind === "PURCHASE_ORDER";
  const choices = buying ? view.suppliers : view.sources;
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) || "").trim();
    const base = {
      organizationId: view.review.organizationId,
      itemId: view.review.itemId,
      locationId: view.review.locationId,
      requestId: crypto.randomUUID(),
      expectedRevision: view.review.revision,
      previousDecisionId: view.previousDecisionId,
      quantity: field("quantity"),
      expectedDate: field("expectedDate"),
    };
    onSubmit(
      buying
        ? {
            ...base,
            kind: "PURCHASE_ORDER",
            supplierId: field("party"),
            unitPrice: field("unitPrice"),
            taxRate: field("taxRate"),
            expectedCurrency: view.currency,
          }
        : { ...base, kind: "TRANSFER", fromLocationId: field("party") },
    );
  }
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor={fieldId + "-kind"}>
          {fr ? "Type de brouillon" : "Draft type"}
        </label>
        <select
          id={fieldId + "-kind"}
          className={selectClass}
          value={kind}
          disabled={busy}
          onChange={(event) => {
            setKind(event.target.value as DraftKind);
            setQuery("");
          }}
        >
          {view.canPurchase && (
            <option value="PURCHASE_ORDER">
              {fr ? "Bon de commande" : "Purchase order"}
            </option>
          )}
          {view.canTransfer && (
            <option value="TRANSFER">{fr ? "Transfert" : "Transfer"}</option>
          )}
        </select>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grow">
          {buying
            ? fr
              ? "Rechercher un fournisseur"
              : "Find a supplier"
            : fr
              ? "Rechercher un site source"
              : "Find a source site"}
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            maxLength={100}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() =>
            onSearch(
              buying ? { supplierSearch: query } : { sourceSearch: query },
            )
          }
        >
          {fr ? "Rechercher" : "Search"}
        </Button>
      </div>
      <form onSubmit={create} className="space-y-2">
        <div>
          <label htmlFor={fieldId + "-party"}>
            {buying
              ? fr
                ? "Fournisseur"
                : "Supplier"
              : fr
                ? "Site source"
                : "Source site"}
          </label>
          <select
            id={fieldId + "-party"}
            key={kind}
            className={selectClass}
            name="party"
            required
            defaultValue=""
          >
            <option value="">{fr ? "Sélectionner…" : "Select…"}</option>
            {choices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.name}
                {"available" in choice
                  ? " · " +
                    choice.available +
                    (fr ? " disponible(s)" : " available")
                  : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <label>
            {fr ? "Quantité proposée" : "Proposed quantity"}
            <Input
              name="quantity"
              type="number"
              required
              min="0.001"
              step="0.001"
              max="999999999.999"
              defaultValue={
                view.review.configuredOrderQuantity ??
                view.review.shortfall ??
                ""
              }
            />
          </label>
          <label>
            {fr ? "Date attendue" : "Expected date"}
            <Input name="expectedDate" type="date" required />
          </label>
          {buying && (
            <>
              <label>
                {fr ? "Prix unitaire" : "Unit price"} ({view.currency})
                <Input
                  name="unitPrice"
                  type="number"
                  required
                  step="0.01"
                  min="0"
                  max="9999999999.99"
                />
              </label>
              <label>
                {fr ? "Taxe (%)" : "Tax (%)"}
                <Input
                  name="taxRate"
                  type="number"
                  required
                  step="0.001"
                  min="0"
                  max="100"
                />
              </label>
            </>
          )}
        </div>
        <Button type="submit" disabled={busy || choices.length === 0}>
          {fr ? "Créer le brouillon" : "Create reviewed draft"}
        </Button>
      </form>
    </div>
  );
}
