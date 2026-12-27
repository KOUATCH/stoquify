"use client"

import { useLocale, useTranslations } from "next-intl"
import { type CSSProperties, type ReactNode, useMemo, useRef, useState } from "react"
import type { LucideIcon } from "lucide-react"
import {
  AlertTriangle,
  BadgeCheck,
  CalendarClock,
  CheckCircle2,
  Database,
  FileCheck2,
  FileText,
  Filter,
  Globe2,
  LockKeyhole,
  RefreshCw,
  Search,
  ServerCog,
  ShieldAlert,
  ShieldCheck,
  TimerReset,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { useNotifications } from "@/components/notifications/NotificationProvider"
import { usePermissions } from "@/hooks/usePermissions"
import { cn } from "@/lib/utils"
import {
  useComplianceCenter,
  useComplianceSubmissionQueue,
  type ComplianceCenterKernelSnapshot,
  type ComplianceCenterQueryError,
} from "@/hooks/compliance/useComplianceCenter"
import type { ComplianceSubmissionQueuePage } from "@/services/compliance/compliance-center.service"
import {
  COMPLIANCE_SUBMISSION_QUEUE_STATUSES,
  COMPLIANCE_SUBMISSION_SEARCH_LIMIT,
  EXCEPTION_COMPLIANCE_SUBMISSION_STATUSES,
  OPEN_COMPLIANCE_SUBMISSION_STATUSES,
  type ComplianceSubmissionQueueFilter,
} from "@/services/compliance/submission-queue.contract"

type ComplianceCenterDashboardProps = {
  initialData?: ComplianceCenterKernelSnapshot | null
  initialError?: string | null
  initialStatus?: number | null
}

type FiscalDocumentRow = ComplianceCenterKernelSnapshot["recentDocuments"][number]
type AdapterConfigRow = ComplianceCenterKernelSnapshot["adapterConfigs"][number]

const allValue = "all"
const defaultLimit = 50

const glassPanelClass = "dashboard-glass-panel rounded-lg text-[var(--dash-text)]"
const glassHeaderClass = "border-b border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.58)] px-5 py-4 sm:px-6"
const filterChipClass = "dashboard-filter-chip rounded-lg"
const mutedTextClass = "text-[var(--dash-text-soft)]"
const faintTextClass = "text-[var(--dash-text-faint)]"
const rowSurfaceClass = "rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.34)] p-3"
const dangerPanelClass = "rounded-lg border border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]"
const warningPanelClass = "rounded-lg border border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]"

function sumCounts(counts: Record<string, number>, keys?: readonly string[]) {
  const values = keys ? keys.map((key) => counts[key] ?? 0) : Object.values(counts)
  return values.reduce((sum, value) => sum + value, 0)
}

function compactHash(hash?: string | null) {
  if (!hash) return null
  return hash.length > 18 ? `${hash.slice(0, 12)}...${hash.slice(-6)}` : hash
}

function statusClass(status: string) {
  if (["CERTIFIED", "ACTIVE", "HEALTHY"].includes(status)) {
    return "border-[var(--dash-success)] bg-[var(--dash-success-soft)] text-[var(--dash-success)]"
  }

  if (["REJECTED", "FAILED", "DEAD_LETTER", "DISABLED", "BLOCKED"].includes(status)) {
    return "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]"
  }

  if (["QUEUED", "PENDING", "LEASED", "RETRY_SCHEDULED", "REQUIRES_CONFIGURATION", "REQUIRES_EXPERT_REVIEW", "DEGRADED"].includes(status)) {
    return "border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]"
  }

  if (["SUBMITTED"].includes(status)) {
    return "border-[var(--dash-info)] bg-[var(--dash-info-soft)] text-[var(--dash-info)]"
  }

  return filterChipClass
}

function metricAccent(accent: "success" | "brand" | "warning" | "danger" | "info") {
  const accents = {
    success: { accent: "var(--dash-success)", soft: "var(--dash-success-soft)" },
    brand: { accent: "var(--dash-brand)", soft: "var(--dash-brand-soft)" },
    warning: { accent: "var(--dash-warning)", soft: "var(--dash-warning-soft)" },
    danger: { accent: "var(--dash-danger)", soft: "var(--dash-danger-soft)" },
    info: { accent: "var(--dash-info)", soft: "var(--dash-info-soft)" },
  }
  return accents[accent]
}

function LoadingState() {
  return (
    <main className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
      <div className="dashboard-landing-content mx-auto w-full max-w-[1920px] space-y-4 px-4 py-4">
        <Skeleton className="h-32 w-full rounded-lg bg-[var(--dash-surface-raised)]" />
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          {Array.from({ length: 5 }).map((_, index) => (
            <Skeleton key={index} className="h-32 rounded-lg bg-[var(--dash-surface-raised)]" />
          ))}
        </div>
        <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_420px]">
          <Skeleton className="h-[520px] rounded-lg bg-[var(--dash-surface-raised)]" />
          <Skeleton className="h-[520px] rounded-lg bg-[var(--dash-surface-raised)]" />
        </div>
      </div>
    </main>
  )
}

function StatePanel({
  icon: Icon,
  title,
  description,
  tone = "default",
  action,
}: {
  icon: LucideIcon
  title: string
  description: string
  tone?: "default" | "warning" | "danger"
  action?: ReactNode
}) {
  return (
    <Card className={cn(glassPanelClass, tone === "danger" && dangerPanelClass, tone === "warning" && warningPanelClass)}>
      <CardContent className="flex min-h-52 flex-col items-center justify-center gap-4 p-8 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-lg bg-[rgba(12,20,24,0.24)]">
          <Icon className="h-6 w-6" />
        </span>
        <div className="max-w-2xl">
          <h2 className="text-lg font-semibold">{title}</h2>
          <p className="mt-2 text-sm leading-6 opacity-85">{description}</p>
        </div>
        {action}
      </CardContent>
    </Card>
  )
}

function EmptyState({ icon: Icon, title, description }: { icon: LucideIcon; title: string; description: string }) {
  return (
    <div className="flex min-h-40 flex-col items-center justify-center rounded-lg border border-dashed border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.24)] p-8 text-center text-sm text-[var(--dash-text-soft)]">
      <Icon className="mb-2 h-5 w-5" />
      <div className="font-medium text-[var(--dash-text)]">{title}</div>
      <div className="mt-1 max-w-lg leading-6">{description}</div>
    </div>
  )
}

function MetricCard({
  title,
  value,
  detail,
  icon: Icon,
  accent,
  action,
}: {
  title: string
  value: string
  detail: string
  icon: LucideIcon
  accent: "success" | "brand" | "warning" | "danger" | "info"
  action?: ReactNode
}) {
  const tokens = metricAccent(accent)

  return (
    <Card
      className="dashboard-stat-card group relative min-h-[132px] min-w-0 overflow-hidden"
      style={{
        "--stat-accent": tokens.accent,
        "--stat-soft": tokens.soft,
      } as CSSProperties}
    >
      <div className="absolute inset-x-0 top-0 h-1 bg-[var(--stat-accent)] opacity-80" />
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0 pb-2 pe-14">
        <CardTitle className="text-[0.7rem] font-semibold uppercase leading-4 text-[var(--dash-text-faint)]">{title}</CardTitle>
        <span className="absolute end-4 top-4 flex h-9 w-9 items-center justify-center rounded-lg bg-[var(--stat-soft)] text-[var(--stat-accent)] transition-transform duration-200 group-hover:scale-105">
          <Icon className="h-4 w-4" />
        </span>
      </CardHeader>
      <CardContent className="relative z-10">
        <div className="text-2xl font-semibold tabular-nums leading-tight text-[var(--dash-text)]">{value}</div>
        <div className="mt-1 text-xs leading-5 text-[var(--dash-text-soft)]">{detail}</div>
        {action}
      </CardContent>
    </Card>
  )
}

function SummaryLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 text-sm">
      <span className={mutedTextClass}>{label}</span>
      <span className="font-semibold tabular-nums">{value}</span>
    </div>
  )
}

export function ComplianceCenterDashboard({
  initialData = null,
  initialError = null,
  initialStatus = null,
}: ComplianceCenterDashboardProps) {
  const t = useTranslations("complianceCenter")
  const locale = useLocale()
  const notifications = useNotifications()
  const permissions = usePermissions()
  const [countryCode, setCountryCode] = useState(allValue)
  const [documentStatus, setDocumentStatus] = useState(allValue)
  const [submissionStatus, setSubmissionStatus] = useState<ComplianceSubmissionQueueFilter>(allValue)
  const [submissionPage, setSubmissionPage] = useState(1)
  const [adapterStatus, setAdapterStatus] = useState(allValue)
  const [documentSearch, setDocumentSearch] = useState("")
  const [submissionSearch, setSubmissionSearch] = useState("")
  const [appliedSubmissionSearch, setAppliedSubmissionSearch] = useState("")

  const actorId = permissions.user?.id
  const organizationId = permissions.organizationId
  const canReadCompliance = Boolean(permissions.permissionState === "ready" && actorId && organizationId &&
    permissions.hasPermission("compliance.documents.read"))
  const authorizedInitialData = canReadCompliance && initialData?.organizationId === organizationId ? initialData : null
  const query = useComplianceCenter({
    input: {
      countryCode: countryCode === allValue ? undefined : countryCode,
      limit: defaultLimit,
    },
    initialData: countryCode === allValue ? authorizedInitialData : null,
    enabled: canReadCompliance,
    actorId,
    organizationId,
  })

  const queryError = query.error as ComplianceCenterQueryError | null
  const initialAccessDenied = initialStatus === 401 || initialStatus === 403
  const errorStatus = initialAccessDenied && !(query.isFetchedAfterMount && query.isSuccess)
    ? initialStatus : queryError?.status
  const accessDenied = errorStatus === 401 || errorStatus === 403
  const dashboard = canReadCompliance && !accessDenied && query.data?.organizationId === organizationId ? query.data ?? null : null
  const errorMessage = queryError?.message ?? initialError ??
    (permissions.permissionState === "error" ? t("states.permissionCheckFailed") : null)
  const isDenied = !dashboard && (accessDenied || permissions.permissionState === "signed_out" ||
    (permissions.permissionState === "ready" && !canReadCompliance))
  const canReadSubmissions = canReadCompliance && !isDenied
  const submissionQuery = useComplianceSubmissionQueue(
    { status: submissionStatus, search: appliedSubmissionSearch, page: submissionPage },
    { actorId, organizationId, enabled: canReadSubmissions },
  )
  const submissionQueue = canReadSubmissions && !submissionQuery.error &&
    submissionQuery.data?.organizationId === permissions.organizationId ? submissionQuery.data ?? null : null
  const submissionError = submissionQuery.error as ComplianceCenterQueryError | null
  const submissionDenied = submissionError?.status === 401 || submissionError?.status === 403
  const submissionUnavailable = Boolean(submissionError)

  const numberFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale])
  const dateTimeFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    [locale],
  )

  const formatNumber = (value: number | null | undefined) => numberFormatter.format(value ?? 0)
  const formatDateTime = (value: string | null | undefined) =>
    value ? dateTimeFormatter.format(new Date(value)) : t("common.notAvailable")
  const formatMoney = (value: number, currency: string) =>
    new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      maximumFractionDigits: ["XAF", "XOF"].includes(currency.toUpperCase()) ? 0 : 2,
    }).format(value)

  const countries = useMemo(() => {
    const values = new Set<string>()
    const source = dashboard ?? (accessDenied ? null : authorizedInitialData)
    source?.recentDocuments.forEach((document) => values.add(document.countryCode))
    source?.adapterConfigs.forEach((adapter) => values.add(adapter.countryCode))
    if (source?.filters.countryCode) values.add(source.filters.countryCode)
    return Array.from(values).sort()
  }, [dashboard, authorizedInitialData, accessDenied])

  const documentStatusOptions = useMemo(() => Object.keys(dashboard?.documentCounts ?? {}), [dashboard?.documentCounts])
  const adapterStatusOptions = useMemo(
    () => Array.from(new Set((dashboard?.adapterConfigs ?? []).map((adapter) => adapter.status))).sort(),
    [dashboard?.adapterConfigs],
  )

  const filteredDocuments = useMemo(() => {
    const queryText = documentSearch.trim().toLowerCase()
    return (dashboard?.recentDocuments ?? []).filter((document) => {
      const matchesStatus = documentStatus === allValue || document.status === documentStatus
      const haystack = [
        document.id,
        document.documentType,
        document.status,
        document.sourceType,
        document.sourceId,
        document.countryCode,
        document.countryPackVersion,
        document.countryPackResolutionHash,
        document.authorityReference,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()

      return matchesStatus && (!queryText || haystack.includes(queryText))
    })
  }, [dashboard?.recentDocuments, documentSearch, documentStatus])

  const filteredAdapters = useMemo(
    () =>
      (dashboard?.adapterConfigs ?? []).filter((adapter) => adapterStatus === allValue || adapter.status === adapterStatus),
    [adapterStatus, dashboard?.adapterConfigs],
  )

  const metrics = useMemo(() => {
    const documentCounts = dashboard?.documentCounts ?? {}
    const submissionCounts = dashboard?.submissionCounts ?? {}
    const adapters = dashboard?.adapterConfigs ?? []
    const documentTotal = sumCounts(documentCounts)
    const pendingDocuments = sumCounts(documentCounts, ["DRAFT", "QUEUED", "SUBMITTED"])
    const certifiedDocuments = sumCounts(documentCounts, ["CERTIFIED"])
    const problemSubmissions = sumCounts(submissionCounts, EXCEPTION_COMPLIANCE_SUBMISSION_STATUSES)
    const openSubmissions = sumCounts(submissionCounts, OPEN_COMPLIANCE_SUBMISSION_STATUSES)
    const activeAdapters = adapters.filter((adapter) => adapter.status === "ACTIVE").length
    const adapterRisks = adapters.filter((adapter) => adapter.status !== "ACTIVE").length

    return {
      documentTotal,
      pendingDocuments,
      certifiedDocuments,
      openSubmissions,
      problemSubmissions,
      activeAdapters,
      adapterRisks,
      blockerCount: problemSubmissions + sumCounts(documentCounts, ["REJECTED"]) + adapterRisks,
    }
  }, [dashboard])

  const asOfAgeMs = dashboard?.asOf ? Date.now() - new Date(dashboard.asOf).getTime() : 0
  const staleState = asOfAgeMs > 120_000 ? "stale" : "fresh"
  const isDegraded = Boolean(dashboard && (metrics.blockerCount > 0 || metrics.activeAdapters === 0))

  async function refreshComplianceCenter() {
    notifications.info(t("notifications.refreshTitle"), t("notifications.refreshMessage"), { category: "reporting" })

    try {
      if (!canReadCompliance) {
        const result = await permissions.refreshPermissions()
        if (result.error) throw result.error
        return
      }
      const [result, submissions] = await Promise.all([
        query.refetch(),
        canReadSubmissions ? submissionQuery.refetch() : null,
      ])
      if (result.error) throw result.error
      if (submissions?.error) throw submissions.error
      notifications.success(t("notifications.refreshedTitle"), t("notifications.refreshedMessage"), { category: "reporting" })
    } catch (error) {
      notifications.error(
        t("notifications.failedTitle"),
        error instanceof Error ? error.message : t("notifications.failedMessage"),
        { category: "reporting" },
      )
    }
  }

  function resetSubmissionFilters(status: ComplianceSubmissionQueueFilter = allValue) {
    setSubmissionStatus(status)
    setSubmissionSearch("")
    setAppliedSubmissionSearch("")
    setSubmissionPage(1)
  }

  const waitingForSummaryAndQueue = query.isLoading && !submissionQueue && !submissionUnavailable
  if ((waitingForSummaryAndQueue || permissions.permissionState === "loading") && !dashboard && !initialError) return <LoadingState />

  return (
    <main className="dashboard-landing-theme dark min-h-screen overflow-x-hidden">
      <div className="dashboard-landing-content mx-auto w-full max-w-[1920px] space-y-4 px-4 py-4 text-[var(--dash-text)]">
        <section className={cn(glassPanelClass, "p-4")}>
          <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--dash-brand-soft)] text-[var(--dash-brand-strong)]">
                  <ShieldCheck className="h-5 w-5" />
                </span>
                <div>
                  <h1 className="text-2xl font-semibold tracking-normal text-[var(--dash-text)]">{t("title")}</h1>
                  <p className={cn("text-sm", mutedTextClass)}>{t("subtitle")}</p>
                </div>
              </div>
              {dashboard ? (
                <div className={cn("mt-3 flex flex-wrap items-center gap-2 text-xs", mutedTextClass)}>
                  <Badge variant="outline" className={cn(filterChipClass, "gap-1")}>
                    <Database className="h-3 w-3" />
                    {t("provenance.kernel")}
                  </Badge>
                  <Badge variant="outline" className={cn(filterChipClass, "gap-1")}>
                    <ShieldCheck className="h-3 w-3" />
                    {t("provenance.tenantScoped")}
                  </Badge>
                  <Badge variant="outline" className={cn(statusClass(staleState), "gap-1")}>
                    <CalendarClock className="h-3 w-3" />
                    {t(`provenance.${staleState}`, { time: formatDateTime(dashboard.asOf) })}
                  </Badge>
                  {dashboard.filters.countryCode ? (
                    <Badge variant="outline" className={cn(filterChipClass, "gap-1")}>
                      <Globe2 className="h-3 w-3" />
                      {dashboard.filters.countryCode}
                    </Badge>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[190px_190px_auto] xl:min-w-[620px]">
              <div>
                <div className={cn("mb-1 flex items-center gap-1.5 text-xs font-medium", mutedTextClass)}>
                  <Globe2 className="h-3.5 w-3.5" />
                  {t("filters.country")}
                </div>
                <Select value={countryCode} onValueChange={setCountryCode}>
                  <SelectTrigger className="dashboard-control h-10 rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="border-[var(--dash-border-subtle)] bg-[var(--dash-surface-raised)] text-[var(--dash-text)]">
                    <SelectItem value={allValue}>{t("filters.allCountries")}</SelectItem>
                    {countries.map((country) => (
                      <SelectItem key={country} value={country}>
                        {country}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <div className={cn("mb-1 flex items-center gap-1.5 text-xs font-medium", mutedTextClass)}>
                  <Filter className="h-3.5 w-3.5" />
                  {t("filters.documentStatus")}
                </div>
                <Select value={documentStatus} onValueChange={setDocumentStatus}>
                  <SelectTrigger className="dashboard-control h-10 rounded-lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="border-[var(--dash-border-subtle)] bg-[var(--dash-surface-raised)] text-[var(--dash-text)]">
                    <SelectItem value={allValue}>{t("filters.allStatuses")}</SelectItem>
                    {documentStatusOptions.map((status) => (
                      <SelectItem key={status} value={status}>
                        {t(`documentStatuses.${status}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex items-end gap-2">
                <Button
                  type="button"
                  onClick={refreshComplianceCenter}
                  disabled={query.isFetching}
                  className="dashboard-button-secondary h-10 rounded-lg"
                >
                  <RefreshCw className={cn("h-4 w-4", query.isFetching && "animate-spin")} />
                  {t("actions.refresh")}
                </Button>
              </div>
            </div>
          </div>
        </section>

        {isDenied ? (
          <StatePanel
            icon={LockKeyhole}
            title={t("states.deniedTitle")}
            description={t(errorStatus === 401 || permissions.permissionState === "signed_out" ? "states.unauthenticatedDescription" : "states.deniedDescription")}
            tone="danger"
          />
        ) : null}

        {!isDenied && errorMessage && !dashboard ? (
          <StatePanel
            icon={AlertTriangle}
            title={t("states.errorTitle")}
            description={errorMessage}
            tone="danger"
            action={
              <Button type="button" onClick={refreshComplianceCenter} className="dashboard-button-secondary rounded-lg">
                <RefreshCw className="h-4 w-4" />
                {t("actions.retry")}
              </Button>
            }
          />
        ) : null}

        {dashboard ? (
          <>
            {isDegraded ? (
              <div className={cn(warningPanelClass, "p-3 text-sm")}>
                <div className="flex items-start gap-2">
                  <ShieldAlert className="mt-0.5 h-4 w-4" />
                  <span>{t("states.degraded", { count: metrics.blockerCount })}</span>
                </div>
              </div>
            ) : null}

            <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
              <MetricCard
                title={t("metrics.documents")}
                value={formatNumber(metrics.documentTotal)}
                detail={t("details.pendingDocuments", { count: formatNumber(metrics.pendingDocuments) })}
                icon={FileText}
                accent="brand"
              />
              <MetricCard
                title={t("metrics.certified")}
                value={formatNumber(metrics.certifiedDocuments)}
                detail={t("details.certifiedDocuments")}
                icon={BadgeCheck}
                accent="success"
              />
              <MetricCard
                title={t("metrics.openSubmissions")}
                value={formatNumber(metrics.openSubmissions)}
                detail={t("details.openSubmissions")}
                icon={TimerReset}
                accent="warning"
                action={canReadSubmissions ? (
                  <a className="mt-2 inline-flex min-h-10 items-center text-xs underline" href="#compliance-submissions"
                    onClick={() => resetSubmissionFilters("open")}>{t("submissionQueue.showOpen")}</a>
                ) : null}
              />
              <MetricCard
                title={t("metrics.exceptions")}
                value={formatNumber(metrics.problemSubmissions)}
                detail={t("details.exceptions")}
                icon={AlertTriangle}
                accent={metrics.problemSubmissions > 0 ? "danger" : "info"}
                action={canReadSubmissions ? (
                  <a className="mt-2 inline-flex min-h-10 items-center text-xs underline" href="#compliance-submissions"
                    onClick={() => resetSubmissionFilters("exceptions")}>{t("submissionQueue.showExceptions")}</a>
                ) : null}
              />
              <MetricCard
                title={t("metrics.adapters")}
                value={formatNumber(metrics.activeAdapters)}
                detail={t("details.adapters", { count: formatNumber(metrics.adapterRisks) })}
                icon={ServerCog}
                accent={metrics.adapterRisks > 0 || metrics.activeAdapters === 0 ? "warning" : "success"}
              />
            </section>

            <section className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_420px]">
              <DocumentQueue
                rows={filteredDocuments}
                search={documentSearch}
                onSearch={setDocumentSearch}
                formatMoney={formatMoney}
                formatDateTime={formatDateTime}
                t={t}
              />
              <AdapterHealthPanel
                adapters={filteredAdapters}
                status={adapterStatus}
                statuses={adapterStatusOptions}
                onStatus={setAdapterStatus}
                t={t}
              />
            </section>
          </>
        ) : null}

        {canReadSubmissions ? (
          <SubmissionQueue
            data={submissionQueue}
            status={submissionStatus}
            search={submissionSearch}
            appliedSearch={appliedSubmissionSearch}
            unavailable={submissionUnavailable}
            denied={submissionDenied}
            loading={!submissionQueue && !submissionUnavailable}
            fetching={submissionQuery.isFetching}
            onStatus={(status) => {
              setSubmissionStatus(status)
              setSubmissionPage(1)
            }}
            onSearch={setSubmissionSearch}
            onApplySearch={() => {
              setAppliedSubmissionSearch(submissionSearch.trim())
              setSubmissionPage(1)
            }}
            onClear={resetSubmissionFilters}
            onPage={setSubmissionPage}
            onRetry={!submissionDenied ? () => { void submissionQuery.refetch() } : undefined}
            formatNumber={formatNumber}
            formatDateTime={formatDateTime}
            t={t}
          />
        ) : null}
      </div>
    </main>
  )
}

function DocumentQueue({
  rows,
  search,
  onSearch,
  formatMoney,
  formatDateTime,
  t,
}: {
  rows: FiscalDocumentRow[]
  search: string
  onSearch: (value: string) => void
  formatMoney: (value: number, currency: string) => string
  formatDateTime: (value: string | null | undefined) => string
  t: ReturnType<typeof useTranslations>
}) {
  return (
    <Card className={glassPanelClass}>
      <CardHeader className={cn(glassHeaderClass, "pb-3")}>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <FileCheck2 className="h-4 w-4 text-[var(--dash-brand-strong)]" />
              {t("sections.documents")}
            </CardTitle>
            <CardDescription className={mutedTextClass}>{t("sections.documentsDescription")}</CardDescription>
          </div>
          <label className="relative block min-w-[240px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dash-text-faint)]" />
            <Input
              value={search}
              onChange={(event) => onSearch(event.target.value)}
              placeholder={t("filters.searchDocuments")}
              className="dashboard-control h-10 rounded-lg pl-9"
            />
          </label>
        </div>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <EmptyState icon={FileText} title={t("empty.documentsTitle")} description={t("empty.documentsDescription")} />
        ) : (
          <ScrollArea className="w-full">
            <table className="dashboard-table-base w-full min-w-[1040px] text-sm">
              <thead className={cn("text-left text-xs", mutedTextClass)}>
                <tr className="border-b border-[var(--dash-border-subtle)]">
                  <th className="py-2 pr-3 font-medium">{t("table.document")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.status")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.source")}</th>
                  <th className="py-2 pr-3 text-right font-medium">{t("table.amount")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.provenance")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.authority")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.issued")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((document) => (
                  <tr key={document.id} className="border-b border-[var(--dash-border-subtle)] last:border-0 hover:bg-[rgba(37,57,67,0.28)]">
                    <td className="py-3 pr-3">
                      <div className="font-medium">{t(`documentTypes.${document.documentType}`)}</div>
                      <div className={cn("mt-1 font-mono text-xs", mutedTextClass)}>{document.id}</div>
                    </td>
                    <td className="py-3 pr-3">
                      <Badge variant="outline" className={cn("shrink-0", statusClass(document.status))}>
                        {t(`documentStatuses.${document.status}`)}
                      </Badge>
                    </td>
                    <td className="py-3 pr-3">
                      <div className="font-medium">{document.sourceType}</div>
                      <div className={cn("mt-1 font-mono text-xs", mutedTextClass)}>{document.sourceId}</div>
                    </td>
                    <td className="py-3 pr-3 text-right font-semibold tabular-nums">{formatMoney(document.totalAmount, document.currency)}</td>
                    <td className="py-3 pr-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline" className={filterChipClass}>
                          {document.countryCode} / {document.countryPackVersion}
                        </Badge>
                        <Badge variant="outline" className={filterChipClass}>
                          {compactHash(document.countryPackResolutionHash)}
                        </Badge>
                      </div>
                      <div className={cn("mt-1 text-xs", mutedTextClass)}>
                        {t("table.linesAndSubmissions", {
                          lines: document.lineCount,
                          submissions: document.submissionCount,
                        })}
                      </div>
                    </td>
                    <td className="py-3 pr-3">
                      <div>{document.authorityChannel ?? t("common.notAvailable")}</div>
                      <div className={cn("mt-1 max-w-[220px] truncate text-xs", mutedTextClass)}>
                        {document.authorityReference ?? t("common.notAvailable")}
                      </div>
                    </td>
                    <td className={cn("py-3 pr-3 text-xs", mutedTextClass)}>{formatDateTime(document.issueDate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  )
}

function AdapterHealthPanel({
  adapters,
  status,
  statuses,
  onStatus,
  t,
}: {
  adapters: AdapterConfigRow[]
  status: string
  statuses: string[]
  onStatus: (value: string) => void
  t: ReturnType<typeof useTranslations>
}) {
  return (
    <Card className={glassPanelClass}>
      <CardHeader className={cn(glassHeaderClass, "pb-3")}>
        <div className="flex flex-col gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <ServerCog className="h-4 w-4 text-[var(--dash-brand-strong)]" />
              {t("sections.adapters")}
            </CardTitle>
            <CardDescription className={mutedTextClass}>{t("sections.adaptersDescription")}</CardDescription>
          </div>
          <Select value={status} onValueChange={onStatus}>
            <SelectTrigger className="dashboard-control h-10 rounded-lg">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="border-[var(--dash-border-subtle)] bg-[var(--dash-surface-raised)] text-[var(--dash-text)]">
              <SelectItem value={allValue}>{t("filters.allAdapterStatuses")}</SelectItem>
              {statuses.map((option) => (
                <SelectItem key={option} value={option}>
                  {t(`adapterStatuses.${option}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {adapters.length === 0 ? (
          <EmptyState icon={ServerCog} title={t("empty.adaptersTitle")} description={t("empty.adaptersDescription")} />
        ) : (
          adapters.map((adapter) => (
            <div key={adapter.id} className={rowSurfaceClass}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{adapter.countryCode}</span>
                    <Badge variant="outline" className={cn("shrink-0", statusClass(adapter.status))}>
                      {t(`adapterStatuses.${adapter.status}`)}
                    </Badge>
                    <Badge variant="outline" className={cn("shrink-0", statusClass(adapter.healthStatus))}>
                      {t(`adapterHealthStatuses.${adapter.healthStatus}`)}
                    </Badge>
                  </div>
                  <div className={cn("mt-2 text-xs", mutedTextClass)}>
                    {adapter.authorityChannel} / {adapter.adapterKey} / {t(`environments.${adapter.environment}`)}
                  </div>
                </div>
                {adapter.healthStatus === "HEALTHY" ? (
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-[var(--dash-success)]" />
                ) : (
                  <AlertTriangle className="h-5 w-5 shrink-0 text-[var(--dash-warning)]" />
                )}
              </div>

              <div className="mt-3 space-y-2">
                <SummaryLine label={t("adapter.pack")} value={adapter.countryPackVersion} />
                <SummaryLine label={t("adapter.capability")} value={adapter.capabilityStatus} />
                <SummaryLine
                  label={t("adapter.credential")}
                  value={
                    adapter.credentialReferencePresent
                      ? adapter.credentialExpiresAt
                        ? t("adapter.credentialExpires", { date: adapter.credentialExpiresAt.slice(0, 10) })
                        : t("adapter.credentialPresent")
                      : t("adapter.credentialMissing")
                  }
                />
                <SummaryLine
                  label={t("adapter.officialSpec")}
                  value={
                    adapter.officialSpecRecorded
                      ? `${adapter.officialSpecVersion} / ${adapter.officialSpecPublishedAt?.slice(0, 10)}`
                      : t("adapter.officialSpecMissing")
                  }
                />
                <SummaryLine
                  label={t("adapter.review")}
                  value={t(`adapterReviewStatuses.${adapter.reviewStatus}`)}
                />
                <SummaryLine
                  label={t("adapter.queue")}
                  value={t("adapter.queueValue", {
                    count: adapter.openSubmissionCount,
                    age: adapter.oldestQueueAgeSeconds ?? 0,
                  })}
                />
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  )
}

function SubmissionQueue({
  data,
  status,
  search,
  appliedSearch,
  unavailable,
  denied,
  loading,
  fetching,
  onStatus,
  onSearch,
  onApplySearch,
  onClear,
  onPage,
  onRetry,
  formatNumber,
  formatDateTime,
  t,
}: {
  data: ComplianceSubmissionQueuePage | null
  status: ComplianceSubmissionQueueFilter
  search: string
  appliedSearch: string
  unavailable: boolean
  denied: boolean
  loading: boolean
  fetching: boolean
  onStatus: (value: ComplianceSubmissionQueueFilter) => void
  onSearch: (value: string) => void
  onApplySearch: () => void
  onClear: () => void
  onPage: (page: number) => void
  onRetry?: () => void
  formatNumber: (value: number) => string
  formatDateTime: (value: string | null | undefined) => string
  t: ReturnType<typeof useTranslations>
}) {
  const rows = data?.rows ?? []
  const filtered = status !== allValue || Boolean(appliedSearch)
  const start = data ? (data.page - 1) * data.pageSize + 1 : 0
  const end = start + rows.length - 1
  const titleRef = useRef<HTMLDivElement>(null)

  function changePage(page: number) {
    titleRef.current?.focus()
    onPage(page)
  }

  return (
    <Card className={glassPanelClass}>
      <CardHeader className={cn(glassHeaderClass, "pb-3")}>
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <CardTitle ref={titleRef} id="compliance-submissions" role="heading" aria-level={2} tabIndex={-1}
              className="flex scroll-mt-24 items-center gap-2 text-base focus-visible:outline focus-visible:outline-2">
              <TimerReset className="h-4 w-4 text-[var(--dash-brand-strong)]" />
              {t("sections.submissions")}
            </CardTitle>
            <CardDescription className={mutedTextClass}>{t("sections.submissionsDescription")}</CardDescription>
          </div>
          <form className="flex flex-col gap-2 sm:flex-row sm:flex-wrap" onSubmit={(event) => {
            event.preventDefault()
            onApplySearch()
          }}>
            <Select value={status} onValueChange={(value) => onStatus(value as ComplianceSubmissionQueueFilter)}>
              <SelectTrigger aria-label={t("submissionQueue.status")} className="dashboard-control h-10 rounded-lg sm:w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="border-[var(--dash-border-subtle)] bg-[var(--dash-surface-raised)] text-[var(--dash-text)]">
                <SelectItem value={allValue}>{t("filters.allStatuses")}</SelectItem>
                <SelectItem value="open">{t("metrics.openSubmissions")}</SelectItem>
                <SelectItem value="exceptions">{t("metrics.exceptions")}</SelectItem>
                {COMPLIANCE_SUBMISSION_QUEUE_STATUSES.map((option) => (
                  <SelectItem key={option} value={option}>
                    {t(`submissionStatuses.${option}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative min-w-0 flex-1 sm:min-w-44">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dash-text-faint)]" />
              <Input
                type="search"
                value={search}
                onChange={(event) => onSearch(event.target.value)}
                aria-label={t("filters.searchSubmissions")}
                placeholder={t("filters.searchSubmissions")}
                maxLength={COMPLIANCE_SUBMISSION_SEARCH_LIMIT}
                className="dashboard-control h-10 rounded-lg pl-9"
              />
            </div>
            <Button type="submit" variant="outline" className="dashboard-button-secondary h-10 rounded-lg">
              {t("submissionQueue.applySearch")}
            </Button>
          </form>
        </div>
      </CardHeader>
      <CardContent aria-busy={fetching || loading}>
        {loading ? (
          <p role="status" className={cn("pt-3 text-sm", mutedTextClass)}>{t("submissionQueue.loading")}</p>
        ) : unavailable ? (
          <div role="alert" className="pt-3">
            <EmptyState icon={AlertTriangle} title={t("submissionQueue.unavailable")}
              description={t(denied ? "submissionQueue.restricted" : "submissionQueue.unavailableDescription")} />
            {onRetry ? <Button type="button" onClick={onRetry} className="dashboard-button-secondary mt-3 rounded-lg">{t("actions.retry")}</Button> : null}
          </div>
        ) : rows.length === 0 ? (
          <div className="pt-3">
            <EmptyState icon={filtered ? Search : ShieldCheck}
              title={t(filtered ? "submissionQueue.noMatches" : "empty.submissionsTitle")}
              description={t(filtered ? "submissionQueue.noMatchesDescription" : "empty.submissionsDescription")} />
            {filtered ? <Button type="button" onClick={() => {
              titleRef.current?.focus()
              onClear()
            }} className="dashboard-button-secondary mt-3 rounded-lg">{t("submissionQueue.clearFilters")}</Button> : null}
          </div>
        ) : (
          <ScrollArea className="w-full">
            <table className="dashboard-table-base w-full min-w-[1040px] text-sm">
              <thead className={cn("text-left text-xs", mutedTextClass)}>
                <tr className="border-b border-[var(--dash-border-subtle)]">
                  <th className="py-2 pr-3 font-medium">{t("table.submission")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.status")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.operation")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.authority")}</th>
                  <th className="py-2 pr-3 text-right font-medium">{t("table.attempts")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.nextAttempt")}</th>
                  <th className="py-2 pr-3 font-medium">{t("table.evidenceHash")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((submission) => (
                  <tr key={submission.id} className="border-b border-[var(--dash-border-subtle)] last:border-0 hover:bg-[rgba(37,57,67,0.28)]">
                    <td className="py-3 pr-3">
                      <div className="font-mono text-xs">{submission.id}</div>
                      <div className={cn("mt-1 font-mono text-xs", mutedTextClass)}>{submission.fiscalDocumentId}</div>
                    </td>
                    <td className="py-3 pr-3">
                      <Badge variant="outline" className={cn("shrink-0", statusClass(submission.status))}>
                        {t(`submissionStatuses.${submission.status}`)}
                      </Badge>
                      {submission.lastError ? (
                        <div className="mt-2 max-w-[280px] text-xs leading-5 text-[var(--dash-danger)]">{submission.lastError}</div>
                      ) : null}
                    </td>
                    <td className="py-3 pr-3">{t(`operations.${submission.operation}`)}</td>
                    <td className="py-3 pr-3">
                      <div>{submission.authorityChannel}</div>
                      <div className={cn("mt-1 text-xs", mutedTextClass)}>{t(`environments.${submission.environment}`)}</div>
                    </td>
                    <td className="py-3 pr-3 text-right font-semibold tabular-nums">{submission.attempts}</td>
                    <td className={cn("py-3 pr-3 text-xs", mutedTextClass)}>{formatDateTime(submission.nextAttemptAt)}</td>
                    <td className="py-3 pr-3">
                      <Badge variant="outline" className={filterChipClass}>
                        {compactHash(submission.payloadHash)}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ScrollBar orientation="horizontal" />
          </ScrollArea>
        )}
        {data && rows.length > 0 ? (
          <div className="flex flex-col gap-2 border-t border-[var(--dash-border-subtle)] pt-3 sm:flex-row sm:items-center sm:justify-between">
            <p role="status" className={cn("text-sm", mutedTextClass)}>
              {t(appliedSearch ? "submissionQueue.searchCoverage" : "submissionQueue.coverage", {
                start: formatNumber(start), end: formatNumber(end), total: formatNumber(data.total), search: appliedSearch,
              })}
            </p>
            <div role="group" aria-label={t("submissionQueue.pagination")} className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="dashboard-button-secondary rounded-lg"
                disabled={fetching || data.page === 1} onClick={() => changePage(data.page - 1)}>{t("submissionQueue.previous")}</Button>
              <Button type="button" variant="outline" className="dashboard-button-secondary rounded-lg"
                disabled={fetching || end >= data.total} onClick={() => changePage(data.page + 1)}>{t("submissionQueue.next")}</Button>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
