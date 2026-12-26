import "server-only"

import { getPosRouteSurface } from "@/app/[locale]/(dashboard)/dashboard/pos/pos-route-data-access"
import { filterDashboardNavigation, flattenSidebarDestinations } from "@/config/sidebar"
import { moduleVisibleInNavigation } from "@/lib/modules/navigation"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { db } from "@/prisma/db"
import { persistenceEnabled } from "@/services/command-center/authority"
import { getModuleNavigationSnapshot } from "@/services/modules/module-navigation.service"
import type { OperatingAccessContext } from "@/services/operating-access/operating-access-scope-contracts"
import { getCommandCenterNavigation } from "@/services/operating-access/operating-access-scope.service"

export type FirstSaleEvidence = "verified" | "not_recorded" | "unavailable"

export type WorkspaceEntry = {
  destinations: string[]
  workHomePilot: boolean
  firstSale: FirstSaleEvidence | null
  saleScope: "workspace" | "personal"
  canStartSale: boolean
}

const pos = "/dashboard/pos"
const settings = ["/dashboard/settings/modules", "/dashboard/settings/terminals", "/dashboard/settings/data-onboarding"]

export async function getWorkspaceEntry(context: OperatingAccessContext): Promise<WorkspaceEntry> {
  const [modules, commandCenter] = await Promise.all([
    getModuleNavigationSnapshot(context.orgId),
    getCommandCenterNavigation(context),
  ])
  const hasPermission = (permission: string) => hasRbacPermission(context.permissions, permission)
  const destinations = flattenSidebarDestinations(filterDashboardNavigation(hasPermission, modules, commandCenter)).map(({ href }) => href)
  const canOpenPos = destinations.includes(pos)
  const pilotTenant = (process.env.STOQUIFY_WORK_HOME_PILOT_TENANTS ?? "")
    .split(",").some((tenant) => tenant.trim() === context.orgId)
  const posReadable = modules.visibleModules.includes("pos")
  const activity = getPosRouteSurface("pos-activity")
  if (posReadable && activity && activity.permissions.some(hasPermission)) {
    destinations.push(activity.route)
  }
  const openingPosition = "/dashboard/accounting/opening-position"
  if (modules.visibleModules.includes("accounting") && hasPermission("accounting.close.read")) {
    destinations.push(openingPosition)
  }
  const canPreparePos = posReadable || getPosRouteSurface("pos-dashboard")?.permissions.some(hasPermission)
  const wantsFirstSale = canOpenPos || (canPreparePos && settings.some((path) => destinations.includes(path)))
  const saleScope = commandCenter.ownerWarRoom ? "workspace" : "personal"
  const entry: WorkspaceEntry = {
    destinations,
    workHomePilot: persistenceEnabled() && pilotTenant,
    saleScope,
    firstSale: wantsFirstSale ? "unavailable" : null,
    canStartSale: canOpenPos && moduleVisibleInNavigation(modules, { href: pos, accessIntent: "new-work" }),
  }
  if (!wantsFirstSale || !posReadable || !hasPermission("pos.transactions.read")) return entry

  try {
    const completed = await db.pOSCommitResult.findFirst({
      where: {
        organizationId: context.orgId,
        ...(saleScope === "personal" ? { actorId: context.userId } : {}),
        status: "COMPLETED",
        completedAt: { not: null },
        resultHash: { not: null },
        salesOrder: { organizationId: context.orgId, deletedAt: null },
      },
      select: { id: true },
    })
    return { ...entry, firstSale: completed ? "verified" : "not_recorded" }
  } catch {
    return entry
  }
}
