import Link from "next/link";
import {
  Banknote,
  CalendarDays,
  FileCheck2,
  FileText,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react";

import { localizePath } from "@/i18n/routing";
import type { Locale } from "@/types/bilingual";
import type { PayrollPayslipSelfServiceReadModel } from "@/actions/payroll/payroll-payslip-self-service.actions";
import PayrollProofDrawerButton, {
  type PayrollProofDrawerSubject,
} from "./PayrollProofDrawerButton";
import { payrollStatusText, payrollUiText } from "./payroll-ui-copy";

type Props = {
  data: PayrollPayslipSelfServiceReadModel | null;
  error?: string | null;
  locale: Locale;
  canViewPayrollOverview?: boolean;
};

function dateLabel(value: string | null | undefined, locale: Locale) {
  if (!value) return payrollUiText("Pending", locale);
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
    new Date(value),
  );
}

function money(amount: string, currency: string) {
  return amount.includes("[REDACTED") ? amount : `${amount} ${currency}`;
}

function statusTone(value: string) {
  const normalized = value.toUpperCase();
  if (
    ["EMITTED", "READY", "SETTLED_OR_RELEASED", "POSTED", "SUPPORTED"].includes(
      normalized,
    )
  ) {
    return "border-emerald-400/30 bg-emerald-400/10 text-emerald-100";
  }
  if (
    [
      "UNPAID",
      "IN_PROGRESS",
      "PARTIALLY_SUPPORTED",
      "NOT_SUPPORTED",
      "NOT_YET_SUPPORTED",
    ].includes(normalized)
  ) {
    return "border-amber-400/30 bg-amber-400/10 text-amber-100";
  }
  return "border-white/12 bg-white/8 text-slate-200";
}

type PayslipRecord = PayrollPayslipSelfServiceReadModel["payslips"][number];
const payslipScopeLabels = new Set([
  "Cameroon CNPS parameters with EXPERT_REVIEWED or REGULATOR_CONFIRMED provenance",
  "IRPP automation is not claimed by this payslip surface.",
  "Authority declaration submission adapters are not claimed by this payslip surface.",
]);

function scopeLabel(value: string, locale: Locale) {
  return payslipScopeLabels.has(value) ? payrollUiText(value, locale) : value;
}

function joinValues(values: string[], locale: Locale) {
  return values.length ? values.join(", ") : payrollUiText("Pending", locale);
}

function sourceLinkLabel(link: PayslipRecord["proof"]["sourceLinks"][number]) {
  const hash = link.documentHash ?? link.evidenceHash;
  return hash ? `${link.type}:${link.id} / ${hash}` : `${link.type}:${link.id}`;
}

function payslipProofSubject(
  payslip: PayslipRecord,
  redactionPolicy: string,
  locale: Locale,
): PayrollProofDrawerSubject {
  const blockers: PayrollProofDrawerSubject["blockers"] = [];
  const t = (value: string) => payrollUiText(value, locale);

  if (payslip.tieOut.paymentStatus !== "SETTLED_OR_RELEASED") {
    blockers.push({
      id: "PAYSLIP_PAYMENT_EVIDENCE_PENDING",
      severity: "medium",
      title: t("Payment evidence is not fully settled"),
      detail: locale === "fr"
        ? `Statut actuel du paiement : ${payrollStatusText(payslip.tieOut.paymentStatus, locale)}.`
        : `Current payment status is ${payslip.tieOut.paymentStatus}.`,
      nextAction: t("Payroll/payment operators must complete settlement proof; employee self-service remains read-only."),
    });
  }

  if (
    !payslip.tieOut.ledgerPostingBatchId ||
    !payslip.tieOut.postedBusinessEventId
  ) {
    blockers.push({
      id: "PAYSLIP_LEDGER_TIE_OUT_PENDING",
      severity: "high",
      title: t("Ledger tie-out is incomplete"),
      detail: t("This payslip is missing a posted ledger batch or posted business event reference."),
      nextAction: t("Payroll/accounting operators must complete posting proof before close certification."),
    });
  }

  return {
    id: `payroll-payslip:${payslip.id}`,
    label: payslip.payslipNumber,
    status: payslip.status,
    stateDescription: t("Sensitive payroll proof is limited to service-redacted hashes, statuses, and aggregates."),
    source: "services/payroll/payslip-self-service.service.ts",
    rows: [
      { label: "Period", value: payslip.period.name },
      { label: "Period start", value: dateLabel(payslip.period.periodStart, locale) },
      { label: "Period end", value: dateLabel(payslip.period.periodEnd, locale) },
      { label: "Pay date", value: dateLabel(payslip.period.payDate, locale) },
      { label: "Issued at", value: dateLabel(payslip.issuedAt, locale) },
      {
        label: "Gross",
        value: money(payslip.amounts.grossAmount, payslip.amounts.currency),
      },
      {
        label: "Employee deductions",
        value: money(
          payslip.amounts.employeeDeductionAmount,
          payslip.amounts.currency,
        ),
      },
      {
        label: "Employer charges",
        value: money(
          payslip.amounts.employerChargeAmount,
          payslip.amounts.currency,
        ),
      },
      {
        label: "Net payable",
        value: money(
          payslip.amounts.netPayableAmount,
          payslip.amounts.currency,
        ),
      },
      { label: "Currency", value: payslip.amounts.currency },
      { label: "Immutable status", value: payrollStatusText(payslip.proof.immutableStatus, locale) },
      { label: "Document hash", value: payslip.proof.documentHash },
      { label: "Archive URI", value: payslip.proof.archiveUri },
      { label: "Archive manifest", value: payslip.proof.archiveManifestHash },
      { label: "Country", value: payslip.countryPack.countryCode },
      { label: "Country pack version", value: payslip.countryPack.version },
      {
        label: "Country pack schema",
        value: payslip.countryPack.schemaVersion,
      },
      {
        label: "Country pack resolution",
        value: payslip.countryPack.resolutionHash,
      },
      {
        label: "Country capability",
        value: payrollStatusText(payslip.countryPack.capabilityStatus, locale),
      },
      {
        label: "Unsupported claims",
        value: joinValues(payslip.countryPack.unsupportedClaims.map((claim) => scopeLabel(claim, locale)), locale),
      },
      {
        label: "Payroll run",
        value: `${payslip.tieOut.runNumber} / ${payslip.tieOut.payrollRunId}`,
      },
      { label: "Run status", value: payrollStatusText(payslip.tieOut.runStatus, locale) },
      { label: "Run line", value: payslip.tieOut.runLineId },
      {
        label: "Run line document hash",
        value: payslip.tieOut.payrollRunLineDocumentHash,
      },
      { label: "Calculation hash", value: payslip.tieOut.calculationHash },
      { label: "Ledger batch", value: payslip.tieOut.ledgerPostingBatchId },
      {
        label: "Posted business event",
        value: payslip.tieOut.postedBusinessEventId,
      },
      { label: "Payment status", value: payrollStatusText(payslip.tieOut.paymentStatus, locale) },
      {
        label: "Payment evidence",
        value: joinValues(payslip.tieOut.paymentEvidenceHashes, locale),
      },
      {
        label: "Declaration evidence",
        value: joinValues(payslip.tieOut.declarationEvidenceHashes, locale),
      },
      { label: "Line count", value: payslip.lines.length },
      ...payslip.proof.sourceLinks.map((link, index) => ({
        label: `${t("Source link")} ${index + 1}`,
        value: sourceLinkLabel(link),
      })),
    ],
    blockers,
    redactions: [
      {
        field: "payroll.otherEmployeePayslips",
        reason: t("The drawer is scoped to the authenticated employee; other employee payslips are never loaded into this read model."),
        policy: redactionPolicy,
      },
      {
        field: "payroll.personLevelAmounts",
        reason: t("Payslip self-service exposes only service-scoped employee values and uses the payroll amount redaction policy when access is restricted."),
        policy: redactionPolicy,
      },
    ],
  };
}

function Badge({ value, locale }: { value: string; locale: Locale }) {
  return (
    <span
      className={`inline-flex min-h-7 max-w-full items-center rounded-md border px-2.5 py-1 text-xs font-semibold ${statusTone(value)}`}
    >
      <span className="break-words">{payrollStatusText(value, locale)}</span>
    </span>
  );
}

function Metric({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: string | number;
  icon: typeof FileText;
}) {
  return (
    <div className="min-h-[94px] rounded-lg border border-white/10 bg-white/[0.05] p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-normal text-slate-400">
            {label}
          </p>
          <p className="mt-2 break-words text-xl font-bold text-white">
            {value}
          </p>
        </div>
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-cyan-400/12 text-cyan-200">
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
      </div>
    </div>
  );
}

function EmptyState({ title, body, page = false }: { title: string; body: string; page?: boolean }) {
  const Heading = page ? "h1" : "h2";
  return (
    <section className="rounded-lg border border-white/10 bg-white/[0.05] p-5 text-slate-200">
      <Heading className="text-base font-semibold text-white">{title}</Heading>
      <p className="mt-1 text-sm text-slate-400">{body}</p>
    </section>
  );
}

export default function PayrollPayslipSelfService({
  data,
  error,
  locale,
  canViewPayrollOverview = false,
}: Props) {
  const t = (value: string) => payrollUiText(value, locale);
  if (error) {
    return (
      <section className="rounded-lg border border-rose-400/30 bg-rose-950/30 p-5 text-rose-50">
        <div className="flex items-start gap-3">
          <LockKeyhole className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <h1 className="text-base font-semibold">{t("Payslips unavailable")}</h1>
            <p className="mt-1 break-words text-sm text-rose-100">{error}</p>
          </div>
        </div>
      </section>
    );
  }

  if (!data) {
    return <EmptyState title={t("My payslips")} body={t("No payslip data is available.")} page />;
  }

  return (
    <main className="flex min-w-0 flex-col gap-4 text-slate-100">
      <section className="flex flex-col gap-3 border-b border-white/10 pb-4 xl:flex-row xl:items-end xl:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-normal text-cyan-200">
            {t("Employee self-service")}
          </p>
          <h1 className="mt-1 text-2xl font-bold text-white sm:text-3xl">
            {t("My payslips")}
          </h1>
          <p className="mt-2 max-w-4xl text-sm text-slate-300">
            {data.employee.displayName} / {data.employee.employeeNumber}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge value={data.redaction.payrollAmounts.mode} locale={locale} />
          {canViewPayrollOverview ? (
            <Link
              href={localizePath("/dashboard/payroll", locale)}
              className="inline-flex min-h-9 items-center justify-center rounded-lg border border-white/12 bg-white/10 px-3 text-sm font-semibold text-white transition hover:bg-white/15"
            >
              {t("Payroll overview")}
            </Link>
          ) : null}
        </div>
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric
          label={t("Payslips")}
          value={data.summary.payslipCount}
          icon={FileText}
        />
        <Metric
          label={t("Latest issue")}
          value={dateLabel(data.summary.latestIssuedAt, locale)}
          icon={CalendarDays}
        />
        <Metric
          label={t("Payment evidence")}
          value={
            payrollStatusText(data.employee.paymentDestinationApproved ? "Approved" : "Pending", locale)
          }
          icon={Banknote}
        />
        <Metric
          label={t("Proof state")}
          value={t(data.summary.emittedPayslipCount > 0 ? "Immutable" : "Unavailable")}
          icon={ShieldCheck}
        />
      </section>

      {data.payslips.length ? (
        <section className="flex flex-col gap-4">
          {data.payslips.map((payslip) => (
            <article
              key={payslip.id}
              className="rounded-lg border border-white/10 bg-white/[0.05]"
            >
              <div className="grid gap-3 border-b border-white/10 px-4 py-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
                <div className="min-w-0">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <h2 className="truncate text-base font-semibold text-white">
                      {payslip.payslipNumber}
                    </h2>
                    <Badge value={payslip.status} locale={locale} />
                    <Badge value={payslip.tieOut.paymentStatus} locale={locale} />
                  </div>
                  <p className="mt-1 break-words text-sm text-slate-400">
                    {payslip.period.name} / {dateLabel(payslip.period.payDate, locale)}
                  </p>
                </div>
                <div className="min-w-0 text-right">
                  <p className="text-xs font-semibold uppercase tracking-normal text-slate-400">
                    {t("Net payable")}
                  </p>
                  <p className="mt-1 break-words text-xl font-bold text-white">
                    {money(
                      payslip.amounts.netPayableAmount,
                      payslip.amounts.currency,
                    )}
                  </p>
                </div>
              </div>

              <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
                <div className="min-w-0 rounded-lg border border-white/10 bg-white/[0.04]">
                  <div className="border-b border-white/10 px-4 py-3">
                    <h3 className="text-sm font-semibold text-white">{t("Lines")}</h3>
                  </div>
                  <div className="divide-y divide-white/10">
                    {payslip.lines.map((line) => (
                      <div
                        key={line.id}
                        className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto]"
                      >
                        <div className="min-w-0">
                          <p className="break-words text-sm font-semibold text-white">
                            {line.label}
                          </p>
                          <p className="mt-1 truncate text-xs text-slate-500">
                            {line.code} / {payrollStatusText(line.category, locale)}
                          </p>
                        </div>
                        <p className="text-sm font-semibold text-slate-100">
                          {money(line.amount, line.currency)}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="min-w-0 rounded-lg border border-white/10 bg-white/[0.04]">
                  <div className="border-b border-white/10 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-white">
                        {t("Proof")}
                      </h3>
                      <PayrollProofDrawerButton
                        locale={locale}
                        subject={payslipProofSubject(
                          payslip,
                          data.redaction.payrollAmounts.policy,
                          locale,
                        )}
                      />
                    </div>
                  </div>
                  <dl className="divide-y divide-white/10">
                    <div className="grid gap-2 px-4 py-3 sm:grid-cols-[170px_minmax(0,1fr)]">
                      <dt className="text-xs font-semibold uppercase tracking-normal text-slate-400">
                        {t("Document hash")}
                      </dt>
                      <dd className="min-w-0 break-all text-sm text-slate-100">
                        {payslip.proof.documentHash}
                      </dd>
                    </div>
                    <div className="grid gap-2 px-4 py-3 sm:grid-cols-[170px_minmax(0,1fr)]">
                      <dt className="text-xs font-semibold uppercase tracking-normal text-slate-400">
                        {t("Archive hash")}
                      </dt>
                      <dd className="min-w-0 break-all text-sm text-slate-100">
                        {payslip.proof.archiveManifestHash}
                      </dd>
                    </div>
                    <div className="grid gap-2 px-4 py-3 sm:grid-cols-[170px_minmax(0,1fr)]">
                      <dt className="text-xs font-semibold uppercase tracking-normal text-slate-400">
                        {t("Ledger batch")}
                      </dt>
                      <dd className="min-w-0 break-all text-sm text-slate-100">
                        {payslip.tieOut.ledgerPostingBatchId ?? t("Pending")}
                      </dd>
                    </div>
                    <div className="grid gap-2 px-4 py-3 sm:grid-cols-[170px_minmax(0,1fr)]">
                      <dt className="text-xs font-semibold uppercase tracking-normal text-slate-400">
                        {t("Country scope")}
                      </dt>
                      <dd className="min-w-0 text-sm text-slate-100">
                        <div className="flex flex-wrap gap-2">
                          <Badge value={payslip.countryPack.countryCode} locale={locale} />
                          <Badge value={payslip.countryPack.capabilityStatus} locale={locale} />
                        </div>
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>

              <div className="border-t border-white/10 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <FileCheck2
                    className="h-4 w-4 text-cyan-200"
                    aria-hidden="true"
                  />
                  {payslip.countryPack.supportedScope.map((item) => (
                    <span key={item} className="max-w-full break-words">
                      {scopeLabel(item, locale)}
                    </span>
                  ))}
                </div>
              </div>
            </article>
          ))}
        </section>
      ) : (
        <EmptyState
          title={t("Payslips")}
          body={t("No emitted payslips were found for this employee profile.")}
        />
      )}
    </main>
  );
}
