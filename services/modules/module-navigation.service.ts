import "server-only"
import { cache } from "react"
import { db } from "@/prisma/db"
import type { ModuleNavigationSnapshot } from "@/lib/modules/navigation"
import { ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { moduleNewWorkBlockers } from "./module-admission.service"
import { getModuleCatalog } from "./module-catalog.service"
import type { CommercialModuleSlug } from "./module-control-contracts"
import { evaluateModuleEntitlement, getManagedModuleState } from "./module-entitlement.service"

export const getModuleNavigationSnapshot = cache(async (organizationId: string): Promise<ModuleNavigationSnapshot> => {
  const organization = await db.organization.findFirst({ where: { id: organizationId, isActive: true, deletedAt: null }, select: { requestedModules: true } })
  if (!organization) throw new NotFoundError("Active organization not found")
  const managed = await getManagedModuleState(organizationId)
  const catalog = getModuleCatalog()
  const now = new Date()
  const allows = (moduleSlug: CommercialModuleSlug, accessIntent: "read" | "write") =>
    evaluateModuleEntitlement({
      organizationId,
      moduleSlug,
      requestedModules: organization.requestedModules,
      explicitEntitlements: managed.explicitEntitlements,
      surfaceType: "navigation",
      surface: "dashboard-shell",
      accessIntent,
      mode: "enforce",
      now,
    }).allowed
  // These routes are available with a valid entitlement while workspace setup is pending.
  const visibleModules = catalog.map(({ slug }) => slug).filter((slug) => {
    const availableOutsideWorkspace = slug === "purchasing" || slug === "commercial_agents"
    return (!managed.configuration || managed.configuration.activeModules.includes(slug) || availableOutsideWorkspace) && allows(slug, "read")
  })
  const writableModules = visibleModules.filter((slug) => allows(slug, "write"))
  const stopped = managed.configuration?.newWorkStoppedModules ?? []
  let newWorkModules: CommercialModuleSlug[]
  try {
    newWorkModules = writableModules.filter((slug) => moduleNewWorkBlockers(slug, stopped).length === 0)
  } catch (error) {
    // An invalid stop policy makes new work unavailable while read and completion paths remain usable.
    if (!(error instanceof ConflictError)) throw error
    newWorkModules = []
  }
  return {
    visibleModules,
    writableModules,
    newWorkModules,
    routes: catalog.flatMap((module) => module.routePrefixes.map((prefix) => ({ prefix, moduleSlug: module.slug }))),
  }
})
