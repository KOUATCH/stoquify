"use client"

import { WorkspaceSectionNavigation } from "@/components/dashboard/WorkspaceSectionNavigation"

import { AccountingDataTable } from "@/components/accounting/AccountingDataTable"
import { CloseReadinessJourneyPanel } from "@/components/accounting/CloseReadinessJourneyPanel"
import { CloseEvidenceWorkflowPanel } from "@/components/accounting/CloseEvidenceWorkflowPanel"

import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Input } from "@/components/ui/input"
import {
  AlertTriangle,
  BadgeCheck,
  BookOpenCheck,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FileCheck2,
  FileSearch,
  GitBranch,
  Layers3,
  Link2,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  XCircle,
  type LucideIcon,
} from "lucide-react"

import type { CloseAssuranceDashboardData, CloseAssuranceFindingDto, ClosePackExportReceipt } from "@/actions/accounting/close-assurance.actions"
import type { ClosePackExportResult } from "@/services/accounting/close-assurance-pack.service"
import {
  useAssignCloseFinding,
  useCloseAssurance,
  useCloseEvidenceGraph,
  useClosePackExports,
  useCloseWaiver,
  useCommentOnCloseFinding,
  useExportClosePack,
  useRunCloseAssurance,
  useUpdateAccountantReview,
} from "@/hooks/accounting/useCloseAssurance"
import { cn } from "@/lib/utils"
import { presentSnapshotBlocker } from "@/lib/dashboard/snapshot-blocker-presentation"
import { usePermissions } from "@/hooks/usePermissions"
import { localizePath } from "@/i18n/routing"
import type { Locale } from "@/types/bilingual"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  accountingCloseEvidenceTableContract,
  accountingCloseFindingsTableContract,
} from "@/components/DataTableComponents/finance-accounting-contracts"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"

type CloseAssuranceCenterProps = {
  initialData?: CloseAssuranceDashboardData | null
  initialError?: string | null
  locale?: Locale
  initialPeriodId?: string | null
}

const copy = {
  en: {
    loadingTitle: "Loading close assurance",
    loadingBody: "Checking period close, ledger reconciliation, payment suspense, and data-trust evidence.",
    errorTitle: "Close assurance unavailable",
    retry: "Refresh",
    accessDenied: "Access to close evidence denied",
    accessDeniedBody: "Your current access could not be confirmed. Refresh after your access is restored, or sign in again.",
    signInAgain: "Sign in again",
    run: "Run assessment",
    running: "Running",
    refresh: "Refresh",
    period: "Period",
    periodEvidence: "Evidence for this period",
    noPeriod: "No accounting period",
    status: "Status",
    currentProof: "Current close evidence",
    recordedStatus: "Recorded status",
    recordedReadiness: "Recorded readiness",
    recordedControls: "Recorded critical blockers",
    recordedTrust: "Recorded trust level",
    proofReview: "Review required",
    proofCertified: "Current certification evidence",
    proofOperational: "Operational evidence",
    proofUnverified: "Current certification is unverified",
    proofUnavailable: "Current evidence could not be refreshed. The retained assessment is shown below. Refresh to retry.",
    proofHistory: "The recorded status and score describe the saved assessment; current proof is checked separately.",
    noFindingRows: "No finding records are listed. Review current evidence conditions above.",
    currentProofReviewReason: "Current close evidence requires review.",
    certificationReady: "Ready for authorized certification",
    certificationRecorded: "Certification recorded",
    certificationRecordedReason: "Certification is already recorded for this assessment.",
    refreshAssessment: "Open latest assessment",
    readiness: "Readiness",
    evidenceCoverage: "Evidence coverage",
    criticalBlockers: "Critical blockers",
    openFindings: "Open findings",
    trustLevel: "Trust level",
    asOf: "As of",
    closeBlocked: "Close blocked",
    closeReady: "Ready for close review",
    persisted: "Persisted run",
    livePreview: "Live preview",
    checklist: "Close readiness checklist",
    checklistDescription: "Service-backed gates from period close, ledger, payment reconciliation, suspense, inventory, AP, payroll, tax, and data-trust sources.",
    blockers: "Blockers and findings",
    blockersDescription: "Open issues must be resolved, assigned, or waived through segregation-of-duties controls before certification.",
    evidence: "Evidence coverage",
    evidenceDescription: "Source-linked proof gathered by the close engine. Missing domains stay visible as unavailable evidence.",
    provenance: "Provenance",
    provenanceDescription: "Which service produced each part of the close picture, and whether it is posted, operational, or unavailable.",
    graph: "Evidence graph",
    graphDescription: "Nodes and edges generated from the current close run evidence.",
    comments: "Accountant comments",
    controls: "Certification controls",
    packExport: "Close pack export",
    packExportDescription: "Generate deterministic JSON snapshots with a watermark, SHA-256 content hash, and close-run audit trail.",
    noBlockers: "No close blockers detected for this assessment.",
    noEvidence: "No evidence items available.",
    noComments: "No comments yet.",
    emptyGraph: "Evidence graph is not available for this assessment.",
    unavailable: "Unavailable",
    available: "Available",
    source: "Source",
    detail: "Detail",
    owner: "Owner",
    action: "Action",
    assignToMe: "Assign to me",
    inspectFinding: "Inspect finding",
    requestWaiver: "Request waiver",
    addComment: "Add comment",
    commentPlaceholder: "Add source-linked review notes for this finding.",
    waivePlaceholder: "Document the compensating control or management-approved reason for this waiver request.",
    certificationDisabled: "Certified export gate",
    exportDisabled: "Draft export gate",
    exportDraft: "Export draft JSON",
    exportCertified: "Export certified JSON",
    exporting: "Exporting",
    lastExport: "Last export",
    retainedExports: "Retained export receipts",
    retainedExportsDescription: "Recover the original recorded file. A historical copy does not establish current certification.",
    recoverExport: "Recover original JSON",
    retainedUnavailable: "Original bytes unavailable for this receipt.",
    retainedEmpty: "No retained export receipts for this assessment.",
    retainedFailed: "Export receipts are unavailable. Refresh before recovering a file.",
    historicalExport: "Historical recorded copy",
    documentDigest: "Original file SHA-256",
    hash: "Hash",
    watermark: "Watermark",
    certifiedBlocked: "Certified export blocked",
    runRequired: "Run close readiness before exporting.",
    systemCertifiedNotice: "System evidence pack only. Statutory filings still require qualified expert validation.",
    requiresFreshAuth: "Waiver approval requires fresh authentication.",
    notSet: "Not set",
    evidenceItems: "Evidence items",
    evidenceId: "Evidence ID",
    evidenceType: "Evidence type",
    evidencePeriod: "Period",
    sourceTables: "Source tables",
    nodes: "Nodes",
    edges: "Edges",
    partialData: "Partial data",
    partialDataDescription: "Some close evidence domains are unavailable. Certification remains gated until required evidence is posted, resolved, or waived through controls.",
    unavailableGates: "unavailable checklist gates",
    actionErrorTitle: "Close action needs attention",
    confirmIdentity: "Confirm your identity",
    identityReason: "Enter your password, then retry the action you selected. Verification does not certify or approve anything.",
    password: "Current password",
    verifyIdentity: "Verify identity",
    identityVerified: "Identity verified. Retry your selected action.",
    identityFailed: "Identity could not be verified. Check your password and try again.",
    identityRateLimited: "Too many attempts. Wait before trying again.",
    accountantReview: "Accountant review",
    accountantReviewDescription: "Record an accountant decision against this close run without changing source evidence or posted ledger entries.",
    reviewStatus: "Review status",
    reviewReady: "Ready to close",
    reviewChangesRequested: "Changes requested",
    reviewNotes: "Decision notes",
    reviewPlaceholder: "Document reviewer decision, requested changes, or close-readiness rationale.",
    saveReview: "Save review",
    savingReview: "Saving review",
    latestReview: "Latest review",
    reviewUnavailable: "Run close readiness before recording an accountant review.",
  },
  fr: {
    currentProof: "Preuves actuelles de clôture",
    recordedStatus: "Statut enregistré",
    recordedReadiness: "Préparation enregistrée",
    recordedControls: "Blocages critiques enregistrés",
    recordedTrust: "Confiance enregistrée",
    proofReview: "Examen requis",
    proofCertified: "Preuves de certification à jour",
    proofOperational: "Preuves opérationnelles",
    proofUnverified: "La certification actuelle n’est pas vérifiée",
    proofUnavailable: "Les preuves actuelles n’ont pas pu être actualisées. L’évaluation conservée est affichée ci-dessous. Actualisez pour réessayer.",
    proofHistory: "Le statut et le score enregistrés décrivent l’évaluation sauvegardée ; les preuves actuelles sont vérifiées séparément.",
    noFindingRows: "Aucun constat n’est répertorié. Examinez les conditions actuelles de preuve ci-dessus.",
    currentProofReviewReason: "Les preuves actuelles de clôture nécessitent un examen.",
    certificationReady: "Prête pour une certification autorisée",
    certificationRecorded: "Certification enregistrée",
    certificationRecordedReason: "La certification est déjà enregistrée pour cette évaluation.",
    refreshAssessment: "Ouvrir la dernière évaluation",
    loadingTitle: "Chargement de l'assurance de cloture",
    loadingBody: "Verification de la periode, du ledger, du suspense paiement et des preuves de confiance.",
    errorTitle: "Assurance de cloture indisponible",
    retry: "Actualiser",
    accessDenied: "Accès aux preuves de clôture refusé",
    accessDeniedBody: "Votre accès actuel n’a pas pu être confirmé. Actualisez après le rétablissement de vos droits, ou reconnectez-vous.",
    signInAgain: "Se reconnecter",
    run: "Lancer l'evaluation",
    running: "Evaluation",
    refresh: "Actualiser",
    period: "Periode",
    periodEvidence: "Justificatifs de cette période",
    noPeriod: "Aucune periode comptable",
    status: "Statut",
    readiness: "Preparation",
    evidenceCoverage: "Couverture preuve",
    criticalBlockers: "Blocages critiques",
    openFindings: "Constats ouverts",
    trustLevel: "Niveau confiance",
    asOf: "A la date",
    closeBlocked: "Cloture bloquee",
    closeReady: "Prete pour revue",
    persisted: "Evaluation enregistree",
    livePreview: "Apercu direct",
    checklist: "Checklist de cloture",
    checklistDescription: "Portes de controle issues de la periode, du ledger, des paiements, du suspense, de l'inventaire, AP, paie, taxe et confiance.",
    blockers: "Blocages et constats",
    blockersDescription: "Les constats ouverts doivent etre resolus, assignes ou deroges avec separation des roles avant certification.",
    evidence: "Couverture des preuves",
    evidenceDescription: "Preuves liees aux sources collectees par le moteur de cloture. Les domaines manquants restent visibles.",
    provenance: "Provenance",
    provenanceDescription: "Service source de chaque partie de l'image de cloture et niveau de disponibilite.",
    graph: "Graphe de preuve",
    graphDescription: "Noeuds et liens generes depuis les preuves de l'evaluation courante.",
    comments: "Commentaires comptables",
    controls: "Controles de certification",
    packExport: "Export du pack de cloture",
    packExportDescription: "Generer des instantanes JSON deterministes avec filigrane, hash SHA-256 et audit de l'evaluation.",
    noBlockers: "Aucun blocage de cloture detecte pour cette evaluation.",
    noEvidence: "Aucune preuve disponible.",
    noComments: "Aucun commentaire.",
    emptyGraph: "Le graphe de preuve n'est pas disponible pour cette evaluation.",
    unavailable: "Indisponible",
    available: "Disponible",
    source: "Source",
    detail: "Detail",
    owner: "Responsable",
    action: "Action",
    assignToMe: "M'assigner",
    requestWaiver: "Demander derogation",
    addComment: "Ajouter commentaire",
    commentPlaceholder: "Ajouter des notes de revue liees a la source de ce constat.",
    waivePlaceholder: "Documenter le controle compensatoire ou la raison approuvee pour cette derogation.",
    certificationDisabled: "Porte export certifie",
    exportDisabled: "Porte export brouillon",
    exportDraft: "Exporter JSON brouillon",
    exportCertified: "Exporter JSON certifie",
    exporting: "Export",
    lastExport: "Dernier export",
    retainedExports: "Reçus des exports conservés",
    retainedExportsDescription: "Récupérez le fichier enregistré d’origine. Une copie historique ne prouve pas une certification actuelle.",
    recoverExport: "Récupérer le JSON d’origine",
    retainedUnavailable: "Les octets d’origine ne sont pas disponibles pour ce reçu.",
    retainedEmpty: "Aucun reçu d’export conservé pour cette évaluation.",
    retainedFailed: "Les reçus d’export sont indisponibles. Actualisez avant de récupérer un fichier.",
    historicalExport: "Copie historique enregistrée",
    documentDigest: "SHA-256 du fichier d’origine",
    hash: "Hash",
    watermark: "Filigrane",
    certifiedBlocked: "Export certifie bloque",
    runRequired: "Lancez l'evaluation avant export.",
    systemCertifiedNotice: "Pack de preuve systeme uniquement. Les declarations legales exigent toujours une validation experte.",
    requiresFreshAuth: "L'approbation de derogation exige une authentification recente.",
    notSet: "Non defini",
    evidenceItems: "Preuves",
    evidenceId: "ID de preuve",
    evidenceType: "Type de preuve",
    evidencePeriod: "Periode",
    sourceTables: "Tables source",
    nodes: "Noeuds",
    edges: "Liens",
    partialData: "Donnees partielles",
    partialDataDescription: "Certains domaines de preuve de cloture sont indisponibles. La certification reste controlee jusqu'a publication, resolution ou derogation controlee.",
    unavailableGates: "portes de checklist indisponibles",
    actionErrorTitle: "Action de cloture a verifier",
    confirmIdentity: "Confirmez votre identité",
    identityReason: "Saisissez votre mot de passe, puis réessayez l’action choisie. Cette vérification ne certifie ni n’approuve aucun dossier.",
    password: "Mot de passe actuel",
    verifyIdentity: "Vérifier l’identité",
    identityVerified: "Identité vérifiée. Réessayez l’action choisie.",
    identityFailed: "Votre identité n’a pas pu être vérifiée. Vérifiez votre mot de passe et réessayez.",
    identityRateLimited: "Trop de tentatives. Patientez avant de réessayer.",
    accountantReview: "Revue comptable",
    accountantReviewDescription: "Enregistrer une decision comptable sur cette evaluation sans modifier les preuves sources ni les ecritures postees.",
    reviewStatus: "Statut de revue",
    reviewReady: "Pret a cloturer",
    reviewChangesRequested: "Changements demandes",
    reviewNotes: "Notes de decision",
    inspectFinding: "Examiner le constat",
    reviewPlaceholder: "Documenter la decision, les changements demandes ou la justification de readiness.",
    saveReview: "Enregistrer la revue",
    savingReview: "Enregistrement",
    latestReview: "Derniere revue",
    reviewUnavailable: "Lancez la readiness cloture avant d'enregistrer une revue comptable.",
  },
} as const

type PortalReviewStatus = "READY_TO_CLOSE" | "CHANGES_REQUESTED"

function formatDate(value: string | null | undefined, locale: Locale) {
  if (!value) return copy[locale].notSet
  return new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value)) + " UTC"
}

function formatDateOnly(value: string | null | undefined, locale: Locale) {
  if (!value) return copy[locale].notSet
  return new Intl.DateTimeFormat(locale === "fr" ? "fr-FR" : "en-US", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(value))
}

function statusClass(status: string) {
  if (["READY", "PASSED", "RESOLVED", "APPROVED_FOR_CLOSE", "READY_TO_CLOSE"].includes(status)) {
    return "border-[var(--dash-success)] bg-[var(--dash-success-soft)] text-[var(--dash-success)]"
  }
  if (["BLOCKED", "FAILED", "CRITICAL", "REJECTED", "REOPENED"].includes(status)) {
    return "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]"
  }
  if (["WARNING", "HIGH", "IN_REVIEW", "ASSIGNED", "WAIVED_WITH_APPROVAL", "UNAVAILABLE"].includes(status)) {
    return "border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]"
  }
  return "border-[var(--dash-info)] bg-[var(--dash-info-soft)] text-[var(--dash-info)]"
}

function evidenceClass(available: boolean) {
  return available
    ? "border-[var(--dash-success)] bg-[var(--dash-success-soft)] text-[var(--dash-success)]"
    : "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]"
}

function provenanceClass(provenance: string) {
  if (provenance === "POSTED") return "border-[var(--dash-success)] bg-[var(--dash-success-soft)] text-[var(--dash-success)]"
  if (provenance === "UNAVAILABLE") return "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]"
  return "border-[var(--dash-info)] bg-[var(--dash-info-soft)] text-[var(--dash-info)]"
}

function toneClass(tone: "brand" | "success" | "warning" | "danger" | "gold" | "info") {
  const tones = {
    brand: "bg-[var(--dash-brand-soft)] text-[var(--dash-brand-strong)]",
    success: "bg-[var(--dash-success-soft)] text-[var(--dash-success)]",
    warning: "bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]",
    danger: "bg-[var(--dash-danger-soft)] text-[var(--dash-danger)]",
    gold: "bg-[var(--dash-gold-soft)] text-[var(--dash-gold)]",
    info: "bg-[var(--dash-info-soft)] text-[var(--dash-info)]",
  } as const

  return tones[tone]
}

function Panel({
  title,
  description,
  children,
  actions,
}: {
  title: string
  description?: string
  children: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <section className="dashboard-glass-panel min-w-0 overflow-hidden rounded-lg text-[var(--dash-text)]">
      <div className="flex min-w-0 flex-col gap-3 border-b border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.38)] px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-[var(--dash-text)]">{title}</h2>
          {description ? <p className="mt-1 text-sm leading-5 text-[var(--dash-text-soft)]">{description}</p> : null}
        </div>
        {actions ? <div className="shrink-0">{actions}</div> : null}
      </div>
      {children}
    </section>
  )
}

function MetricTile({
  label,
  value,
  detail,
  icon: Icon,
  tone,
}: {
  label: string
  value: string
  detail: string
  icon: LucideIcon
  tone: "brand" | "success" | "warning" | "danger" | "gold" | "info"
}) {
  return (
    <div className="min-h-[7.5rem] rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.46)] p-4">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-[0.68rem] font-semibold uppercase leading-4 text-[var(--dash-text-faint)]">{label}</p>
          <p className="mt-2 break-words text-2xl font-semibold leading-tight text-[var(--dash-text)]">{value}</p>
        </div>
        <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg", toneClass(tone))}>
          <Icon className="h-4 w-4" />
        </span>
      </div>
      <p className="mt-3 text-xs leading-5 text-[var(--dash-text-soft)]">{detail}</p>
    </div>
  )
}

function selectedOpenFinding(findings: CloseAssuranceFindingDto[]) {
  return findings.find((finding) => finding.id && !["RESOLVED", "WAIVED_WITH_APPROVAL"].includes(finding.status)) ?? null
}

const UNSAFE_ACTION_ERROR_PATTERN = /\b(prisma|sql|select|insert|update|delete|stack|secret|token|password|credential|provider payload|raw payload|authorization|bearer|connection string)\b/i

function actionErrorMessage(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback
  const message = error.message.trim()
  if (!message || message.length > 240 || UNSAFE_ACTION_ERROR_PATTERN.test(message)) return fallback
  return message
}

function hasPartialData(data: CloseAssuranceDashboardData) {
  return (
    data.source.provenance !== "POSTED" ||
    data.summary.unavailableCount > 0 ||
    data.provenance.some((item) => item.provenance === "UNAVAILABLE") ||
    data.evidenceItems.some((item) => !item.available)
  )
}

function downloadClosePack(result: ClosePackExportResult) {
  const blob = new Blob([result.content], { type: result.mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = result.fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

export function CloseAssuranceCenter({
  ...props
}: CloseAssuranceCenterProps) {
  const permissions = usePermissions()
  const identity = JSON.stringify([permissions.user?.id, permissions.organizationId])
  const periodKnownInCurrentScope = permissions.permissionState === "ready" && props.initialData?.organizationId === permissions.organizationId && props.initialData?.actorId === permissions.user?.id
  // Fetch the private body through the current scoped protected action; an SSR
  // response may have arrived before the client observed an identity change.
  return <CloseAssuranceWorkspace key={identity} {...props} permissions={permissions}
    initialPeriodId={props.initialPeriodId ?? (periodKnownInCurrentScope ? props.initialData?.period?.id ?? props.initialData?.periods.currentOpenPeriod?.id : null)}
    initialData={null} />
}

function CloseAssuranceWorkspace({
  initialData = null,
  initialError = null,
  locale = "en",
  initialPeriodId = null,
  permissions,
}: CloseAssuranceCenterProps & { permissions: ReturnType<typeof usePermissions> }) {
  const initialSelectedPeriodId = initialPeriodId ?? initialData?.period?.id ?? initialData?.periods.currentOpenPeriod?.id ?? ""
  const [selectedPeriodId, setSelectedPeriodId] = useState(initialSelectedPeriodId)
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(() => selectedOpenFinding(initialData?.findings ?? [])?.id ?? null)
  const [commentBody, setCommentBody] = useState("")
  const [waiverReason, setWaiverReason] = useState("")
  const [lastExport, setLastExport] = useState<ClosePackExportResult | null>(null)
  const [reviewStatus, setReviewStatus] = useState<PortalReviewStatus>("READY_TO_CLOSE")
  const [reviewNotes, setReviewNotes] = useState("")
  const [actionError, setActionError] = useState<string | null>(initialError)
  const [needsFreshAuth, setNeedsFreshAuth] = useState(false)
  const [password, setPassword] = useState("")
  const [authPending, setAuthPending] = useState(false)
  const [authNotice, setAuthNotice] = useState<string | null>(null)
  const passwordInput = useRef<HTMLInputElement>(null)
  const actionTrigger = useRef<HTMLElement | null>(null)
  const returnActionFocus = useRef(false)
  const [isClientReady, setIsClientReady] = useState(false)
  const t = copy[locale]
  const authorityAvailable = permissions.permissionState === "ready" && Boolean(permissions.user?.id && permissions.organizationId) && permissions.hasPermission("accounting.close.read")
  const clientScope = { actorId: permissions.user?.id, organizationId: permissions.organizationId, periodId: selectedPeriodId || undefined, enabled: authorityAvailable }
  const initialQueryData = selectedPeriodId === initialSelectedPeriodId ? initialData : null
  const query = useCloseAssurance({ ...clientScope, initialData: initialQueryData, locale })
  const resolvedPeriodId = authorityAvailable && query.data?.actorId === permissions.user?.id && query.data?.organizationId === permissions.organizationId ? query.data?.period?.id : undefined
  const contextKey = JSON.stringify([permissions.user?.id, permissions.organizationId, selectedPeriodId, resolvedPeriodId, authorityAvailable])
  const context = useRef({ key: contextKey, revision: 0, mounted: true })
  if (context.current.key !== contextKey) context.current = { key: contextKey, revision: context.current.revision + 1, mounted: true }
  const [formContext, setFormContext] = useState(contextKey)
  const contextPending = formContext !== contextKey
  useEffect(() => { context.current.mounted = true; return () => { context.current.mounted = false; context.current.revision++ } }, [])
  useEffect(() => {
    setLastExport(null); setCommentBody(""); setWaiverReason(""); setReviewNotes(""); setPassword(""); setNeedsFreshAuth(false)
    setAuthNotice(null); setActionError(null); setAuthPending(false); setSelectedFindingId(null); returnActionFocus.current = false
    setFormContext(contextKey)
  }, [contextKey])

  useEffect(() => {
    if (needsFreshAuth && !authPending) passwordInput.current?.focus()
  }, [needsFreshAuth, authPending])

  // Authentication can finish before permissions or mutation state re-enable
  // the initiating control. Retry after each commit, then consume this intent.
  useEffect(() => {
    if (!returnActionFocus.current || needsFreshAuth || authPending) return
    const trigger = actionTrigger.current
    if (!trigger?.isConnected || (document.activeElement !== document.body && document.activeElement !== trigger)) {
      returnActionFocus.current = false
      return
    }
    if (trigger.matches(":disabled, [aria-disabled='true']")) return
    trigger.focus()
    if (document.activeElement === trigger) returnActionFocus.current = false
  })

  useEffect(() => {
    setIsClientReady(true)
  }, [])
  // A refetch retains cached data while retries run. Hide it on the first
  // authorization failure, before the query reaches its terminal error state.
  const readError = query.error ?? query.failureReason
  const currentReadErrorCode = readError && "code" in readError ? readError.code : null
  const currentDenial = currentReadErrorCode === "FORBIDDEN" || currentReadErrorCode === "AUTH_REQUIRED" ? currentReadErrorCode : null
  const denialScope = JSON.stringify([permissions.user?.id, permissions.organizationId, selectedPeriodId])
  const [lastReadDenial, setLastReadDenial] = useState<{ scope: string; code: string; dataUpdatedAt: number } | null>(null)
  const scopedReadDenial = lastReadDenial?.scope === denialScope ? lastReadDenial : null
  // Starting a retry resets the error while retaining the previous private data.
  // Only a newer successful response can release a recorded denial.
  const readRestored = Boolean(scopedReadDenial && query.dataUpdatedAt > scopedReadDenial.dataUpdatedAt && !query.isFetching && !readError)
  useEffect(() => {
    if (currentDenial) setLastReadDenial({ scope: denialScope, code: currentDenial, dataUpdatedAt: query.dataUpdatedAt })
    else if (readRestored) setLastReadDenial(null)
  }, [currentDenial, query.dataUpdatedAt, readRestored, denialScope])
  const readErrorCode = currentDenial ?? (readRestored ? null : scopedReadDenial?.code)
  const readDenied = readErrorCode === "FORBIDDEN" || readErrorCode === "AUTH_REQUIRED"
  const priorReadDenied = useRef(readDenied)
  if (priorReadDenied.current !== readDenied) { context.current.revision++; priorReadDenied.current = readDenied }
  const mutationScope = { ...clientScope, periodId: selectedPeriodId || resolvedPeriodId, enabled: authorityAvailable && !readDenied }
  const data = !authorityAvailable || contextPending || readDenied || query.data?.actorId !== permissions.user?.id || query.data?.organizationId !== permissions.organizationId || (selectedPeriodId && query.data?.period?.id !== selectedPeriodId) ? null : query.error && query.data ? {
    ...query.data, currentProof: null,
    controls: { ...query.data.controls, certificationAvailable: false, certificationDisabledReason: "Current close evidence requires review." },
  } : query.data
  const runMutation = useRunCloseAssurance(locale, mutationScope)
  const assignMutation = useAssignCloseFinding(locale, mutationScope)
  const commentMutation = useCommentOnCloseFinding(locale, mutationScope)
  const waiverMutation = useCloseWaiver(locale, mutationScope)
  const exportMutation = useExportClosePack(locale, mutationScope)
  const reviewMutation = useUpdateAccountantReview(locale, mutationScope)
  const graphQuery = useCloseEvidenceGraph({
    ...clientScope,
    periodId: selectedPeriodId || data?.period?.id,
    closeRunId: data?.run.id ?? undefined,
    enabled: authorityAvailable && !readDenied && Boolean(data?.period?.id),
  })

  const selectedFinding = useMemo(
    () => data?.findings.find((finding) => finding.id === selectedFindingId) ?? selectedOpenFinding(data?.findings ?? []),
    [data?.findings, selectedFindingId],
  )
  const retainedQuery = useClosePackExports({ ...clientScope, closeRunId: data?.run.id, enabled: authorityAvailable && !readDenied && permissions.hasPermission("accounting.close.export") })
  const exportReadDenied = Boolean(retainedQuery.error)
  useEffect(() => { if (exportReadDenied) setLastExport(null) }, [exportReadDenied])
  useEffect(() => {
    if (!readDenied) return
    setLastExport(null)
    setCommentBody("")
    setWaiverReason("")
    setReviewNotes("")
    setActionError(null)
    setPassword("")
    setNeedsFreshAuth(false)
    setAuthNotice(null)
    returnActionFocus.current = false
  }, [readDenied])
  const allowed = (permission: string) => permissions.permissionState === "ready" && permissions.hasPermission(permission)
  const access = {
    run: allowed("accounting.close.run"),
    assign: allowed("accounting.close.finding.assign"),
    comment: allowed("accounting.close.finding.comment"),
    waiver: allowed("accounting.close.waiver.request"),
    draftExport: allowed("accounting.close.export"),
    certifiedExport: allowed("accounting.close.certify"),
    review: allowed("accounting.close.accountant.review"),
  }
  const canRun = access.run && Boolean(data?.period?.id || selectedPeriodId)
  const canComment = access.comment && Boolean(selectedFinding?.id && data?.run.id && commentBody.trim().length >= 3 && !commentMutation.isPending)
  const canRequestWaiver = access.waiver && Boolean(selectedFinding?.id && waiverReason.trim().length >= 10 && !waiverMutation.request.isPending)
  const canExportDraft = access.draftExport && !exportReadDenied && Boolean(data?.controls.packExportAvailable && data.run.id && !exportMutation.draft.isPending)
  const canExportCertified = access.certifiedExport && !query.error && !exportReadDenied && Boolean(data?.currentProof && data.currentProof.grade !== "blocked" && data.controls.certificationAvailable && data.run.id && !exportMutation.certified.isPending)
  const canUpdateReview = access.review && Boolean(data?.run.id && !reviewMutation.isPending)

  async function withActionError(work: (current: () => boolean) => Promise<void>) {
    if (!authorityAvailable || contextPending || readDenied) return
    const revision = context.current.revision
    const current = () => context.current.mounted && context.current.revision === revision
    returnActionFocus.current = false
    actionTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setActionError(null)
    setAuthNotice(null)
    try {
      await work(current)
    } catch (error) {
      if (!current()) return
      const code = error && typeof error === "object" && "code" in error ? error.code : null
      if (code === "FORBIDDEN" || code === "AUTH_REQUIRED") {
        setLastReadDenial({ scope: denialScope, code, dataUpdatedAt: query.dataUpdatedAt })
      } else if (code === "FRESH_AUTH_REQUIRED") {
        setPassword("")
        setNeedsFreshAuth(true)
      } else setActionError(actionErrorMessage(error, t.errorTitle))
    }
  }

  async function confirmIdentity() {
    if (authPending || !password) return
    const enteredPassword = password
    const revision = context.current.revision
    const current = () => context.current.mounted && context.current.revision === revision
    setPassword("")
    setAuthPending(true)
    setAuthNotice(null)
    try {
      const result = await stepUpWithPasswordAction({ password: enteredPassword })
      if (!current()) return
      returnActionFocus.current = result.success
      setNeedsFreshAuth(!result.success)
      setAuthNotice(result.success ? t.identityVerified : result.code === "RATE_LIMITED" ? t.identityRateLimited : t.identityFailed)
    } catch {
      if (current()) setAuthNotice(t.identityFailed)
    } finally {
      if (current()) setAuthPending(false)
    }
  }

  async function handleRun() {
    if (!canRun) return
    await withActionError(async current => {
      const periodId = selectedPeriodId || data?.period?.id
      if (!periodId) return
      const result = await runMutation.mutateAsync({ periodId })
      if (!current()) return
      setSelectedPeriodId(result.period?.id ?? periodId)
      setSelectedFindingId(selectedOpenFinding(result.findings)?.id ?? null)
    })
  }

  async function handleAssign(findingId: string) {
    if (!access.assign) return
    await withActionError(async () => {
      await assignMutation.mutateAsync({ findingId })
    })
  }

  async function handleComment() {
    if (!canComment) return
    await withActionError(async current => {
      if (!selectedFinding?.id) return
      await commentMutation.mutateAsync({
        findingId: selectedFinding.id,
        closeRunId: data?.run.id ?? undefined,
        body: commentBody,
      })
      if (!current()) return
      setCommentBody("")
    })
  }

  async function handleWaiverRequest() {
    if (!canRequestWaiver) return
    await withActionError(async current => {
      if (!selectedFinding?.id) return
      await waiverMutation.request.mutateAsync({
        findingId: selectedFinding.id,
        reason: waiverReason,
      })
      if (!current()) return
      setWaiverReason("")
    })
  }

  async function handleDraftExport() {
    if (!canExportDraft) return
    await withActionError(async current => {
      if (!data?.run.id) return
      const result = await exportMutation.draft.mutateAsync({ closeRunId: data.run.id })
      if (!current()) return
      setLastExport(result)
      downloadClosePack(result)
    })
  }

  async function handleCertifiedExport() {
    if (!canExportCertified) return
    await withActionError(async current => {
      if (!data?.run.id) return
      const result = await exportMutation.certified.mutateAsync({ closeRunId: data.run.id })
      if (!current()) return
      setLastExport(result)
      downloadClosePack(result)
    })
  }

  async function handleReviewUpdate() {
    if (!canUpdateReview) return
    await withActionError(async current => {
      if (!data?.run.id) return
      await reviewMutation.mutateAsync({
        closeRunId: data.run.id,
        status: reviewStatus,
        decisionNotes: reviewNotes.trim() || undefined,
      })
      if (!current()) return
      setReviewNotes("")
    })
  }
  async function handleRecoverExport(receipt: ClosePackExportReceipt) {
    if (!access.draftExport || exportReadDenied || !receipt.retained) return
    await withActionError(async current => {
      const result = await exportMutation.recover.mutateAsync({ exportId: receipt.exportId, mode: receipt.mode })
      if (!current()) return
      setLastExport(result); downloadClosePack(result)
    })
  }
  if (!authorityAvailable || contextPending) {
    return <Panel title={permissions.permissionState === "loading" || contextPending ? t.loadingTitle : t.accessDenied}>
      <div role="status" className="space-y-3 p-4 text-sm text-[var(--dash-text-soft)]">
        <p>{permissions.permissionState === "loading" || contextPending ? t.loadingBody : t.accessDeniedBody}</p>
        <Button type="button" onClick={() => { void permissions.refreshPermissions(); void query.refetch() }}>{t.retry}</Button>
      </div>
    </Panel>
  }
  if (readDenied) {
    return <Panel title={t.accessDenied}>
      <div role="alert" className="p-4 space-y-3">
        <p className="text-sm text-[var(--dash-text-soft)]">{t.accessDeniedBody}</p>
        <div className="flex flex-wrap gap-3">
          <Button type="button" disabled={query.isFetching} onClick={() => { void query.refetch(); void permissions.refreshPermissions() }}>{t.retry}</Button>
          {readErrorCode === "AUTH_REQUIRED" ? <a className="dashboard-button-secondary inline-flex min-h-11 items-center rounded-lg px-4 focus-visible:outline focus-visible:outline-2" href={`/${locale}/login`}>{t.signInAgain}</a> : null}
        </div>
      </div>
    </Panel>
  }

  if (query.isLoading && !data) {
    return (
      <Panel title={t.loadingTitle} description={t.loadingBody}>
        <div className="flex min-h-[18rem] items-center justify-center p-8 text-center">
          <div>
            <Loader2 className="mx-auto h-8 w-8 animate-spin text-[var(--dash-brand-strong)]" />
            <p className="mt-4 text-sm text-[var(--dash-text-soft)]">{t.loadingBody}</p>
          </div>
        </div>
      </Panel>
    )
  }

  if (!data) {
    const unavailableMessage = readError?.message || initialError || t.errorTitle
    return (
      <Panel title={t.errorTitle} description={unavailableMessage}>
        <div className="flex min-h-[18rem] items-center justify-center p-8 text-center">
          <div className="max-w-md">
            <ShieldAlert className="mx-auto h-9 w-9 text-[var(--dash-danger)]" />
            <p className="mt-3 text-sm leading-6 text-[var(--dash-text-soft)]">
              {unavailableMessage}
            </p>
            <Button type="button" onClick={() => query.refetch()} className="dashboard-button-primary mt-5 h-10 rounded-lg">
              <RefreshCw className="h-4 w-4" />
              {t.retry}
            </Button>
          </div>
        </div>
      </Panel>
    )
  }

  const currentProof = query.error ? null : data.currentProof
  const isBlocked = currentProof?.grade === "blocked" || data.run.status === "BLOCKED"
  const isCertified = currentProof?.grade === "certified" && !currentProof.blockers.length
  const currentLabel = query.error ? t.unavailable : isBlocked ? t.proofReview : currentProof?.grade === "certified" ? t.proofCertified
    : currentProof?.grade === "operational" ? t.proofOperational : t.proofUnverified
  const currentBlockers = currentProof?.blockers.map(item => presentSnapshotBlocker(item, locale)) ?? []
  const periodOptions = data.periods.recentPeriods
  const graph = graphQuery.data

  return (
    <div className="min-w-0 space-y-6">
      <CloseReadinessJourneyPanel data={data} locale={locale} />
      <WorkspaceSectionNavigation label={locale === "fr" ? "Sections de la page" : "Page sections"} items={[
        { id: "close-readiness", label: t.checklist },
        { id: "close-findings", label: t.blockers },
        { id: "close-certification", label: t.controls },
        { id: "close-evidence", label: t.evidence },
      ]} />
      <section aria-label={t.currentProof} className={cn("min-w-0 rounded-lg border p-4 [overflow-wrap:anywhere]", isBlocked ? "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)]" : "border-[var(--dash-border-subtle)]")}>
        <h2 className="text-base font-semibold">{t.currentProof}</h2>
        <p className="mt-2 font-semibold">{currentLabel}</p>
        <p className="mt-2 text-sm leading-6 text-[var(--dash-text-soft)]">{query.error ? t.proofUnavailable : t.proofHistory}</p>
        {currentProof ? <p className="mt-1 text-xs text-[var(--dash-text-soft)]">{t.asOf}: {formatDate(currentProof.checkedAt, locale)}</p> : null}
        {currentBlockers.length ? <ul className="mt-3 space-y-3 text-sm">
          {currentBlockers.map(item => <li key={item.id}><p className="font-semibold">{item.title}</p><p>{item.detail}</p>{item.nextAction ? <p className="mt-1">{item.nextAction}</p> : null}</li>)}
        </ul> : null}
        {query.error ? <Button type="button" className="mt-3" onClick={() => query.refetch()}>{t.retry}</Button> : null}
        {!query.error && currentProof?.assessmentState === "HISTORICAL" ? <Button type="button" className="mt-3" disabled={query.isFetching} onClick={() => query.refetch()}>{t.refreshAssessment}</Button> : null}
      </section>
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
        <MetricTile
          label={t.status}
          value={currentLabel}
          detail={`${t.recordedStatus}${locale === "fr" ? " :" : ":"} ${data.run.status}`}
          icon={isBlocked ? ShieldAlert : ShieldCheck}
          tone={isBlocked ? "danger" : isCertified ? "success" : "warning"}
        />
        <MetricTile
          label={t.recordedReadiness}
          value={`${data.run.readinessScore}%`}
          detail={`${data.summary.passedCount}/${data.summary.checklistCount} gates passed`}
          icon={ClipboardCheck}
          tone="info"
        />
        <MetricTile
          label={t.evidenceCoverage}
          value={data.run.evidenceCoveragePct === null ? "n/a" : `${data.run.evidenceCoveragePct}%`}
          detail={`${data.summary.evidenceCount} ${t.evidenceItems.toLowerCase()}`}
          icon={Link2}
          tone={data.run.evidenceCoveragePct === null ? "warning" : data.run.evidenceCoveragePct >= 90 ? "success" : "warning"}
        />
        <MetricTile
          label={t.recordedControls}
          value={data.run.criticalBlockerCount.toString()}
          detail={`${data.run.highBlockerCount} high severity`}
          icon={data.run.criticalBlockerCount ? XCircle : CheckCircle2}
          tone={data.run.criticalBlockerCount ? "danger" : data.run.highBlockerCount ? "warning" : "info"}
        />
        <MetricTile
          label={t.openFindings}
          value={data.summary.openFindingCount.toString()}
          detail={`${data.summary.findingCount} total findings`}
          icon={AlertTriangle}
          tone={data.summary.openFindingCount ? "warning" : "success"}
        />
        <MetricTile
          label={t.recordedTrust}
          value={data.source.trustLevel}
          detail={`${t.asOf}: ${formatDate(data.source.asOf, locale)}`}
          icon={BookOpenCheck}
          tone="info"
        />
      </div>

      <section
        className={cn(
          "flex min-w-0 flex-col gap-3 rounded-lg border px-4 py-3 lg:flex-row lg:items-center lg:justify-between",
          isBlocked ? "border-[var(--dash-danger)] bg-[var(--dash-danger-soft)]" : isCertified ? "border-[var(--dash-success)] bg-[var(--dash-success-soft)]" : "border-[var(--dash-warning)] bg-[var(--dash-warning-soft)]",
        )}
      >
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              "mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
              isBlocked ? "text-[var(--dash-danger)]" : isCertified ? "text-[var(--dash-success)]" : "text-[var(--dash-warning)]",
            )}
          >
            {isBlocked ? <ShieldAlert className="h-4 w-4" /> : <BadgeCheck className="h-4 w-4" />}
          </span>
          <div className="min-w-0">
            <p className={cn("font-semibold", isBlocked ? "text-[var(--dash-danger)]" : isCertified ? "text-[var(--dash-success)]" : "text-[var(--dash-warning)]")}>
              {currentLabel}
            </p>
            <p className="mt-1 text-sm leading-5 text-[var(--dash-text-soft)]">
              {data.period
                ? `${data.period.name} - ${formatDateOnly(data.period.startDate, locale)} to ${formatDateOnly(data.period.endDate, locale)}`
                : t.noPeriod}
            </p>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <Select value={selectedPeriodId || data.period?.id || ""} onValueChange={setSelectedPeriodId}>
            <SelectTrigger aria-label={t.period} className="h-10 w-full min-w-0 rounded-lg sm:w-64 border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.38)] text-[var(--dash-text)]">
              <SelectValue placeholder={t.period} />
            </SelectTrigger>
            <SelectContent>
              {periodOptions.length ? (
                periodOptions.map((period) => (
                  <SelectItem key={period.id} value={period.id}>
                    {period.name} - {period.status}
                  </SelectItem>
                ))
              ) : (
                <SelectItem value="none" disabled>
                  {t.noPeriod}
                </SelectItem>
              )}
            </SelectContent>
          </Select>
          {data.period?.id && allowed("accounting.audit.read") ? (
            <Button asChild variant="outline" className="dashboard-button-secondary h-auto min-h-10 rounded-lg whitespace-normal text-center">
              <Link
                href={localizePath(`/dashboard/accounting/accountant-portal?${new URLSearchParams({ periodId: data.period.id })}`, locale)}
                prefetch={false}
              >
                <FileSearch className="h-4 w-4" aria-hidden="true" />
                {t.periodEvidence}
              </Link>
            </Button>
          ) : null}
          <Button
            type="button"
            onClick={handleRun}
            disabled={!canRun || runMutation.isPending}
            className="dashboard-button-primary h-10 rounded-lg"
          >
            {runMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileCheck2 className="h-4 w-4" />}
            {runMutation.isPending ? t.running : t.run}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => { void query.refetch(); void permissions.refreshPermissions() }}
            disabled={query.isFetching}
            className="dashboard-button-secondary h-10 rounded-lg"
          >
            {query.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {t.refresh}
          </Button>
        </div>
      </section>

      {!Object.values(access).every(Boolean) ? (
        <p role="status" className="text-sm text-[var(--dash-text-soft)]">
          {permissions.permissionState === "loading"
            ? locale === "fr" ? "Vérification de vos autorisations…" : "Checking your permissions…"
            : permissions.permissionState === "error"
              ? locale === "fr" ? "Vos autorisations n’ont pas pu être vérifiées. Actualisez la page pour réessayer." : "Your permissions could not be verified. Refresh the page to retry."
              : locale === "fr" ? "Certaines actions ne sont pas disponibles avec vos autorisations actuelles. Un administrateur peut vérifier votre accès." : "Some actions are unavailable with your current permissions. An administrator can review your access."}
        </p>
      ) : null}

      {actionError ? <ActionErrorBanner message={actionError} locale={locale} /> : null}
      {needsFreshAuth ? (
        <form aria-label={t.confirmIdentity} aria-busy={authPending} className="rounded-xl border border-[var(--dash-border)] p-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void confirmIdentity() }}>
          <h2 className="font-semibold">{t.confirmIdentity}</h2>
          <p className="text-sm text-[var(--dash-text-soft)]">{t.identityReason}</p>
          <label htmlFor="close-identity-password" className="block text-sm">{t.password}</label>
          <Input id="close-identity-password" ref={passwordInput} type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} disabled={authPending} />
          <Button type="submit" disabled={authPending || !password}>{authPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}{t.verifyIdentity}</Button>
        </form>
      ) : null}
      {authNotice ? <p role="status" aria-live="polite" className="text-sm text-[var(--dash-text-soft)]">{authNotice}</p> : null}

      {hasPartialData(data) ? <PartialDataBanner data={data} locale={locale} /> : null}

      <div
        id="close-readiness"
        data-testid="close-readiness-workspace"
        data-client-ready={isClientReady ? "true" : "false"}
        className="grid min-w-0 scroll-mt-24 gap-5"
      >
        <ChecklistPanel data={data} locale={locale} />
      </div>

      <section id="close-findings" className="min-w-0 scroll-mt-24">
        <FindingsPanel
          data={data}
          locale={locale}
          selectedFindingId={selectedFinding?.id ?? null}
          commentBody={commentBody}
          waiverReason={waiverReason}
          isAssigning={assignMutation.isPending}
          isCommenting={commentMutation.isPending}
          isRequestingWaiver={waiverMutation.request.isPending}
          canComment={canComment}
          canRequestWaiver={canRequestWaiver}
          canAssign={access.assign}
          onSelectFinding={setSelectedFindingId}
          onAssign={handleAssign}
          onCommentBodyChange={setCommentBody}
          onWaiverReasonChange={setWaiverReason}
          onComment={handleComment}
          onRequestWaiver={handleWaiverRequest}
        />
      </section>

      {data.period && <CloseEvidenceWorkflowPanel key={data.period.id} periodId={data.period.id} locale={locale} />}

      <div id="close-certification" data-testid="close-certification-row" className="grid min-w-0 scroll-mt-24 gap-4 2xl:grid-cols-3">
        <ControlsPanel data={data} locale={locale} />
        <AccountantReviewPanel
          data={data}
          locale={locale}
          status={reviewStatus}
          notes={reviewNotes}
          canUpdate={canUpdateReview}
          isSaving={reviewMutation.isPending}
          onStatusChange={setReviewStatus}
          onNotesChange={setReviewNotes}
          onSave={handleReviewUpdate}
        />
        <ClosePackExportPanel
          data={data}
          locale={locale}
          lastExport={exportReadDenied ? null : lastExport}
          receipts={exportReadDenied ? [] : retainedQuery.data ?? []}
          receiptsLoading={retainedQuery.isFetching}
          receiptsError={exportReadDenied}
          canRecover={access.draftExport}
          isRecovering={exportMutation.recover.isPending}
          onRecover={handleRecoverExport}
          canExportDraft={canExportDraft}
          canExportCertified={canExportCertified}
          isExportingDraft={exportMutation.draft.isPending}
          isExportingCertified={exportMutation.certified.isPending}
          onDraftExport={handleDraftExport}
          onCertifiedExport={handleCertifiedExport}
        />
      </div>

      <div id="close-evidence" className="grid min-w-0 scroll-mt-24 gap-4">
        <EvidencePanel data={data} locale={locale} />
        <ProvenancePanel data={data} locale={locale} graph={graph} graphLoading={graphQuery.isFetching} />
      </div>
    </div>
  )
}

function ActionErrorBanner({ message, locale }: { message: string; locale: Locale }) {
  const t = copy[locale]

  return (
    <section role="alert" className="rounded-lg border border-[var(--dash-danger)] bg-[var(--dash-danger-soft)] px-4 py-3 text-[var(--dash-text)]">
      <div className="flex min-w-0 items-start gap-3">
        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-[var(--dash-danger)]" aria-hidden="true" />
        <div className="min-w-0">
          <p className="font-semibold text-[var(--dash-danger)]">{t.actionErrorTitle}</p>
          <p className="mt-1 break-words text-sm leading-5 text-[var(--dash-text-soft)]">{message}</p>
        </div>
      </div>
    </section>
  )
}

function PartialDataBanner({ data, locale }: { data: CloseAssuranceDashboardData; locale: Locale }) {
  const t = copy[locale]
  const unavailableSources = data.provenance
    .filter((item) => item.provenance === "UNAVAILABLE")
    .map((item) => item.label)
    .slice(0, 4)

  return (
    <section data-testid="close-partial-data-state" className="rounded-lg border border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] px-4 py-3 text-[var(--dash-text)]">
      <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[var(--dash-warning)]" aria-hidden="true" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-semibold text-[var(--dash-warning)]">{t.partialData}</p>
              <Badge variant="outline" className={cn("rounded-md", statusClass(data.source.provenance))}>
                {data.source.provenance}
              </Badge>
            </div>
            <p className="mt-1 text-sm leading-5 text-[var(--dash-text-soft)]">{t.partialDataDescription}</p>
            {unavailableSources.length ? (
              <p className="mt-2 text-xs leading-5 text-[var(--dash-text-faint)]">
                {unavailableSources.join(", ")}
              </p>
            ) : null}
          </div>
        </div>
        <Badge variant="outline" className="w-fit rounded-md border-[var(--dash-warning)] bg-[rgba(12,20,24,0.18)] text-[var(--dash-warning)]">
          {data.summary.unavailableCount} {t.unavailableGates}
        </Badge>
      </div>
    </section>
  )
}

function ChecklistPanel({ data, locale }: { data: CloseAssuranceDashboardData; locale: Locale }) {
  const t = copy[locale]

  return (
    <Panel title={t.checklist} description={t.checklistDescription}>
      <div data-testid="close-readiness-checklist" className="divide-y divide-[var(--dash-border-subtle)]">
        {data.checklist.map((item) => (
          <div key={item.key} className="grid gap-3 px-4 py-3 lg:grid-cols-[minmax(0,0.8fr)_auto_minmax(0,1.1fr)] lg:items-center">
            <div className="min-w-0">
              <p className="font-medium text-[var(--dash-text)]">{item.label}</p>
              <p className="mt-1 text-xs text-[var(--dash-text-faint)]">{item.domain}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline" className={cn("w-fit rounded-md", statusClass(item.status))}>
                {item.status}
              </Badge>
              <Badge variant="outline" className={cn("w-fit rounded-md", statusClass(item.severity))}>
                {item.severity}
              </Badge>
            </div>
            <div className="min-w-0">
              <p className="text-sm leading-5 text-[var(--dash-text-soft)]">{item.detail}</p>
              <p className="mt-1 text-xs leading-5 text-[var(--dash-text-faint)]">
                {item.evidenceCount} {t.evidenceItems.toLowerCase()} - {item.sourceService}
              </p>
              {item.blockerReason ? <p className="mt-1 text-xs leading-5 text-[var(--dash-warning)]">{item.blockerReason}</p> : null}
            </div>
          </div>
        ))}
      </div>
    </Panel>
  )
}

function FindingsPanel({
  data,
  locale,
  selectedFindingId,
  commentBody,
  waiverReason,
  isAssigning,
  isCommenting,
  isRequestingWaiver,
  canComment,
  canRequestWaiver,
  canAssign,
  onSelectFinding,
  onAssign,
  onCommentBodyChange,
  onWaiverReasonChange,
  onComment,
  onRequestWaiver,
}: {
  data: CloseAssuranceDashboardData
  locale: Locale
  selectedFindingId: string | null
  commentBody: string
  waiverReason: string
  isAssigning: boolean
  isCommenting: boolean
  isRequestingWaiver: boolean
  canComment: boolean
  canRequestWaiver: boolean
  canAssign: boolean
  onSelectFinding: (findingId: string | null) => void
  onAssign: (findingId: string) => Promise<void>
  onCommentBodyChange: (value: string) => void
  onWaiverReasonChange: (value: string) => void
  onComment: () => Promise<void>
  onRequestWaiver: () => Promise<void>
}) {
  const t = copy[locale]
  const selectedFinding = data.findings.find((finding) => finding.id === selectedFindingId) ?? null

  return (
    <Panel title={t.blockers} description={t.blockersDescription}>
      <AccountingDataTable
        caption={t.blockers}
        locale={locale === "fr" ? "fr" : "en"}
        emptyMessage={data.currentProof?.blockers.length || !data.currentProof ? t.noFindingRows : t.noBlockers}
        contract={accountingCloseFindingsTableContract}
        scopeFilters={data.period?.id ? { periodId: [data.period.id] } : {}}
        columns={[
          { label: t.status },
          { label: t.detail },
          { label: t.source },
          { label: t.owner },
          { label: t.action },
        ]}
        rows={data.findings.map((finding) => {
          return {
            id: finding.id ?? `${finding.sourceType}-${finding.title}`,
            searchText: [
              finding.status,
              finding.severity,
              finding.title,
              finding.detail,
              finding.domain,
              finding.sourceService,
              finding.sourceType,
              finding.ownerId,
              finding.assignedAt,
            ]
              .filter((value) => value !== null && value !== undefined)
              .join(" "),
            cells: [
              <div key="cell-0">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="outline" className={cn("rounded-md", statusClass(finding.status))}>
                    {finding.status}
                  </Badge>
                  <Badge variant="outline" className={cn("rounded-md", statusClass(finding.severity))}>
                    {finding.severity}
                  </Badge>
                </div>
              </div>,
              <div key="cell-1">
                <p className="font-medium text-[var(--dash-text)]">{finding.title}</p>
                <p className="mt-1 text-xs leading-5 text-[var(--dash-text-soft)]">{finding.detail}</p>
              </div>,
              <div key="cell-2" className="text-xs leading-5 text-[var(--dash-text-soft)]">
                {finding.domain}
                <span className="block max-w-[16rem] truncate text-[var(--dash-text-faint)]">
                  {finding.sourceService}
                </span>
                <span className="block max-w-[16rem] truncate text-[var(--dash-text-faint)]">
                  {finding.sourceType || "-"}
                </span>
              </div>,
              <div key="cell-3" className="max-w-[12rem] truncate text-[var(--dash-text-soft)]">
                {finding.ownerId || t.notSet}
                {finding.assignedAt ? (
                  <span className="block text-xs text-[var(--dash-text-faint)]">
                    {formatDate(finding.assignedAt, locale)}
                  </span>
                ) : null}
              </div>,
              <div key="cell-4">
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={
                      !canAssign ||
                      !finding.id ||
                      isAssigning ||
                      ["RESOLVED", "WAIVED_WITH_APPROVAL"].includes(finding.status)
                    }
                    onClick={() => finding.id && onAssign(finding.id)}
                    className="dashboard-button-secondary rounded-lg"
                  >
                    {isAssigning ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserCheck className="h-4 w-4" />}
                    {t.assignToMe}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!finding.id}
                    onClick={() => onSelectFinding(finding.id)}
                    className="dashboard-button-secondary rounded-lg"
                  >
                    <MessageSquarePlus className="h-4 w-4" />
                    {t.inspectFinding}
                  </Button>
                </div>
              </div>,
            ],
          }
        })}
      />

      <div className="grid gap-4 border-t border-[var(--dash-border-subtle)] p-4 lg:grid-cols-2">
        <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-4">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-semibold text-[var(--dash-text)]">{t.comments}</p>
              <p className="mt-1 break-words text-xs text-[var(--dash-text-faint)]">{selectedFinding?.title || t.noFindingRows}</p>
            </div>
            <Badge variant="outline" className={cn("rounded-md", data.run.id ? statusClass("OPEN") : statusClass("UNAVAILABLE"))}>
              {data.run.id ? t.persisted : t.livePreview}
            </Badge>
          </div>
          <Textarea
            aria-label={t.comments}
            value={commentBody}
            onChange={(event) => onCommentBodyChange(event.target.value)}
            placeholder={t.commentPlaceholder}
            disabled={!selectedFinding?.id || !data.run.id}
            className="min-h-28 border-[var(--dash-border-subtle)] bg-[rgba(3,7,10,0.42)] text-[var(--dash-text)] placeholder:text-[var(--dash-text-faint)]"
          />
          <Button
            type="button"
            onClick={onComment}
            disabled={!canComment}
            className="dashboard-button-primary mt-3 h-10 rounded-lg"
          >
            {isCommenting ? <Loader2 className="h-4 w-4 animate-spin" /> : <MessageSquarePlus className="h-4 w-4" />}
            {t.addComment}
          </Button>
        </div>

        <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-4">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-semibold text-[var(--dash-text)]">{t.requestWaiver}</p>
              <p className="mt-1 break-words text-xs text-[var(--dash-text-faint)]">{selectedFinding?.title || t.noFindingRows}</p>
            </div>
            <Badge variant="outline" className={cn("rounded-md", statusClass("IN_REVIEW"))}>
              SoD
            </Badge>
          </div>
          <Textarea
            aria-label={t.requestWaiver}
            value={waiverReason}
            onChange={(event) => onWaiverReasonChange(event.target.value)}
            placeholder={t.waivePlaceholder}
            disabled={!selectedFinding?.id || ["RESOLVED", "WAIVED_WITH_APPROVAL"].includes(selectedFinding.status)}
            className="min-h-28 border-[var(--dash-border-subtle)] bg-[rgba(3,7,10,0.42)] text-[var(--dash-text)] placeholder:text-[var(--dash-text-faint)]"
          />
          <Button
            type="button"
            onClick={onRequestWaiver}
            disabled={!canRequestWaiver}
            className="dashboard-button-primary mt-3 h-10 rounded-lg"
          >
            {isRequestingWaiver ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            {t.requestWaiver}
          </Button>
        </div>
      </div>

      <div className="border-t border-[var(--dash-border-subtle)] p-4">
        {data.comments.length ? (
          <div className="grid gap-2">
            {data.comments.slice(0, 6).map((comment) => (
              <div key={comment.id} className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{comment.authorId || t.notSet}</p>
                  <span className="text-xs text-[var(--dash-text-faint)]">{formatDate(comment.createdAt, locale)}</span>
                </div>
                <p className="mt-2 text-sm leading-5 text-[var(--dash-text-soft)]">{comment.body}</p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-[var(--dash-text-soft)]">{t.noComments}</p>
        )}
      </div>
    </Panel>
  )
}

function EvidencePanel({ data, locale }: { data: CloseAssuranceDashboardData; locale: Locale }) {
  const t = copy[locale]

  return (
    <Panel title={t.evidence} description={t.evidenceDescription}>
      <AccountingDataTable
        caption={t.evidence}
        locale={locale === "fr" ? "fr" : "en"}
        emptyMessage={t.noEvidence}
        contract={accountingCloseEvidenceTableContract}
        scopeFilters={data.period?.id ? { periodId: [data.period.id] } : {}}
        columns={[
          { label: t.evidenceId },
          { label: t.evidenceType },
          { label: t.source },
          { label: t.evidencePeriod },
          { label: t.status },
          { label: t.evidenceItems, className: "text-right" },
          { label: t.hash },
        ]}
        rows={data.evidenceItems.map((item, index) => {
          const evidenceId =
            item.id ?? item.sourceId ?? `${item.evidenceType}-${item.sourceTable ?? "source"}-${index}`
          return {
            id: evidenceId,
            searchText: [
              evidenceId,
              item.evidenceType,
              item.sourceLabel,
              item.sourceTable,
              item.sourceType,
              item.unavailableReason,
              formatDate(item.sourceDate, locale),
              item.available ? t.available : t.unavailable,
              item.provenance,
              item.sourceHash,
            ]
              .filter((value) => value !== null && value !== undefined)
              .join(" "),
            cells: [
              <div key="cell-0" className="font-medium text-[var(--dash-text)]">
                {evidenceId}
              </div>,
              <div key="cell-1" className="text-[var(--dash-text-soft)]">
                {item.evidenceType}
              </div>,
              <div key="cell-2" className="max-w-[22rem] text-[var(--dash-text-soft)]">
                <p className="font-medium text-[var(--dash-text)]">{item.sourceLabel}</p>
                <p className="mt-1 text-xs leading-5 text-[var(--dash-text-faint)]">
                  {item.sourceTable || item.sourceType || t.notSet}
                </p>
                {item.unavailableReason ? (
                  <p className="mt-1 text-xs leading-5 text-[var(--dash-warning)]">{item.unavailableReason}</p>
                ) : null}
              </div>,
              <div key="cell-3" className="whitespace-nowrap text-[var(--dash-text-soft)]">
                {formatDate(item.sourceDate, locale)}
              </div>,
              <div key="cell-4">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="outline" className={cn("rounded-md", evidenceClass(item.available))}>
                    {item.available ? t.available : t.unavailable}
                  </Badge>
                  <Badge variant="outline" className={cn("rounded-md", provenanceClass(item.provenance))}>
                    {item.provenance}
                  </Badge>
                </div>
              </div>,
              <div key="cell-5" className="text-right tabular-nums text-[var(--dash-text-soft)]">
                1
              </div>,
              <div key="cell-6" className="max-w-[16rem] text-xs text-[var(--dash-text-faint)]">
                <span className="block truncate">{item.sourceHash || t.notSet}</span>
              </div>,
            ],
          }
        })}
      />
    </Panel>
  )
}

function ProvenancePanel({
  data,
  locale,
  graph,
  graphLoading,
}: {
  data: CloseAssuranceDashboardData
  locale: Locale
  graph: ReturnType<typeof useCloseEvidenceGraph>["data"]
  graphLoading: boolean
}) {
  const t = copy[locale]

  return (
    <div className="space-y-5">
      <Panel title={t.provenance} description={t.provenanceDescription}>
        <div className="divide-y divide-[var(--dash-border-subtle)]">
          {data.provenance.map((item) => (
            <div key={item.label} className="grid gap-3 px-4 py-3 lg:grid-cols-[minmax(0,0.8fr)_auto_minmax(0,1fr)] lg:items-center">
              <div className="min-w-0">
                <p className="font-medium text-[var(--dash-text)]">{item.label}</p>
                <p className="mt-1 text-xs text-[var(--dash-text-faint)]">{item.periodStatus}</p>
              </div>
              <Badge variant="outline" className={cn("w-fit rounded-md", provenanceClass(item.provenance))}>
                {item.provenance}
              </Badge>
              <div className="min-w-0 text-xs leading-5 text-[var(--dash-text-soft)]">
                <p>{formatDate(item.asOf, locale)}</p>
                <p className="mt-1">{item.sourceTables.join(", ")}</p>
                {item.reason ? <p className="mt-1 text-[var(--dash-warning)]">{item.reason}</p> : null}
              </div>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title={t.graph} description={t.graphDescription}>
        <div className="grid gap-3 p-4 sm:grid-cols-2">
          <MetricTile
            label={t.nodes}
            value={graphLoading && !graph ? "..." : (graph?.nodes.length ?? 0).toString()}
            detail={graph?.source.closeRunId || t.livePreview}
            icon={Layers3}
            tone={graph?.nodes.length ? "brand" : "warning"}
          />
          <MetricTile
            label={t.edges}
            value={graphLoading && !graph ? "..." : (graph?.edges.length ?? 0).toString()}
            detail={graph ? formatDate(graph.source.asOf, locale) : t.emptyGraph}
            icon={GitBranch}
            tone={graph?.edges.length ? "info" : "warning"}
          />
        </div>
      </Panel>
    </div>
  )
}

function AccountantReviewPanel({
  data,
  locale,
  status,
  notes,
  canUpdate,
  isSaving,
  onStatusChange,
  onNotesChange,
  onSave,
}: {
  data: CloseAssuranceDashboardData
  locale: Locale
  status: PortalReviewStatus
  notes: string
  canUpdate: boolean
  isSaving: boolean
  onStatusChange: (status: PortalReviewStatus) => void
  onNotesChange: (value: string) => void
  onSave: () => Promise<void>
}) {
  const t = copy[locale]
  const latestReview = data.reviews[0] ?? null

  return (
    <Panel title={t.accountantReview} description={t.accountantReviewDescription}>
      <div className="grid gap-3 p-4">
        <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{t.latestReview}</p>
            <Badge variant="outline" className={cn("rounded-md", statusClass(latestReview?.status ?? "OPEN"))}>
              {latestReview?.status ?? "OPEN"}
            </Badge>
          </div>
          <p className="mt-2 text-sm leading-5 text-[var(--dash-text-soft)]">
            {latestReview?.decisionNotes || t.noComments}
          </p>
          <p className="mt-2 text-xs text-[var(--dash-text-faint)]">
            {latestReview ? `${latestReview.reviewerId || t.notSet} - ${formatDate(latestReview.reviewedAt ?? latestReview.createdAt, locale)}` : t.reviewUnavailable}
          </p>
        </div>

        <div className="grid gap-2">
          <label className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]" htmlFor="close-review-status">
            {t.reviewStatus}
          </label>
          <Select value={status} onValueChange={(value) => onStatusChange(value as PortalReviewStatus)} disabled={!data.run.id || isSaving}>
            <SelectTrigger id="close-review-status" aria-label={t.reviewStatus} className="h-10 rounded-lg border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.38)] text-[var(--dash-text)]">
              <SelectValue placeholder={t.reviewStatus} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="READY_TO_CLOSE">{t.reviewReady}</SelectItem>
              <SelectItem value="CHANGES_REQUESTED">{t.reviewChangesRequested}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <label htmlFor="close-review-notes" className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">
          {t.reviewNotes}
        </label>
        <Textarea
          id="close-review-notes"
          value={notes}
          onChange={(event) => onNotesChange(event.target.value)}
          placeholder={t.reviewPlaceholder}
          disabled={!data.run.id || isSaving}
          className="min-h-28 border-[var(--dash-border-subtle)] bg-[rgba(3,7,10,0.42)] text-[var(--dash-text)] placeholder:text-[var(--dash-text-faint)]"
        />
        <Button
          type="button"
          onClick={onSave}
          disabled={!canUpdate}
          className="dashboard-button-primary h-10 rounded-lg"
        >
          {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookOpenCheck className="h-4 w-4" />}
          {isSaving ? t.savingReview : t.saveReview}
        </Button>
        {!data.run.id ? <p className="text-xs leading-5 text-[var(--dash-warning)]">{t.reviewUnavailable}</p> : null}
      </div>
    </Panel>
  )
}

function ClosePackExportPanel({
  data,
  locale,
  lastExport,
  canExportDraft,
  canExportCertified,
  isExportingDraft,
  isExportingCertified,
  onDraftExport,
  onCertifiedExport,
  receipts,
  receiptsLoading,
  receiptsError,
  canRecover,
  isRecovering,
  onRecover,
}: {
  data: CloseAssuranceDashboardData
  locale: Locale
  lastExport: ClosePackExportResult | null
  canExportDraft: boolean
  canExportCertified: boolean
  isExportingDraft: boolean
  isExportingCertified: boolean
  onDraftExport: () => Promise<void>
  onCertifiedExport: () => Promise<void>
  receipts: ClosePackExportReceipt[]
  receiptsLoading: boolean
  receiptsError: boolean
  canRecover: boolean
  isRecovering: boolean
  onRecover: (receipt: ClosePackExportReceipt) => Promise<void>
}) {
  const t = copy[locale]
  const rawDisabledReason = data.run.id
    ? data.controls.certificationDisabledReason ?? data.controls.packExportDisabledReason
    : t.runRequired
  const certificationRecorded = data.currentProof?.assessmentState === "CURRENT"
    && data.currentProof.grade === "certified" && !data.currentProof.blockers.length
  const disabledReason = certificationRecorded ? t.certificationRecordedReason
    : rawDisabledReason === "Current close evidence requires review." ? t.currentProofReviewReason : rawDisabledReason

  return (
    <Panel title={t.packExport} description={t.packExportDescription}>
      <div className="grid gap-3 p-4">
        <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--dash-text)]">{t.systemCertifiedNotice}</p>
              <p className="mt-1 text-xs leading-5 text-[var(--dash-text-soft)]">{disabledReason}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline" className={cn("rounded-md", statusClass(data.controls.packExportAvailable ? "READY" : "UNAVAILABLE"))}>
                {data.controls.packExportAvailable ? t.available : t.unavailable}
              </Badge>
              <Badge variant="outline" className={cn("rounded-md", statusClass(certificationRecorded || data.controls.certificationAvailable ? "READY" : "UNAVAILABLE"))}>
                {certificationRecorded ? t.certificationRecorded : data.controls.certificationAvailable ? t.certificationReady : t.certifiedBlocked}
              </Badge>
            </div>
          </div>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          <Button
            type="button"
            onClick={onDraftExport}
            disabled={!canExportDraft}
            className="dashboard-button-primary h-10 rounded-lg"
          >
            {isExportingDraft ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {isExportingDraft ? t.exporting : t.exportDraft}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={onCertifiedExport}
            disabled={!canExportCertified}
            className="dashboard-button-secondary h-10 rounded-lg"
          >
            {isExportingCertified ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            {isExportingCertified ? t.exporting : t.exportCertified}
          </Button>
        </div>

        {lastExport ? (
          <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{t.lastExport}</p>
              <Badge variant="outline" className={cn("rounded-md", statusClass("WARNING"))}>
                {lastExport.historicalNotice || lastExport.replayed ? t.historicalExport : lastExport.mode}
              </Badge>
            </div>
            {lastExport.historicalNotice ? <p className="mt-3 text-xs text-[var(--dash-text-soft)]">{t.retainedExportsDescription}</p> : null}
            <dl className="mt-3 grid gap-2 text-sm">
              <div className="min-w-0">
                <dt className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{t.documentDigest}</dt>
                <dd className="mt-1 break-all text-[var(--dash-text-soft)]">{lastExport.documentDigest}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{t.hash}</dt>
                <dd className="mt-1 break-all text-[var(--dash-text-soft)]">{lastExport.contentHash}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{t.watermark}</dt>
                <dd className="mt-1 break-all text-[var(--dash-text-soft)]">{lastExport.watermarkId}</dd>
              </div>
            </dl>
          </div>
        ) : null}
        {canRecover ? <section aria-label={t.retainedExports} className="rounded-lg border border-[var(--dash-border-subtle)] p-3">
          <h3 className="text-sm font-semibold text-[var(--dash-text)]">{t.retainedExports}</h3>
          <p className="mt-1 text-xs leading-5 text-[var(--dash-text-soft)]">{t.retainedExportsDescription}</p>
          {receiptsError ? <p role="alert" className="mt-3 text-sm text-[var(--dash-warning)]">{t.retainedFailed}</p>
            : receiptsLoading ? <p role="status" className="mt-3 text-sm text-[var(--dash-text-soft)]">{t.loadingBody}</p>
              : receipts.length ? <ul className="mt-3 space-y-3">{receipts.map(receipt => <li key={receipt.exportId} className="space-y-2 border-t border-[var(--dash-border-subtle)] pt-3">
                <p className="text-sm text-[var(--dash-text)]">{t.historicalExport} · {receipt.mode} · {formatDate(receipt.exportedAt, locale)}</p>
                <p className="break-all text-xs text-[var(--dash-text-soft)]">{t.documentDigest}: {receipt.documentDigest ?? t.unavailable}</p>
                {receipt.retained ? <Button type="button" variant="outline" className="min-h-11 whitespace-normal" disabled={isRecovering} onClick={() => { void onRecover(receipt) }}>
                  {isRecovering ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}{t.recoverExport}
                </Button> : <p className="text-xs text-[var(--dash-warning)]">{t.retainedUnavailable}</p>}
              </li>)}</ul> : <p className="mt-3 text-sm text-[var(--dash-text-soft)]">{t.retainedEmpty}</p>}
        </section> : null}
      </div>
    </Panel>
  )
}

function ControlsPanel({ data, locale }: { data: CloseAssuranceDashboardData; locale: Locale }) {
  const t = copy[locale]

  return (
    <Panel title={t.controls}>
      <div className="grid gap-3 p-4">
        <ControlFact
          icon={UserCheck}
          label={t.assignToMe}
          value={data.controls.assignmentRequiresPermission}
          ok
        />
        <ControlFact
          icon={ShieldCheck}
          label={t.requiresFreshAuth}
          value="accounting.close.waiver.approve"
          ok={data.controls.waiverApprovalRequiresFreshAuth}
        />
        <ControlFact
          icon={FileCheck2}
          label={t.certificationDisabled}
          value={data.controls.certificationAvailable ? "enabled" : "disabled"}
          ok={data.controls.certificationAvailable}
        />
        <ControlFact
          icon={Link2}
          label={t.exportDisabled}
          value={data.controls.packExportDisabledReason}
          ok={data.controls.packExportAvailable}
        />
        <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-3">
          <p className="text-xs font-semibold uppercase text-[var(--dash-text-faint)]">{t.sourceTables}</p>
          <p className="mt-2 text-sm leading-5 text-[var(--dash-text-soft)]">{data.source.sourceTables.join(", ")}</p>
        </div>
      </div>
    </Panel>
  )
}

function ControlFact({
  icon: Icon,
  label,
  value,
  ok,
}: {
  icon: LucideIcon
  label: string
  value: string
  ok: boolean
}) {
  return (
    <div className="rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.28)] p-3">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Icon className="h-4 w-4 shrink-0 text-[var(--dash-brand-strong)]" />
          <span className="min-w-0 text-xs font-semibold uppercase leading-4 text-[var(--dash-text-faint)]">{label}</span>
        </div>
        <Badge variant="outline" className={cn("rounded-md", ok ? statusClass("READY") : statusClass("UNAVAILABLE"))}>
          {ok ? "on" : "off"}
        </Badge>
      </div>
      <p className="mt-2 break-words text-sm leading-5 text-[var(--dash-text-soft)]">{value}</p>
    </div>
  )
}
