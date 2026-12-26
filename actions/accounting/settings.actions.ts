"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"

import { protect } from "@/services/_shared/protect"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { SESSION_ASSURANCE_LEVEL } from "@/lib/security/auth-session"
import { closePeriodInputSchema, reopenPeriodInputSchema, reopenAccountingPeriod } from "@/services/accounting/period-control.service"
import {
  ensureAccountingSettings,
  markAccountingSetupReady,
  updateAccountingSettings,
} from "@/services/accounting/accounting-settings.service"
import {
  installAccountingSetupPostingRuleDefaults,
  listAccountingSetupPostingRuleDefaults,
} from "@/services/accounting/default-posting-rules.service"
import { installOperationalPostingRule, listOperationalPostingSetup } from "@/services/accounting/operational-posting-setup.service"
import {
  getAccountingControlCenterData,
  type AccountingBlockerCategory,
  type AccountingControlCenterBlocker,
  type AccountingControlCenterData,
  type AccountingReadinessStatus,
} from "@/services/accounting/control-center.service"
import {
  closeAccountingPeriod,
  createFiscalYearWithPeriods,
  listAccountingPeriods,
  listFiscalYears,
} from "@/services/accounting/periods.service"
import { ensureDefaultJournals, listJournals } from "@/services/accounting/journals.service"

export type {
  AccountingBlockerCategory,
  AccountingControlCenterBlocker,
  AccountingControlCenterData,
  AccountingReadinessStatus,
}

const settingsUpdateSchema = z.object({
  countryPack: z.string().trim().nullable().optional(),
  baseCurrency: z.string().trim().min(3).max(3).optional(),
  fiscalYearStartMonth: z.coerce.number().int().min(1).max(12).optional(),
  fiscalYearStartDay: z.coerce.number().int().min(1).max(31).optional(),
  inventoryValuationPolicy: z.string().trim().optional(),
  roundingMode: z.string().trim().optional(),
  roundingScale: z.coerce.number().int().min(0).max(6).optional(),
  taxRegime: z.string().trim().nullable().optional(),
})

const fiscalYearCreateSchema = z.object({
  name: z.string().trim().min(1),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  createMonthlyPeriods: z.boolean().optional(),
})

const closePeriodSchema = closePeriodInputSchema
const postingRuleDefaultsSchema = z.object({ reviewedCodes: z.array(z.string().min(1)).min(1) }).strict()
const operationalPostingRuleSchema = z.object({
  kind: z.enum(["drawer-close", "expense-approval"]),
  firstAccountId: z.string().trim().min(1),
  secondAccountId: z.string().trim().min(1),
}).strict()

function revalidateAccountingPaths() {
  revalidatePath("/dashboard/accounting", "page")
  revalidatePath("/dashboard/accounting/control-center", "page")
  revalidatePath("/dashboard/accounting/setup", "page")
  revalidatePath("/dashboard/accounting/accounts", "page")
  revalidatePath("/dashboard/accounting/journals", "page")
  revalidatePath("/dashboard/accounting/reports/trial-balance", "page")
}

const getSetupData = protect<unknown, unknown>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup" },
  async (_input, ctx) => {
    const [settings, fiscalYears, periods, journals, postingRuleDefaults, operationalPostingSetup] = await Promise.all([
      ensureAccountingSettings(ctx.orgId, ctx.userId),
      listFiscalYears(ctx.orgId),
      listAccountingPeriods(ctx.orgId),
      listJournals(ctx.orgId, true),
      listAccountingSetupPostingRuleDefaults(ctx.orgId),
      listOperationalPostingSetup(ctx.orgId),
    ])

    return { settings, fiscalYears, periods, journals, postingRuleDefaults, operationalPostingSetup }
  },
)

export async function getAccountingSetupDataAction(input: unknown = {}) {
  return getSetupData(input)
}

const getControlCenter = protect<unknown, AccountingControlCenterData>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup" },
  async (_input, ctx) =>
    getAccountingControlCenterData(ctx.orgId, {
      actorPermissions: ctx.permissions,
    }),
)

export async function getAccountingControlCenterAction(input: unknown = {}) {
  return getControlCenter(input)
}

const updateSettings = protect<unknown, unknown>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup", freshAuth: true },
  async (input, ctx) => {
    const parsed = settingsUpdateSchema.parse(input)
    const settings = await updateAccountingSettings(ctx.orgId, parsed, ctx.userId)
    revalidateAccountingPaths()
    return settings
  },
)

export async function updateAccountingSettingsAction(input: unknown) {
  return updateSettings(input)
}

const ensureJournals = protect<unknown, unknown>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup", freshAuth: true },
  async (_input, ctx) => {
    const journals = await ensureDefaultJournals(ctx.orgId, ctx.userId)
    revalidateAccountingPaths()
    return journals
  },
)

export async function ensureDefaultJournalsAction(input: unknown = {}) {
  return ensureJournals(input)
}

const installPostingRuleDefaults = protect<unknown, string[]>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup", freshAuth: { maxAgeSeconds: 300 } },
  async (input, ctx) => {
    const { reviewedCodes } = postingRuleDefaultsSchema.parse(input)
    const installed = await installAccountingSetupPostingRuleDefaults(ctx.orgId, ctx.userId, reviewedCodes)
    revalidateAccountingPaths()
    return installed
  },
)

export async function installAccountingSetupPostingRuleDefaultsAction(input: unknown) {
  return installPostingRuleDefaults(input)
}

const configureOperationalPosting = protect<unknown, { code: string }>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup", freshAuth: { maxAgeSeconds: 300 } },
  async (input, ctx) => {
    const rule = await installOperationalPostingRule(ctx.orgId, ctx.userId, operationalPostingRuleSchema.parse(input))
    revalidateAccountingPaths()
    return rule
  },
)

export async function configureOperationalPostingAction(input: unknown) {
  return configureOperationalPosting(input)
}

const createFiscalYear = protect<unknown, unknown>(
  { permission: "accounting.setup.manage", auditResource: "AccountingPeriod", freshAuth: true },
  async (input, ctx) => {
    const parsed = fiscalYearCreateSchema.parse(input)
    const fiscalYear = await createFiscalYearWithPeriods(
      ctx.orgId,
      {
        name: parsed.name,
        startDate: parsed.startDate,
        endDate: parsed.endDate,
        createMonthlyPeriods: parsed.createMonthlyPeriods,
      },
      ctx.userId,
    )
    revalidateAccountingPaths()
    return fiscalYear
  },
)

export async function createFiscalYearAction(input: unknown) {
  return createFiscalYear(input)
}

const closePeriod = protect<unknown, unknown>(
  { permission: "accounting.period.close", auditResource: "AccountingPeriod", freshAuth: { maxAgeSeconds: 300 } },
  async (input, ctx) => {
    const assurance = ctx.freshAuth
    if (!assurance || assurance.claims.userId !== ctx.userId || assurance.claims.tenantId !== ctx.orgId || assurance.claims.assuranceOrganizationId !== ctx.orgId || assurance.claims.assuranceLevel < SESSION_ASSURANCE_LEVEL.PASSWORD || assurance.claims.lastAuthAt !== assurance.lastAuthAt.getTime()) throw new ForbiddenError("Fresh authentication is required.")
    const parsed = closePeriodSchema.parse(input)
    const period = await closeAccountingPeriod(ctx.orgId, parsed.periodId, ctx.userId, {
      actorPermissions: ctx.permissions,
      lastAuthAt: assurance.lastAuthAt,
      expectedVersion: parsed.expectedVersion,
    })
    revalidateAccountingPaths()
    return period
  },
)

export async function closeAccountingPeriodAction(input: unknown) {
  return closePeriod(input)
}

const reopenPeriod = protect<unknown, unknown>(
  { permission: "accounting.period.reopen", auditResource: "AccountingPeriod", freshAuth: { maxAgeSeconds: 300 } },
  async (input, ctx) => {
    const assurance = ctx.freshAuth
    if (!assurance || assurance.claims.userId !== ctx.userId || assurance.claims.tenantId !== ctx.orgId || assurance.claims.assuranceOrganizationId !== ctx.orgId || assurance.claims.assuranceLevel < SESSION_ASSURANCE_LEVEL.PASSWORD || assurance.claims.lastAuthAt !== assurance.lastAuthAt.getTime()) throw new ForbiddenError("Fresh authentication is required.")
    const result = await reopenAccountingPeriod(reopenPeriodInputSchema.parse(input), { organizationId: ctx.orgId, actorId: ctx.userId, actorPermissions: ctx.permissions, lastAuthAt: assurance.lastAuthAt })
    revalidateAccountingPaths()
    revalidatePath("/dashboard/accounting/close", "page")
    return result
  },
)
export async function reopenAccountingPeriodAction(input: unknown) { return reopenPeriod(input) }

const markSetupReady = protect<unknown, unknown>(
  { permission: "accounting.setup.manage", auditResource: "AccountingSetup", freshAuth: true },
  async (_input, ctx) => {
    const settings = await markAccountingSetupReady(ctx.orgId, ctx.userId, {
      actorPermissions: ctx.permissions,
      lastAuthAt: Date.now(),
    })
    revalidateAccountingPaths()
    return settings
  },
)

export async function markAccountingSetupReadyAction(input: unknown = {}) {
  return markSetupReady(input)
}

export async function lockAccountingSetupAction(input: unknown = {}) {
  return markSetupReady(input)
}
