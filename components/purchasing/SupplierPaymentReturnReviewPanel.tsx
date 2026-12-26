"use client";

import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  getSupplierReturnQueue,
  getSupplierReturnReview,
  sendSupplierReturnToFinance,
} from "@/actions/purchasing/supplier-payment-return.actions";
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions";
import type {
  SupplierPaymentReturnAllocation,
  SupplierPaymentReturnCommand,
  SupplierPaymentReturnReview,
  SupplierPaymentReturnView,
} from "@/services/purchasing/supplier-payment-return.contracts";

type Identity = { organizationId: string; actorId: string; locale: string };
const panel =
  "space-y-3 rounded-lg border border-[var(--dash-border)] bg-[var(--dash-surface)] p-4 text-[var(--dash-text)]";
const action = "h-auto min-h-10 whitespace-normal";
const english = {
  title: "Returned bank payment",
  load: "Review bank return",
  credit: "Returned bank credit",
  debit: "Reconciled bank debit",
  held: "Held for Finance review",
  caseTitle: "Returned payment in Finance review",
  owner: "Accounting decision owner",
  controller: "Controller",
  policy:
    "Finance holds this return until the Controller decides its accounting treatment. The invoices and original journal keep their posted balances.",
  allocations: "Original invoice allocations",
  supplier: "Supplier",
  payment: "Payment",
  originalPeriod: "Original accounting period",
  creditPeriod: "Period of bank credit value date",
  postingPeriod: "Posting period",
  awaitingPeriod: "Awaiting Controller decision",
  recorded: "Recorded by",
  valueDate: "Bank date (UTC)",
  status: "Recorded period status",
  bankReference: "Bank reference",
  transaction: "Bank transaction",
  amount: "Amount",
  unknown: "Unavailable",
  select: "Select a credit",
  send: "Send to Finance review",
  retry: "Retry original request",
  fresh: "Verify your identity to send this return to Finance.",
  password: "Current password",
  verify: "Verify identity",
  invalid: "Your identity could not be verified.",
  paused: "New return reviews are paused.",
  unavailable: "The bank return could not be loaded.",
  denied: "This workspace does not permit that action.",
  noCredit: "No attributable return credit is available.",
  unqualified: "The original reconciliation evidence is unavailable.",
  sources: "Source records",
  journal: "Original journal entry",
  receipt: "Original reconciliation receipt",
  debitLine: "Original debit statement line",
  creditLine: "Returned credit statement line",
  ambiguous:
    "More than one bank credit matches. Treasury must resolve the records before starting a Finance review.",
  readOnly: "An independent Treasury preparer must send the credit to Finance.",
  stale: "The bank evidence changed. Review it again.",
  uncertain: "Confirmation did not arrive. Retry the original request.",
  queue: "Returned supplier payments",
  loadQueue: "Load returns",
  none: "No returned supplier payments are waiting for Finance review.",
  more: "Load more",
  loading: "Loading…",
  pending: "Request awaiting confirmation",
};
const french: typeof english = {
  title: "Paiement bancaire retourné",
  load: "Vérifier le retour bancaire",
  credit: "Crédit bancaire retourné",
  debit: "Débit bancaire rapproché",
  held: "En attente de la Finance",
  caseTitle: "Retour en attente de la Finance",
  owner: "Responsable de la décision comptable",
  controller: "Contrôleur financier",
  policy:
    "La Finance conserve ce retour en attente de la décision du contrôleur financier. Les factures et l’écriture initiale conservent leurs soldes comptabilisés.",
  allocations: "Affectations initiales aux factures",
  supplier: "Fournisseur",
  payment: "Paiement",
  originalPeriod: "Période comptable initiale",
  creditPeriod: "Période de la date de valeur du crédit bancaire",
  postingPeriod: "Période de comptabilisation",
  awaitingPeriod: "En attente de la décision du contrôleur financier",
  recorded: "Enregistré par",
  valueDate: "Date bancaire (UTC)",
  status: "Statut enregistré de la période",
  bankReference: "Référence bancaire",
  transaction: "Transaction bancaire",
  amount: "Montant",
  unknown: "Indisponible",
  select: "Sélectionner un crédit",
  send: "Transmettre à la Finance",
  retry: "Réessayer la demande d’origine",
  fresh: "Vérifiez votre identité pour transmettre ce retour à la Finance.",
  password: "Mot de passe actuel",
  verify: "Vérifier l’identité",
  invalid: "Votre identité n’a pas pu être vérifiée.",
  paused: "L’ouverture de nouveaux dossiers de retour est suspendue.",
  unavailable: "Impossible de charger le retour bancaire.",
  denied: "Votre espace ne permet pas cette action.",
  noCredit: "Aucun crédit de retour attribuable n’est disponible.",
  unqualified: "Les preuves du rapprochement initial sont indisponibles.",
  sources: "Pièces sources",
  journal: "Écriture comptable initiale",
  receipt: "Justificatif du rapprochement initial",
  debitLine: "Ligne de débit initiale",
  creditLine: "Ligne de crédit du retour",
  ambiguous:
    "Plusieurs crédits bancaires correspondent. La Trésorerie doit clarifier les relevés avant de saisir la Finance.",
  readOnly:
    "Un autre préparateur de la Trésorerie doit transmettre le crédit à la Finance.",
  stale: "Les preuves bancaires ont changé. Vérifiez-les à nouveau.",
  uncertain:
    "La confirmation n’est pas arrivée. Réessayez la demande d’origine.",
  queue: "Retours de paiements fournisseurs",
  loadQueue: "Charger les retours",
  none: "Aucun retour de paiement fournisseur en attente de la Finance.",
  more: "Charger la suite",
  loading: "Chargement…",
  pending: "Demande en attente de confirmation",
};
const copy = (locale: string) => (locale === "fr" ? french : english);
const utc = (iso: string, locale: string) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(iso));
function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-sm text-[var(--dash-text-muted)]">{label}</dt>
      <dd className="break-words font-medium tabular-nums">{value}</dd>
    </div>
  );
}
function Allocations({
  rows,
  locale,
  currency,
}: {
  rows: SupplierPaymentReturnAllocation[];
  locale: string;
  currency: string;
}) {
  const t = copy(locale);
  return (
    <div>
      <h4 className="font-medium">{t.allocations}</h4>
      <ul className="divide-y divide-[var(--dash-border)]">
        {rows.map((row) => (
          <li
            key={row.invoiceId}
            className="flex flex-wrap justify-between gap-2 py-1"
          >
            <span>{row.invoiceNumber}</span>
            <span className="tabular-nums">
              {row.amount} {currency}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
function ReturnCase({
  review,
  locale,
}: {
  review: SupplierPaymentReturnReview;
  locale: string;
}) {
  const t = copy(locale),
    amount = review.amount + " " + review.currency;
  const recordedAt = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(review.recordedAt));
  const periodStates: Record<string, [string, string]> = {
    OPEN: ["Open", "Ouverte"],
    LOCKED: ["Locked", "Verrouillée"],
    CLOSED: ["Closed", "Clôturée"],
  };
  const periodState =
    periodStates[review.originalPeriodStatus]?.[locale === "fr" ? 1 : 0] ||
    review.originalPeriodStatus;
  return (
    <section className={panel} aria-label={t.caseTitle}>
      <h3 className="font-semibold">{t.caseTitle}</h3>
      <p role="status">{t.held}</p>
      <dl className="grid gap-2 sm:grid-cols-2">
        <Field label={t.payment} value={review.paymentNumber} />
        <Field label={t.supplier} value={review.supplierName} />
        <Field label={t.owner} value={t.controller} />
        <Field label={t.postingPeriod} value={t.awaitingPeriod} />
        <Field
          label={t.recorded}
          value={review.actorName + " · " + recordedAt + " UTC"}
        />
      </dl>
      <p>{t.policy}</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <section aria-label={t.debit}>
          <h4 className="font-medium">{t.debit}</h4>
          <dl className="space-y-1">
            <Field label={t.amount} value={amount} />
            <Field
              label={t.bankReference}
              value={review.originalBankReference || t.unknown}
            />
            <Field
              label={t.transaction}
              value={review.originalBankTransactionId || t.unknown}
            />
            <Field
              label={t.valueDate}
              value={utc(review.originalDebitAt, locale)}
            />
            <Field label={t.originalPeriod} value={review.originalPeriodName} />
            <Field label={t.status} value={periodState} />
          </dl>
        </section>
        <section aria-label={t.credit}>
          <h4 className="font-medium">{t.credit}</h4>
          <dl className="space-y-1">
            <Field label={t.amount} value={amount} />
            <Field
              label={t.bankReference}
              value={review.returnBankReference || t.unknown}
            />
            <Field label={t.transaction} value={review.returnTransactionId} />
            <Field label={t.valueDate} value={utc(review.returnedAt, locale)} />
            <Field
              label={t.creditPeriod}
              value={review.returnPeriodName || t.unknown}
            />
          </dl>
        </section>
      </div>
      <Allocations
        rows={review.allocations}
        currency={review.currency}
        locale={locale}
      />
      <details>
        <summary className="cursor-pointer font-medium">{t.sources}</summary>
        <dl className="mt-2 grid gap-2 sm:grid-cols-2">
          <Field label={t.journal} value={review.originalJournalId} />
          <Field label={t.receipt} value={review.originalReceiptId} />
          <Field label={t.debitLine} value={review.originalDebitLineId} />
          <Field label={t.creditLine} value={review.statementLineId} />
        </dl>
      </details>
    </section>
  );
}
const denied = (code: string) =>
  [
    "FORBIDDEN",
    "AUTH_REQUIRED",
    "TENANT_SCOPE_VIOLATION",
    "NOT_FOUND",
  ].includes(code);

export function SupplierPaymentReturnReviewPanel({
  paymentId,
  currency,
  locale,
  organizationId,
  actorId,
}: Identity & { paymentId: string; currency: string }) {
  const t = copy(locale),
    control = useId();
  const storageKey =
    "stoquify:return-review:" +
    JSON.stringify([organizationId, actorId, paymentId]);
  const [view, setView] = useState<SupplierPaymentReturnView | null>(null);
  const [selected, select] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [pending, setPending] = useState<SupplierPaymentReturnCommand | null>(
    null,
  );
  const [needsPassword, setNeedsPassword] = useState(false),
    [password, setPassword] = useState("");
  const lock = useRef(false);
  function remember(value: SupplierPaymentReturnCommand | null) {
    setPending(value);
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* The held case also remains discoverable through its payment. */
    }
  }
  async function load() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setView(null);
    setNeedsPassword(false);
    setPassword("");
    select("");
    try {
      const result = await getSupplierReturnReview(paymentId);
      if (
        !result.success ||
        result.organizationId !== organizationId ||
        result.viewerId !== actorId ||
        result.data.paymentId !== paymentId ||
        (result.data.review &&
          result.data.review.organizationId !== organizationId)
      ) {
        setError(
          !result.success && !denied(result.code) ? t.unavailable : t.denied,
        );
        return;
      }
      setView(result.data);
      try {
        const value = JSON.parse(
          sessionStorage.getItem(storageKey) || "null",
        ) as SupplierPaymentReturnCommand | null;
        if (
          value?.paymentId === paymentId &&
          typeof value.idempotencyKey === "string" &&
          typeof value.expectedRevision === "string" &&
          typeof value.statementLineId === "string"
        )
          setPending(value);
      } catch {
        /* Disregard an unreadable browser entry. */
      }
    } catch {
      setError(t.unavailable);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function submit(command: SupplierPaymentReturnCommand, verify = false) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    remember(command);
    try {
      if (verify) {
        const proof = await stepUpWithPasswordAction({ password });
        setPassword("");
        if (!proof.success) {
          if (proof.code === "AUTH_REQUIRED") {
            remember(null);
            setView(null);
            setNeedsPassword(false);
            setError(t.denied);
          } else setError(t.invalid);
          return;
        }
        setNeedsPassword(false);
      }
      const result = await sendSupplierReturnToFinance(command);
      if (!result.success) {
        if (result.code === "FRESH_AUTH_REQUIRED") {
          setNeedsPassword(true);
          return;
        }
        if (result.code === "INTERNAL_ERROR") {
          setError(t.uncertain);
          return;
        }
        remember(null);
        setView(null);
        setNeedsPassword(false);
        setError(
          denied(result.code) || result.code === "SOD_VIOLATION"
            ? t.denied
            : t.stale,
        );
        return;
      }
      const returned = result.data.review;
      if (
        result.organizationId !== organizationId ||
        result.viewerId !== actorId ||
        returned.organizationId !== organizationId ||
        returned.paymentId !== paymentId ||
        returned.statementLineId !== command.statementLineId
      ) {
        remember(null);
        setView(null);
        setError(t.denied);
        return;
      }
      remember(null);
      setNeedsPassword(false);
      setView((current) => current && { ...current, review: returned });
    } catch {
      setError(t.uncertain);
    } finally {
      setPassword("");
      lock.current = false;
      setBusy(false);
    }
  }
  const candidate = view?.candidates.find(
    (row) => row.statementLineId === selected,
  );
  return (
    <section className={panel} aria-label={t.title} aria-busy={busy}>
      <h3 className="font-semibold">{t.title}</h3>
      <Button
        type="button"
        className={action}
        variant="outline"
        onClick={load}
        disabled={busy}
      >
        {t.load}
      </Button>
      {error && <p role="alert">{error}</p>}
      {view && (
        <>
          {view.review ? (
            <ReturnCase review={view.review} locale={locale} />
          ) : !view.enabled ? (
            <p>{t.paused}</p>
          ) : !view.eligible ? (
            <p>{t.unqualified}</p>
          ) : (
            <>
              {view.original && (
                <div>
                  <h4 className="font-medium">{t.debit}</h4>
                  <dl className="mb-2 grid gap-2 sm:grid-cols-2">
                    <Field
                      label={t.bankReference}
                      value={view.original.originalBankReference || t.unknown}
                    />
                    <Field
                      label={t.transaction}
                      value={
                        view.original.originalBankTransactionId || t.unknown
                      }
                    />
                    <Field
                      label={t.valueDate}
                      value={utc(view.original.originalDebitAt, locale)}
                    />
                    <Field
                      label={t.originalPeriod}
                      value={view.original.originalPeriodName}
                    />
                  </dl>
                  <Allocations
                    rows={view.original.allocations}
                    locale={locale}
                    currency={currency}
                  />
                </div>
              )}
              {view.ambiguous ? (
                <p>{t.ambiguous}</p>
              ) : !view.candidates.length ? (
                <p>{t.noCredit}</p>
              ) : !view.canPrepare ? (
                <p>{t.readOnly}</p>
              ) : (
                !pending && (
                  <div className="space-y-2">
                    <label htmlFor={control}>{t.credit}</label>
                    <select
                      id={control}
                      className="dashboard-control min-h-10 w-full"
                      disabled={busy}
                      value={selected}
                      onChange={(e) => select(e.target.value)}
                    >
                      <option value="">{t.select}</option>
                      {view.candidates.map((row) => (
                        <option
                          key={row.statementLineId}
                          value={row.statementLineId}
                        >
                          {row.returnTransactionId} · {row.amount}{" "}
                          {row.currency} · {utc(row.occurredAt, locale)}
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      className={action}
                      disabled={busy || !candidate}
                      onClick={() =>
                        candidate &&
                        submit({
                          paymentId,
                          statementLineId: candidate.statementLineId,
                          expectedRevision: candidate.revision,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t.send}
                    </Button>
                  </div>
                )
              )}
            </>
          )}
          {pending &&
            (needsPassword ? (
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit(pending, true);
                }}
              >
                <p>{t.fresh}</p>
                <label htmlFor={control + "-password"}>{t.password}</label>
                <Input
                  id={control + "-password"}
                  type="password"
                  value={password}
                  autoComplete="current-password"
                  onChange={(e) => setPassword(e.target.value)}
                />
                <Button
                  type="submit"
                  className={action}
                  disabled={busy || !password}
                >
                  {t.verify}
                </Button>
              </form>
            ) : (
              <div>
                <p>{t.pending}</p>
                <Button
                  type="button"
                  className={action}
                  variant="outline"
                  disabled={busy}
                  onClick={() => submit(pending)}
                >
                  {t.retry}
                </Button>
              </div>
            ))}
        </>
      )}
    </section>
  );
}

export function SupplierPaymentReturnQueue({
  organizationId,
  actorId,
  locale,
}: Identity) {
  const t = copy(locale),
    [rows, setRows] = useState<SupplierPaymentReturnReview[] | null>(null);
  const [after, setAfter] = useState<string | null>(null),
    [opened, setOpened] = useState<string | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    lock = useRef(false);
  async function load(cursor?: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setOpened(null);
    try {
      const result = await getSupplierReturnQueue(cursor);
      if (
        !result.success ||
        result.organizationId !== organizationId ||
        result.viewerId !== actorId ||
        result.data.rows.some((row) => row.organizationId !== organizationId)
      ) {
        setRows(null);
        setAfter(null);
        setError(
          !result.success && !denied(result.code) ? t.unavailable : t.denied,
        );
        return;
      }
      setRows((current) =>
        cursor ? [...(current || []), ...result.data.rows] : result.data.rows,
      );
      setAfter(result.data.nextCursor);
    } catch {
      setRows(null);
      setAfter(null);
      setError(t.unavailable);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const selected = rows?.find((row) => row.id === opened);
  return (
    <section aria-label={t.queue} aria-busy={busy} className={panel}>
      <h2 className="font-semibold">{t.queue}</h2>
      <Button
        className={action}
        variant="outline"
        disabled={busy}
        onClick={() => load()}
      >
        {t.loadQueue}
      </Button>
      {error && <p role="alert">{error}</p>}
      {busy && <p role="status">{t.loading}</p>}
      {rows &&
        (rows.length ? (
          <ul className="divide-y divide-[var(--dash-border)]">
            {rows.map((row) => (
              <li
                className="flex flex-wrap items-center gap-2 py-2"
                key={row.id}
              >
                <Button
                  type="button"
                  className={action}
                  variant="outline"
                  aria-expanded={opened === row.id}
                  onClick={() => setOpened(opened === row.id ? null : row.id)}
                >
                  {row.paymentNumber}
                </Button>
                <span>
                  {row.supplierName} · {row.amount} {row.currency}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t.none}</p>
        ))}
      {after && (
        <Button
          type="button"
          className={action}
          variant="outline"
          disabled={busy}
          onClick={() => load(after)}
        >
          {t.more}
        </Button>
      )}
      {selected && <ReturnCase review={selected} locale={locale} />}
    </section>
  );
}
