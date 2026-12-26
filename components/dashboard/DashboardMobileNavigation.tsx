"use client"

import Link from "next/link"
import { ChevronRight } from "lucide-react"
import type { getSidebarSections, SidebarDestination } from "@/config/sidebar"
import { DashboardNavigationLinks } from "@/components/dashboard/DashboardNavigationLinks"
import { localizePath } from "@/i18n/routing"
import { dashboardSharedCopy, navigationLabel } from "@/lib/dashboard/presentation"

type Props = {
  sections: ReturnType<typeof getSidebarSections>
  locale: "en" | "fr"
  activeHref?: string
  pathname: string
  searching: boolean
  quickAccess?: readonly SidebarDestination[]
  searchResults?: readonly SidebarDestination[]
  onNavigate: () => void
}

/** Receives only the shell's already permission/module-filtered navigation. */
export function DashboardMobileNavigation({ sections, locale, activeHref, pathname, searching, quickAccess = [], searchResults, onNavigate }: Props) {
  const copy = dashboardSharedCopy[locale].shell
  const rankedResults = searching ? searchResults : undefined
  return (
    <nav aria-label={locale === "fr" ? "Navigation mobile du tableau de bord" : "Mobile dashboard navigation"} className="dashboard-sidebar-scroll grid min-h-0 flex-1 content-start gap-4 overflow-y-auto overscroll-contain pb-3 text-sm font-medium">
      {!searching && quickAccess.length > 0 && (
        <section aria-labelledby="mobile-navigation-quick-access" className="grid min-w-0 gap-1 border-b border-[var(--dash-border-subtle)] pb-3">
          <p id="mobile-navigation-quick-access" className="px-2.5 text-xs font-semibold text-[var(--dash-text-soft)]">{copy.quickAccess}</p>
          <DashboardNavigationLinks destinations={quickAccess} locale={locale} onNavigate={onNavigate} />
        </section>
      )}
      {rankedResults && rankedResults.length > 0 && (
        <section aria-labelledby="mobile-navigation-search-results" className="grid min-w-0 gap-1">
          <p id="mobile-navigation-search-results" className="px-2.5 text-xs font-semibold text-[var(--dash-text-soft)]">{copy.search}</p>
          <DashboardNavigationLinks destinations={rankedResults} locale={locale} activeHref={activeHref}
            pathname={pathname} showContext onNavigate={onNavigate} />
        </section>
      )}
      {!rankedResults && sections.map(section => (
        <section key={section.key} className="grid min-w-0 gap-1" aria-labelledby={`mobile-sidebar-section-${section.key}`}>
          <p id={`mobile-sidebar-section-${section.key}`} className="px-2.5 text-xs font-semibold text-[var(--dash-text-soft)]">
            {navigationLabel(section.title, locale)}
          </p>
          {section.links.map(link => {
            const Icon = link.icon
            const destinations = link.dropdown ? link.dropdownMenu ?? [] : []
            const containsActive = destinations.some(item => item.href === activeHref)
            if (!link.dropdown) return link.href ? (
              <Link key={link.href} href={localizePath(link.href, locale)} onClick={onNavigate}
                data-active={link.href === activeHref ? "true" : "false"}
                aria-current={link.href === activeHref ? (pathname === link.href ? "page" : "location") : undefined}
                className="dashboard-sidebar-module dashboard-sidebar-focus flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2">
                <Icon className="dashboard-sidebar-module-icon h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{link.title}</span>
              </Link>
            ) : null

            return (
              <details key={`${link.title}:${activeHref}:${searching}`} open={searching || containsActive} className="group min-w-0">
                <summary className="dashboard-sidebar-module dashboard-sidebar-focus flex min-h-11 min-w-0 cursor-pointer list-none items-center gap-2.5 rounded-lg px-2.5 py-2 [&::-webkit-details-marker]:hidden" data-child-active={containsActive ? "true" : "false"}>
                  <Icon className="dashboard-sidebar-module-icon h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 break-words">{link.title}</span>
                  <ChevronRight className="dashboard-sidebar-module-chevron h-4 w-4 shrink-0 group-open:rotate-90" aria-hidden="true" />
                </summary>
                <div className="dashboard-sidebar-submenu">
                  {destinations.map(item => (
                    <Link key={item.href} href={localizePath(item.href, locale)} onClick={onNavigate}
                      data-active={item.href === activeHref ? "true" : "false"}
                      aria-current={item.href === activeHref ? (pathname === item.href ? "page" : "location") : undefined}
                      className="dashboard-sidebar-submenu-item dashboard-sidebar-focus flex min-h-11 min-w-0 items-center rounded-lg px-2.5 py-2">
                      <span className="min-w-0 break-words">{item.title}</span>
                    </Link>
                  ))}
                </div>
              </details>
            )
          })}
        </section>
      ))}
      {(rankedResults?.length ?? sections.length) === 0 ? <p role="status" className="px-3 py-4 text-sm text-[var(--dash-text-soft)]">
        {copy.emptySearch}
      </p> : null}
    </nav>
  )
}
