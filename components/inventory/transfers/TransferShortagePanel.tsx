"use client";

import { useRef, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  getTransferShortages,
  executeTransferShortage,
} from "@/actions/inventory/transferShortageActions";
import type { TransferTrackingRow } from "@/types/transferLifecycle";

type Operation = "REPORT" | "CONFIRM" | "DISMISS" | "WRITE_OFF";
type Review = {
  operation: Operation;
  allocationId: string;
  caseId?: string;
  revision: string;
};

export function TransferShortagePanel({
  organizationId,
  transferId,
  rows,
  refreshTransfer,
}: {
  organizationId: string;
  transferId: string;
  rows: TransferTrackingRow[];
  refreshTransfer: (updatedAt?: string) => void | Promise<unknown>;
}) {
  const t = useTranslations("inventoryTransferLifecycle.shortage");
  const format = useFormatter();
  const query = useQuery({
    queryKey: ["transfer-shortages", organizationId, transferId],
    queryFn: async () => {
      const result = await getTransferShortages({ organizationId, transferId });
      if (!result.success || !result.data)
        throw new Error(result.error?.userMessage || t("readError"));
      return result.data;
    },
  });
  const [review, setReview] = useState<Review | null>(null);
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [needsPassword, setNeedsPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const attempt = useRef<{ signature: string; id: string } | null>(null);
  const data = query.data;
  if (query.isError)
    return (
      <div role="alert">
        <p>{query.error.message}</p>
        <Button variant="outline" onClick={() => query.refetch()}>
          {t("reload")}
        </Button>
      </div>
    );
  if (!data || (!data.enabled && !data.cases.length)) return null;
  const byId = new Map(rows.map((row) => [row.allocationId, row]));
  const reviewedRow = review && byId.get(review.allocationId);
  const reviewedCase =
    review && data.cases.find((entry) => entry.id === review.caseId);
  const openAllocations = new Set(
    data.cases
      .filter(
        (entry) => entry.status === "REPORTED" || entry.status === "CONFIRMED",
      )
      .map((entry) => entry.allocationId),
  );
  const reportable = rows.filter(
    (row) =>
      row.inTransitQuantity > 0 && !openAllocations.has(row.allocationId),
  );
  const showReport = data.enabled && data.canReport;
  const stale = !!review && data.updatedAt !== review.revision;
  const invalidQty =
    review?.operation === "REPORT" &&
    (!reviewedRow ||
      !/^\d{1,9}([.,]\d{1,3})?$/.test(quantity) ||
      Number(quantity.replace(",", ".")) <= 0 ||
      Number(quantity.replace(",", ".")) > reviewedRow.inTransitQuantity);
  function identify(row: TransferTrackingRow) {
    return [row.serialNumber, row.batchNumber, row.expiryDate]
      .filter(Boolean)
      .join(" · ");
  }
  function choose(
    operation: Operation,
    allocationId: string,
    revision: string,
    caseId?: string,
  ) {
    setReview({ operation, allocationId, revision, caseId });
    setPassword("");
    setNeedsPassword(false);
    setReason("");
    setQuantity(byId.get(allocationId)?.serialNumber ? "1" : "");
    setError("");
    setSaved(false);
    attempt.current = null;
  }
  function reload() {
    setReview(null);
    setError("");
    setSaved(false);
    setPassword("");
    setNeedsPassword(false);
    void query.refetch();
    refreshTransfer();
  }
  async function verify() {
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      const result = await stepUpWithPasswordAction({ password });
      if (result.success) setNeedsPassword(false);
      else setError(result.error || t("verifyFailed"));
    } catch {
      setError(t("verifyFailed"));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (
      !review ||
      stale ||
      invalidQty ||
      busy ||
      needsPassword ||
      !reason.trim()
    )
      return;
    const payload = {
      organizationId,
      transferId,
      allocationId: review.allocationId,
      operation: review.operation,
      expectedUpdatedAt: review.revision,
      reason: reason.trim(),
      ...(review.caseId ? { caseId: review.caseId } : {}),
      ...(review.operation === "REPORT"
        ? { quantity: quantity.replace(",", ".") }
        : {}),
    };
    const signature = JSON.stringify(payload);
    if (attempt.current?.signature !== signature)
      attempt.current = { signature, id: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const result = await executeTransferShortage({
        ...payload,
        requestId: attempt.current.id,
      });
      if (!result.success) {
        if (result.error?.code === "FRESH_AUTH_REQUIRED")
          setNeedsPassword(true);
        else setError(result.error?.userMessage || t("writeError"));
        return;
      }
      if (!result.data?.updatedAt) throw new Error("Missing committed transfer revision");
      await Promise.all([refreshTransfer(result.data.updatedAt), query.refetch()]);
      setReview(null);
      setSaved(true);
    } catch {
      setError(t("responseLost"));
    } finally {
      setBusy(false);
    }
  }
  if (
    !review &&
    !saved &&
    !data.cases.length &&
    !(showReport && reportable.length)
  )
    return null;
  return (
    <section
      aria-label={t("title")}
      className="space-y-4 rounded-lg border border-[var(--dash-border-subtle)] p-4"
    >
      <h2 className="font-semibold">{t("title")}</h2>
      {saved && <p role="status">{t("saved")}</p>}
      {showReport &&
        reportable.map((row) => (
          <div
            key={row.allocationId}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <p>
              {identify(row)} ·{" "}
              {t("outstanding", { quantity: row.inTransitQuantity })}
            </p>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => choose("REPORT", row.allocationId, data.updatedAt)}
            >
              {t("action.REPORT")}
            </Button>
          </div>
        ))}
      {data.cases.map((entry) => {
        const row = byId.get(entry.allocationId);
        return (
          <article
            key={entry.id}
            className="space-y-2 border-l-2 border-[var(--dash-border-subtle)] pl-3"
          >
            <h3 className="font-medium">
              {row ? identify(row) : entry.allocationId}
            </h3>
            <p>
              {t("status." + entry.status)} ·{" "}
              {t("quantity", { quantity: entry.quantity })}
            </p>
            {entry.value != null && (
              <p>
                {t("value", { value: entry.value, currency: entry.currency })}
              </p>
            )}
            {entry.adjustmentId && (
              <p className="break-all">
                {t("adjustment")} · {entry.adjustmentId}
              </p>
            )}
            {entry.periodId && (
              <p className="break-all">
                {t("period")} · {entry.periodId}
              </p>
            )}
            {entry.journalEntryId && (
              <p className="break-all">
                {t("journal")} · {entry.journalEntryId}
              </p>
            )}
            <ul className="space-y-1 text-sm">
              {entry.events.map((event, i) => (
                <li key={i}>
                  <span>
                    {t("event." + event.operation, {
                      actor: event.actorName || event.actorId,
                    })}
                  </span>{" "}
                  ·{" "}
                  <time dateTime={event.occurredAt}>
                    {format.dateTime(new Date(event.occurredAt), {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </time>
                  <p>{event.reason}</p>
                  {event.reviewedQuantity != null && <span>{t("quantity", { quantity: event.reviewedQuantity })}</span>}
                  {event.carryingValue != null && <span> · {t("value", { value: event.carryingValue, currency: entry.currency })}</span>}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              {entry.allowedOperations.map((operation) => (
                <Button
                  key={operation}
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    choose(
                      operation,
                      entry.allocationId,
                      data.updatedAt,
                      entry.id,
                    )
                  }
                >
                  {t("action." + operation)}
                </Button>
              ))}
            </div>
          </article>
        );
      })}
      {review && (
        <form
          onSubmit={submit}
          aria-label={t("action." + review.operation)}
          className="space-y-3 rounded-lg border border-[var(--dash-border-subtle)] p-4"
        >
          <h3 className="font-medium">{t("action." + review.operation)}</h3>
          {reviewedRow && <p>{identify(reviewedRow)}</p>}
          <p className="text-sm">{t("guidance." + review.operation)}</p>
          {reviewedCase && (
            <p>
              {t("quantity", { quantity: reviewedCase.quantity })}
              {reviewedCase.value != null &&
                " · " + reviewedCase.value + " " + reviewedCase.currency}
            </p>
          )}
          {review.operation === "REPORT" && (
            <div>
              <Label htmlFor="shortage-quantity">{t("missingQuantity")}</Label>
              <Input
                id="shortage-quantity"
                inputMode="decimal"
                value={quantity}
                readOnly={!!reviewedRow?.serialNumber}
                disabled={busy}
                aria-invalid={!!quantity && invalidQty}
                aria-describedby={
                  quantity && invalidQty ? "shortage-invalid-qty" : undefined
                }
                onChange={(e) => setQuantity(e.target.value)}
              />
              {quantity && invalidQty && (
                <p id="shortage-invalid-qty" className="text-sm">
                  {t("invalidQuantity")}
                </p>
              )}
            </div>
          )}
          <div>
            <Label htmlFor="shortage-reason">{t("reason")}</Label>
            <Textarea
              id="shortage-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={busy}
              maxLength={2000}
            />
          </div>
          {needsPassword && (
            <div className="space-y-2">
              <Label htmlFor="shortage-password">{t("password")}</Label>
              <Input
                id="shortage-password"
                type="password"
                autoComplete="current-password"
                disabled={busy}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void verify();
                  }
                }}
              />
              <Button
                variant="outline"
                type="button"
                disabled={busy || !password}
                onClick={verify}
              >
                {t("verify")}
              </Button>
            </div>
          )}
          {(stale || error) && (
            <div role="alert" className="space-y-2">
              <p>{stale ? t("stale") : error}</p>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={reload}
              >
                {t("reload")}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              disabled={
                busy || stale || invalidQty || needsPassword || !reason.trim()
              }
            >
              {t("action." + review.operation)}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setReview(null);
                setPassword("");
                setNeedsPassword(false);
              }}
            >
              {t("cancel")}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
