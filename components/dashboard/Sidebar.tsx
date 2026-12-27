"use client"

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  filterDashboardNavigation,
  getDefaultSidebarLinks,
  getNavigationQuickAccess,
  getSidebarSections,
  findSidebarActiveContext,
  searchSidebarDestinations,
} from "@/config/sidebar"
import { DashboardNavigationLinks } from "@/components/dashboard/DashboardNavigationLinks"
import { localizePath } from "@/i18n/routing"
import { signOut } from "@/lib/auth-client"
import { dashboardSharedCopy, localizeSidebarLinks, navigationLabel } from "@/lib/dashboard/presentation"
import { selfSignOutCopy } from "@/lib/security/self-sign-out-copy"
import { useShellPermissions } from "@/components/dashboard/useShellPermissions"
import {
  ChevronDown,
  ChevronRight,
  LogOut,
  Search,
} from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useEffect, useMemo, useRef, useState } from "react"
import { NotificationMenu } from "../NotificationMenu"
import StoquifyLogo from "../global/kit-logo"
import { dashboardRoleLabel } from "@/lib/dashboard/role-label"

interface SidebarProps {
  session: any
  notifications?: Notification[]
}

function toSidebarDomId(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "item"
}

const Sidebar = ({ session, notifications = [] }: SidebarProps) => {
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const signOutLock = useRef(false)
  const [openDropdownKey, setOpenDropdownKey] = useState<string | null | undefined>(undefined)
  const [searchTerm, setSearchTerm] = useState("")
  const pathname = usePathname()
  const { hasPermission } = useShellPermissions(session)
  const organizationName = session?.user?.organizationName ?? "Stoquify"
  const localePrefix = pathname.match(/^\/(en|fr)(?=\/)/)?.[1]
  const locale = localePrefix === "fr" ? "fr" : "en"
  const userRole = dashboardRoleLabel(session?.user?.roles?.[0], locale)
  const copy = dashboardSharedCopy[locale].shell
  const label = (text: string) => navigationLabel(text, locale)
  const signOutText = selfSignOutCopy[locale]
  const roles = session?.user?.roles
  const roleCodes = useMemo(() => roles?.map((role: { code?: string }) => role.code ?? ""), [roles])
  const normalizedPath = localePrefix ? pathname.replace(`/${localePrefix}`, "") : pathname
  const navigationPrefetch = localePrefix && normalizedPath === "/dashboard/finance/receivables" ? false : undefined
  const searchAuthority = JSON.stringify([
    session?.user?.id,
    session?.user?.organizationId,
    session?.user?.permissions,
    session?.user?.roles,
    session?.user?.moduleNavigation,
    session?.user?.commandCenterNavigation,
    locale,
  ])

  const localizedHref = (href: string) => {
    if (!href.startsWith("/")) {
      return href
    }

    return localizePath(href, locale)
  }

  // Resolve selection from all authorized links, not the current search result subset.

  const filteredLinks = useMemo(
    () => localizeSidebarLinks(filterDashboardNavigation(hasPermission, session?.user?.moduleNavigation, session?.user?.commandCenterNavigation), locale),
    [hasPermission, session?.user?.moduleNavigation, session?.user?.commandCenterNavigation, locale],
  )

  const activeContext = useMemo(
    () => findSidebarActiveContext(filteredLinks, normalizedPath),
    [filteredLinks, normalizedPath],
  )
  const activeHref = activeContext?.child?.href ?? activeContext?.link.href
  const isActiveHref = (href?: string) => Boolean(href && href === activeHref)

  useEffect(() => {
    setOpenDropdownKey(undefined)
  }, [normalizedPath])

  useEffect(() => {
    setSearchTerm("")
  }, [searchAuthority])

  const isSearching = searchTerm.trim().length > 0

  const defaultLinks = useMemo(
    () => getDefaultSidebarLinks(filteredLinks, normalizedPath, roleCodes),
    [filteredLinks, normalizedPath, roleCodes],
  )

  const searchResults = useMemo(
    () => searchSidebarDestinations(filteredLinks, searchTerm),
    [filteredLinks, searchTerm],
  )

  const visibleSections = useMemo(
    () => getSidebarSections(defaultLinks),
    [defaultLinks],
  )
  const quickAccess = getNavigationQuickAccess(filteredLinks, roleCodes)

  async function handleLogout() {
    if (signOutLock.current) return
    signOutLock.current = true
    setSigningOut(true)
    setSignOutFailed(false)
    try {
      await signOut({
        redirectTo: localizedHref("/login"),
        redirect: true,
      })
    } catch {
      setSignOutFailed(true)
    } finally {
      signOutLock.current = false
      setSigningOut(false)
    }
  }

  const userInitials = (session?.user?.name ?? "User")
    .split(" ")
    .map((part: string) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase()

  return (
    <aside
      aria-label={copy.navigation}
      className="dashboard-enterprise-sidebar fixed left-0 top-0 z-30 hidden h-full w-[220px] overflow-hidden border-r md:block lg:w-[280px]"
    >
      <div className="flex h-full flex-col">
        <div className="shrink-0 px-4 pb-3 pt-4 lg:px-5">
          <div className="flex items-center justify-between gap-2">
            <Link
              href={localizedHref("/dashboard")}
              prefetch={navigationPrefetch}
              aria-label={copy.home}
              className="dashboard-sidebar-focus flex min-h-10 min-w-0 items-center rounded-lg"
            >
              <StoquifyLogo theme="dark" width={145} height={36} tagline="" />
            </Link>
            <div className="shrink-0">
              <NotificationMenu notifications={notifications} />
            </div>
          </div>

          <p className="mt-3 break-words text-sm font-semibold text-[var(--dash-text)]">{organizationName}</p>

          <label className="relative mt-3 block">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--dash-text-soft)]"
              aria-hidden="true"
            />
            <input
              value={searchTerm}
              onChange={(event) => setSearchTerm(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && searchTerm) setSearchTerm("")
              }}
              placeholder={copy.searchModules}
              aria-label={copy.searchNavigation}
              className="dashboard-sidebar-focus h-10 w-full rounded-lg border border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] pl-9 pr-3 text-sm text-[var(--dash-text)] placeholder:text-[var(--dash-text-soft)]"
            />
          </label>
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-2.5 pb-2 lg:px-3">
          <nav
            aria-label={locale === "fr" ? "Modules du tableau de bord" : "Primary dashboard modules"}
            className="dashboard-sidebar-scroll grid min-h-0 min-w-0 max-w-full flex-1 content-start gap-3 overflow-y-auto overflow-x-hidden px-1 pb-1 text-sm"
          >
            {isSearching && searchResults.length > 0 && (
              <section aria-labelledby="sidebar-search-results" className="grid min-w-0 gap-1">
                <p id="sidebar-search-results" className="px-2 pb-1 text-xs font-semibold text-[var(--dash-text-soft)]">{copy.search}</p>
                <DashboardNavigationLinks destinations={searchResults} locale={locale} activeHref={activeHref}
                  pathname={normalizedPath} showContext prefetch={navigationPrefetch} />
              </section>
            )}
            {!isSearching && quickAccess.length > 0 && (
              <section aria-labelledby="sidebar-quick-access" className="grid min-w-0 gap-1 border-b border-[var(--dash-border-subtle)] pb-3">
                <p id="sidebar-quick-access" className="px-2 pb-1 text-xs font-semibold text-[var(--dash-text-soft)]">{copy.quickAccess}</p>
                <DashboardNavigationLinks destinations={quickAccess} locale={locale} prefetch={navigationPrefetch} />
              </section>
            )}
            {!isSearching && visibleSections.map((section) => (
              <section key={section.key} aria-labelledby={`sidebar-section-${section.key}`} className="grid min-w-0 gap-1">
                <p
                  id={`sidebar-section-${section.key}`}
                  className="px-2 pb-1 text-xs font-semibold text-[var(--dash-text-soft)]"
                  title={label(section.description)}
                >
                  {label(section.title)}
                </p>

                {section.links.map((item) => {
                  const Icon = item.icon
                  const itemKey = item.href ?? item.title
                  const submenuId = `sidebar-submenu-${toSidebarDomId(itemKey)}`
                  const isHrefIncluded = item.dropdownMenu?.some((link) => isActiveHref(link.href))
                  const isDirectActive = isActiveHref(item.href)
                  const isChildActive = Boolean(isHrefIncluded)
                  const isActive = isDirectActive || isChildActive
                  const isOpen = openDropdownKey === itemKey || (openDropdownKey === undefined && isChildActive)

                  return (
                    <div key={itemKey} className="min-w-0">
                      {item.dropdown ? (
                        <Collapsible open={isOpen} onOpenChange={(open) => setOpenDropdownKey(open ? itemKey : null)}>
                          <CollapsibleTrigger
                            data-active={isDirectActive ? "true" : "false"}
                            data-child-active={isChildActive ? "true" : "false"}
                            aria-controls={submenuId}
                            aria-label={`${item.title} ${copy.menu}`}
                            className="dashboard-sidebar-module dashboard-sidebar-focus relative flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left"
                          >
                            <span className="dashboard-sidebar-module-icon flex h-4 w-4 shrink-0 items-center justify-center">
                              <Icon className="h-4 w-4" aria-hidden="true" />
                            </span>
                            <span className="min-w-0 flex-1" title={item.title}>
                              <span className="block break-words">{item.title}</span>
                              {item.description ? (
                                <span className="sr-only">
                                  {item.description}
                                </span>
                              ) : null}
                            </span>
                            {isOpen ? (
                              <ChevronDown className="dashboard-sidebar-module-chevron h-4 w-4 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="dashboard-sidebar-module-chevron h-4 w-4 shrink-0" aria-hidden="true" />
                            )}
                          </CollapsibleTrigger>
                          <CollapsibleContent id={submenuId} className="dashboard-sidebar-submenu">
                            {item.dropdownMenu?.map((menuItem) => {
                              const isMenuItemActive = isActiveHref(menuItem.href)

                              return (
                                <Link
                                  key={menuItem.href}
                                  href={localizedHref(menuItem.href)}
                                  prefetch={navigationPrefetch}
                                  data-active={isMenuItemActive ? "true" : "false"}
                                  aria-current={isMenuItemActive ? (normalizedPath === menuItem.href ? "page" : "location") : undefined}
                                  title={menuItem.title}
                                  className="dashboard-sidebar-submenu-item dashboard-sidebar-focus relative flex min-h-9 items-center rounded-lg px-2.5 py-2"
                                >
                                  <span className="min-w-0 break-words">{menuItem.title}</span>
                                </Link>
                              )
                            })}
                          </CollapsibleContent>
                        </Collapsible>
                      ) : (
                        <Link
                          href={localizedHref(item.href ?? "#")}
                          prefetch={navigationPrefetch}
                          data-active={isActive ? "true" : "false"}
                          aria-current={isActive ? (normalizedPath === item.href ? "page" : "location") : undefined}
                          title={item.title}
                          className="dashboard-sidebar-module dashboard-sidebar-focus relative flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 py-2"
                        >
                          <span className="dashboard-sidebar-module-icon flex h-4 w-4 shrink-0 items-center justify-center">
                            <Icon className="h-4 w-4" aria-hidden="true" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block break-words">{item.title}</span>
                            {item.description ? (
                              <span className="sr-only">
                                {item.description}
                              </span>
                            ) : null}
                          </span>
                        </Link>
                      )}
                    </div>
                  )
                })}
              </section>
            ))}
            {(isSearching ? searchResults.length === 0 : visibleSections.length === 0) && (
              <div role="status" className="px-2 py-3 text-sm text-[var(--dash-text-soft)]">
                {copy.emptySearch}
              </div>
            )}
          </nav>
        </div>

        <div className="shrink-0 border-t border-[var(--dash-border-subtle)] px-4 py-2.5 lg:px-5">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--dash-surface)] text-xs font-semibold text-[var(--dash-text-muted)]" aria-hidden="true">
              {userInitials}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-[var(--dash-text)]" title={session?.user?.name}>{session?.user?.name ?? "User"}</p>
              <p className="truncate text-xs text-[var(--dash-text-soft)]" title={userRole}>{userRole}</p>
              {session?.user?.email && <span className="sr-only">{session.user.email}</span>}
            </div>
            <button
              type="button"
              onClick={handleLogout}
              disabled={signingOut}
              className="dashboard-sidebar-focus flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs text-[var(--dash-text-soft)] hover:bg-[var(--dash-surface)] hover:text-[var(--dash-text)] disabled:opacity-60"
              aria-label={signingOut ? signOutText.pending : signOutText.label}
              title={signingOut ? signOutText.pending : signOutText.label}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span className="hidden lg:inline">{signOutText.label}</span>
            </button>
          </div>
          {signOutFailed && <p role="alert" className="mt-2 text-sm text-[var(--dash-danger)]">{signOutText.failed}</p>}
        </div>
      </div>
    </aside>
  )
}

export default Sidebar
