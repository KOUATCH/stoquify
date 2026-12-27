import Link from "next/link"
import { useId } from "react"
import type { SidebarDestination } from "@/config/sidebar"
import { localizePath } from "@/i18n/routing"
import { dashboardSharedCopy, navigationLabel } from "@/lib/dashboard/presentation"

type Props = {
  destinations: readonly SidebarDestination[]
  locale: "en" | "fr"
  activeHref?: string
  prefetch?: false
  pathname?: string
  showContext?: boolean
  onNavigate?: () => void
}

export function DashboardNavigationLinks({ destinations, locale, activeHref, pathname, showContext, onNavigate, prefetch }: Props) {
  const kinds = dashboardSharedCopy[locale].shell.destinationKinds
  const contextId = useId()

  return (
    <ul className="grid min-w-0 gap-1">
      {destinations.map(({ href, title, icon: Icon, kind, section, parentTitle }, index) => {
        const active = href === activeHref
        const descriptionId = `${contextId}-${index}`
        return (
          <li key={href} className="min-w-0">
            <Link href={localizePath(href, locale)} prefetch={prefetch} onClick={onNavigate}
              aria-label={showContext ? title : undefined}
              aria-describedby={showContext ? descriptionId : undefined}
              data-active={active ? "true" : undefined}
              aria-current={active ? (pathname === href ? "page" : "location") : undefined}
              className="dashboard-sidebar-module flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--dash-brand-strong)]">
              <Icon className="dashboard-sidebar-module-icon h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">
                <span className="block">{title}</span>
                {showContext && <span id={descriptionId} className="block text-xs text-[var(--dash-text-soft)]">
                  {kind ? `${kinds[kind]} · ` : ""}
                  {parentTitle === title ? navigationLabel(section.title, locale) : parentTitle}
                </span>}
              </span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
