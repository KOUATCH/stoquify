"use client";

import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import {
  AlertTriangle,
  BadgeCheck,
  Banknote,
  CalendarCheck2,
  ClipboardCheck,
  FileLock2,
  Fingerprint,
  ShieldCheck,
} from "lucide-react";

import type { PaymentEvidenceReadinessResult } from "@/actions/payroll/payroll-payment-evidence.actions";
import { localizePath } from "@/i18n/routing";
import type { Locale } from "@/types/bilingual";
import {
  HrPayrollTableControls,
  HrPayrollTablePagination,
  useHrPayrollTable,
} from "@/components/hr-payroll/HrPayrollTableControls";
import PayrollProofDrawerButton, {
  type PayrollProofDrawerSubject,
} from "./PayrollProofDrawerButton";
import { payrollStatusText, payrollUiText } from "./payroll-ui-copy";

type Props = {
  data: PaymentEvidenceReadinessResult | null;
  error?: string | null;
  locale: Locale;
};

function statusTone(value: string | null | undefined) {
  const normalized = (value ?? "").toUpperCase();
  if (
    ["ACTIVE", "APPROVED", "APPLIED", "READY", "FROZEN"].includes(normalized)
  ) {
    return "border-emerald-400/30 bg-emerald-400/10 text-emerald-100";
  }
  if (
    [
      "REJECTED",
      "DRIFT_DETECTED",
      "MISSING_EVIDENCE",
      "MISSING_SNAPSHOT",
      "SOURCE_HASH_MISSING",
    ].includes(normalized)
  ) {
    return "border-rose-400/30 bg-rose-400/10 text-rose-100";
  }
  return "border-amber-400/30 bg-amber-400/10 text-amber-100";
}

type ReadinessEmployee = PaymentEvidenceReadinessResult["employees"][number];

function joinValues(values: string[], locale: Locale) {
  return values.length ? values.join(", ") : payrollUiText("Pending", locale);
}

function blockerDetail(code: string) {
  if (code === "EMPLOYEE_NOT_ACTIVE")
    return "Employee is not active for payroll processing.";
  if (code === "APPROVED_PAYMENT_DESTINATION_EVIDENCE_MISSING")
    return "No applied maker-checker payment destination evidence is available.";
  if (code === "ATTENDANCE_FREEZE_MISSING")
    return "No attendance snapshot exists for the selected payroll period.";
  if (code === "ATTENDANCE_NOT_FROZEN")
    return "Attendance exists but is not frozen for payroll use.";
  if (code === "ATTENDANCE_SOURCE_HASH_MISSING")
    return "The frozen attendance snapshot is missing source hash proof.";
  if (code === "ATTENDANCE_SOURCE_DRIFT_DETECTED")
    return "The frozen attendance source hash no longer matches the expected source hash.";
  if (code === "ATTENDANCE_CERTIFICATION_INVALID")
    return "The attendance certification could not be verified.";
  return "Review this readiness blocker before payroll payment release.";
}

function blockerSeverity(code: string) {
  return code.includes("ATTENDANCE") || code.includes("PAYMENT")
    ? "high"
    : "medium";
}

function readinessProofSubject(
  employee: ReadinessEmployee,
  locale: Locale,
): PayrollProofDrawerSubject {
  const latestChange = employee.paymentDestination.latestChange;
  const attendance = employee.attendanceReadiness;
  const status = (value: string | null | undefined) =>
    value == null ? value : payrollStatusText(value, locale);
  const t = (value: string) => payrollUiText(value, locale);

  return {
    id: `payroll-payment-attendance:${employee.id}`,
    label: `${employee.employeeNumber} / ${employee.displayName}`,
    status: employee.blockers.length ? "ACTION_REQUIRED" : "READY",
    stateDescription: t("Sensitive payroll proof is limited to service-redacted hashes, statuses, and aggregates."),
    source: "services/payroll/payment-evidence.service.ts",
    href: localizePath("/dashboard/payroll/attendance", locale),
    rows: [
      { label: "Employee", value: employee.employeeNumber },
      { label: "Employee status", value: status(employee.status) },
      {
        label: "Payment destination state",
        value: status(employee.paymentDestination.state),
      },
      { label: "Payment method", value: status(employee.paymentDestination.method) },
      {
        label: "Masked destination",
        value: employee.paymentDestination.maskedDestination,
      },
      {
        label: "Approved evidence hash present",
        value: employee.paymentDestination.approvedEvidenceHashPresent,
      },
      {
        label: "Destination hash recorded",
        value: employee.paymentDestination.paymentDestinationHashPresent,
      },
      { label: "Latest change", value: latestChange?.id },
      { label: "Latest change status", value: status(latestChange?.status) },
      { label: "Latest change method", value: status(latestChange?.paymentMethod) },
      {
        label: "Latest change masked destination",
        value: latestChange?.maskedDestination,
      },
      { label: "Requested at", value: dateLabel(latestChange?.requestedAt, locale) },
      { label: "Requested by", value: latestChange?.requestedById },
      { label: "Approved by", value: latestChange?.approvedById },
      { label: "Applied by", value: latestChange?.appliedById },
      {
        label: "Request evidence hash",
        value: latestChange?.evidenceDocumentHash,
      },
      {
        label: "Approval evidence hash present",
        value: latestChange?.approvalEvidenceHashPresent,
      },
      {
        label: "Change destination hash present",
        value: latestChange?.paymentDestinationHashPresent,
      },
      {
        label: "Change redactions",
        value: joinValues(latestChange?.redactions.map((value) => payrollStatusText(value, locale)) ?? [], locale),
      },
      { label: "Attendance status", value: status(attendance.status) },
      { label: "Attendance snapshot", value: attendance.snapshotId },
      { label: "Snapshot status", value: status(attendance.snapshotStatus) },
      { label: "Period start", value: dateLabel(attendance.periodStart, locale) },
      { label: "Period end", value: dateLabel(attendance.periodEnd, locale) },
      { label: "Frozen at", value: dateLabel(attendance.frozenAt, locale) },
      { label: "Source hash present", value: attendance.sourceHashPresent },
      {
        label: "Expected source hash present",
        value: attendance.expectedSourceHashPresent,
      },
      { label: "Drift detected", value: attendance.driftDetected },
      {
        label: "Contract evidence",
        value: joinValues(employee.evidence.contractEvidenceHashes, locale),
      },
      {
        label: "Salary evidence",
        value: joinValues(employee.evidence.salaryChangeEvidenceHashes, locale),
      },
      {
        label: "Identifier hash types",
        value: joinValues(employee.evidence.identifierHashTypes.map((value) => payrollStatusText(value, locale)), locale),
      },
      {
        label: "Payment evidence",
        value: joinValues(employee.evidence.paymentEvidenceHashes, locale),
      },
      {
        label: "Total proof references",
        value: employee.evidence.totalReferenceCount,
      },
      { label: "Readiness blockers", value: joinValues(employee.blockers.map((value) => payrollStatusText(value, locale)), locale) },
    ],
    blockers: employee.blockers.map((code) => ({
      id: code,
      severity: blockerSeverity(code),
      title: payrollStatusText(code, locale),
      detail: t(blockerDetail(code)),
      nextAction: t("Resolve the readiness blocker before payroll payment release or close certification."),
    })),
    redactions: [
      {
        field: "payroll.paymentDestination.rawDetails",
        reason: t("Raw bank and mobile-money destination details stay outside the readiness drawer; only masked values and hash-presence proof are shown."),
        policy: "kontava-payment-destination-redaction-policy",
      },
      {
        field: "payroll.employeeIdentifiers.rawValues",
        reason: t("Tax and social identifiers are represented by identifier hash types only."),
        policy: "kontava-payroll-person-redaction-policy",
      },
    ],
  };
}

function Badge({ value, locale }: { value: string | null | undefined; locale: Locale }) {
  return (
    <span
      className={`inline-flex min-h-7 max-w-full items-center rounded-md border px-2.5 py-1 text-xs font-semibold ${statusTone(value)}`}
    >
      <span className="break-words">{payrollStatusText(value, locale)}</span>
    </span>
  );
}

function dateLabel(value: string | null | undefined, locale: Locale) {
  if (!value) return payrollUiText("Unavailable", locale);
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
    new Date(value),
  );
}

function boolLabel(value: boolean, locale: Locale) {
  if (locale === "fr") return value ? "oui" : "non";
  return value ? "yes" : "no";
}

function countLabel(count: number, locale: Locale, proof = false) {
  const value = new Intl.NumberFormat(locale).format(count);
  if (locale === "fr") {
    const noun = count === 1 ? "référence" : "références";
    return `${value} ${noun}${proof ? " de justificatifs" : ""}`;
  }
  return `${value} ${proof ? "proof " : ""}reference${count === 1 ? "" : "s"}`;
}

function Metric({
  label,
  value,
  icon: Icon,
  tone,
}: {
  label: string;
  value: string | number;
  icon: LucideIcon;
  tone: string;
}) {
  return (
    <div className="min-h-[104px] rounded-lg border border-white/10 bg-white/[0.05] p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-normal text-slate-400">
            {label}
          </p>
          <p className="mt-2 break-words text-2xl font-bold text-white">
            {value}
          </p>
        </div>
        <span
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${tone}`}
        >
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
      </div>
    </div>
  );
}

function ErrorPanel({ message, locale }: { message: string; locale: Locale }) {
  return (
    <section className="rounded-lg border border-rose-400/30 bg-rose-950/30 p-5 text-rose-50">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
        <div className="min-w-0">
          <h1 className="text-base font-semibold">
            {payrollUiText("Payroll payment and attendance readiness unavailable", locale)}
          </h1>
          <p className="mt-1 break-words text-sm text-rose-100">{message}</p>
        </div>
      </div>
    </section>
  );
}

function EmptyState({ locale }: { locale: Locale }) {
  return (
    <section className="rounded-lg border border-white/10 bg-white/[0.05] p-5 text-slate-200">
      <h1 className="text-base font-semibold text-white">
        {payrollUiText("Payroll payment and attendance readiness", locale)}
      </h1>
      <p className="mt-1 text-sm text-slate-400">
        {payrollUiText("No payment destination or attendance readiness records are available.", locale)}
      </p>
    </section>
  );
}

export default function PayrollPaymentAttendanceReadinessWorkbench({
  data,
  error,
  locale,
}: Props) {
  const t = (value: string) => payrollUiText(value, locale);
  const readinessTable = useHrPayrollTable({
    rows: data?.employees ?? [],
    searchText: (employee) => [
      JSON.stringify(employee),
      ...[
        employee.status,
        employee.paymentDestination.state,
        employee.paymentDestination.method,
        employee.attendanceReadiness.status,
        ...employee.blockers,
      ].map((value) => payrollStatusText(value, locale)),
    ].join(" "),
    dateValue: (employee) => {
      const value = employee.paymentDestination.latestChange?.requestedAt ??
        employee.attendanceReadiness.periodEnd ??
        data?.asOf;
      // Filter by the displayed UTC day using the shared picker's local calendar.
      return value ? `${value.slice(0, 10)}T12:00:00` : undefined;
    },
    sortOptions: [
      { key: "employee", label: t("Employee"), value: (employee) => employee.displayName },
      { key: "destination", label: t("Payment destination"), value: (employee) => employee.paymentDestination.state },
      { key: "attendance", label: t("Attendance period"), value: (employee) => employee.attendanceReadiness.periodEnd },
      { key: "blockers", label: t("Blockers"), value: (employee) => employee.blockers.length },
    ],
  });

  if (error) return <ErrorPanel message={error} locale={locale} />;
  if (!data) return <EmptyState locale={locale} />;

  return (
    <main className="flex min-w-0 flex-col gap-4 text-slate-100">
      <section className="flex flex-col gap-3 border-b border-white/10 pb-4 xl:flex-row xl:items-end xl:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-normal text-cyan-200">
            {t("Payroll evidence readiness")}
          </p>
          <h1 className="mt-1 text-2xl font-bold text-white sm:text-3xl">
            {t("Payment and attendance readiness")}
          </h1>
          <p className="mt-2 max-w-4xl text-sm text-slate-300">
            {locale === "fr"
              ? `Justificatifs des coordonnées de paiement approuvées, références RH et état des présences figées au ${dateLabel(data.asOf, locale)}.`
              : `Approved payment destination evidence, HR proof references, and frozen attendance status as of ${dateLabel(data.asOf, locale)}.`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {data.summary.employeeCount > 0 && (
            <Badge locale={locale} value={data.summary.blockerCount > 0 ? "BLOCKERS PRESENT" : "READY REVIEW"} />
          )}
          <Link
            href={localizePath("/dashboard/payroll/compensation", locale)}
            className="inline-flex min-h-9 items-center justify-center rounded-lg border border-white/12 bg-white/10 px-3 text-sm font-semibold text-white transition hover:bg-white/15"
          >
            {t("Compensation")}
          </Link>
          <Link
            href={localizePath("/dashboard/payroll/setup", locale)}
            className="inline-flex min-h-9 items-center justify-center rounded-lg border border-white/12 bg-white/10 px-3 text-sm font-semibold text-white transition hover:bg-white/15"
          >
            {t("Setup")}
          </Link>
        </div>
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
        <Metric
          label={t("Employees")}
          value={data.summary.employeeCount}
          icon={ClipboardCheck}
          tone="bg-sky-400/12 text-sky-200"
        />
        <Metric
          label={t("Approved destinations")}
          value={data.summary.approvedPaymentDestinationCount}
          icon={BadgeCheck}
          tone="bg-emerald-400/12 text-emerald-200"
        />
        <Metric
          label={t("Pending destinations")}
          value={data.summary.pendingPaymentDestinationCount}
          icon={Banknote}
          tone="bg-amber-400/12 text-amber-200"
        />
        <Metric
          label={t("Missing destinations")}
          value={data.summary.missingPaymentDestinationCount}
          icon={FileLock2}
          tone="bg-rose-400/12 text-rose-200"
        />
        <Metric
          label={t("Attendance ready")}
          value={data.summary.attendanceReadyCount}
          icon={CalendarCheck2}
          tone="bg-teal-400/12 text-teal-200"
        />
        <Metric
          label={t("Blockers")}
          value={data.summary.blockerCount}
          icon={AlertTriangle}
          tone="bg-violet-400/12 text-violet-200"
        />
      </section>

      <section className="rounded-lg border border-white/10 bg-white/[0.05]">
        <div className="flex items-center gap-2 border-b border-white/10 px-4 py-3">
          <ShieldCheck className="h-4 w-4 text-cyan-200" aria-hidden="true" />
          <h2 id="employee-payroll-readiness" className="text-sm font-semibold text-white">
            {t("Employee readiness queue")}
          </h2>
        </div>
        <HrPayrollTableControls
          table={readinessTable}
          locale={locale}
          tableLabel={t("payment and attendance readiness")}
          searchPlaceholder={locale === "fr" ? "Rechercher par salarié, statut ou blocage" : undefined}
        />
        <div role="region" aria-labelledby="employee-payroll-readiness" tabIndex={0} className="dashboard-data-table dashboard-table-shell overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--dash-brand)]">
          <table className="min-w-[1320px] w-full table-fixed border-collapse text-left text-sm">
            <thead className="border-b border-white/10 text-xs uppercase tracking-normal text-slate-400">
              <tr>
                <th scope="col" className="w-[180px] px-4 py-3 font-semibold">{t("Employee")}</th>
                <th scope="col" className="w-[220px] px-4 py-3 font-semibold">
                  {t("Payment destination")}
                </th>
                <th scope="col" className="w-[240px] px-4 py-3 font-semibold">
                  {t("Latest approval change")}
                </th>
                <th scope="col" className="w-[240px] px-4 py-3 font-semibold">
                  {t("HR evidence")}
                </th>
                <th scope="col" className="w-[260px] px-4 py-3 font-semibold">
                  {t("Attendance freeze")}
                </th>
                <th scope="col" className="w-[180px] px-4 py-3 font-semibold">{t("Blockers")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {readinessTable.rows.length ? (
                readinessTable.rows.map((employee) => {
                  const latestChange = employee.paymentDestination.latestChange;
                  const attendance = employee.attendanceReadiness;

                  return (
                    <tr key={employee.id} className="align-top">
                      <td className="px-4 py-3">
                        <p className="break-words font-semibold text-white">
                          {employee.employeeNumber}
                        </p>
                        <p className="mt-1 break-words text-xs text-slate-400">
                          {employee.displayName}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <Badge locale={locale} value={employee.status} />
                          <PayrollProofDrawerButton
                            locale={locale}
                            subject={readinessProofSubject(employee, locale)}
                          />
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-2">
                          <Badge locale={locale} value={employee.paymentDestination.state} />
                          <p className="break-words text-xs text-slate-300">
                            {employee.paymentDestination.method
                              ? payrollStatusText(employee.paymentDestination.method, locale)
                              : t("No method")}{" "}
                            /{" "}
                            {employee.paymentDestination.maskedDestination ??
                              t("No approved destination")}
                          </p>
                          <p className="text-xs text-slate-500">
                            {t("Approval evidence")}:{" "}
                            {boolLabel(
                              employee.paymentDestination
                                .approvedEvidenceHashPresent,
                              locale,
                            )}
                          </p>
                          <p className="text-xs text-slate-500">
                            {t("Destination hash recorded")}:{" "}
                            {boolLabel(
                              employee.paymentDestination
                                .paymentDestinationHashPresent,
                              locale,
                            )}
                          </p>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {latestChange ? (
                          <div className="flex flex-col gap-2">
                            <Badge locale={locale} value={latestChange.status} />
                            <p className="break-words text-xs text-slate-300">
                              {payrollStatusText(latestChange.paymentMethod, locale)} /{" "}
                              {latestChange.maskedDestination ?? t("Masked")}
                            </p>
                            <p className="break-words text-xs text-slate-500">
                              {locale === "fr"
                                ? `Demandé le ${dateLabel(latestChange.requestedAt, locale)} par ${latestChange.requestedById}`
                                : `Requested ${dateLabel(latestChange.requestedAt, locale)} by ${latestChange.requestedById}`}
                            </p>
                            <p className="break-words text-xs text-slate-500">
                              {t("Approved by")} {latestChange.approvedById ?? t("Pending")} /{" "}
                              {t("Applied by")} {latestChange.appliedById ?? t("Pending")}
                            </p>
                            <p className="text-xs text-slate-500">
                              {t("Approval evidence")}:{" "}
                              {boolLabel(
                                latestChange.approvalEvidenceHashPresent,
                                locale,
                              )}
                            </p>
                          </div>
                        ) : (
                          <p className="text-xs text-slate-500">
                            {t("No destination change request.")}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-2">
                          <p className="text-xs text-slate-300">
                            {t("Contracts")}:{" "}
                            {countLabel(
                              employee.evidence.contractEvidenceHashes.length,
                              locale,
                            )}
                          </p>
                          <p className="text-xs text-slate-300">
                            {t("Salary changes")}:{" "}
                            {countLabel(
                              employee.evidence.salaryChangeEvidenceHashes
                                .length,
                              locale,
                            )}
                          </p>
                          <p className="break-words text-xs text-slate-300">
                            {t("Identifiers")}:{" "}
                            {employee.evidence.identifierHashTypes.length
                              ? employee.evidence.identifierHashTypes.map((value) => payrollStatusText(value, locale)).join(", ")
                              : t("None")}
                          </p>
                          <p className="text-xs text-slate-300">
                            {t("Payment evidence")}:{" "}
                            {countLabel(
                              employee.evidence.paymentEvidenceHashes.length,
                              locale,
                            )}
                          </p>
                          <div className="flex items-center gap-2 text-xs text-slate-500">
                            <Fingerprint
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {countLabel(
                                employee.evidence.totalReferenceCount,
                                locale,
                                true,
                              )}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-2">
                          <Badge locale={locale} value={attendance.status} />
                          <p className="break-words text-xs text-slate-300">
                            {dateLabel(attendance.periodStart, locale)} –{" "}
                            {dateLabel(attendance.periodEnd, locale)}
                          </p>
                          <p className="text-xs text-slate-500">
                            {t("Snapshot")}: {payrollStatusText(attendance.snapshotStatus ?? "MISSING", locale)}
                          </p>
                          <p className="text-xs text-slate-500">
                            {t("Frozen at")}: {dateLabel(attendance.frozenAt, locale)}
                          </p>
                          <p className="text-xs text-slate-500">
                            {t("Source hash present")}:{" "}
                            {boolLabel(attendance.sourceHashPresent, locale)}
                          </p>
                          <p className="text-xs text-slate-500">
                            {t("Drift detected")}:{" "}
                            {boolLabel(attendance.driftDetected, locale)}
                          </p>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {employee.blockers.length ? (
                          <div className="flex flex-col gap-2">
                            {employee.blockers.map((blocker) => (
                              <Badge key={blocker} locale={locale} value={blocker} />
                            ))}
                          </div>
                        ) : (
                          <Badge locale={locale} value="READY" />
                        )}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td className="px-4 py-6 text-sm text-slate-400" colSpan={6}>
                    {readinessTable.totalCount > 0
                      ? t("No readiness records match these filters.")
                      : t("No employee payment and attendance readiness records are available.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <HrPayrollTablePagination table={readinessTable} locale={locale} />
      </section>
    </main>
  );
}
