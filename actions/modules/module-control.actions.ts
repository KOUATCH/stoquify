"use server"

import { z } from "zod"

import { BusinessRuleError } from "@/services/_shared/action-errors"
import { protect } from "@/services/_shared/protect"
import {
  activateTenantModule,
  getModuleControlCenterData,
  observeModuleAccess,
} from "@/services/modules/module-entitlement.service"
import {
  isCommercialModuleSlug,
  type ModuleSurfaceType,
  type TenantModuleActivationResult,
} from "@/services/modules/module-control-contracts"

export type ModuleControlCenterData = import("@/services/modules/module-control-contracts").ModuleControlCenterData
export type ModuleEntitlementDecision = import("@/services/modules/module-control-contracts").ModuleEntitlementDecision

const observeInputSchema = z.object({
  moduleSlug: z.string().min(1),
  surfaceType: z.enum(["navigation", "page", "action", "api", "report", "export", "job"]),
  surface: z.string().trim().min(1),
  accessIntent: z.enum(["read", "write", "export", "job"]).optional(),
})

const activateInputSchema = z.object({
  moduleSlug: z.string().min(1),
})

const getControlCenter = protect<unknown, ModuleControlCenterData>(
  { permission: "MANAGE_SYSTEM_SETTINGS", auditResource: "ModuleControlCenter", auditAllowed: true },
  async (_input, ctx) =>
    getModuleControlCenterData({
      organizationId: ctx.orgId,
      actorId: ctx.userId,
      actorPermissions: ctx.permissions,
    }),
)

const observeAccess = protect<unknown, ModuleEntitlementDecision>(
  { permission: "dashboard.read", auditResource: "ModuleEntitlementObserve", auditAllowed: true },
  async (input, ctx) => {
    const parsed = observeInputSchema.parse(input && typeof input === "object" ? input : {})
    if (!isCommercialModuleSlug(parsed.moduleSlug)) {
      throw new BusinessRuleError("Unsupported module slug")
    }

    return observeModuleAccess({
      organizationId: ctx.orgId,
      userId: ctx.userId,
      actorPermissions: ctx.permissions,
      moduleSlug: parsed.moduleSlug,
      surfaceType: parsed.surfaceType as ModuleSurfaceType,
      surface: parsed.surface,
      accessIntent: parsed.accessIntent,
    })
  },
)

const activateModule = protect<unknown, TenantModuleActivationResult>(
  {
    permission: "MANAGE_SYSTEM_SETTINGS",
    auditResource: "ModuleEntitlementProvisioning",
    auditAllowed: true,
    freshAuth: { maxAgeSeconds: 600 },
    tenantGuard: "handler-derived",
  },
  async (input, ctx) => {
    const parsed = activateInputSchema.parse(input && typeof input === "object" ? input : {})
    if (!isCommercialModuleSlug(parsed.moduleSlug)) {
      throw new BusinessRuleError("Unsupported module slug")
    }

    return activateTenantModule({
      organizationId: ctx.orgId,
      actorId: ctx.userId,
      moduleSlug: parsed.moduleSlug,
    })
  },
)

export async function getModuleControlCenterAction(input: unknown = {}) {
  return getControlCenter(input)
}

export async function observeModuleAccessAction(input: unknown) {
  return observeAccess(input)
}

export async function activateTenantModuleAction(input: unknown) {
  return activateModule(input)
}
