"use client"

import "./pos-workspace.css"

import { useEffect, useMemo, useRef, useState } from "react"
import { readPendingSale, removePendingSale, savePendingSale, type PendingSale } from "@/lib/pos/pending-sale"
import { usePOSCheckoutLifecycle } from "@/hooks/posHooks/usePOSCheckoutLifecycle"
import { usePOSWhatsAppReceipt } from "@/hooks/posHooks/usePOSWhatsAppReceipt"
import { retainLegacyPOSCheckoutAction } from "@/actions/pos/checkout.actions"
import type { getPOSSaleCommitStatus } from "@/services/pos/pos.service"
import { useLocale, useTranslations } from "next-intl"
import Link from "next/link"
import { usePermissions } from "@/hooks/usePermissions"
import { DashboardErrorState } from "@/components/dashboard/DashboardErrorState"
import { DashboardRouteState } from "@/components/dashboard/DashboardRouteState"
import {
  AlertTriangle,
  Banknote,
  Barcode,
  Boxes,
  CheckCircle2,
  Clock,
  ClipboardList,
  CreditCard,
  ImageIcon,
  LayoutGrid,
  List,
  Monitor,
  PackageCheck,
  PauseCircle,
  Plus,
  Receipt,
  Search,
  Smartphone,
  Star,
  Trash2,
  UserRound,
  UsersRound,
  Wallet,
  Wifi,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ButtonProps } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { POSCatalogCard } from "@/components/pos/POSCatalogCard"
import { POSCheckoutShell } from "@/components/pos/POSCheckoutShell"
import { POSReturns } from "@/components/pos/POSReturns"
import { POSReceiptPrintLink, POSReceiptReprintForm } from "@/components/pos/POSReceiptPrintLink"
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Textarea } from "@/components/ui/textarea"
import { useNotifications } from "@/components/notifications/NotificationProvider"
import { OfflineSyncStatusStrip } from "@/components/pos/offline/OfflineSyncStatusStrip"
import { LocalOfflineRecovery, localOfflineCopy } from "@/components/pos/offline/LocalOfflineRecovery"
import { assertNoLocalOfflineWork } from "@/lib/pos/offline-local-queue"
import type { POSRecoveryRegister } from "@/lib/pos/offline-recovery-navigation"
import { ReceiptTokenHistoryPanel, type ReceiptTokenSaleSearchItem } from "@/components/pos/ReceiptTokenHistoryPanel"
import { ReceiptTokenControlStrip, type ReceiptTokenControlItem } from "@/components/pos/ReceiptTokenControlStrip"
import { currencyFractionDigits } from "@/lib/i18n/organization-money"
import { cn } from "@/lib/utils"
import type { ReceiptChannel } from "@/services/pos/receipt-channels"
import {
  useActivePOSCart,
  useActivePOSShift,
  useAddPOSCartLine,
  useClosePOSShift,
  useCommitPOSSale,
  usePOSSaleCommitStatus,
  useCurrentUserPOSShift,
  useOpenPOSShift,
  usePOSCatalog,
  usePOSCustomers,
  usePOSLocations,
  usePOSTerminals,
  usePublicReceiptAccessTokens,
  usePublicReceiptSalesSearch,
  usePublicReceiptTokenManagementCapability,
  useRemovePOSCartLine,
  useRevokePublicReceiptAccessToken,
  useUpdatePOSCartLine,
} from "@/hooks/posHooks/usePosOperations"

type ActionResponse<T> = { success: true; data: T; error: null } | { success: false; data: null; error: string }

type TenderMethod = "CASH" | "CARD" | "MOBILE_MONEY" | "BANK_TRANSFER" | "STORE_CREDIT" | "ON_ACCOUNT"

type CatalogView = "all" | "favorites" | "recent"

type CommitSaleResult = {
  clientCommitId: string
  resultSchemaVersion: 1
  replayed: boolean
  saleId: string
  orderNumber: string
  status: string
  paymentStatus: string
  total: number
  amountPaid: number
  onAccountAmount: number
  changeDue: number
  accountingMovements?: {
    saleJournalEntry: {
      id: string
      entryNumber: string
      postingBatchId?: string | null
    }
    paymentJournalEntries: Array<{
      id: string
      entryNumber: string
    }>
    entries: Array<{
      account: string
      debit: number
      credit: number
    }>
    totalDebits: number
    totalCredits: number
  }
  fiscalDocument?: {
    id: string
    status: string
    authorityChannel: string | null
  } | null
  receipt?: ({ digitalReceiptUrl?: string | null } & Record<string, unknown>) | null
  receiptStatus?: "READY" | "RETRY_REQUIRED"
  delivery: {
    channel: ReceiptChannel
    status: string
    message: string
    digitalReceiptUrl?: string | null
  } | null
}

type CatalogItem = {
  id: string
  sku: string
  barcode: string | null
  nameEn: string
  nameFr: string | null
  thumbnail: string | null
  sellingPrice: number
  trackInventory: boolean
  brand?: { nameEn: string; nameFr: string | null } | null
  category?: { id: string; titleEn: string; titleFr: string | null } | null
  stock: {
    quantityOnHand: number
    quantityAvailable: number
    reorderPoint: number
    status: string
  }
}

type POSCustomer = {
  id: string
  name: string
  code: string | null
  email: string | null
  phone: string | null
  creditLimit: number | null
  isActive: boolean
  totalOrders: number
  totalRevenue: number
}

type TenderLineState = {
  id: string
  method: TenderMethod
  amount: string
  paymentTransactionId: string
}

type TenderPreview = {
  tenders: Array<{ method: TenderMethod; amount: number; paymentTransactionId?: string }>
  totalTendered: number
  paid: number
  due: number
  change: number
  hasNonCashOverpay: boolean
}

function unwrap<T>(response: ActionResponse<T> | undefined | null, fallback: T): T {
  return response?.success ? response.data : fallback
}

function firstLocationId(locations: Array<{ id: string; isDefault?: boolean }>) {
  return locations.find((location) => location.isDefault)?.id || locations[0]?.id || ""
}

function localizedName(entity: { nameEn?: string; nameFr?: string | null; titleEn?: string; titleFr?: string | null }, locale: string) {
  if (locale === "fr") return entity.nameFr || entity.titleFr || entity.nameEn || entity.titleEn || ""
  return entity.nameEn || entity.titleEn || entity.nameFr || entity.titleFr || ""
}

function customerInitials(name: string) {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "C"
}

function uniqueTenderAmounts(amounts: number[]) {
  return Array.from(new Set(amounts.map((amount) => Number(amount.toFixed(2))).filter((amount) => Number.isFinite(amount) && amount > 0)))
}

function cashTenderOptions(total: number) {
  if (total <= 0) return []

  return uniqueTenderAmounts([
    total,
    Math.ceil(total / 5) * 5,
    Math.ceil(total / 10) * 10,
    Math.ceil(total / 20) * 20,
    Math.ceil(total / 50) * 50,
  ]).slice(0, 4)
}

function createTenderLine(method: TenderMethod = "CASH", amount = ""): TenderLineState {
  return {
    id: `tender-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    method,
    amount,
    paymentTransactionId: "",
  }
}

function isElectronicTenderMethod(method: TenderMethod) {
  return method === "CARD" || method === "MOBILE_MONEY" || method === "BANK_TRANSFER"
}

function parseTenderAmount(value: string) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function previewTenders(lines: TenderLineState[], total: number): TenderPreview {
  const normalizedLines = lines
    .map((line) => ({
      method: line.method,
      amount: lines.length === 1 && line.amount.trim() === "" ? total : parseTenderAmount(line.amount),
      paymentTransactionId: line.paymentTransactionId.trim() || undefined,
    }))
    .filter((line) => line.amount > 0)

  let remaining = total
  let change = 0
  let paid = 0
  let hasNonCashOverpay = false

  for (const line of normalizedLines) {
    if (remaining <= 0) {
      if (line.method !== "CASH") hasNonCashOverpay = true
      change += line.method === "CASH" ? line.amount : 0
      continue
    }

    if (line.method === "CASH") {
      const applied = Math.min(line.amount, remaining)
      paid += applied
      change += Math.max(0, line.amount - remaining)
      remaining = Math.max(0, remaining - applied)
      continue
    }

    if (line.amount > remaining) {
      hasNonCashOverpay = true
    }

    paid += Math.min(line.amount, remaining)
    remaining = Math.max(0, remaining - line.amount)
  }

  return {
    tenders: normalizedLines.map((line) => ({
      method: line.method,
      amount: line.amount,
      paymentTransactionId: line.paymentTransactionId,
    })),
    totalTendered: normalizedLines.reduce((sum, line) => sum + line.amount, 0),
    paid: Math.min(paid, total),
    due: Math.max(0, total - paid),
    change,
    hasNonCashOverpay,
  }
}

function actionError(response: unknown) {
  if (typeof response === "object" && response !== null && "success" in response && response.success === false) {
    return String((response as { error?: unknown }).error || "Unknown error")
  }

  return null
}

function toErrorMessage(error: unknown, fallback: string) {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return fallback
}

// Local customer credit uses the existing receivable controls. Provider tenders
// remain unavailable until their authoritative payment evidence is integrated.
const tenderMethods: TenderMethod[] = ["CASH", "ON_ACCOUNT"]
const posSurfaceClass =
  "dashboard-glass-panel overflow-hidden rounded-lg text-[var(--dash-text)]"
const posPanelClass =
  "rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(24,38,45,0.68)] text-[var(--dash-text)] shadow-[inset_0_1px_0_rgba(255,255,255,0.055)]"
const posInsetClass =
  "rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.54)] text-[var(--dash-text)] shadow-sm"
const posFieldClass =
  "dashboard-control rounded-lg placeholder:text-[var(--dash-text-faint)] focus-visible:ring-[var(--dash-brand)]/25 disabled:cursor-not-allowed disabled:opacity-60"
const posSelectClass =
  "mt-1 h-10 w-full rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(24,38,45,0.92)] px-3 text-sm text-[var(--dash-text)] shadow-sm outline-none transition [color-scheme:dark] focus:border-[var(--dash-brand)] focus:ring-2 focus:ring-[var(--dash-brand)]/20 disabled:cursor-not-allowed disabled:opacity-60 [&>option]:bg-[#1f3139] [&>option]:text-[#f7faf8]"
const posLabelClass = "block text-xs font-semibold uppercase tracking-[0.08em] text-[var(--dash-text-soft)]"
const posMutedTextClass = "text-[var(--dash-text-soft)]"
const posDividerClass = "border-[var(--dash-border-subtle)]"
const posDialogClass = "enterprise-floating-surface border-[var(--dash-border-subtle)] text-[var(--dash-text)] shadow-[0_28px_80px_rgba(5,12,16,0.38)]"
const posDialogHeaderClass = "border-b border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.58)] px-5 py-4"
const posButtonBaseClass = "font-semibold tracking-normal disabled:cursor-not-allowed disabled:opacity-60"
const posButtonClass =
  "dashboard-button-secondary rounded-lg shadow-sm transition focus-visible:!ring-[var(--dash-brand)]/30 disabled:!border-[var(--dash-border-subtle)] disabled:!bg-[rgba(24,38,45,0.62)] disabled:!text-[var(--dash-text-faint)]"
const posButtonActiveClass =
  "rounded-lg border !border-[var(--dash-spruce)]/70 !bg-[rgba(45,212,191,0.18)] !text-white shadow-[0_14px_32px_rgba(45,212,191,0.16)] ring-2 ring-[var(--dash-spruce)]/20 hover:!border-[var(--dash-spruce)] hover:!bg-[rgba(45,212,191,0.24)] hover:!text-white"
const posButtonDangerClass =
  "rounded-lg border !border-[var(--dash-danger)]/45 !bg-[var(--dash-danger-soft)] !text-[#ffd4db] shadow-sm hover:!border-[var(--dash-danger)]/65 hover:!bg-[rgba(239,106,106,0.22)] hover:!text-white"
const posButtonPrimaryClass =
  "dashboard-button-primary rounded-lg !text-white shadow-[0_18px_42px_rgba(47,125,246,0.28)] hover:!text-white disabled:!bg-none disabled:!border-[var(--dash-border-subtle)] disabled:!bg-[rgba(24,38,45,0.72)] disabled:!text-[var(--dash-text-faint)]"
const posChipClass =
  "dashboard-filter-chip !border-[var(--dash-spruce)]/35 !bg-[var(--dash-spruce-soft)] !text-[#d9fffb]"
const posCountChipClass =
  "dashboard-filter-chip !text-[var(--dash-text-muted)]"
const posIconBrandClass = "text-[var(--dash-brand-strong)]"
const posIconSpruceClass = "text-[var(--dash-spruce)]"
const posInfoPillClass = "rounded-lg bg-[var(--dash-brand-soft)] px-2 py-1 text-[#cfe8ff]"
const posSuccessPillClass = "rounded-lg bg-[var(--dash-spruce-soft)] px-2 py-1 text-[#d9fffb]"
const posWarningPillClass = "rounded-lg bg-[var(--dash-warning-soft)] px-2 py-1 text-[#ffe4a8]"
const posEmptyClass = "rounded-lg border border-dashed border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.36)] p-8 text-center text-[var(--dash-text-soft)] shadow-sm"
function POSButton({ className, variant: _variant, ...buttonProps }: ButtonProps) {
  void _variant

  return <Button {...buttonProps} variant={null as ButtonProps["variant"]} className={cn(posButtonBaseClass, className)} />
}

export default function ProfessionalPOSSystem({ recoveryRegister }: { recoveryRegister?: POSRecoveryRegister } = {}) {
  const { user, organizationId } = usePermissions()
  const scope = useRef({ actorId: user?.id, organizationId })
  if (scope.current.actorId !== user?.id || organizationId) scope.current = { actorId: user?.id, organizationId }
  return <POSWorkspace key={`${scope.current.actorId ?? "signed-out"}:${scope.current.organizationId ?? "unknown"}`} recoveryRegister={recoveryRegister} />
}

function POSWorkspace({ recoveryRegister }: { recoveryRegister?: POSRecoveryRegister }) {
  const t = useTranslations("pos")
  const { user, organizationId, hasPermission } = usePermissions()
  const locale = useLocale()
  const notifications = useNotifications()
  const workspaceRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const root = workspaceRef.current
    if (!root) return
    const header = root.querySelector<HTMLElement>("[data-pos-header]")
    const navbar = document.querySelector<HTMLElement>("header:not([data-pos-header])")
    const measure = () => {
      const navHeight = navbar?.getBoundingClientRect().height ?? 64
      root.style.setProperty("--pos-navbar-height", `${navHeight}px`)
      root.style.setProperty("--pos-search-top", `${navHeight + (header?.getBoundingClientRect().height ?? 65)}px`)
    }
    measure()
    const observer = new ResizeObserver(measure)
    if (navbar) observer.observe(navbar)
    if (header) observer.observe(header)
    window.addEventListener("resize", measure)
    return () => { observer.disconnect(); window.removeEventListener("resize", measure) }
  })
  const customerSearchRef = useRef<HTMLInputElement>(null)
  const customerDialogTriggerRef = useRef<HTMLElement | null>(null)
  const productDialogTriggerRef = useRef<HTMLButtonElement | null>(null)
  const tenderAmountRef = useRef<HTMLInputElement>(null)
  const currentShiftDefaultAppliedRef = useRef(false)
  const previousCustomerLocationIdRef = useRef("")
  const [pendingCommit, setPendingCommit] = useState<PendingSale | null>(null)
  const [pendingLoaded, setPendingLoaded] = useState(false)
  const [pendingStorageError, setPendingStorageError] = useState(false)
  const [commitRecovery, setCommitRecovery] = useState<Awaited<ReturnType<typeof getPOSSaleCommitStatus>> | null>(null)
  const [commitRecoveryError, setCommitRecoveryError] = useState<"failed" | "cartMismatch" | null>(null)
  const submissionInFlight = useRef(false)
  const recoveryPanelRef = useRef<HTMLElement>(null)
  const checkoutFooterRef = useRef<HTMLDivElement>(null)
  const recoveryFocusAfterCloseRef = useRef(false)
  const blockerFocusAfterCloseRef = useRef<(() => void) | null>(null)
  const pendingCommitId = pendingCommit?.request.clientCommitId
  const [reviewingChangedCart, setReviewingChangedCart] = useState(false)
  const settledCommitIds = useRef(new Set<string>())
  useEffect(() => {
    if (!pendingLoaded || !pendingCommitId) return
    recoveryFocusAfterCloseRef.current = Boolean(document.querySelector('[data-testid="pos-tablet-checkout"]'))
    setIsCheckoutOpen(false)
    if (recoveryFocusAfterCloseRef.current) return
    const focusTimer = window.setTimeout(() => {
      recoveryPanelRef.current?.focus({ preventScroll: true })
      recoveryPanelRef.current?.scrollIntoView?.({ block: "start", behavior: "instant" })
    }, 0)
    return () => window.clearTimeout(focusTimer)
  }, [pendingLoaded, pendingCommitId])
  const [selectedLocationId, setSelectedLocationId] = useState("")
  const [selectedTerminalId, setSelectedTerminalId] = useState("")
  const [recoverySelection, setRecoverySelection] = useState<"selecting" | "selected" | "unavailable" | null>(recoveryRegister ? "selecting" : null)
  const [selectedCategoryId, setSelectedCategoryId] = useState("")
  const [selectedCustomerId, setSelectedCustomerId] = useState("")
  const [selectedProductId, setSelectedProductId] = useState("")
  const [catalogView, setCatalogView] = useState<CatalogView>("all")
  const [search, setSearch] = useState("")
  const [customerSearch, setCustomerSearch] = useState("")
  const [openingBalance, setOpeningBalance] = useState("0")
  const [openShiftError, setOpenShiftError] = useState<string | null>(null)
  const [closingBalance, setClosingBalance] = useState("")
  const [varianceExplanation, setVarianceExplanation] = useState("")
  const [closeShiftError, setCloseShiftError] = useState<string | null>(null)
  const [tenderLines, setTenderLines] = useState<TenderLineState[]>(() => [createTenderLine()])
  const [lastSale, setLastSale] = useState<(CommitSaleResult & { locationId: string }) | null>(null)
  const [receiptHistorySearchDraft, setReceiptHistorySearchDraft] = useState("")
  const [receiptHistorySearchQuery, setReceiptHistorySearchQuery] = useState<string | null>(null)
  const [receiptHistorySaleId, setReceiptHistorySaleId] = useState("")
  const [favoriteItemIds, setFavoriteItemIds] = useState<string[]>([])
  const [recentItemIds, setRecentItemIds] = useState<string[]>([])
  const [isCustomerDialogOpen, setIsCustomerDialogOpen] = useState(false)
  const [isEndShiftDialogOpen, setIsEndShiftDialogOpen] = useState(false)
  const [isCheckoutOpen, setIsCheckoutOpen] = useState(false)
  const [touchMode, setTouchMode] = useState(false)
  const [isOnline, setIsOnline] = useState(true)
  const [gridMode, setGridMode] = useState<"grid" | "list">("grid")
  const [quantityDrafts, setQuantityDrafts] = useState<Record<string, string>>({})
  const [quantityErrors, setQuantityErrors] = useState<Record<string, boolean>>({})
  const [cartAccessError, setCartAccessError] = useState(false)
  const [saleAccessError, setSaleAccessError] = useState(false)
  const previousCartQuantities = useRef<Record<string, string>>({})

  const locationsQuery = usePOSLocations()
  const locations = unwrap(locationsQuery.data, [])
  const selectingRecoveryRegister = recoverySelection === "selecting"
  const requestedRecoveryLocation = selectingRecoveryRegister && recoveryRegister
    ? locations.find(location => location.id === recoveryRegister.locationId)?.id : undefined
  const terminalsLocationId = requestedRecoveryLocation || selectedLocationId
  const terminalsQuery = usePOSTerminals(terminalsLocationId || undefined)
  const terminals = unwrap(terminalsQuery.data, [])
  const currentUserShiftQuery = useCurrentUserPOSShift()
  const currentUserShift = unwrap(currentUserShiftQuery.data, null)
  const activeShiftQuery = useActivePOSShift(selectedTerminalId || undefined)
  const activeShift = unwrap(activeShiftQuery.data, null)
  const customersQuery = usePOSCustomers({
    locationId: selectedLocationId || undefined,
    search: customerSearch,
  })
  const customerResult = useMemo(
    () => customersQuery.data?.success
      ? customersQuery.data.data
      : { customers: [] as POSCustomer[], total: 0 },
    [customersQuery.data],
  )
  const customers = customerResult.customers as POSCustomer[]
  const customerTotal = customerResult.total
  const customersQueryErrorCode = actionError(customersQuery.data)
  const customersQueryError = customersQueryErrorCode === "POS_LOCATION_UNAVAILABLE"
    ? t("customers.locationUnavailable")
    : customersQuery.isError ? t("readState.failedMessage") : customersQueryErrorCode
  const catalogQuery = usePOSCatalog({
    locationId: selectedLocationId || undefined,
    search,
    categoryId: selectedCategoryId || undefined,
  })
  const catalog = unwrap(catalogQuery.data, { categories: [], items: [] })
  const cartQuery = useActivePOSCart({
    locationId: selectedLocationId || undefined,
    terminalId: selectedTerminalId || undefined,
    sessionId: activeShift?.id,
  })
  const cart = unwrap(cartQuery.data, null)
  const checkout = usePOSCheckoutLifecycle({ organizationId, actorId: user?.id, locationId: selectedLocationId, terminalId: selectedTerminalId, sessionId: activeShift?.id })
  useEffect(() => {
    if (!checkout.ready) setReviewingChangedCart(false)
  }, [checkout.ready])
  useEffect(() => {
    const online = () => setIsOnline(true)
    const offline = () => setIsOnline(false)
    setIsOnline(navigator.onLine)
    window.addEventListener("online", online)
    window.addEventListener("offline", offline)
    return () => { window.removeEventListener("online", online); window.removeEventListener("offline", offline) }
  }, [])
  const pendingAffectsRegister = Boolean(pendingCommit && pendingCommit.request.terminalId === selectedTerminalId)
  const needsResume = Boolean(cart?.lines.length && checkout.acceptedCartId !== cart.id && !pendingAffectsRegister)
  const canEditCart = checkout.ready && !checkout.busy && !needsResume && (!pendingAffectsRegister || (reviewingChangedCart && pendingCommit?.request.salesOrderId === cart?.id))
  const cartLineQuantitySnapshot = useMemo(
    () => cart?.lines.map((line) => `${line.id}:${line.quantity}:${line.stock?.quantityOnHand ?? ""}`).join("|") ?? "",
    [cart?.lines],
  )

  const openShift = useOpenPOSShift()
  const closeShift = useClosePOSShift()
  const addLine = useAddPOSCartLine()
  const updateLine = useUpdatePOSCartLine()
  const removeLine = useRemovePOSCartLine()
  const commitSale = useCommitPOSSale()
  const recoverCommit = usePOSSaleCommitStatus()
  useEffect(() => {
    if (!organizationId || !user?.id) return
    let alive = true
    void (async () => {
      try {
        const retained = readPendingSale(sessionStorage, organizationId, user.id)
        if (alive) setPendingCommit(retained)
        if (retained) {
          const persisted = await retainLegacyPOSCheckoutAction(retained.request)
          if (!persisted.success) throw new Error("Retained checkout could not be verified")
        }
        if (alive) setPendingStorageError(false)
      } catch { if (alive) setPendingStorageError(true) }
      finally { if (alive) setPendingLoaded(true) }
    })()
    return () => { alive = false }
  }, [organizationId, user?.id])
  useEffect(() => {
    const request = checkout.snapshot?.pendingRequest
    if (!request || !organizationId || !user?.id || settledCommitIds.current.has(request.clientCommitId)) return
    setPendingCommit(current => current?.request.terminalId === selectedTerminalId ? current : { version: 1, organizationId, actorId: user.id, request })
    setPendingStorageError(false)
  }, [checkout.snapshot?.pendingRequest, organizationId, user?.id, selectedTerminalId])
  useEffect(() => {
    if (!pendingLoaded || !checkout.ready || !pendingCommit || submissionInFlight.current) return
    let alive = true
    void recoverCommit.mutateAsync(pendingCommit.request).then(response => {
      if (!alive) return
      if (!response?.success) { setCommitRecoveryError("failed"); return }
      setCommitRecoveryError(null)
      setCommitRecovery(response.data)
      if (response.data.kind === "NOT_COMMITTED" && organizationId && user?.id) {
        removePendingSale(sessionStorage, organizationId, user.id)
        settledCommitIds.current.add(pendingCommit.request.clientCommitId)
        setPendingCommit(null); setPendingStorageError(false)
      }
    }).catch(() => { if (alive) setCommitRecoveryError("failed") })
    return () => { alive = false }
    // Check once when an attempt becomes recoverable, including reconnect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingLoaded, checkout.ready, pendingCommitId, checkout.snapshot?.settled])
  const receiptTokenCapabilityQuery = usePublicReceiptTokenManagementCapability()
  const receiptTokenCapabilityError = actionError(receiptTokenCapabilityQuery.data)
  const receiptTokenCapabilityUnavailableError = receiptTokenCapabilityQuery.isError
    ? toErrorMessage(receiptTokenCapabilityQuery.error, t("receipt.tokens.historyCapabilityUnavailable"))
    : null
  const canManageReceiptTokens =
    !receiptTokenCapabilityQuery.isError && !receiptTokenCapabilityQuery.isLoading && receiptTokenCapabilityQuery.data?.success === true && receiptTokenCapabilityQuery.data.data.canManageReceiptTokens
  const receiptTokensQuery = usePublicReceiptAccessTokens(canManageReceiptTokens ? lastSale?.saleId : undefined)
  const receiptTokens = unwrap<ReceiptTokenControlItem[]>(receiptTokensQuery.data, [])
  const receiptHistorySalesQuery = usePublicReceiptSalesSearch(canManageReceiptTokens ? receiptHistorySearchQuery : null)
  const receiptHistorySales = unwrap<ReceiptTokenSaleSearchItem[]>(receiptHistorySalesQuery.data, [])
  const receiptHistorySalesError = receiptHistorySalesQuery.isError ? t("readState.failedMessage") : actionError(receiptHistorySalesQuery.data)
  const receiptHistoryTokensQuery = usePublicReceiptAccessTokens(
    canManageReceiptTokens ? receiptHistorySaleId || undefined : undefined,
  )
  const receiptHistoryTokens = unwrap<ReceiptTokenControlItem[]>(receiptHistoryTokensQuery.data, [])
  const revokeReceiptToken = useRevokePublicReceiptAccessToken()
  const revokePendingTokenId = (revokeReceiptToken.variables as { tokenId?: string } | undefined)?.tokenId ?? null
  const receiptHistoryError = receiptHistoryTokensQuery.isError ? t("readState.failedMessage") : actionError(receiptHistoryTokensQuery.data)

  const selectedLocation = locations.find((location) => location.id === selectedLocationId)
  const selectedTerminal = terminals.find((terminal) => terminal.id === selectedTerminalId)
  const selectedTerminalOccupied = !activeShift && Boolean(selectedTerminal?.currentSessionId)
  const selectedCustomer = customers.find((customer) => customer.id === selectedCustomerId)
  const selectedProduct = (catalog.items as CatalogItem[]).find((item) => item.id === selectedProductId) || null
  const currency = selectedLocation?.organization?.currency || "USD"
  const money = useMemo(
    () => new Intl.NumberFormat(locale, { style: "currency", currency }),
    [currency, locale],
  )
  const cashFractionDigits = useMemo(() => currencyFractionDigits(currency), [currency])
  const receiptTokenLabels = useMemo(() => ({
    title: t("receipt.tokens.title"),
    loading: t("receipt.tokens.loading"),
    empty: t("receipt.tokens.empty"),
    active: t("receipt.tokens.active"),
    revoked: t("receipt.tokens.revoked"),
    expired: t("receipt.tokens.expired"),
    accessed: (count: number) => t("receipt.tokens.accessed", { count }),
    expires: (date: string) => t("receipt.tokens.expires", { date }),
    revoke: t("receipt.tokens.revoke"),
  }), [t])
  const receiptTokenHistoryLabels = useMemo(() => ({
    title: t("receipt.tokens.historyTitle"),
    saleLabel: t("receipt.tokens.historySaleLabel"),
    salePlaceholder: t("receipt.tokens.historySalePlaceholder"),
    lookup: t("receipt.tokens.historyLookup"),
    selectedSale: (salesOrderId: string) => t("receipt.tokens.historySelectedSale", { salesOrderId }),
    noSale: t("receipt.tokens.historyNoSale"),
    denied: t("receipt.tokens.historyDenied"),
    capabilityLoading: t("receipt.tokens.historyCapabilityLoading"),
    capabilityDenied: t("receipt.tokens.historyCapabilityDenied"),
    capabilityUnavailable: t("receipt.tokens.historyCapabilityUnavailable"),
    loadingSales: t("receipt.tokens.historyLoadingSales"),
    emptySales: t("receipt.tokens.historyEmptySales"),
    selectSale: t("receipt.tokens.historySelectSale"),
    completed: (date: string) => t("receipt.tokens.historyCompleted", { date }),
    total: (amount: string) => t("receipt.tokens.historyTotal", { amount }),
    tokenSummary: (count: number, active: number) => t("receipt.tokens.historyTokenSummary", { count, active }),
  }), [t])

  const cartQuantitiesByItemId = useMemo(() => {
    const quantities = new Map<string, number>()
    cart?.lines.forEach((line) => {
      quantities.set(line.itemId, (quantities.get(line.itemId) ?? 0) + line.quantity)
    })
    return quantities
  }, [cart?.lines])

  const catalogItemsById = useMemo(() => {
    const itemsById = new Map<string, CatalogItem>()
    const catalogItems = catalog.items as CatalogItem[]
    catalogItems.forEach((item) => {
      itemsById.set(item.id, item)
    })
    return itemsById
  }, [catalog.items])

  const visibleCatalogItems = useMemo(() => {
    const items = catalog.items as CatalogItem[]
    if (catalogView === "favorites") return items.filter((item) => favoriteItemIds.includes(item.id))
    if (catalogView === "recent") return items.filter((item) => recentItemIds.includes(item.id))
    return items
  }, [catalog.items, catalogView, favoriteItemIds, recentItemIds])

  const visibleCustomers = useMemo(() => {
    return customers
      .filter((customer) => customer.isActive && customer.code !== "WALK_IN")
  }, [customers])

  useEffect(() => {
    if (!selectingRecoveryRegister || !recoveryRegister || locationsQuery.isError || locationsQuery.isLoading || !locationsQuery.data?.success) return
    if (!requestedRecoveryLocation) {
      setRecoverySelection("unavailable")
      return
    }
    if (terminalsQuery.isError || terminalsQuery.isLoading || !terminalsQuery.data?.success) return
    const terminal = terminals.find(candidate => candidate.id === recoveryRegister.terminalId && candidate.locationId === requestedRecoveryLocation)
    if (terminal) {
      currentShiftDefaultAppliedRef.current = true
      setSelectedLocationId(requestedRecoveryLocation)
      setSelectedTerminalId(terminal.id)
    }
    setRecoverySelection(terminal ? "selected" : "unavailable")
  }, [selectingRecoveryRegister, recoveryRegister, requestedRecoveryLocation, locationsQuery.data, locationsQuery.isError, locationsQuery.isLoading, terminals, terminalsQuery.data, terminalsQuery.isError, terminalsQuery.isLoading])

  useEffect(() => {
    if (!selectingRecoveryRegister && !selectedLocationId && locations.length > 0) {
      setSelectedLocationId(firstLocationId(locations))
    }
  }, [locations, selectedLocationId, selectingRecoveryRegister])

  useEffect(() => {
    const previousLocationId = previousCustomerLocationIdRef.current
    previousCustomerLocationIdRef.current = selectedLocationId

    if (!previousLocationId || previousLocationId === selectedLocationId) return

    setSelectedCustomerId("")
    setCustomerSearch("")
    setIsCustomerDialogOpen(false)
  }, [selectedLocationId])

  useEffect(() => {
    if (!selectingRecoveryRegister && terminals.length > 0 && !terminals.some((terminal) => terminal.id === selectedTerminalId)) {
      const availableTerminal = terminals.find((terminal) => !terminal.currentSessionId)
      setSelectedTerminalId((availableTerminal ?? terminals[0]).id)
    }
  }, [selectedTerminalId, terminals, selectingRecoveryRegister])

  useEffect(() => {
    if (selectingRecoveryRegister || !currentUserShift || currentShiftDefaultAppliedRef.current) return

    currentShiftDefaultAppliedRef.current = true
    setSelectedLocationId(currentUserShift.locationId)
    setSelectedTerminalId(currentUserShift.terminalId)
  }, [currentUserShift, selectingRecoveryRegister])

  useEffect(() => {
    setClosingBalance("")
    setVarianceExplanation("")
    setCloseShiftError(null)
    setIsEndShiftDialogOpen(false)
  }, [activeShift?.id])

  useEffect(() => {
    searchRef.current?.focus()
  }, [cart?.lines.length, selectedLocationId, selectedTerminalId])

  useEffect(() => {
    const persisted = Object.fromEntries((cart?.lines ?? []).map(line => [line.id, String(line.quantity)]))
    const previous = previousCartQuantities.current
    setQuantityDrafts(current => Object.fromEntries(Object.entries(persisted).map(([id, value]) => [
      id, current[id] !== undefined && current[id] !== previous[id] ? current[id] : value,
    ])))
    previousCartQuantities.current = persisted
  }, [cart?.lines, cartLineQuantitySnapshot])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Let dialogs, browser shortcuts and IME composition retain their own keys.
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
          (event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"]'))) return
      if (event.key === "Escape" && event.target === searchRef.current) {
        setSearch("")
        searchRef.current?.focus()
      }
      if (event.key === "F4") {
        event.preventDefault()
        if (selectedLocationId) {
          customerDialogTriggerRef.current = event.target instanceof HTMLElement ? event.target : null
          setIsCustomerDialogOpen(true)
        }
      }
      if (event.key === "F8") {
        event.preventDefault()
        setIsCheckoutOpen(true)
        window.setTimeout(() => tenderAmountRef.current?.focus(), 0)
      }
    }

    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [selectedLocationId])

  useEffect(() => {
    if (!isCustomerDialogOpen) return

    const focusTimer = window.setTimeout(() => customerSearchRef.current?.focus(), 0)
    return () => window.clearTimeout(focusTimer)
  }, [isCustomerDialogOpen])

  const canSell = !!selectedLocationId && !!selectedTerminalId && !!activeShift
  const cartTotal = cart?.total ?? 0
  const cartLineCount = cart?.lines.reduce((total, line) => total + line.quantity, 0) ?? 0
  const hasCartLines = (cart?.lines.length ?? 0) > 0
  const whatsApp = usePOSWhatsAppReceipt({
    allow: Boolean(isOnline && user?.id && organizationId && hasPermission("pos.use")),
    draftKey: JSON.stringify([selectedLocationId, selectedTerminalId, activeShift?.id, cart?.id, selectedCustomerId]),
    locale,
  })
  const queueWhatsAppAfterConfirmation = whatsApp.queueAfterConfirmation
  useEffect(() => {
    if (!pendingCommit || commitRecovery?.kind !== "RECORDED" || commitRecovery.currentStatus !== "COMPLETED") return
    if (commitRecovery.clientCommitId !== pendingCommit.request.clientCommitId || commitRecovery.saleId !== pendingCommit.request.salesOrderId) return
    queueWhatsAppAfterConfirmation(commitRecovery.clientCommitId, {
      salesOrderId: commitRecovery.saleId,
      locationId: pendingCommit.request.locationId,
      orderNumber: commitRecovery.orderNumber,
    })
  }, [commitRecovery, pendingCommit, queueWhatsAppAfterConfirmation])
  const tenderPreview = useMemo(() => previewTenders(tenderLines, cartTotal), [cartTotal, tenderLines])
  const primaryTenderMethod = tenderLines[0]?.method ?? "CASH"
  const activeTenderCount = tenderPreview.tenders.length
  const changePreview = tenderPreview.change
  const balancePreview = tenderPreview.due
  const paidPreview = tenderPreview.paid
  const quickCashAmounts = useMemo(() => cashTenderOptions(cartTotal), [cartTotal])
  const isTenderShort = hasCartLines && balancePreview > 0
  const isAccountTenderMissingCustomer = tenderLines.some((line) => line.method === "ON_ACCOUNT") && !selectedCustomer
  const isElectronicTenderEvidenceMissing = tenderLines.some(
    (line) => isElectronicTenderMethod(line.method) && !line.paymentTransactionId.trim(),
  )
  let tenderBlocker: string | null = null
  if (isAccountTenderMissingCustomer) {
    tenderBlocker = t("tender.customerRequired")
  } else if (isElectronicTenderEvidenceMissing) {
    tenderBlocker = t("tender.providerEvidenceRequired")
  } else if (tenderPreview.hasNonCashOverpay) {
    tenderBlocker = t("tender.nonCashOverpay")
  } else if (isTenderShort) {
    tenderBlocker = t("tender.shortPayment", { amount: money.format(balancePreview) })
  }
  const hasUnconfirmedQuantity = (cart?.lines ?? []).some(line =>
    quantityErrors[line.id] || (quantityDrafts[line.id] !== undefined && (quantityDrafts[line.id].trim() === "" || Number(quantityDrafts[line.id]) !== line.quantity)),
  )
  const whatsAppBlocker = hasCartLines && whatsApp.incomplete ? t("receipt.whatsApp.incomplete") : null
  const saleBlocker = hasUnconfirmedQuantity ? t("notifications.quantityPendingMessage") : tenderBlocker || whatsAppBlocker
  const needsSaleRecovery = pendingStorageError || Boolean(pendingAffectsRegister && !(reviewingChangedCart && cart?.id === pendingCommit?.request.salesOrderId))
  const isRecoveryCartReviewed = reviewingChangedCart && pendingAffectsRegister && cart?.id === pendingCommit?.request.salesOrderId && !needsSaleRecovery && !commitRecoveryError && checkout.ready && !checkout.busy && !recoverCommit.isPending && ["NOT_FOUND", "CART_CHANGED", "CART_REVIEW_REQUIRED"].includes(commitRecovery?.kind ?? "")
  const canCommitSale = canSell && checkout.ready && !checkout.busy && !needsResume && pendingLoaded && !pendingStorageError && (!pendingAffectsRegister || (reviewingChangedCart && cart?.id === pendingCommit?.request.salesOrderId)) && hasCartLines && !commitSale.isPending && !updateLine.isPending && !addLine.isPending && !removeLine.isPending && !hasUnconfirmedQuantity && tenderPreview.totalTendered > 0 && !saleBlocker
  const lifecycleError = checkout.error ? t(`lifecycle.errors.${["POS_CHECKOUT_OWNED_ELSEWHERE", "POS_CHECKOUT_OWNERSHIP_REQUIRED", "POS_CHECKOUT_RECOVERY_REQUIRED", "POS_CHECKOUT_OFFLINE_PENDING", "POS_CHECKOUT_SHIFT_UNAVAILABLE", "POS_CHECKOUT_STOCK_CHANGED", "POS_CHECKOUT_PARK_FIRST", "POS_CHECKOUT_BROWSER_UNSUPPORTED"].includes(checkout.error) ? checkout.error : "POS_CHECKOUT_CONNECTION_LOST"}`) : null
  const chargeBlocker = !canSell ? t("notifications.openShiftRequiredMessage") : lifecycleError || (!checkout.ready ? t("lifecycle.connecting") : needsResume ? t("lifecycle.resumeRequired") : saleBlocker || (!hasCartLines ? t("lifecycle.empty") : !canCommitSale && !needsSaleRecovery ? t("lifecycle.saving") : null))
  const blockerTarget = !canSell ? "setup"
    : lifecycleError || !checkout.ready || needsResume ? "status"
    : hasUnconfirmedQuantity ? "cart"
    : isAccountTenderMissingCustomer ? "customer"
    : tenderBlocker ? "tender"
    : whatsAppBlocker ? "receipt"
    : !hasCartLines ? "search"
    : null
  const blockerActionLabel = blockerTarget === "setup" ? (locale === "fr" ? "Configurer la caisse" : "Open register setup")
    : blockerTarget === "status" ? (locale === "fr" ? "Voir l’état" : "View status")
    : blockerTarget === "customer" ? (locale === "fr" ? "Choisir un client" : "Choose customer")
    : blockerTarget === "tender" ? (locale === "fr" ? "Vérifier le règlement" : "Review tender")
    : blockerTarget === "receipt" ? t("receipt.whatsApp.review")
    : blockerTarget === "cart" ? (locale === "fr" ? "Vérifier les quantités" : "Review quantities")
    : (locale === "fr" ? "Chercher un article" : "Find an item")
  const blockerNextStep = blockerTarget === "status" && checkout.error === "POS_CHECKOUT_OWNED_ELSEWHERE"
    ? (locale === "fr" ? "Revenez au navigateur qui détient la caisse ou demandez à un responsable de rétablir l’accès." : "Return to the browser that owns this register, or ask a manager to restore access.")
    : blockerTarget === "status" && checkout.error === "POS_CHECKOUT_OFFLINE_PENDING"
    ? (locale === "fr" ? "Rétablissez la connexion et examinez les preuves hors ligne d’origine. Ne recommencez pas le paiement." : "Reconnect and review the original offline evidence. Do not take the payment again.")
    : blockerTarget === "status" && checkout.error === "POS_CHECKOUT_BROWSER_UNSUPPORTED"
    ? (locale === "fr" ? "Utilisez un navigateur compatible ; conservez les données du navigateur d’origine pour la reprise." : "Use a supported browser; keep the original browser data for recovery.")
    : blockerTarget === "status" && needsResume
    ? (locale === "fr" ? "Reprenez le panier existant ou mettez-le en attente avant de commencer une autre vente." : "Resume the existing cart, or park it before starting another sale.")
    : blockerTarget === "setup"
    ? (locale === "fr" ? "Choisissez le site et le terminal, puis ouvrez votre session de caisse." : "Choose a location and terminal, then open your cashier shift.")
    : blockerTarget === "tender"
    ? (locale === "fr" ? "Corrigez le montant ou ajoutez un règlement pour couvrir le total." : "Correct the amount or add a tender to cover the total.")
    : null

  function focusRegisterStatus() {
    const panel = document.getElementById("pos-register-status") as HTMLDetailsElement | null
    if (panel) { panel.open = true; panel.focus(); panel.scrollIntoView?.({ block: "center" }) }
  }

  function handleBlockerAction(trigger: HTMLElement) {
    const focus = () => {
      if (blockerTarget === "status") { focusRegisterStatus(); return }
      if (blockerTarget === "setup") {
        const panel = document.getElementById("pos-register-setup") as HTMLDetailsElement | null
        if (panel) { panel.open = true; (panel.querySelector<HTMLElement>("select, input") ?? panel.querySelector<HTMLElement>("summary"))?.focus(); panel.scrollIntoView?.({ block: "start" }) }
        return
      }
      if (blockerTarget === "customer") { customerDialogTriggerRef.current = trigger; setIsCustomerDialogOpen(true); return }
      if (blockerTarget === "tender") { tenderAmountRef.current?.focus(); return }
      if (blockerTarget === "receipt") {
        const panel = document.querySelector<HTMLDetailsElement>('[data-testid="pos-more-payment-options"]')
        if (panel) {
          panel.open = true
          const number = panel.querySelector<HTMLInputElement>('[data-pos-whatsapp-destination]')
          const consent = panel.querySelector<HTMLButtonElement>('[data-pos-whatsapp-consent]')
          const focusField = whatsApp.validDestination ? consent : number
          focusField?.focus()
        }
        return
      }
      if (blockerTarget === "cart") {
        const index = (cart?.lines ?? []).findIndex(line => quantityErrors[line.id] || (quantityDrafts[line.id] !== undefined && (quantityDrafts[line.id].trim() === "" || Number(quantityDrafts[line.id]) !== line.quantity)))
        document.querySelectorAll<HTMLElement>('[data-testid="pos-cart-line"] input[type="number"]')[Math.max(0, index)]?.focus()
        return
      }
      searchRef.current?.focus()
    }
    if (["status", "setup", "search"].includes(blockerTarget || "") && document.querySelector('[data-testid="pos-tablet-checkout"]')) {
      blockerFocusAfterCloseRef.current = focus
      setIsCheckoutOpen(false)
    } else focus()
  }

  const currentCustomerLabel = selectedCustomer?.name || cart?.customer?.name || t("cart.walkIn")
  const onAccountAmountPreview = tenderPreview.tenders
    .filter((line) => line.method === "ON_ACCOUNT")
    .reduce((sum, line) => sum + line.amount, 0)
  const customerCreditLimit = selectedCustomer?.creditLimit ?? cart?.customer?.creditLimit ?? null
  const customerCurrentBalance = cart?.customer?.id === selectedCustomer?.id ? cart?.customer?.currentBalance ?? 0 : 0
  const projectedCustomerBalance = customerCurrentBalance + onAccountAmountPreview
  const isCustomerCreditRisk = customerCreditLimit !== null && projectedCustomerBalance > customerCreditLimit
  const expectedCloseBalance = activeShift?.cashDrawer?.currentBalance ?? activeShift?.expectedBalance ?? 0
  const shiftBalancePattern = cashFractionDigits === 0 ? /^\d{1,12}$/ : /^\d{1,12}(?:\.\d{1,2})?$/
  const hasValidOpeningBalance = shiftBalancePattern.test(openingBalance.trim())
  const closingBalanceInput = closingBalance.trim()
  const hasValidCloseBalance = shiftBalancePattern.test(closingBalanceInput)
  const parsedCloseBalance = hasValidCloseBalance ? Number(closingBalanceInput) : null
  const closeVariance = parsedCloseBalance === null
    ? null
    : Number(parsedCloseBalance.toFixed(cashFractionDigits)) - Number(expectedCloseBalance.toFixed(cashFractionDigits))
  const needsVarianceExplanation = closeVariance !== null && closeVariance !== 0
  const canSubmitCloseShift = hasValidCloseBalance && (!needsVarianceExplanation || varianceExplanation.trim().length > 0)
  const hardwareStatuses = [
    { label: locale === "fr" ? "Saisie code-barres" : "Barcode entry", value: canSell ? t("hardware.ready") : t("hardware.waiting"), ready: canSell },
    { label: locale === "fr" ? "Registre de caisse" : "Drawer record", value: activeShift?.cashDrawer?.isOpen ? t("hardware.open") : t("hardware.closed"), ready: !!activeShift?.cashDrawer?.isOpen },
    { label: t("hardware.printer"), value: t("hardware.browserPrint"), ready: false },
    { label: t("hardware.network"), value: t(isOnline ? "hardware.online" : "hardware.offline"), ready: isOnline },
  ]

  function setExactClosingBalance() {
    setClosingBalance(expectedCloseBalance.toFixed(cashFractionDigits))
    setVarianceExplanation("")
    setCloseShiftError(null)
  }

  async function handleOpenShift() {
    if (openShift.isPending || !hasValidOpeningBalance) return
    setOpenShiftError(null)
    if (!selectedLocationId || !selectedTerminalId) {
      notifications.warning(t("notifications.setupRequiredTitle"), t("notifications.setupRequiredMessage"), { category: "pos" })
      return
    }
    if (selectedTerminalOccupied) {
      notifications.warning(t("shift.occupied"), t("shift.occupiedDescription", {
        number: selectedTerminal?.currentSession?.sessionNumber ?? selectedTerminal?.terminalNumber ?? "",
      }), { category: "pos" })
      return
    }

    const pendingId = notifications.info(t("notifications.openShiftPendingTitle"), t("notifications.openShiftPendingMessage"), {
      category: "pos",
      duration: 0,
      showProgress: true,
    })

    try {
      const response = await openShift.mutateAsync({
        locationId: selectedLocationId,
        terminalId: selectedTerminalId,
        openingBalance,
      })
      const error = actionError(response)

      notifications.removeNotification(pendingId)
      if (error) {
        const message = "code" in response && response.code === "MODULE_NEW_WORK_STOPPED"
          ? t("notifications.openShiftStopped")
          : "code" in response && response.code === "POS_SHIFT_ENTITLEMENT_UNAVAILABLE"
            ? t("notifications.openShiftEntitlementUnavailable") : t("notifications.openShiftUnconfirmed")
        setOpenShiftError(message)
        return
      }

      setOpeningBalance("0")
      notifications.success(
        t("notifications.openShiftSuccessTitle"),
        t("notifications.openShiftSuccessMessage", {
          terminal: selectedTerminal?.name || t("setup.terminal"),
          amount: money.format(Number(openingBalance || 0)),
        }),
        { category: "pos" },
      )
    } catch (error) {
      notifications.removeNotification(pendingId)
      const message = t("notifications.openShiftUnconfirmed")
      setOpenShiftError(message)
    }
  }

  async function handleCloseShift() {
    if (!activeShift || !canSubmitCloseShift || parsedCloseBalance === null) return false

    try {
      if (!organizationId) throw new Error("Current organization unavailable")
      // Re-read durable local evidence at the command boundary; polling/server
      // counts alone cannot prove that this browser has no unsent work.
      await assertNoLocalOfflineWork({ organizationKey: organizationId, locationId: activeShift.locationId, terminalId: activeShift.terminalId })
    } catch {
      setCloseShiftError(localOfflineCopy[locale === "fr" ? "fr" : "en"].closeBlocked)
      return false
    }

    setCloseShiftError(null)
    const pendingId = notifications.info(t("notifications.closeShiftPendingTitle"), t("notifications.closeShiftPendingMessage"), {
      category: "pos",
      duration: 0,
      showProgress: true,
    })

    try {
      const response = await closeShift.mutateAsync({
        sessionId: activeShift.id,
        actualBalance: closingBalanceInput,
        notes: needsVarianceExplanation ? varianceExplanation.trim() : undefined,
      })
      const error = actionError(response)

      notifications.removeNotification(pendingId)
      if (error) {
        const message = error === "POS_CHECKOUT_OFFLINE_PENDING" ? t("lifecycle.errors.POS_CHECKOUT_OFFLINE_PENDING") : error
        setCloseShiftError(message)
        notifications.error(t("notifications.closeShiftErrorTitle"), message, { category: "pos", priority: "high" })
        return false
      }

      setClosingBalance("")
      setVarianceExplanation("")
      notifications.success(
        t("notifications.closeShiftSuccessTitle"),
        t("notifications.closeShiftSuccessMessage", {
          number: activeShift.sessionNumber,
          amount: money.format(parsedCloseBalance),
        }),
        { category: "pos" },
      )
      return true
    } catch (error) {
      const message = toErrorMessage(error, t("notifications.genericError"))
      notifications.removeNotification(pendingId)
      setCloseShiftError(message)
      notifications.error(
        t("notifications.closeShiftErrorTitle"),
        message,
        { category: "pos", priority: "high" },
      )
      return false
    }
  }

  async function handleAddItem(itemId: string) {
    if (!canEditCart) return
    const item = (catalog.items as CatalogItem[]).find((catalogItem) => catalogItem.id === itemId)
    const itemName = item ? localizedName(item, locale) : t("catalog.item")

    if (!canSell) {
      notifications.warning(t("notifications.openShiftRequiredTitle"), t("notifications.openShiftRequiredMessage"), { category: "pos" })
      return
    }

    try {
      const response = await addLine.mutateAsync({
        checkoutLeaseId: checkout.leaseId,
        locationId: selectedLocationId,
        terminalId: selectedTerminalId,
        sessionId: activeShift.id,
        itemId,
        quantity: 1,
      })
      const error = actionError(response)

      if (error) {
        if ("code" in response && response.code === "POS_CART_WRITE_UNAVAILABLE") { setCartAccessError(true); return }
        notifications.error(t("notifications.addItemErrorTitle"), error, { category: "inventory", priority: "high" })
        return
      }

      setRecentItemIds((current) => [itemId, ...current.filter((id) => id !== itemId)].slice(0, 12))
      if (response.success && response.data) checkout.acceptCart(response.data.id)
      setCartAccessError(false)
      notifications.success(t("notifications.addItemSuccessTitle"), t("notifications.addItemSuccessMessage", { item: itemName }), {
        category: "pos",
        duration: 2500,
      })
      searchRef.current?.focus()
    } catch (error) {
      notifications.error(
        t("notifications.addItemErrorTitle"),
        toErrorMessage(error, t("notifications.genericError")),
        { category: "inventory", priority: "high" },
      )
    }
  }

  function getCartLineAvailableQuantity(line: {
    itemId: string
    stock?: { trackInventory?: boolean | null; quantityAvailable?: number | null }
  }) {
    const catalogItem = catalogItemsById.get(line.itemId)
    if (line.stock?.trackInventory === false || catalogItem?.trackInventory === false) return null

    const cartLineOnHand = Number(line.stock?.quantityAvailable)
    if (Number.isFinite(cartLineOnHand)) return Math.max(0, cartLineOnHand)

    const catalogOnHand = Number(catalogItem?.stock.quantityAvailable)
    return Number.isFinite(catalogOnHand) ? Math.max(0, catalogOnHand) : null
  }

  async function handleQuantity(lineId: string, quantity: number) {
    if (!canEditCart) return
    if (!cart) return
    const line = cart.lines.find((cartLine) => cartLine.id === lineId)
    const nextQuantity = quantity
    if (line && line.quantity === nextQuantity) {
      setQuantityErrors(current => ({ ...current, [lineId]: false }))
      setQuantityDrafts((current) => ({ ...current, [lineId]: String(nextQuantity) }))
      return
    }

    try {
      const response = await updateLine.mutateAsync({
        checkoutLeaseId: checkout.leaseId,
        salesOrderId: cart.id,
        lineId,
        quantity: nextQuantity,
      })
      const error = actionError(response)

      if (error) {
        setQuantityErrors(current => ({ ...current, [lineId]: true }))
        if ("code" in response && response.code === "POS_CART_WRITE_UNAVAILABLE") { setCartAccessError(true); return }
        notifications.error(t("notifications.quantityErrorTitle"), t("notifications.quantityNotSavedMessage"), { category: "pos", priority: "high" })
        return
      }

      const updatedLine = response.success
        ? response.data?.lines.find((cartLine) => cartLine.id === lineId)
        : null
      const persistedQuantity = Number(updatedLine?.quantity ?? nextQuantity)

      setQuantityErrors(current => ({ ...current, [lineId]: false }))
      setCartAccessError(false)
      setQuantityDrafts((current) => ({ ...current, [lineId]: String(persistedQuantity) }))
      notifications.info(
        t("notifications.quantitySuccessTitle"),
        t("notifications.quantitySuccessMessage", {
          item: line ? (locale === "fr" ? line.nameFr || line.nameEn : line.nameEn) : t("catalog.item"),
          count: persistedQuantity,
        }),
        { category: "pos", duration: 2200 },
      )
    } catch (error) {
      notifications.error(
        t("notifications.quantityErrorTitle"),
        t("notifications.quantityNotSavedMessage"),
        { category: "pos", priority: "high" },
      )
      setQuantityErrors(current => ({ ...current, [lineId]: true }))
    }
  }

  async function commitQuantityDraft(lineId: string) {
    if (!cart) return
    const line = cart.lines.find((cartLine) => cartLine.id === lineId)
    if (!line) return

    const draftValue = quantityDrafts[lineId] ?? String(line.quantity)
    const parsedQuantity = Number(draftValue)

    if (draftValue.trim() === "" || !Number.isFinite(parsedQuantity) || parsedQuantity < 0) {
      setQuantityErrors(current => ({ ...current, [lineId]: true }))
      return
    }

    await handleQuantity(lineId, parsedQuantity)
  }

  async function handleRemove(lineId: string) {
    if (!canEditCart) return
    if (!cart) return
    const line = cart.lines.find((cartLine) => cartLine.id === lineId)
    const itemName = line ? (locale === "fr" ? line.nameFr || line.nameEn : line.nameEn) : t("catalog.item")

    try {
      const response = await removeLine.mutateAsync({
        checkoutLeaseId: checkout.leaseId,
        salesOrderId: cart.id,
        lineId,
      })
      const error = actionError(response)

      if (error) {
        if ("code" in response && response.code === "POS_CART_WRITE_UNAVAILABLE") { setCartAccessError(true); return }
        notifications.error(t("notifications.removeItemErrorTitle"), error, { category: "pos", priority: "high" })
        return
      }

      setCartAccessError(false)
      notifications.info(t("notifications.removeItemSuccessTitle"), t("notifications.removeItemSuccessMessage", { item: itemName }), {
        category: "pos",
        duration: 2500,
      })
    } catch (error) {
      notifications.error(
        t("notifications.removeItemErrorTitle"),
        toErrorMessage(error, t("notifications.genericError")),
        { category: "pos", priority: "high" },
      )
    }
  }

  async function handleRecoverCommit() {
    if (!pendingCommit || recoverCommit.isPending || commitSale.isPending) return
    setCommitRecoveryError(null)
    setCommitRecovery(null)
    setReviewingChangedCart(false)
    try {
      const response = await recoverCommit.mutateAsync(pendingCommit.request)
      if (!response.success) { setCommitRecoveryError("failed"); return }
      setCommitRecovery(response.data)
    } catch { setCommitRecoveryError("failed") }
  }

  async function reviewChangedCart() {
    if (!pendingCommit || !["NOT_FOUND", "CART_CHANGED", "CART_REVIEW_REQUIRED"].includes(commitRecovery?.kind ?? "") || commitSale.isPending) return
    setCommitRecoveryError(null)
    try {
      const resumed = await checkout.command("RESUME", pendingCommit.request.salesOrderId)
      if (!resumed) { setCommitRecoveryError("failed"); return }
      const result = await cartQuery.refetch()
      const refreshed = unwrap(result.data, null)
      if (result.isError || !refreshed) { setCommitRecoveryError("failed"); return }
      if (refreshed.id !== pendingCommit.request.salesOrderId) { setCommitRecoveryError("cartMismatch"); return }
      whatsApp.clearIntent(pendingCommit.request.clientCommitId)
      setReviewingChangedCart(true)
    } catch { setCommitRecoveryError("failed") }
  }

  function clearPendingCommit() {
    if (!organizationId || !user?.id) return false
    try {
      removePendingSale(sessionStorage, organizationId, user.id)
      if (pendingCommit) settledCommitIds.current.add(pendingCommit.request.clientCommitId)
      whatsApp.clearIntent(pendingCommit?.request.clientCommitId)
      setPendingCommit(null); setCommitRecovery(null); setPendingStorageError(false); setSaleAccessError(false)
      setReviewingChangedCart(false)
      void checkout.refresh()
      return true
    } catch { setPendingStorageError(true); return false }
  }

  async function handleCartLifecycle(command: "RESUME" | "PARK", salesOrderId: string) {
    const result = await checkout.command(command, salesOrderId)
    if (!result) return
    setTenderLines([createTenderLine()]); setSelectedCustomerId("")
    setQuantityDrafts({}); setQuantityErrors({})
  }

  async function handleCommitSale(retryPending = false) {
    if (!checkout.ready || checkout.busy) return
    if (submissionInFlight.current || commitSale.isPending || recoverCommit.isPending || pendingStorageError) return
    if (retryPending ? !pendingCommit || reviewingChangedCart || commitRecovery?.kind !== "NOT_FOUND" : !cart || !activeShift || !canCommitSale) {
      notifications.warning(t("notifications.saleBlockedTitle"), saleBlocker || t("notifications.saleBlockedMessage"), { category: "pos" })
      return
    }

    submissionInFlight.current = true
    const pendingId = notifications.info(
      t("notifications.salePendingTitle"),
      t("notifications.salePendingMessage", {
        amount: money.format(cartTotal),
        customer: currentCustomerLabel,
      }),
      {
        category: "pos",
        duration: 0,
        showProgress: true,
      },
    )

    try {
      if (!organizationId || !user?.id) throw new Error("Current cashier scope is unavailable")
      const request = retryPending && pendingCommit ? pendingCommit.request : {
        clientCommitId: reviewingChangedCart && pendingCommit ? pendingCommit.request.clientCommitId : `pos:${globalThis.crypto.randomUUID()}`,
        salesOrderId: cart!.id,
        expectedCartRevision: cart!.revision,
        locationId: selectedLocationId,
        terminalId: selectedTerminalId,
        sessionId: activeShift!.id,
        customerId: selectedCustomer?.id || undefined,
        tenders: tenderPreview.tenders,
        receipt: {
          channel: "NONE" as const,
          locale: locale === "fr" ? "FR" as const : "EN" as const,
        },
      }
      let retained: PendingSale
      try { retained = savePendingSale(sessionStorage, { version: 1, organizationId, actorId: user.id, request }) }
      catch { setPendingStorageError(true); notifications.removeNotification(pendingId); return }
      if (!retryPending) whatsApp.rememberIntent(request.clientCommitId, { salesOrderId: request.salesOrderId, locationId: request.locationId })
      setPendingCommit(retained); setCommitRecovery(null); setSaleAccessError(false)
      setReviewingChangedCart(false)
      const response = await commitSale.mutateAsync({ ...retained.request, checkoutLeaseId: checkout.leaseId })
      const error = actionError(response)
      const localizedError = error === "Review the current cart before confirming this sale"
        ? t("recovery.reviewRequired")
        : error === "POS_CHECKOUT_PRICES_CHANGED"
        ? t("lifecycle.pricesChanged")
        : error === "POS_CUSTOMER_LOCATION_MISMATCH"
        ? t("customers.locationMismatch")
        : error

      notifications.removeNotification(pendingId)
      if (!response.success && response.code === "FORBIDDEN") {
        setSaleAccessError(true)
        return
      }
      if (localizedError || !response.success) {
        notifications.error(t("notifications.saleErrorTitle"), localizedError || t("notifications.genericError"), { category: "sales", priority: "high" })
        return
      }

      setLastSale({ ...response.data, locationId: retained.request.locationId })
      if (response.data.status === "COMPLETED" && response.data.clientCommitId === request.clientCommitId && response.data.saleId === request.salesOrderId) {
        queueWhatsAppAfterConfirmation(request.clientCommitId, {
          salesOrderId: response.data.saleId, locationId: request.locationId, orderNumber: response.data.orderNumber,
        })
      }
      clearPendingCommit()
      setTenderLines([createTenderLine()])
      setSelectedCustomerId("")
      searchRef.current?.focus()
      notifications.success(
        t("notifications.saleSuccessTitle"),
        t("notifications.saleSuccessMessage", {
          number: response.data.orderNumber,
          total: money.format(response.data.total),
          tender: activeTenderCount > 1 ? t("tender.splitTender", { count: activeTenderCount }) : t(`tender.methods.${primaryTenderMethod}`),
        }),
        { category: "sales", priority: "high", duration: 9000 },
      )
      if (response.data.receiptStatus === "RETRY_REQUIRED") {
        notifications.warning(
          t("notifications.receiptTitle"),
          t("notifications.receiptMessage", {
            channel: t("receipt.channels.NONE"),
            status: response.data.receiptStatus,
          }),
          { category: "receipt", priority: "high", duration: 9000 },
        )
      }
      notifications.info(
        t("notifications.salePostedTitle"),
        t("notifications.salePostedMessage", {
          inventory: t("notifications.inventoryPosted"),
          finance: t("notifications.financePosted"),
          drawer: t("notifications.drawerPosted"),
          customer: selectedCustomer ? t("notifications.customerPosted") : t("notifications.walkInPosted"),
        }),
        { category: "financial", duration: 9000 },
      )
      if (response.data.delivery) {
        notifications.info(
          t("notifications.receiptTitle"),
          t("notifications.receiptMessage", {
            channel: t(`receipt.channels.${response.data.delivery.channel}`),
            status: response.data.delivery.status,
          }),
          { category: "receipt", duration: 7000 },
        )
      }
    } catch (error) {
      notifications.removeNotification(pendingId)
      // A lost response cannot establish whether the retained sale committed.
      notifications.warning(
        t("recovery.title"),
        t("recovery.failed"),
        { category: "sales", priority: "high" },
      )
    } finally {
      submissionInFlight.current = false
    }
  }

  async function revokeReceiptTokenForSale(tokenId: string, salesOrderId: string, reason: string) {
    try {
      const response = await revokeReceiptToken.mutateAsync({
        tokenId,
        salesOrderId,
        reason,
      })
      const error = actionError(response)

      if (error || !response.success) {
        notifications.error(t("notifications.receiptRevokeErrorTitle"), error || t("notifications.genericError"), {
          category: "receipt",
          priority: "high",
        })
        return
      }

      notifications.success(
        t("notifications.receiptRevokeSuccessTitle"),
        t("notifications.receiptRevokeSuccessMessage"),
        { category: "receipt", duration: 5000 },
      )
    } catch (error) {
      notifications.error(
        t("notifications.receiptRevokeErrorTitle"),
        toErrorMessage(error, t("notifications.genericError")),
        { category: "receipt", priority: "high" },
      )
    }
  }

  async function handleRevokeReceiptToken(tokenId: string) {
    if (!lastSale) return
    await revokeReceiptTokenForSale(tokenId, lastSale.saleId, "operator-revoked-from-pos")
  }

  function handleReceiptHistoryLookup() {
    setReceiptHistorySearchQuery(receiptHistorySearchDraft.trim())
    setReceiptHistorySaleId("")
  }

  async function handleRevokeHistoricalReceiptToken(tokenId: string, salesOrderId: string) {
    await revokeReceiptTokenForSale(tokenId, salesOrderId, "operator-revoked-from-pos-history")
  }

  function toggleFavorite(itemId: string) {
    setFavoriteItemIds((current) =>
      current.includes(itemId) ? current.filter((id) => id !== itemId) : [itemId, ...current],
    )
  }

  function chooseCatalogView(view: CatalogView) {
    setCatalogView(view)
    setSelectedCategoryId("")
  }

  function chooseCategory(categoryId: string) {
    setCatalogView("all")
    setSelectedCategoryId(categoryId)
  }

  function selectCustomer(customerId: string) {
    setSelectedCustomerId(customerId)
    setIsCustomerDialogOpen(false)
    setCustomerSearch("")
  }

  function selectWalkInCustomer() {
    setSelectedCustomerId("")
    setIsCustomerDialogOpen(false)
    setCustomerSearch("")
  }

  function changeLocation(nextLocationId: string) {
    if (nextLocationId === selectedLocationId) return

    if (hasCartLines) {
      notifications.warning(
        t("notifications.locationChangeBlockedTitle"),
        t("notifications.locationChangeBlockedMessage"),
        { category: "pos", priority: "high" },
      )
      return
    }

    const customerWasSelected = selectedCustomerId.length > 0
    setRecoverySelection(null)
    setSelectedCustomerId("")
    setCustomerSearch("")
    setIsCustomerDialogOpen(false)
    setSelectedTerminalId("")
    setSelectedLocationId(nextLocationId)

    if (customerWasSelected) {
      notifications.info(
        t("notifications.customerResetTitle"),
        t("notifications.customerResetMessage"),
        { category: "pos" },
      )
    }
  }

  function updateTenderLine(id: string, patch: Partial<TenderLineState>) {
    setTenderLines((current) => current.map((line) => (line.id === id ? { ...line, ...patch } : line)))
  }

  function addTenderLine() {
    setTenderLines((current) => [...current, createTenderLine("CASH")])
  }

  function removeTenderLine(id: string) {
    setTenderLines((current) => (current.length <= 1 ? current : current.filter((line) => line.id !== id)))
  }

  function renderWhatsAppStatus(salesOrderId: string, locationId: string) {
    const { feedback, checking, statusUnavailable, retryQueueRequest, checkStatus } = whatsApp
    if (feedback?.salesOrderId !== salesOrderId || feedback.locationId !== locationId) return null
    const canCheck = !["REQUESTING", "UNAVAILABLE", "ACCEPTED", "UNCERTAIN", "FAILED"].includes(feedback.status)
    return (
      <div className="mt-3 space-y-2 border-t border-[var(--dash-border-subtle)] pt-2 text-xs" data-testid="pos-whatsapp-status">
        <p className="font-medium">{t("receipt.whatsApp.order", { number: feedback.orderNumber })}</p>
        <p role="status">{t(`receipt.whatsApp.status.${feedback.status}`)}</p>
        {statusUnavailable ? <p role="alert">{t("receipt.whatsApp.statusUnavailable")}</p> : null}
        <div className="flex flex-wrap gap-2">
          {canCheck ? (
            <POSButton type="button" disabled={!isOnline || checking} className={cn(posButtonClass, "min-h-10 px-3 text-xs")} onClick={() => void checkStatus()}>
              {t(checking ? "receipt.whatsApp.checking" : "receipt.whatsApp.checkStatus")}
            </POSButton>
          ) : null}
          {feedback.status === "REQUEST_UNCONFIRMED" ? (
            <POSButton type="button" disabled={!isOnline || checking} className={cn(posButtonClass, "min-h-10 px-3 text-xs")} onClick={retryQueueRequest}>
              {t("receipt.whatsApp.retryRequest")}
            </POSButton>
          ) : null}
        </div>
      </div>
    )
  }

  const requiredReads = [locationsQuery, currentUserShiftQuery,
    ...(terminalsLocationId ? [terminalsQuery] : []),
    ...(selectedLocationId ? [catalogQuery] : []),
    ...(selectedTerminalId ? [activeShiftQuery, cartQuery] : []),
  ]
  const failedReads = requiredReads.filter(query => query.isError)
  const readsLoading = selectingRecoveryRegister || requiredReads.some(query => query !== catalogQuery && query.isLoading)
  const showingRequestedRecovery = recoverySelection === "selected"
    && selectedLocationId === recoveryRegister?.locationId && selectedTerminalId === recoveryRegister?.terminalId
  const localOfflineRecovery = <LocalOfflineRecovery organizationId={organizationId} userId={user?.id}
    locationId={selectedLocationId} terminalId={selectedTerminalId} sessionId={activeShift?.id}
    canRead={!selectingRecoveryRegister && hasPermission("pos.transactions.read")} canSend={hasPermission("pos.use")} locale={locale === "fr" ? "fr" : "en"} compact
    hideEmpty={!showingRequestedRecovery}
    focusForNavigation={showingRequestedRecovery && !readsLoading && !failedReads.length && pendingLoaded && !pendingCommit && !pendingStorageError} />
  if (failedReads.length) return <>{localOfflineRecovery}<DashboardErrorState
    locale={locale === "fr" ? "fr" : "en"}
    title={t("readState.failedTitle")}
    message={t("readState.failedMessage")}
    reset={() => { void Promise.all(failedReads.map(query => query.retryRead())) }}
  /></>
  // Catalogue search has its own loading state; keep the scanner input mounted while it loads.
  if (readsLoading) return <>{localOfflineRecovery}<DashboardRouteState
    kind="loading" locale={locale === "fr" ? "fr" : "en"}
    title={t("readState.loadingTitle")} message={t("readState.loadingMessage")}
    primaryHref={`/${locale}/dashboard`}
  /></>

  return (
    <div ref={workspaceRef} data-pos-workspace className={cn("dashboard-landing-theme dark min-h-screen overflow-x-clip text-[var(--dash-text)]", touchMode && "text-base")}>
      <header data-pos-header className="dashboard-landing-content !sticky top-16 z-20 border-b border-[var(--dash-border-subtle)] bg-[var(--dash-canvas)] px-4 py-2 text-[var(--dash-text)] lg:top-[68px]">
        <div className="mx-auto flex w-full max-w-[112rem] flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-[rgba(47,125,246,0.18)] text-[#8fb7ff] shadow-[0_16px_36px_rgba(47,125,246,0.18)] ring-1 ring-white/10">
                <Monitor className="h-5 w-5" />
                <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-[var(--dash-spruce)] shadow-[0_0_0_4px_rgba(45,212,191,0.14)]" />
              </span>
              <div className="min-w-0">
                <h1 className="truncate text-lg font-bold tracking-tight text-[var(--dash-text)]">{t("shell.title")}</h1>
                <p className="sr-only">{t("shell.subtitle")}</p>
              </div>
              {activeShift ? (
                <Badge variant="outline" className={posChipClass}>
                  {t("shift.open", { number: activeShift.sessionNumber })}
                </Badge>
              ) : (
                <Badge variant="outline" className={posCountChipClass}>{t("shift.closed")}</Badge>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <POSButton asChild className={cn(posButtonClass, "min-h-11 px-3")}>
              <Link
                prefetch={false}
                href={{
                  pathname: `/${locale}/dashboard/pos/activity`,
                  query: {
                    ...(selectedLocationId ? { locationId: selectedLocationId } : {}),
                    ...(selectedTerminalId && selectedTerminal?.id === selectedTerminalId ? { terminalId: selectedTerminalId } : {}),
                    ...(activeShift && activeShift.id === currentUserShift?.id && activeShift.locationId === selectedLocationId && activeShift.terminalId === selectedTerminal?.id ? { sessionId: activeShift.id } : {}),
                  },
                }}
              >
                <Clock aria-hidden="true" className="h-4 w-4" />
                {t("shell.todayActivity")}
              </Link>
            </POSButton>
            <Badge variant="outline" className="hidden gap-1.5 rounded-lg border-[var(--dash-info)]/35 bg-[var(--dash-info-soft)] px-3 py-2 text-[#cfe8ff] lg:flex">
              <Barcode className="h-4 w-4" />
              {locale === "fr" ? "Saisie code-barres" : "Barcode entry"}
            </Badge>
            <POSButton
              type="button"
              variant="outline"
              size="icon"
              className={cn(gridMode === "grid" ? posButtonActiveClass : posButtonClass)}
              onClick={() => setGridMode("grid")}
              title={t("view.grid")}
              aria-label={t("view.grid")}
              aria-pressed={gridMode === "grid"}
            >
              <LayoutGrid className="h-4 w-4" />
            </POSButton>
            <POSButton
              type="button"
              variant="outline"
              size="icon"
              className={cn(gridMode === "list" ? posButtonActiveClass : posButtonClass)}
              onClick={() => setGridMode("list")}
              title={t("view.list")}
              aria-label={t("view.list")}
              aria-pressed={gridMode === "list"}
            >
              <List className="h-4 w-4" />
            </POSButton>
            <POSButton
              type="button"
              variant="outline"
              onClick={() => setTouchMode((value) => !value)}
              aria-pressed={touchMode}
              className={cn(touchMode ? posButtonActiveClass : posButtonClass, touchMode && "h-14 px-5")}
            >
              <Smartphone className="h-4 w-4" />
              {t("shell.touchMode")}
            </POSButton>
          </div>
        </div>
      </header>
      {recoverySelection === "unavailable" ? (
        <p role="status" className="mx-4 my-3 rounded-lg border border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] p-3 text-sm text-[var(--dash-text)]">
          {localOfflineCopy[locale === "fr" ? "fr" : "en"].registerUnavailable}
        </p>
      ) : null}
      {pendingCommit || pendingStorageError ? (
        <section ref={recoveryPanelRef} tabIndex={-1} data-testid="pos-commit-recovery" aria-label={t(isRecoveryCartReviewed ? "recovery.reviewTitle" : "recovery.title")} className={cn("mx-4 my-3 scroll-mt-72 space-y-3 rounded-lg border p-4 text-[var(--dash-text)] outline-offset-4 focus-visible:outline focus-visible:outline-[var(--dash-brand)] md:scroll-mt-48", isRecoveryCartReviewed ? "border-[var(--dash-brand)] bg-[var(--dash-brand-soft)]" : "border-[var(--dash-warning)] bg-[var(--dash-warning-soft)]")}>
          <h2 className="font-semibold">{t(isRecoveryCartReviewed ? "recovery.reviewTitle" : "recovery.title")}</h2>
          {!isRecoveryCartReviewed ? <p className="text-sm">{t("recovery.explanation")}</p> : null}
          {pendingStorageError ? <p role="alert">{t("recovery.storageError")}</p> : null}
          {pendingCommit ? <p className="break-all text-xs">{t("recovery.reference", { reference: pendingCommit.request.clientCommitId })}</p> : null}
          {commitRecoveryError ? <p role="alert">{t(`recovery.${commitRecoveryError}`)}</p> : null}
          <div role="status" aria-live="polite">
            {recoverCommit.isPending ? t("recovery.checking") : null}
            {isRecoveryCartReviewed ? t("recovery.reviewReady") : null}
            {!isRecoveryCartReviewed && commitRecovery?.kind === "NOT_FOUND" ? t("recovery.notFound") : null}
            {commitRecovery?.kind === "PENDING" ? t("recovery.pending") : null}
            {commitRecovery?.kind === "NOT_COMMITTED" ? t("recovery.notCommitted") : null}
            {!isRecoveryCartReviewed && commitRecovery?.kind === "CART_CHANGED" ? t("recovery.cartChanged") : null}
            {!isRecoveryCartReviewed && commitRecovery?.kind === "CART_REVIEW_REQUIRED" ? t("recovery.legacyReview") : null}
            {commitRecovery?.kind === "RECORDED" ? (
              <p>{t("recovery.recorded", { number: commitRecovery.orderNumber, amount: money.format(commitRecovery.total), status: t(`recovery.status.${commitRecovery.currentStatus}`) })}</p>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {pendingCommit && commitRecovery?.kind === "RECORDED" && commitRecovery.currentStatus === "COMPLETED" && commitRecovery.receiptStatus === "READY" && hasPermission("pos.receipts.print") ? (
              <POSReceiptPrintLink locale={locale} salesOrderId={commitRecovery.saleId} locationId={pendingCommit.request.locationId} />
            ) : null}
            {isRecoveryCartReviewed ? <POSButton className={posButtonPrimaryClass} onClick={() => {
              setIsCheckoutOpen(true)
              const focusCheckout = () => {
                checkoutFooterRef.current?.focus({ preventScroll: true })
                checkoutFooterRef.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" })
              }
              if (checkoutFooterRef.current) focusCheckout()
              else window.setTimeout(focusCheckout, 0)
            }}>{t("recovery.continueCheckout")}</POSButton> : null}
            <POSButton className={posButtonClass} disabled={!pendingCommit || recoverCommit.isPending || commitSale.isPending} onClick={handleRecoverCommit}>{t("recovery.check")}</POSButton>
            {!reviewingChangedCart && commitRecovery?.kind === "NOT_FOUND" ? <POSButton className={posButtonClass} disabled={commitSale.isPending || recoverCommit.isPending || pendingStorageError} onClick={() => handleCommitSale(true)}>{t("recovery.retryOriginal")}</POSButton> : null}
            {!reviewingChangedCart && commitRecovery?.kind === "NOT_FOUND" && pendingCommit?.request.salesOrderId === cart?.id ? <POSButton className={posButtonClass} disabled={!checkout.ready || checkout.busy || commitSale.isPending} onClick={reviewChangedCart}>{t("recovery.reviewCurrent")}</POSButton> : null}
            {!reviewingChangedCart && commitRecovery?.kind === "CART_CHANGED" ? <POSButton className={posButtonClass} disabled={commitSale.isPending || recoverCommit.isPending || cartQuery.isFetching || pendingStorageError} onClick={reviewChangedCart}>{t("recovery.reviewChanged")}</POSButton> : null}
            {!reviewingChangedCart && commitRecovery?.kind === "CART_REVIEW_REQUIRED" ? <POSButton className={posButtonClass} disabled={commitSale.isPending || recoverCommit.isPending || cartQuery.isFetching || pendingStorageError} onClick={reviewChangedCart}>{t("recovery.reviewCurrent")}</POSButton> : null}
            {commitRecovery?.kind === "RECORDED" || commitRecovery?.kind === "NOT_COMMITTED" ? <POSButton className={posButtonClass} disabled={recoverCommit.isPending || commitSale.isPending} onClick={() => { if (clearPendingCommit()) checkoutFooterRef.current?.focus() }}>{t("recovery.acknowledge")}</POSButton> : null}
          </div>
          {pendingCommit && commitRecovery?.kind === "RECORDED" ? renderWhatsAppStatus(commitRecovery.saleId, pendingCommit.request.locationId) : null}
        </section>
      ) : null}

      <main className="dashboard-landing-content mx-auto flex min-h-[calc(100vh-132px)] w-full max-w-[112rem] flex-col gap-3 px-3 py-3 pb-28 sm:px-4 lg:px-5 xl:pb-6">
        <div className="grid min-h-0 flex-1 gap-3 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start">
          <div className="min-w-0 space-y-2">
      {activeShift && (!checkout.ready || checkout.error || needsResume || checkout.snapshot?.settled || (!pendingCommit && commitRecovery?.kind === "NOT_COMMITTED") || checkout.snapshot?.parked.length || checkout.snapshot?.historicalRequests?.length || checkout.snapshot?.recoveredSales?.length) ? <details open={Boolean(lifecycleError || !checkout.ready || needsResume)} id="pos-register-status" tabIndex={-1} aria-label={t("lifecycle.title")} className="mb-2 space-y-1 rounded-lg border border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] p-2 text-xs outline-offset-2">
        <summary className="min-h-10 cursor-pointer rounded-md py-2 font-semibold focus-visible:outline focus-visible:outline-[var(--dash-brand)]">{t("lifecycle.title")}{lifecycleError || needsResume ? <span className="ml-2 font-normal text-[var(--dash-warning)]">{locale === "fr" ? "Action requise" : "Action required"}</span> : null}</summary>
        <div className="space-y-2 pb-2">
        {lifecycleError ? <p role="alert">{lifecycleError}</p> : !checkout.ready ? <p role="status">{t("lifecycle.connecting")}</p> : null}
        {checkout.snapshot?.settled || (!pendingCommit && commitRecovery?.kind === "NOT_COMMITTED") ? <p role="status">{t("lifecycle.settled")}</p> : null}
        {checkout.snapshot?.recoveredSales?.map(sale => <p key={sale.salesOrderId} role="status">{t("lifecycle.recorded", { number: sale.orderNumber, amount: money.format(sale.total) })}</p>)}
        {needsResume ? <p>{t("lifecycle.resumeRequired")}</p> : null}
        <div className="flex flex-wrap gap-2">
          {needsResume && cart ? <>
            <POSButton className={posButtonClass} disabled={!checkout.ready || checkout.busy} onClick={() => handleCartLifecycle("RESUME", cart.id)}>{t("lifecycle.resume")}</POSButton>
            <POSButton className={posButtonClass} disabled={!checkout.ready || checkout.busy} onClick={() => handleCartLifecycle("PARK", cart.id)}>{t("lifecycle.startNew")}</POSButton>
          </> : null}
          {checkout.error ? <POSButton className={posButtonClass} onClick={() => checkout.refresh()}>{t("lifecycle.retry")}</POSButton> : null}
          {checkout.snapshot?.parked.map(parked => <POSButton key={parked.id} className={posButtonClass} disabled={!checkout.ready || checkout.busy || hasCartLines || pendingAffectsRegister} onClick={() => handleCartLifecycle("RESUME", parked.id)}>{t("lifecycle.resumeParked", { number: parked.orderNumber })}</POSButton>)}
          {checkout.snapshot?.historicalRequests?.map(request => <POSButton key={request.clientCommitId} className={posButtonClass} disabled={commitSale.isPending || pendingAffectsRegister} onClick={() => organizationId && user?.id && setPendingCommit({ version: 1, organizationId, actorId: user.id, request })}>{t("lifecycle.checkEarlier")}</POSButton>)}
        </div>
        {checkout.snapshot?.parked.length ? <p className="text-xs">{t("lifecycle.parkedPolicy")}</p> : null}
        </div>
      </details> : null}
        {localOfflineRecovery}
        <OfflineSyncStatusStrip
          compact
          className="scroll-mt-48 !gap-2 !px-3 !py-0"
          access={{ organizationId, userId: user?.id, canRead: hasPermission("pos.transactions.read"), canReview: hasPermission("controls.manage") }}
          locationId={selectedLocationId || undefined}
          terminalId={selectedTerminalId || undefined}
          sessionId={activeShift?.id}
          locale={locale === "fr" ? "fr" : "en"}
        />


            <details id="pos-register-setup" data-testid="pos-register-setup" open={!activeShift} className={cn("px-3", posSurfaceClass)}>
              <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-md py-2 text-sm outline-offset-2 focus-visible:outline focus-visible:outline-[var(--dash-brand)]">
                <Monitor aria-hidden="true" className={cn("h-4 w-4 shrink-0", posIconBrandClass)} />
                <span className="font-semibold">{t("setup.title")}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-[var(--dash-text-soft)]" title={`${selectedLocation?.name || t("setup.noLocation")} / ${selectedTerminal?.name || t("setup.noTerminal")}`}>{selectedLocation?.name || t("setup.noLocation")} / {selectedTerminal?.name || t("setup.noTerminal")}</span>
                <span className={cn("text-xs", activeShift ? "text-[var(--dash-spruce)]" : "text-[var(--dash-warning)]")}>{activeShift ? t("shift.active") : t("shift.notOpen")}</span>
              </summary>
              <div className="space-y-3 pb-3">

<div className="grid gap-3 lg:grid-cols-2">
            <div className={cn("min-w-0")}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <Monitor className={cn("h-4 w-4", posIconBrandClass)} />
                <h2 className="text-sm font-semibold">{t("setup.title")}</h2>
                {activeShift ? (
                  <Badge variant="outline" className={cn("ml-auto", posChipClass)}>
                    {t("setup.activeRegister")}
                  </Badge>
                ) : null}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className={posLabelClass}>
                  {t("setup.location")}
                  <select
                    className={cn(posSelectClass, "min-w-0")}
                    value={selectedLocationId}
                    disabled={locationsQuery.isLoading}
                    onChange={(event) => changeLocation(event.target.value)}
                  >
                    <option value="">{t("setup.chooseLocation")}</option>
                    {locations.map((location) => (
                      <option key={location.id} value={location.id}>
                        {location.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className={posLabelClass}>
                  {t("setup.terminal")}
                  <select
                    className={cn(posSelectClass, "min-w-0")}
                    value={selectedTerminalId}
                    disabled={!selectedLocationId || terminalsQuery.isLoading}
                    onChange={(event) => { setRecoverySelection(null); setSelectedTerminalId(event.target.value) }}
                  >
                    <option value="">{t("setup.chooseTerminal")}</option>
                    {terminals.map((terminal) => (
                      <option key={terminal.id} value={terminal.id}>
                        {terminal.terminalNumber} - {terminal.name}
                        {terminal.currentSessionId ? ` - ${t("setup.terminalOccupied")}` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>

            <div className={cn("min-w-0")}>
              <div className="mb-2 flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <Wallet className={cn("h-4 w-4", posIconSpruceClass)} />
                    <h2 className="text-sm font-semibold">{t("shift.title")}</h2>
                  </div>
                  <p className={cn("mt-1 text-xs", posMutedTextClass)}>
                    {selectedLocation?.name || t("setup.noLocation")} / {selectedTerminal?.name || t("setup.noTerminal")}
                  </p>
                </div>
                <Badge variant={activeShift ? "outline" : "secondary"}>
                  {activeShift ? t("shift.active") : selectedTerminalOccupied ? t("shift.occupied") : t("shift.notOpen")}
                </Badge>
              </div>

              {activeShift ? (
                <details data-testid="pos-shift-details" className="group">
                  <summary className="min-h-9 cursor-pointer rounded-md py-2 text-sm font-medium text-[var(--dash-text-soft)] outline-offset-2 focus-visible:outline focus-visible:outline-[var(--dash-brand)]">
                    {locale === "fr" ? "Détails et clôture de session" : "Shift details and closing"}
                  </summary>
                <div className="space-y-3 pt-2">
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div className={cn("p-2", posInsetClass)}>
                      <div className={cn("flex items-center gap-1.5 text-xs", posMutedTextClass)}>
                        <Wallet className="h-3.5 w-3.5" />
                        {t("shift.openingBalance")}
                      </div>
                      <div className="mt-1 font-semibold tabular-nums">{money.format(activeShift.openingBalance)}</div>
                    </div>
                    <div className={cn("p-2", posInsetClass)}>
                      <div className={cn("flex items-center gap-1.5 text-xs", posMutedTextClass)}>
                        <Banknote className="h-3.5 w-3.5" />
                        {t("metrics.sessionSales")}
                      </div>
                      <div className="mt-1 font-semibold tabular-nums">{money.format(activeShift.totalSales)}</div>
                    </div>
                    <div className={cn("p-2", posInsetClass)}>
                      <div className={cn("flex items-center gap-1.5 text-xs", posMutedTextClass)}>
                        <Receipt className="h-3.5 w-3.5" />
                        {t("metrics.transactions")}
                      </div>
                      <div className="mt-1 font-semibold tabular-nums">{activeShift.transactionCount}</div>
                    </div>
                    <div className={cn("p-2", posInsetClass)}>
                      <div className={cn("flex items-center gap-1.5 text-xs", posMutedTextClass)}>
                        <Wallet className="h-3.5 w-3.5" />
                        {t("metrics.cashDrawer")}
                      </div>
                      <div className="mt-1 font-semibold tabular-nums">
                        {money.format(activeShift.cashDrawer?.currentBalance ?? activeShift.expectedBalance)}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Input
                      value={closingBalance}
                      type="number"
                      inputMode={cashFractionDigits === 0 ? "numeric" : "decimal"}
                      min="0"
                      max={cashFractionDigits === 0 ? "999999999999" : "999999999999.99"}
                      step={cashFractionDigits === 0 ? "1" : "0.01"}
                      aria-label={t("shift.countedCash")}
                      aria-describedby={cashFractionDigits === 0 ? "pos-closing-balance-hint" : undefined}
                      aria-invalid={closingBalanceInput !== "" && !hasValidCloseBalance}
                      onChange={(event) => {
                        setClosingBalance(event.target.value)
                        setCloseShiftError(null)
                      }}
                      placeholder={t("shift.closingPlaceholder")}
                      className={cn(posFieldClass, "min-w-0 flex-1 basis-32")}
                    />
                    <POSButton
                      type="button"
                      variant="outline"
                      className={posButtonClass}
                      onClick={setExactClosingBalance}
                      disabled={closeShift.isPending}
                    >
                      {t("shift.useExpectedCash")}
                    </POSButton>
                    <POSButton
                      type="button"
                      variant="outline"
                      className={posButtonClass}
                      onClick={() => setIsEndShiftDialogOpen(true)}
                      disabled={closeShift.isPending}
                    >
                      {t("shift.close")}
                    </POSButton>
                  </div>
                  {cashFractionDigits === 0 ? <p id="pos-closing-balance-hint" className={cn("text-xs", posMutedTextClass)}>{t("shift.wholeCurrencyAmounts", { currency })}</p> : null}
                </div>
                </details>
              ) : selectedTerminalOccupied ? (
                <div role="status" className={cn("rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900", "dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100")}>
                  {t("shift.occupiedDescription", {
                    number: selectedTerminal?.currentSession?.sessionNumber ?? selectedTerminal?.terminalNumber ?? "",
                  })}
                </div>
              ) : (
                <div className="space-y-2">
                <label htmlFor="pos-opening-balance" className={posLabelClass}>
                  {t("shift.openingBalance")}
                </label>
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="pos-opening-balance"
                    value={openingBalance}
                    type="number"
                    inputMode={cashFractionDigits === 0 ? "numeric" : "decimal"}
                    aria-invalid={!hasValidOpeningBalance}
                    aria-describedby={[cashFractionDigits === 0 ? "pos-opening-balance-hint" : "", openShiftError ? "pos-open-shift-error" : ""].filter(Boolean).join(" ") || undefined}
                    disabled={openShift.isPending}
                    min="0"
                    max={cashFractionDigits === 0 ? "999999999999" : "999999999999.99"}
                    step={cashFractionDigits === 0 ? "1" : "0.01"}
                    onChange={(event) => setOpeningBalance(event.target.value)}
                    placeholder={t("shift.openingPlaceholder")}
                    className={posFieldClass}
                  />
                  <POSButton
                    type="button"
                    className={posButtonPrimaryClass}
                    onClick={handleOpenShift}
                    disabled={!selectedTerminalId || selectedTerminalOccupied || openShift.isPending || !hasValidOpeningBalance}
                  >
                    {t("shift.openCta")}
                  </POSButton>
                </div>
                {cashFractionDigits === 0 ? <p id="pos-opening-balance-hint" className={cn("text-xs", posMutedTextClass)}>{t("shift.wholeCurrencyAmounts", { currency })}</p> : null}
                {openShiftError ? <p id="pos-open-shift-error" role="alert" className="text-sm text-[var(--dash-danger)]">{openShiftError}</p> : null}
                </div>
              )}
            </div>

          </div>
        <details data-testid="pos-device-status" className={cn("px-3", posSurfaceClass)}>
          <summary className="flex min-h-10 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-md py-2 text-xs font-medium outline-offset-2 focus-visible:outline focus-visible:outline-[var(--dash-brand)]">
            <Wifi aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{locale === "fr" ? "État et reprise du navigateur" : "Device status and browser recovery"}</span>
            <span className="ml-auto text-[var(--dash-text-soft)]">{t(isOnline ? "hardware.online" : "hardware.offline")} · {t("hardware.browserPrint")}</span>
          </summary>
          <div className="space-y-3 pb-3">
            <div className="grid gap-2 sm:grid-cols-2">{hardwareStatuses.map(status => <div key={status.label} className="flex items-center justify-between gap-2 rounded-md border border-[var(--dash-border-subtle)] px-2 py-2 text-xs"><span>{status.label}</span><span>{status.value}</span></div>)}</div>
            <p className="text-xs text-[var(--dash-text-soft)]">{t("hardware.deviceHelp")}</p>
            <p className="text-xs text-[var(--dash-text-soft)]">{localOfflineCopy[locale === "fr" ? "fr" : "en"].unsupported}</p>
          </div>
        </details>
</div>
            </details>

            <section className="min-w-0">
            <div data-pos-search className="pos-persistent-search rounded-lg border border-[var(--dash-border)] bg-[var(--dash-surface)] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dash-text-faint)]" />
                  <Input
                    ref={searchRef}
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t("search.placeholder")}
                    aria-label={t("search.placeholder")}
                    aria-describedby="pos-search-help"
                    className={cn(posFieldClass, "pl-9", touchMode && "h-14 text-base")}
                  />
                </div>
                <Badge variant="outline" className={cn("px-3 py-2", posChipClass)}>
                  {t("catalog.showing", { count: visibleCatalogItems.length })}
                </Badge>
                {hasCartLines ? <POSButton type="button" variant="outline" className={cn(posButtonClass, "h-11 px-3")} disabled={!cart || !checkout.ready || checkout.busy || pendingAffectsRegister} onClick={() => cart && handleCartLifecycle("PARK", cart.id)} title={t("smart.parkSale")} aria-label={t("smart.parkSale")}><PauseCircle className="h-4 w-4" /><span className="hidden sm:inline">{t("smart.parkSale")}</span></POSButton> : null}
                {canSell && activeShift && organizationId && user?.id && hasPermission("pos.transactions.refund") ? (
                  <POSReturns
                    key={`${selectedLocationId}:${selectedTerminalId}:${activeShift.id}`}
                    locale={locale}
                    organizationId={organizationId}
                    actorId={user.id}
                    locationId={selectedLocationId}
                    terminalId={selectedTerminalId}
                    sessionId={activeShift.id}
                    disabled={!isOnline || !pendingLoaded || needsSaleRecovery || commitSale.isPending}
                    className="px-3"
                  />
                ) : null}
                <POSButton type="button" variant="outline" className={cn(posButtonClass, "h-11 px-3")} disabled={!activeShift} onClick={() => setIsEndShiftDialogOpen(true)} title={t("smart.endShift")} aria-label={t("smart.endShift")}><ClipboardList className="h-4 w-4" /><span className="hidden sm:inline">{t("smart.endShift")}</span></POSButton>
                {search ? <POSButton type="button" variant="outline" className={posButtonClass} onClick={() => { setSearch(""); searchRef.current?.focus() }}>{t("search.clear")}</POSButton> : null}
              </div>
              <p id="pos-search-help" className={cn("sr-only", posMutedTextClass)}>{t("search.help")}</p>

            </div>
            <div className="mb-2 min-w-0 px-1">
              <ScrollArea className="mt-2 w-full whitespace-nowrap">
                <div className="flex gap-2 pb-2">
                  <POSButton
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn(catalogView === "all" && !selectedCategoryId ? posButtonActiveClass : posButtonClass)}
                    onClick={() => chooseCatalogView("all")}
                  >
                    <Boxes className="h-4 w-4" />
                    {t("categories.all")}
                  </POSButton>
                  <POSButton
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn(catalogView === "favorites" ? posButtonActiveClass : posButtonClass)}
                    onClick={() => chooseCatalogView("favorites")}
                  >
                    <Star className="h-4 w-4" />
                    {t("categories.favorites")}
                    <Badge variant="outline" className={cn("ml-1 h-5 px-1.5", posCountChipClass)}>
                      {favoriteItemIds.length}
                    </Badge>
                  </POSButton>
                  <POSButton
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn(catalogView === "recent" ? posButtonActiveClass : posButtonClass)}
                    onClick={() => chooseCatalogView("recent")}
                  >
                    <Clock className="h-4 w-4" />
                    {t("categories.recent")}
                    <Badge variant="outline" className={cn("ml-1 h-5 px-1.5", posCountChipClass)}>
                      {recentItemIds.length}
                    </Badge>
                  </POSButton>
                  <Separator orientation="vertical" className="h-8" />
                  {catalog.categories.map((category) => (
                    <POSButton
                      key={category.id}
                      type="button"
                      variant="outline"
                      size="sm"
                      className={cn(selectedCategoryId === category.id ? posButtonActiveClass : posButtonClass)}
                      onClick={() => chooseCategory(category.id)}
                    >
                      {localizedName(category, locale)}
                    </POSButton>
                  ))}
                </div>
                <ScrollBar orientation="horizontal" />
              </ScrollArea>
            </div>

            {!canSell ? (
              <div className={posEmptyClass}>
                <Barcode className={cn("mx-auto mb-3 h-10 w-10", posIconBrandClass)} />
                <h2 className="text-lg font-semibold">{t("empty.openShiftTitle")}</h2>
                <p className={cn("mx-auto mt-2 max-w-md text-sm", posMutedTextClass)}>{t("empty.openShiftDescription")}</p>
              </div>
            ) : catalogQuery.isLoading ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {Array.from({ length: 12 }).map((_, index) => (
                  <div key={index} className="h-56 animate-pulse rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.54)]" />
                ))}
              </div>
            ) : visibleCatalogItems.length === 0 ? (
              <div className={posEmptyClass}>
                {t("empty.noItems")}
              </div>
            ) : (
              <div className={cn(gridMode === "grid" ? "grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" : "space-y-2")}>
                {visibleCatalogItems.map((item) => (
                  <POSCatalogCard
                    key={item.id}
                    item={item}
                    locale={locale}
                    formattedPrice={money.format(item.sellingPrice)}
                    inCartQuantity={cartQuantitiesByItemId.get(item.id) ?? 0}
                    isFavorite={favoriteItemIds.includes(item.id)}
                    disabled={!canEditCart || addLine.isPending}
                    view={gridMode}
                    touchMode={touchMode}
                    onAdd={() => handleAddItem(item.id)}
                    onDetails={(trigger) => {
                      productDialogTriggerRef.current = trigger
                      setSelectedProductId(item.id)
                    }}
                    onToggleFavorite={() => toggleFavorite(item.id)}
                  />
                ))}
              </div>
            )}
            </section>
          </div>

          <POSCheckoutShell
            locale={locale}
            lineCount={cart?.lines.length ?? 0}
            formattedTotal={money.format(cart?.total ?? 0)}
            open={isCheckoutOpen}
            onOpenChange={setIsCheckoutOpen}
            onReturnToSearch={() => searchRef.current?.focus()}
            onCloseAutoFocus={(event) => {
              if (blockerFocusAfterCloseRef.current) {
                const focus = blockerFocusAfterCloseRef.current
                blockerFocusAfterCloseRef.current = null
                event.preventDefault()
                focus()
                return
              }
              if (!recoveryFocusAfterCloseRef.current) return
              recoveryFocusAfterCloseRef.current = false
              event.preventDefault()
              recoveryPanelRef.current?.focus({ preventScroll: true })
              recoveryPanelRef.current?.scrollIntoView?.({ block: "start", behavior: "instant" })
            }}
          >
            <div className={cn("flex h-full min-h-0 flex-col", posSurfaceClass)}>
              <div data-testid="pos-checkout-scroll-region" tabIndex={0} aria-label={locale === "fr" ? "Contenu du panier et modes de paiement" : "Cart items and tender"} className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-py-3 outline-offset-[-2px] focus-visible:outline focus-visible:outline-[var(--dash-brand)]">
              <section className="border-b border-[var(--dash-border-subtle)] p-3" aria-label={t("customers.title")}>
                <div className="flex min-w-0 items-center gap-2">
                  <UserRound aria-hidden="true" className={cn("h-4 w-4 shrink-0", posIconBrandClass)} />
                  <div className="min-w-0 flex-1">
                    <h2 className={cn("text-xs", posMutedTextClass)}>{t("customers.title")}</h2>
                    <p className="break-words text-sm font-semibold">{currentCustomerLabel}</p>
                  </div>
                  <POSButton type="button" className={cn(posButtonClass, "min-h-10 px-3 text-xs")} disabled={!selectedLocationId} onClick={(event) => { customerDialogTriggerRef.current = event.currentTarget; setIsCustomerDialogOpen(true) }}>
                    {selectedCustomer ? t("customers.change") : t("customers.choose")}
                  </POSButton>
                  {selectedCustomer ? <POSButton type="button" className={cn(posButtonClass, "min-h-10 px-2 text-xs")} onClick={selectWalkInCustomer}>{t("customers.walkIn")}</POSButton> : null}
                </div>
                {selectedCustomer ? <p className={cn("mt-2 break-words text-xs", posMutedTextClass)}>
                  {selectedCustomer.phone || selectedCustomer.email || selectedCustomer.code || t("customers.noContact")} · {t("customers.orders", { count: selectedCustomer.totalOrders })} · {customerCreditLimit ? t("customers.creditLimit", { amount: money.format(customerCreditLimit) }) : t("customers.noCreditLimit")}
                </p> : null}
                {selectedCustomer && isCustomerCreditRisk ? <p className="mt-2 flex items-start gap-2 rounded-md bg-[var(--dash-warning-soft)] p-2 text-xs text-[var(--dash-warning)]"><AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0" />{t("customers.creditWarning")}</p> : null}
              </section>
              <div className={cn("shrink-0 border-b bg-[rgba(12,20,24,0.42)] p-2", posDividerClass)}>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-lg font-semibold text-[var(--dash-text)]">{t("cart.title")}</h2><p className="text-xs text-[var(--dash-text-muted)]">{locale === "fr" ? "Totaux des lignes : taxes applicables comprises" : "Line totals include applicable tax"}</p>
                  </div>
                  <div className="text-right">
                    {cart ? (
                      <Badge variant="outline" className={posCountChipClass}>
                        {cart.orderNumber}
                      </Badge>
                    ) : null}
                    <div className={cn("mt-2 text-xs", posMutedTextClass)}>
                      {t("cart.lines", { count: cart?.lines.length ?? 0 })}
                    </div>
                  </div>
                </div>
              </div>

              {cartAccessError ? <p role="alert" data-testid="pos-cart-access-error" className="mb-3 rounded-lg border border-[var(--dash-danger)] p-3 text-sm text-[var(--dash-danger)]">{t("notifications.cartWriteUnavailable")}</p> : null}
              <div
                data-testid="pos-cart-lines"
                className="shrink-0"
              >
                <div className="p-2 pr-3">
                  {!cart || cart.lines.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.36)] p-6 text-center text-sm text-[var(--dash-text-soft)]">
                      {t("cart.empty")}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {cart.lines.map((line) => {
                        const quantityOnHand = getCartLineAvailableQuantity(line)

                        return (
                        <div
                          key={line.id}
                          data-testid="pos-cart-line"
                          className={cn(
                            "px-2 py-0.5 transition-colors hover:border-[var(--dash-border)] hover:bg-[rgba(37,57,67,0.82)]",
                            touchMode && "py-2",
                            posPanelClass,
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div
                                className="truncate text-sm font-semibold"
                                title={locale === "fr" ? line.nameFr || line.nameEn : line.nameEn}
                              >
                                {locale === "fr" ? line.nameFr || line.nameEn : line.nameEn}
                              </div>
                              <div className={cn("mt-0.5 text-xs", posMutedTextClass)}>
                                {line.sku} - {money.format(line.unitPrice)}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-start gap-1.5">
                              <div className="pt-0.5 text-right text-sm font-bold tabular-nums">{money.format(line.lineTotal)}</div>
                              <POSButton
                                type="button"
                                variant="ghost"
                                size="icon"
                                className={cn("h-11 w-11 xl:h-9 xl:w-9", touchMode && "!h-11 !w-11", posButtonDangerClass)}
                                aria-label={t("cart.removeLine", {
                                  item: locale === "fr" ? line.nameFr || line.nameEn : line.nameEn,
                                })}
                                disabled={!canEditCart || removeLine.isPending}
                                onClick={() => handleRemove(line.id)}
                              >
                                <Trash2 className="h-4 w-4" />
                              </POSButton>
                            </div>
                          </div>
                          <div
                            className={cn(
                              "mt-1 flex min-h-7 items-center justify-between gap-3 rounded-md border bg-[rgba(12,20,24,0.28)] px-2 py-0",
                              touchMode && "mt-2 min-h-10 py-1.5",
                              posDividerClass,
                            )}
                          >
                            <label className="flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-[0.08em] text-[var(--dash-text-soft)]">
                              <span className="shrink-0">{t("stock.inCart")}</span>
                              <Input
                                type="number"
                                inputMode="decimal"
                                min="0"
                                max={quantityOnHand ?? undefined}
                                step="1"
                                value={quantityDrafts[line.id] ?? String(line.quantity)}
                                aria-label={t("cart.quantityFor", { item: locale === "fr" ? line.nameFr || line.nameEn : line.nameEn })}
                                disabled={!canEditCart || updateLine.isPending || commitSale.isPending}
                                aria-invalid={quantityErrors[line.id] || undefined}
                                aria-describedby={quantityErrors[line.id] ? `pos-quantity-error-${line.id}` : undefined}
                                onChange={(event) => {
                                  const { value } = event.target
                                  setQuantityDrafts((current) => ({ ...current, [line.id]: value }))
                                }}
                                onBlur={() => {
                                  void commitQuantityDraft(line.id)
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    event.preventDefault()
                                    event.currentTarget.blur()
                                  }
                                }}
                                className={cn(
                                  touchMode ? "h-11 w-24 text-base" : "h-10 w-20 xl:h-9",
                                  "text-center font-semibold tabular-nums",
                                  posFieldClass,
                                )}
                              />
                            </label>
                            {quantityOnHand !== null ? (
                              <div className={cn("shrink-0 text-right text-[11px]", posMutedTextClass)}>
                                {t("stock.available", { count: quantityOnHand })}
                              </div>
                            ) : null}
                          </div>
                          {quantityErrors[line.id] ? <p id={`pos-quantity-error-${line.id}`} role="alert" className="mt-1 text-xs text-[var(--dash-warning)]">{t(cartAccessError ? "notifications.cartWriteDeniedLine" : "notifications.quantityNotSavedMessage")}</p> : null}
                        </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div
                data-testid="pos-payment-panel"
                className={cn(
                  "flex shrink-0 flex-col border-t bg-[rgba(12,20,24,0.36)]",
                  posDividerClass,
                )}
              >
                <details data-testid="pos-totals-summary" className="px-3 py-1 text-xs tabular-nums">
                  <summary className="cursor-pointer rounded-md py-2 font-medium text-[var(--dash-text-soft)] focus-visible:outline focus-visible:outline-[var(--dash-brand)]">{locale === "fr" ? "Détail du montant" : "Price breakdown"}</summary>
                  <dl className="space-y-1 pb-2">
                    <div className="flex justify-between gap-2"><dt>{t("totals.subtotal")}</dt><dd>{money.format(cart?.subtotal ?? 0)}</dd></div>
                    {(cart?.discount ?? 0) > 0 ? <div className="flex justify-between gap-2"><dt>{t("totals.discount")}</dt><dd>{money.format(cart?.discount ?? 0)}</dd></div> : null}
                    <div className="flex justify-between gap-2"><dt>{t("totals.tax")}</dt><dd>{money.format(cart?.taxAmount ?? 0)}</dd></div>
                  </dl>
                </details>

                <div
                  data-testid="pos-tender-scroll-region"
                  className={cn("shrink-0 border-t px-3 py-2", posDividerClass)}
                >
                  {lastSale ? (
                  <div className="mb-3 rounded-lg border border-[var(--dash-spruce)]/25 bg-[var(--dash-spruce-soft)] p-3 text-sm text-[#d9fffb]">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2 font-semibold">
                          <CheckCircle2 className="h-4 w-4" />
                          {t("sale.committed", { number: lastSale.orderNumber })}
                        </div>
                        <div className="mt-1">
                          {t("sale.summary", {
                            total: money.format(lastSale.total),
                            change: money.format(lastSale.changeDue),
                          })}
                        </div>
                      </div>
                      <Badge variant="outline" className={posChipClass}>
                        {lastSale.paymentStatus}
                      </Badge>
                    </div>

                    <div className="mt-3 grid gap-1.5">
                      {[
                        t("timeline.saleCreated"),
                        t("timeline.inventoryUpdated"),
                        t("timeline.financePosted"),
                        t("timeline.drawerUpdated"),
                        lastSale.onAccountAmount > 0 ? t("timeline.customerLedgerUpdated") : t("timeline.walkInRecorded"),
                        ...(lastSale.delivery && lastSale.delivery.channel !== "NONE"
                          ? [t("timeline.receiptStatus", {
                              channel: t(`receipt.channels.${lastSale.delivery.channel}`),
                              status: lastSale.delivery.status,
                            })]
                          : []),
                      ].map((entry) => (
                        <div key={entry} className="flex items-center gap-2 text-xs">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          <span>{entry}</span>
                        </div>
                      ))}
                    </div>
                    {lastSale.accountingMovements ? (
                      <div className="mt-3 rounded-lg border border-[var(--dash-spruce)]/30 bg-[rgba(12,20,24,0.28)] p-2">
                        <div className="text-xs font-semibold uppercase tracking-[0.08em] text-[#d9fffb]">
                          {t("timeline.accountingMovements")}
                        </div>
                        <div className="mt-2 grid gap-1 text-xs">
                          <div className="flex items-center justify-between gap-3">
                            <span className="truncate">{t("timeline.saleJournalEntry")}</span>
                            <span className="shrink-0 font-mono">{lastSale.accountingMovements.saleJournalEntry.entryNumber}</span>
                          </div>
                          {lastSale.accountingMovements.paymentJournalEntries.map((entry) => (
                            <div key={entry.id} className="flex items-center justify-between gap-3">
                              <span className="truncate">{t("timeline.paymentJournalEntry")}</span>
                              <span className="shrink-0 font-mono">{entry.entryNumber}</span>
                            </div>
                          ))}
                          <div className="flex items-center justify-between gap-3 border-t border-[var(--dash-spruce)]/20 pt-1.5">
                            <span className="truncate">{t("timeline.balancedJournal")}</span>
                            <span className="shrink-0 font-mono">
                              {money.format(lastSale.accountingMovements.totalDebits)}
                            </span>
                          </div>
                        </div>
                      </div>
                    ) : null}
                    {lastSale.receipt?.digitalReceiptUrl ? (
                      <div className={cn("mt-2 truncate text-xs", posMutedTextClass)}>
                        {lastSale.receipt.digitalReceiptUrl}
                      </div>
                    ) : null}
                    {lastSale.receipt && lastSale.receiptStatus !== "RETRY_REQUIRED" && hasPermission("pos.receipts.print") ? (
                      <div className="mt-3">
                        <POSReceiptPrintLink locale={locale} salesOrderId={lastSale.saleId} locationId={lastSale.locationId} />
                      </div>
                    ) : null}
                    {canManageReceiptTokens && receiptTokensQuery.isError ? (
                      <div role="alert" className="mt-2 text-sm text-[var(--dash-warning)]">
                        {t("readState.failedMessage")}
                        <POSButton type="button" variant="outline" onClick={() => { void receiptTokensQuery.retryRead() }}>{t("readState.retry")}</POSButton>
                      </div>
                    ) : canManageReceiptTokens ? (
                      <ReceiptTokenControlStrip
                        tokens={receiptTokens}
                        isLoading={receiptTokensQuery.isFetching}
                        revokePendingTokenId={revokePendingTokenId}
                        labels={receiptTokenLabels}
                        onRevoke={handleRevokeReceiptToken}
                      />
                    ) : null}
                  </div>
                  ) : null}
                  {whatsApp.feedback && !pendingCommit && selectedLocationId === whatsApp.feedback.locationId
                    ? renderWhatsAppStatus(whatsApp.feedback.salesOrderId, whatsApp.feedback.locationId)
                    : null}

                  <details data-testid="pos-more-payment-options">
                    <summary className="cursor-pointer py-2 text-sm font-medium text-[var(--dash-text)]">{locale === "fr" ? "Options de règlement et reçu" : "Payment and receipt options"}</summary>
                  {primaryTenderMethod === "CASH" && quickCashAmounts.length > 0 ? (
                    <div className="grid grid-cols-2 gap-2">
                      {quickCashAmounts.filter((_, index) => index > 0).map((amount, index) => (
                        <POSButton
                          key={amount}
                          type="button"
                          variant="outline"
                          size="sm"
                          className={cn(
                            "w-full justify-center px-3 text-sm tabular-nums",
                            index > 1 && "col-span-2",
                            tenderPreview.totalTendered === amount ? posButtonActiveClass : posButtonClass,
                          )}
                          onClick={() => updateTenderLine(tenderLines[0].id, { amount: String(amount), method: "CASH" })}
                        >
                          <span className="min-w-0 truncate">
                            {money.format(amount)}
                          </span>
                        </POSButton>
                      ))}
                    </div>
                  ) : null}

                  <div>
                    <div className={cn("mb-1 text-xs font-medium", posMutedTextClass)}>{t("receipt.options")}</div>
                    <p data-testid="pos-receipt-availability" className={cn("mb-2 text-xs", posMutedTextClass)}>
                      {t(whatsApp.enabled ? "receipt.whatsApp.available" : hasPermission("pos.receipts.print") ? "receipt.browserDelivery" : "receipt.deliveryRestricted")}
                    </p>
                    {whatsApp.enabled && hasCartLines ? (
                      <fieldset disabled={commitSale.isPending || !canEditCart} className="space-y-2">
                        <label className="flex min-h-10 items-center gap-2 text-sm">
                          <Checkbox checked={whatsApp.draft.selected} onCheckedChange={checked => whatsApp.updateDraft(checked === true ? { selected: true } : { selected: false, destination: "", consent: false })} />
                          <span>{t("receipt.whatsApp.select")}</span>
                        </label>
                        {whatsApp.draft.selected ? (
                          <>
                            <label className={posLabelClass}>
                              {t("receipt.whatsApp.number")}
                              <Input
                                data-pos-whatsapp-destination
                                type="tel"
                                autoComplete="off"
                                value={whatsApp.draft.destination}
                                aria-invalid={Boolean(whatsApp.draft.destination && !whatsApp.validDestination)}
                                maxLength={40}
                                onChange={event => whatsApp.updateDraft({ destination: event.target.value, consent: false })}
                                className={cn("mt-1", posFieldClass)}
                              />
                            </label>
                            <label className="flex min-h-10 items-center gap-2 text-sm">
                              <Checkbox data-pos-whatsapp-consent checked={whatsApp.draft.consent} onCheckedChange={checked => whatsApp.updateDraft({ consent: checked === true })} />
                              <span>{t("receipt.whatsAppConsent")}</span>
                            </label>
                          </>
                        ) : null}
                      </fieldset>
                    ) : null}
                  </div>

                  </details>

                  <details className="mt-3 border-t border-[var(--dash-border-subtle)] pt-2">
                    <summary className="cursor-pointer rounded-md py-2 text-xs font-medium text-[var(--dash-text-soft)] focus-visible:outline focus-visible:outline-[var(--dash-brand)]">{locale === "fr" ? "Historique et accès aux reçus" : "Receipt history and access"}</summary>
                  {selectedLocationId && hasPermission("pos.receipts.reprint") ? (
                    <div className="mb-3 border-b border-[var(--dash-border-subtle)] pb-3">
                      <POSReceiptReprintForm locale={locale} locationId={selectedLocationId} />
                    </div>
                  ) : null}
                  <ReceiptTokenHistoryPanel
                    searchDraft={receiptHistorySearchDraft}
                    hasSearched={receiptHistorySearchQuery !== null}
                    selectedSaleId={receiptHistorySaleId}
                    saleResults={receiptHistorySales}
                    tokens={receiptHistoryTokens}
                    canManage={canManageReceiptTokens}
                    capabilityLoading={receiptTokenCapabilityQuery.isLoading}
                    capabilityUnavailable={receiptTokenCapabilityQuery.isError && receiptTokenCapabilityQuery.readState !== "denied"}
                    capabilityErrorMessage={receiptTokenCapabilityError || receiptTokenCapabilityUnavailableError}
                    salesLoading={receiptHistorySalesQuery.isFetching}
                    isLoading={receiptHistoryTokensQuery.isFetching}
                    salesErrorMessage={receiptHistorySalesError}
                    errorMessage={receiptHistoryError}
                    revokePendingTokenId={revokePendingTokenId}
                    controlLabels={receiptTokenLabels}
                    labels={receiptTokenHistoryLabels}
                    formatTotal={(amount) => money.format(amount)}
                    onSearchDraftChange={setReceiptHistorySearchDraft}
                    onLookup={handleReceiptHistoryLookup}
                    onSelectSale={setReceiptHistorySaleId}
                    onRevoke={handleRevokeHistoricalReceiptToken}
                  />
                  </details>
                </div>

              </div>
              </div>
                <div ref={checkoutFooterRef} tabIndex={-1} data-testid="pos-charge-footer" className={cn("shrink-0 border-t bg-[var(--dash-surface-raised)] px-3 py-2 outline-offset-4 focus-visible:outline focus-visible:outline-[var(--dash-brand)]", posDividerClass)}>
                  <div data-testid="pos-total-due" className="mb-2 flex items-start justify-between gap-3">
                    <div><p className="text-sm font-semibold">{t("totals.total")}</p><p className="text-xs text-[var(--dash-text-muted)]">{locale === "fr" ? "Taxes comprises" : "Includes tax"}</p></div>
                    <p className="text-right text-2xl font-bold tabular-nums text-[var(--dash-text)]">{money.format(cart?.total ?? 0)}</p>
                  </div>
<div data-testid="pos-tender-controls" className="space-y-2">                  <div data-testid="pos-tender-rows" className="max-h-36 space-y-2 overflow-y-auto overscroll-contain">
                    {tenderLines.map((line, index) => (
                      <div key={line.id} className="px-0.5">
                        <div className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)_auto] items-end gap-2">
                          <label className={posLabelClass}>
                            {t("tender.method")}
                            <select
                              className={cn(posSelectClass, "h-11")}
                              value={line.method}
                              onChange={(event) => {
                                const method = event.target.value as TenderMethod
                                updateTenderLine(line.id, {
                                  method,
                                  paymentTransactionId: isElectronicTenderMethod(method)
                                    ? line.paymentTransactionId
                                    : "",
                                })
                              }}
                            >
                              {tenderMethods.map((method) => (
                                <option key={method} value={method}>
                                  {t(`tender.methods.${method}`)}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className={posLabelClass}>
                            {t("tender.amount")}
                            <Input
                              ref={index === 0 ? tenderAmountRef : undefined}
                              value={line.amount}
                              type="number"
                              inputMode={cashFractionDigits === 0 ? "numeric" : "decimal"}
                              min="0"
                              step={cashFractionDigits === 0 ? "1" : "0.01"}
                              onChange={(event) => updateTenderLine(line.id, { amount: event.target.value })}
                              placeholder={index === 0 && tenderLines.length === 1 ? money.format(cartTotal) : (cashFractionDigits === 0 ? "0" : "0.00")}
                              className={cn("mt-1 h-11", posFieldClass)}
                            />
                          </label>

                          <POSButton
                            type="button"
                            variant="ghost"
                            size="icon"
                            className={cn("mb-0 h-10 w-10", posButtonDangerClass)}
                            disabled={tenderLines.length <= 1}
                            onClick={() => removeTenderLine(line.id)}
                            title={t("tender.removeTender")}
                          >
                            <Trash2 className="h-4 w-4" />
                          </POSButton>
                        </div>

                        {isElectronicTenderMethod(line.method) ? (
                          <label className={cn("mt-2", posLabelClass)}>
                            {t("tender.providerEvidence")}
                            <Input
                              value={line.paymentTransactionId}
                              onChange={(event) => updateTenderLine(line.id, { paymentTransactionId: event.target.value })}
                              placeholder={t("tender.providerEvidencePlaceholder")}
                              autoComplete="off"
                              className={cn("mt-1 h-11", posFieldClass)}
                            />
                            <span className={cn("mt-1 block text-xs", posMutedTextClass)}>
                              {t("tender.providerEvidenceHelp")}
                            </span>
                          </label>
                        ) : null}
                      </div>
                    ))}
                  </div>

                  <div className="flex gap-2">
                    {primaryTenderMethod === "CASH" && hasCartLines ? <POSButton type="button" className={cn(posButtonClass, "h-9 flex-1")} onClick={() => updateTenderLine(tenderLines[0].id, { amount: String(quickCashAmounts[0] ?? cartTotal), method: "CASH" })}>{t("tender.exact")}</POSButton> : null}
                    <POSButton type="button" className={cn(posButtonClass, "h-9 flex-1")} onClick={addTenderLine}><Plus className="h-4 w-4" />{t("tender.addTender")}</POSButton>
                  </div>
                </div>
                  {saleAccessError ? (
                    <p role="alert" data-testid="pos-sale-access-error" className="rounded-lg border border-[var(--dash-danger)] px-3 py-2 text-sm text-[var(--dash-danger)]">
                      {t("notifications.saleAccessUnavailable")}
                    </p>
                  ) : null}
                  {chargeBlocker && !needsSaleRecovery ? <div id="pos-lifecycle-blocker" role="status" className={cn("mt-2 rounded-md px-2 py-1.5 text-xs", hasCartLines || !canSell || lifecycleError ? "bg-[var(--dash-warning-soft)] text-[var(--dash-warning)]" : "text-[var(--dash-text-soft)]")}>
                    <p>{chargeBlocker}</p>
                    {blockerNextStep ? <p className="mt-1 text-[var(--dash-text-soft)]">{blockerNextStep}</p> : null}
                    {blockerTarget ? <button type="button" className="min-h-9 font-semibold underline underline-offset-2 focus-visible:outline focus-visible:outline-[var(--dash-brand)]" onClick={(event) => handleBlockerAction(event.currentTarget)}>{blockerActionLabel}</button> : null}
                  </div> : null}
                  {needsSaleRecovery ? (
                    <div className="mb-2 rounded-md border border-[var(--dash-warning)] bg-[var(--dash-warning-soft)] p-2 text-sm">
                      <p id="pos-charge-blocker" role="status">{t("recovery.chargePaused")}</p>
                      <POSButton
                        type="button"
                        className={cn(posButtonClass, "mt-2 w-full")}
                        onClick={() => {
                          recoveryFocusAfterCloseRef.current = Boolean(document.querySelector('[data-testid="pos-tablet-checkout"]'))
                          setIsCheckoutOpen(false)
                          if (!recoveryFocusAfterCloseRef.current) {
                            recoveryPanelRef.current?.focus({ preventScroll: true })
                            recoveryPanelRef.current?.scrollIntoView?.({ block: "start", behavior: "instant" })
                          }
                        }}
                      >
                        {t("recovery.open")}
                      </POSButton>
                    </div>
                  ) : null}
                  <div data-testid="pos-charge-summary" className="mt-2 space-y-2 text-xs tabular-nums">
                    {hasCartLines && (onAccountAmountPreview > 0 || balancePreview > 0 || changePreview > 0) ? <div className="grid grid-cols-3 items-start gap-2 text-center">
                    <div className={cn("rounded-md border bg-[rgba(37,57,67,0.42)] px-2 py-1", posDividerClass)}>
                      <div className={posMutedTextClass}>{locale === "fr" ? "Paiement prévu" : "Payment preview"}</div>
                      <div className="mt-0.5 font-semibold">{money.format(Math.max(0, paidPreview - onAccountAmountPreview))}</div>
                    </div>
                    {balancePreview > 0 || onAccountAmountPreview > 0 ? <div className={cn("rounded-md border bg-[rgba(37,57,67,0.42)] px-2 py-1", posDividerClass)}>
                      <div className={posMutedTextClass}>{onAccountAmountPreview > 0 ? (locale === "fr" ? "Reste à couvrir" : "Uncovered") : t("tender.due")}</div>
                      <div className="mt-0.5 font-semibold">{money.format(balancePreview)}</div>
                    </div> : null}
                    {onAccountAmountPreview > 0 && <div className={cn("rounded-md border bg-[rgba(37,57,67,0.42)] px-2 py-1", posDividerClass)}>
                      <div className={posMutedTextClass}>{t("tender.methods.ON_ACCOUNT")}</div>
                      <div className="mt-0.5 font-semibold">{money.format(onAccountAmountPreview)}</div>
                    </div>}
                    {changePreview > 0 ? <div className={cn("rounded-md border bg-[rgba(37,57,67,0.42)] px-2 py-1", posDividerClass)}>
                      <div className={posMutedTextClass}>{t("tender.change")}</div>
                      <div className="mt-0.5 font-semibold">{money.format(changePreview)}</div>
                    </div> : null}
                    </div> : null}
                    <POSButton
                      type="button"
                      className={cn(posButtonPrimaryClass, "h-12 w-full justify-center rounded-lg border text-base", posDividerClass, touchMode && "h-14")}
                      disabled={!canCommitSale}
                      aria-describedby={needsSaleRecovery ? "pos-charge-blocker" : chargeBlocker ? "pos-lifecycle-blocker" : undefined}
                      onClick={() => handleCommitSale()}
                    >
                      <CreditCard className="h-4 w-4" />
                      {t("charge.cta", { amount: money.format(cart?.total ?? 0) })}
                    </POSButton>
                  </div>
                </div>
            </div>
          </POSCheckoutShell>
        </div>
      </main>

      <Dialog open={!!selectedProduct} onOpenChange={(open) => !open && setSelectedProductId("")}>
        <DialogContent onCloseAutoFocus={(event) => {
          event.preventDefault()
          const trigger = productDialogTriggerRef.current
          if (trigger?.isConnected) trigger.focus()
          else searchRef.current?.focus()
        }} className={cn("max-w-2xl", posDialogClass)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <PackageCheck className={cn("h-5 w-5", posIconBrandClass)} />
              {selectedProduct ? localizedName(selectedProduct, locale) : t("catalog.details")}
            </DialogTitle>
            <DialogDescription className={posMutedTextClass}>
              {t("catalog.detailDescription")}
            </DialogDescription>
          </DialogHeader>

          {selectedProduct ? (
            <div className="grid gap-3 md:grid-cols-[160px_1fr]">
              <div className="flex h-40 items-center justify-center overflow-hidden rounded-lg border border-[var(--dash-border-subtle)] bg-[rgba(12,20,24,0.58)] text-[var(--dash-text-faint)]">
                {selectedProduct.thumbnail ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={selectedProduct.thumbnail} alt={localizedName(selectedProduct, locale)} className="h-full w-full object-cover" />
                ) : (
                  <ImageIcon className="h-8 w-8" />
                )}
              </div>
              <div className="grid gap-2 text-sm">
                <div className="text-2xl font-semibold tabular-nums">{money.format(selectedProduct.sellingPrice)}</div>
                <div className="grid grid-cols-2 gap-2">
                  <div className={cn("p-2", posInsetClass)}>
                    <div className={cn("text-xs", posMutedTextClass)}>{t("catalog.sku")}</div>
                    <div className="break-all font-mono font-semibold">{selectedProduct.sku}</div>
                  </div>
                  <div className={cn("p-2", posInsetClass)}>
                    <div className={cn("text-xs", posMutedTextClass)}>{t("catalog.barcode")}</div>
                    <div className="break-all font-mono font-semibold">{selectedProduct.barcode || t("catalog.noBarcode")}</div>
                  </div>
                  <div className={cn("p-2", posInsetClass)}>
                    <div className={cn("text-xs", posMutedTextClass)}>{t("stock.onHand")}</div>
                    <div className="font-semibold">{selectedProduct.stock.quantityOnHand}</div>
                  </div>
                  <div className={cn("p-2", posInsetClass)}>
                    <div className={cn("text-xs", posMutedTextClass)}>{t("stock.availableLabel")}</div>
                    <div className="font-semibold">{selectedProduct.stock.quantityAvailable}</div>
                  </div>
                </div>
                <p className={cn("break-words text-xs", posMutedTextClass)}>
                  {selectedProduct.category ? localizedName(selectedProduct.category, locale) : t("catalog.noCategory")} · {selectedProduct.brand ? localizedName(selectedProduct.brand, locale) : t("catalog.noBrand")}
                </p>
                <div className="rounded-lg border border-[var(--dash-warning)]/25 bg-[var(--dash-warning-soft)] p-2 text-xs text-[#ffe4a8]">
                  {t("catalog.detailBackendNote")}
                </div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={isEndShiftDialogOpen} onOpenChange={setIsEndShiftDialogOpen}>
        <DialogContent className={cn("max-h-[90vh] max-w-2xl overflow-y-auto", posDialogClass)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ClipboardList className={cn("h-5 w-5", posIconBrandClass)} />
              {t("shift.closeWizardTitle")}
            </DialogTitle>
            <DialogDescription className={posMutedTextClass}>
              {t("shift.closeWizardDescription")}
            </DialogDescription>
          </DialogHeader>

          {activeShift ? (
            <div className="space-y-4">
              <div className="grid gap-2 md:grid-cols-5">
                {[
                  [t("shift.openingBalance"), money.format(activeShift.openingBalance)],
                  [t("metrics.sessionSales"), money.format(activeShift.totalSales)],
                  [t("metrics.transactions"), activeShift.transactionCount],
                  [t("shift.expectedCash"), money.format(expectedCloseBalance)],
                  [t("shift.variance"), closeVariance === null ? "-" : money.format(closeVariance)],
                ].map(([label, value]) => (
                  <div key={label} className={cn("p-2", posInsetClass)}>
                    <div className={cn("text-xs", posMutedTextClass)}>{label}</div>
                    <div className="mt-1 font-semibold tabular-nums">{value}</div>
                  </div>
                ))}
              </div>

              <div className="grid gap-2 md:grid-cols-5">
                {[
                  [t("tender.methods.CASH"), activeShift.cashTotal],
                  [t("tender.methods.CARD"), activeShift.cardTotal],
                  [t("tender.methods.MOBILE_MONEY"), activeShift.mobileMoneyTotal],
                  [t("tender.methods.BANK_TRANSFER"), activeShift.bankTransferTotal],
                  [t("tender.methods.ON_ACCOUNT"), activeShift.creditTotal],
                ].map(([label, value]) => (
                  <div key={label} className={cn("p-2", posInsetClass)}>
                    <div className={cn("text-xs", posMutedTextClass)}>{label}</div>
                    <div className="mt-1 font-semibold tabular-nums">{money.format(Number(value))}</div>
                  </div>
                ))}
              </div>

              <p className="text-xs">{t("lifecycle.closePolicy")}</p>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <label className={cn(posLabelClass, "min-w-0 flex-1")}>
                  {t("shift.countedCash")}
                  <Input
                    value={closingBalance}
                    type="number"
                    inputMode={cashFractionDigits === 0 ? "numeric" : "decimal"}
                    min="0"
                    max={cashFractionDigits === 0 ? "999999999999" : "999999999999.99"}
                    step={cashFractionDigits === 0 ? "1" : "0.01"}
                    aria-describedby={cashFractionDigits === 0 ? "pos-close-shift-balance-hint" : undefined}
                    aria-invalid={closingBalanceInput !== "" && !hasValidCloseBalance}
                    onChange={(event) => {
                      setClosingBalance(event.target.value)
                      setCloseShiftError(null)
                    }}
                    placeholder={money.format(expectedCloseBalance)}
                    required
                    className={cn("mt-1", posFieldClass)}
                  />
                </label>
                <POSButton
                  type="button"
                  variant="outline"
                  className={posButtonClass}
                  onClick={setExactClosingBalance}
                  disabled={closeShift.isPending}
                >
                  {t("shift.useExpectedCash")}
                </POSButton>
              </div>
              {cashFractionDigits === 0 ? <p id="pos-close-shift-balance-hint" className={cn("text-xs", posMutedTextClass)}>{t("shift.wholeCurrencyAmounts", { currency })}</p> : null}

              {needsVarianceExplanation && closeVariance !== null ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-center gap-2 rounded-lg border border-[var(--dash-warning)]/25 bg-[var(--dash-warning-soft)] px-3 py-2 text-sm text-[#ffe4a8]"
                >
                  <AlertTriangle className="h-4 w-4" />
                  {t("shift.varianceWarning", { amount: money.format(closeVariance) })}
                </div>
              ) : null}

              {needsVarianceExplanation ? (
                <label className={posLabelClass}>
                  {t("shift.varianceExplanation")}
                  <Textarea
                    value={varianceExplanation}
                    onChange={(event) => {
                      setVarianceExplanation(event.target.value)
                      setCloseShiftError(null)
                    }}
                    placeholder={t("shift.varianceExplanationPlaceholder")}
                    required
                    maxLength={500}
                    className={cn("mt-1 min-h-20", posFieldClass)}
                  />
                </label>
              ) : null}

              {closeShiftError ? (
                <div role="alert" className="rounded-lg border border-[var(--dash-danger)]/35 bg-[var(--dash-danger-soft)] px-3 py-2 text-sm text-[#ffd4db]">
                  {closeShiftError}
                </div>
              ) : null}

              <div className="flex justify-end gap-2">
                <POSButton type="button" variant="outline" className={posButtonClass} onClick={() => setIsEndShiftDialogOpen(false)}>
                  {t("common.cancel")}
                </POSButton>
                <POSButton
                  type="button"
                  className={posButtonPrimaryClass}
                  disabled={closeShift.isPending || !canSubmitCloseShift}
                  onClick={async () => {
                    if (await handleCloseShift()) {
                      setIsEndShiftDialogOpen(false)
                    }
                  }}
                >
                  {t("shift.close")}
                </POSButton>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={isCustomerDialogOpen} onOpenChange={setIsCustomerDialogOpen}>
        <DialogContent onCloseAutoFocus={(event) => {
          event.preventDefault()
          const trigger = customerDialogTriggerRef.current
          if (trigger?.isConnected && trigger !== document.body) trigger.focus()
          else searchRef.current?.focus()
        }} className={cn("max-h-[86vh] max-w-3xl overflow-hidden p-0", posDialogClass)}>
          <DialogHeader className={posDialogHeaderClass}>
            <DialogTitle className="flex items-center gap-2">
              <UsersRound className={cn("h-5 w-5", posIconBrandClass)} />
              {t("customers.choose")}
            </DialogTitle>
            <DialogDescription className={posMutedTextClass}>
              {selectedLocation
                ? t("customers.descriptionForLocation", { location: selectedLocation.name, count: customerTotal })
                : t("customers.locationRequired")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 p-5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dash-text-faint)]" />
              <Input
                ref={customerSearchRef}
                value={customerSearch}
                onChange={(event) => setCustomerSearch(event.target.value)}
                placeholder={t("customers.searchPlaceholder")}
                aria-label={t("customers.searchPlaceholder")}
                disabled={!selectedLocationId}
                className={cn(posFieldClass, "pl-9")}
              />
            </div>

            {customersQueryError ? (
              <div role="alert" className="rounded-lg border border-[var(--dash-danger)]/35 bg-[var(--dash-danger-soft)] px-3 py-2 text-sm text-[#ffd4db]">
                {customersQueryError}
                <POSButton type="button" variant="outline" onClick={() => { void customersQuery.retryRead() }}>{t("readState.retry")}</POSButton>
              </div>
            ) : null}

            <POSButton
              type="button"
              variant="outline"
              disabled={!selectedCustomerId}
              className={cn("h-auto w-full justify-start gap-3 rounded-lg p-3 disabled:cursor-default disabled:opacity-100", !selectedCustomerId ? posButtonActiveClass : posButtonClass)}
              onClick={selectWalkInCustomer}
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--dash-brand-soft)] text-sm font-semibold text-[#cfe8ff]">
                WI
              </span>
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate text-sm font-semibold">{t("customers.walkIn")}</span>
                <span className={cn("block text-xs", posMutedTextClass)}>{t("customers.walkInMeta")}</span>
              </span>
              {!selectedCustomerId ? (
                <Badge variant="outline" className={posChipClass}>
                  {t("customers.selected")}
                </Badge>
              ) : null}
            </POSButton>

            <ScrollArea className="h-[420px] pr-3">
              <div className="grid gap-2 md:grid-cols-2">
                {visibleCustomers.map((customer) => {
                  const isSelected = selectedCustomerId === customer.id

                  return (
                    <POSButton
                      key={customer.id}
                      type="button"
                      variant="outline"
                      disabled={isSelected}
                      className={cn("h-auto justify-start gap-3 rounded-lg p-3 text-left disabled:cursor-default disabled:opacity-100", isSelected ? posButtonActiveClass : posButtonClass)}
                      onClick={() => selectCustomer(customer.id)}
                    >
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--dash-spruce-soft)] text-sm font-semibold text-[#d9fffb]">
                        {customerInitials(customer.name)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">{customer.name}</span>
                        <span className={cn("block truncate text-xs", posMutedTextClass)}>
                          {customer.phone || customer.email || customer.code || t("customers.noContact")}
                        </span>
                        <span className={cn("block text-xs", posMutedTextClass)}>
                          {t("customers.orders", { count: customer.totalOrders })} / {money.format(customer.totalRevenue)}
                        </span>
                      </span>
                      {isSelected ? (
                        <Badge variant="outline" className={posChipClass}>
                          {t("customers.selected")}
                        </Badge>
                      ) : null}
                    </POSButton>
                  )
                })}
                {visibleCustomers.length === 0 ? (
                  <div className="col-span-full rounded-lg border border-dashed border-[var(--dash-border-subtle)] bg-[rgba(37,57,67,0.36)] px-4 py-8 text-center text-sm text-[var(--dash-text-soft)]">
                    {customersQuery.isLoading ? t("customers.loading") : t("customers.empty")}
                  </div>
                ) : null}
              </div>
            </ScrollArea>
          </div>
        </DialogContent>
      </Dialog>

      <div data-pos-shortcuts className="fixed bottom-0 left-0 right-0 z-30 hidden border-t border-[var(--dash-border-subtle)] bg-[rgba(20,33,41,0.94)] px-4 py-2 text-xs text-[var(--dash-text-soft)] backdrop-blur-xl xl:block">
        {t("hotkeys")}
      </div>
    </div>
  )
}
