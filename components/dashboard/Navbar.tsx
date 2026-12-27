"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import {
  Activity,
  Bell,
  Building2,
  ExternalLink,
  LogOut,
  Menu,
  Search,
} from "lucide-react"

import { useShellPermissions } from "@/components/dashboard/useShellPermissions"
import { BusinessRecordSearch } from "@/components/dashboard/BusinessRecordSearch"
import { DashboardLanguageLink } from "@/components/dashboard/DashboardLanguageLink"
import { DashboardMobileNavigation } from "@/components/dashboard/DashboardMobileNavigation"
import { useNotifications } from "@/components/notifications/NotificationProvider"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetTrigger, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import UserDropdownMenu from "@/components/UserDropdownMenu"
import {
  filterDashboardNavigation,
  findSidebarActiveContext,
  getDefaultSidebarLinks,
  getNavigationQuickAccess,
  getSidebarSections,
  searchSidebarDestinations,
} from "@/config/sidebar"
import { localizePath } from "@/i18n/routing"
import { signOut } from "@/lib/auth-client"
import { dashboardSharedCopy, localizeSidebarLinks, navigationLabel } from "@/lib/dashboard/presentation"
import { selfSignOutCopy } from "@/lib/security/self-sign-out-copy"
import { notificationCopy } from "@/lib/notifications/presentation"
import { dashboardRoleLabel } from "@/lib/dashboard/role-label"
import { cn } from "@/lib/utils"
import StoquifyLogo from "../global/kit-logo"

const OrganizationBanner = ({
  organizationName,
  organizationId,
  userRole,
  locale,
}: {
  organizationName: string
  organizationId: string
  userRole: string
  locale: "en" | "fr"
}) => {
  const copy = dashboardSharedCopy[locale].shell
  const shortOrgId = organizationId ? organizationId.slice(-6).toUpperCase() : "ORG"

  return (
    <div className="hidden min-w-0 items-center gap-3 rounded-xl border border-white/10 bg-white/[0.045] px-3 py-2 text-sm shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] 2xl:flex">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[rgba(47,125,246,0.16)] text-[#8fb7ff]">
        <Building2 className="h-4 w-4" aria-hidden="true" />
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-semibold text-white">{organizationName || copy.organization}</span>
          <span className="rounded-full bg-[rgba(45,212,191,0.14)] px-2 py-0.5 text-[0.66rem] font-bold uppercase tracking-[0.1em] text-[#7de8dc]">
            {userRole || copy.user}
          </span>
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-[0.68rem] font-medium text-[#8fa4ab]">
          <Activity className="h-3 w-3 text-[#2ec98a]" aria-hidden="true" />
          <span>{copy.session}</span>
          <span className="text-white/20">/</span>
          <span>{shortOrgId}</span>
        </div>
      </div>
    </div>
  )
}

const Navbar = ({ session }: { session: any }) => {
  const pathname = usePathname()
  const [mobileOpen, setMobileOpen] = useState(false)
  const [mobileSearchTerm, setMobileSearchTerm] = useState("")
  const [commandSearchTerm, setCommandSearchTerm] = useState("")
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const signOutLock = useRef(false)
  const { hasPermission } = useShellPermissions(session)
  const { soundEnabled, toggleSound } = useNotifications()
  const localePrefix = pathname.match(/^\/(en|fr)(?=\/)/)?.[1]
  const locale = localePrefix === "fr" ? "fr" : "en"
  const userRole = dashboardRoleLabel(session?.user?.roles?.[0], locale)
  const copy = dashboardSharedCopy[locale].shell
  const label = (text: string) => navigationLabel(text, locale)
  const signOutText = selfSignOutCopy[locale]
  const roles = session?.user?.roles
  const roleCodes = useMemo(() => roles?.map((role: { code?: string }) => role.code ?? ""), [roles])
  const normalizedPath = localePrefix ? pathname.replace(`/${localePrefix}`, "") : pathname
  const navigationPrefetch = normalizedPath === "/dashboard/finance/receivables" ? false : undefined
  const searchAuthority = JSON.stringify([
    session?.user?.id,
    session?.user?.organizationId,
    session?.user?.permissions,
    session?.user?.roles,
    session?.user?.moduleNavigation,
    session?.user?.commandCenterNavigation,
    locale,
  ])
  useEffect(() => {
    setCommandSearchTerm("")
    setMobileSearchTerm("")
  }, [searchAuthority])
  const localizedHref = (href: string) => {
    if (!href.startsWith("/")) {
      return href
    }

    return localizePath(href, locale)
  }
  const filteredLinks = useMemo(
    () => localizeSidebarLinks(filterDashboardNavigation(hasPermission, session?.user?.moduleNavigation, session?.user?.commandCenterNavigation), locale),
    [hasPermission, session?.user?.moduleNavigation, session?.user?.commandCenterNavigation, locale],
  )

  const activeContext = useMemo(
    () => findSidebarActiveContext(filteredLinks, normalizedPath),
    [filteredLinks, normalizedPath],
  )

  const activeHref = activeContext?.child?.href ?? activeContext?.link.href

  const pathSegments = pathname
    .split("/")
    .filter(Boolean)
    .filter((segment) => segment !== "en" && segment !== "fr")
  const fallbackSection = pathSegments[1] ?? pathSegments[0] ?? "dashboard"
  const fallbackPageTitle = normalizedPath === "/dashboard/purchases/payables/history" ? label("Supplier Transaction History") : fallbackSection
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ")
  const pageTitle = normalizedPath === "/dashboard/access-requests" ? label("Access requests") : activeContext?.child?.title ?? activeContext?.link.title ?? fallbackPageTitle
  const breadcrumb = normalizedPath === "/dashboard/access-requests" ? pageTitle : activeContext
    ? [label(activeContext.section.title), activeContext.link.title, activeContext.child?.title]
        .filter(Boolean)
        .join(" / ")
    : normalizedPath === "/dashboard/purchases/payables/history"
      ? [label("Operations"), label("Purchasing"), label("Supplier Transaction History")].join(" / ")
      : pathSegments.slice(0, 3).join(" / ") || "dashboard"

  const commandResults = useMemo(
    () => searchSidebarDestinations(filteredLinks, commandSearchTerm).slice(0, 7),
    [filteredLinks, commandSearchTerm],
  )

  const isMobileSearching = mobileSearchTerm.trim().length > 0
  const mobileSearchResults = useMemo(
    () => searchSidebarDestinations(filteredLinks, mobileSearchTerm),
    [filteredLinks, mobileSearchTerm],
  )
  const mobileNavigationLinks = useMemo(
    () => getDefaultSidebarLinks(filteredLinks, normalizedPath, roleCodes),
    [filteredLinks, normalizedPath, roleCodes],
  )

  const mobileSections = useMemo(
    () => getSidebarSections(mobileNavigationLinks),
    [mobileNavigationLinks],
  )

  const quickAccess = getNavigationQuickAccess(filteredLinks, roleCodes)

  const handleMobileOpenChange = (open: boolean) => {
    setMobileOpen(open)
    if (!open) setMobileSearchTerm("")
  }

  const handleLogout = async () => {
    if (signOutLock.current) return
    signOutLock.current = true
    setSigningOut(true)
    setSignOutFailed(false)
    try {
      await signOut()
    } catch {
      setSignOutFailed(true)
    } finally {
      signOutLock.current = false
      setSigningOut(false)
    }
  }

  return (
    <header className="dashboard-enterprise-toolbar sticky top-0 z-20 isolate flex min-h-16 w-full max-w-full flex-wrap items-center gap-2 border-b border-[var(--product-border-subtle)] bg-[var(--product-chrome)] px-2 py-2 text-[var(--product-text)] sm:px-4 lg:px-5">
      <Sheet open={mobileOpen} onOpenChange={handleMobileOpenChange}>
        <SheetTrigger asChild>
          <Button data-dashboard-navigation-trigger variant="outline" size="icon" className="dashboard-top-button relative z-10 min-h-11 min-w-11 shrink-0 rounded-lg md:hidden">
            <Menu className="h-5 w-5" aria-hidden="true" />
            <span className="sr-only">{locale === "fr" ? "Ouvrir le menu de navigation" : "Toggle navigation menu"}</span>
          </Button>
        </SheetTrigger>
        <SheetContent
          side="left"
          closeLabel={locale === "fr" ? "Fermer la navigation" : "Close navigation"}
          overlayClassName="motion-reduce:!animate-none"
          className={cn(
            "dashboard-enterprise-sidebar dashboard-sidebar-sheet flex h-dvh w-[calc(100%_-_1rem)] flex-col border-[var(--dash-border-subtle)] p-0 text-[var(--dash-text)] motion-reduce:!animate-none motion-reduce:!transition-none",
            "[&>button]:grid [&>button]:size-11 [&>button]:place-items-center [&>button]:rounded-lg [&>button]:border [&>button]:border-[var(--dash-border-subtle)] [&>button]:bg-[var(--dash-surface)] [&>button]:opacity-100 [&>button:focus]:ring-[var(--dash-brand-strong)] [&>button:focus]:ring-offset-0",
          )}
        >
          <SheetTitle className="sr-only">{locale === "fr" ? "Navigation de l’espace de travail" : "Workspace navigation"}</SheetTitle>
          <SheetDescription className="sr-only">{locale === "fr" ? "Recherchez une destination ou déconnectez votre session actuelle." : "Find a destination or sign out of your current session."}</SheetDescription>
          <div className="relative z-10 flex h-full min-h-0 flex-col px-4 pt-4 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            <div className="flex shrink-0 items-center pr-14">
              <Link href={localizedHref("/dashboard")} prefetch={navigationPrefetch} aria-label={copy.home} onClick={() => handleMobileOpenChange(false)}
                className="dashboard-sidebar-focus inline-flex min-h-11 min-w-0 items-center rounded-lg">
                <StoquifyLogo width={156} height={38} tagline="" theme="dark" />
              </Link>
            </div>

            <p className="my-3 min-w-0 shrink-0 break-words px-1 text-sm font-semibold text-[var(--dash-text)]">
              {session?.user?.organizationName || copy.organization}
            </p>

            <label className="relative mb-4 block shrink-0">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dash-text-soft)]" aria-hidden="true" />
              <input
                value={mobileSearchTerm}
                onChange={(event) => setMobileSearchTerm(event.target.value)}
                placeholder={copy.searchModules}
                aria-label={copy.searchNavigation}
                className="dashboard-sidebar-focus h-11 w-full rounded-lg border border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] pl-9 pr-3 text-base text-[var(--dash-text)] placeholder:text-[var(--dash-text-soft)]"
              />
            </label>

            <DashboardMobileNavigation sections={mobileSections} locale={locale} activeHref={activeHref}
              pathname={normalizedPath} searching={isMobileSearching} quickAccess={quickAccess} searchResults={mobileSearchResults}
              onNavigate={() => handleMobileOpenChange(false)} />

            <div className="shrink-0 border-t border-[var(--dash-border-subtle)] pt-2">
              <Button onClick={handleLogout} disabled={signingOut} variant="ghost"
                className="dashboard-sidebar-focus h-auto min-h-11 w-full justify-start whitespace-normal rounded-lg px-2.5 py-2 text-[var(--dash-text-soft)] hover:bg-[var(--dash-surface)] hover:text-[var(--dash-text)]">
                <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
                {signingOut ? signOutText.pending : signOutText.label}
              </Button>
              {signOutFailed && <p role="alert" className="px-2.5 py-1 text-sm text-[var(--dash-danger)]">{signOutText.failed}</p>}
            </div>
          </div>
        </SheetContent>
      </Sheet>
      <div className="relative z-10 hidden min-w-0 sm:block sm:max-w-[15rem] xl:max-w-[20rem]">
        <div className="flex items-center gap-2">
          <p className="truncate text-sm font-semibold text-[var(--product-text)]" title={pageTitle}>{pageTitle}</p>
        </div>
        <p className="mt-0.5 truncate text-xs text-[var(--product-text-soft)]" title={breadcrumb}>{breadcrumb}</p>
      </div>
      <OrganizationBanner locale={locale} organizationName={session?.user?.organizationName ?? ""} organizationId={session.user?.organizationId ?? ""} userRole={userRole} />
      <div className="relative z-10 order-last w-full min-w-0 lg:order-none lg:w-auto lg:flex-1 xl:max-w-md 2xl:max-w-xl">
        <BusinessRecordSearch query={commandSearchTerm} onQueryChange={setCommandSearchTerm}
          locale={locale} authority={searchAuthority}
          pages={commandResults.map(item => ({
            href: item.href,
            title: item.title,
            context: item.parentTitle === item.title ? label(item.section.title) : `${label(item.section.title)} / ${item.parentTitle}`,
            kind: item.kind ? copy.destinationKinds[item.kind] : undefined,
          }))} />
      </div>

      <div className="relative z-10 ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1 sm:gap-2">

        <Link
          href="/"
          prefetch={navigationPrefetch}
          className="dashboard-top-button hidden h-10 w-10 items-center justify-center rounded-xl transition-all 2xl:flex"
          target="_blank"
          rel="noreferrer"
          aria-label={copy.website}
        >
          <ExternalLink className="h-4 w-4 text-[#8fb7ff]" aria-hidden="true" />
        </Link>
        <DashboardLanguageLink locale={locale} prefetch={navigationPrefetch} />
        <button
          type="button"
          onClick={toggleSound}
          className="dashboard-top-button relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-all"
          aria-label={soundEnabled ? notificationCopy[locale].disableSound : notificationCopy[locale].enableSound}
          aria-pressed={soundEnabled}
        >
          <Bell className="h-5 w-5 text-[#8fb7ff]" aria-hidden="true" />
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full",
              soundEnabled
                ? "bg-[#2ec98a] shadow-[0_0_0_4px_rgba(46,201,138,0.14)]"
                : "bg-[#7f969f] shadow-[0_0_0_4px_rgba(127,150,159,0.12)]",
            )}
          />
        </button>
        <UserDropdownMenu
          fixedDarkAppearance
          canChangePassword={hasPermission("profile.password.update")}
          username={session?.user?.name ?? ""}
          email={session?.user?.email ?? ""}
          avatarUrl={session?.user?.image ?? undefined}
          organizationName={session?.user?.organizationName ?? undefined}
          roleNames={session?.user?.roles?.map((role: { name: string; nameEn?: string; nameFr?: string }) => dashboardRoleLabel(role, locale)) ?? []}
        />
      </div>
    </header>
  )
}

export default Navbar
