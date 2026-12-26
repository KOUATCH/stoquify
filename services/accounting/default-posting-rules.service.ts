import { AccountingPostingPurpose, AccountingSourceType, Prisma } from "@prisma/client"

import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import {
  DEFAULT_AP_POSTING_RULES,
  DEFAULT_DELIVERY_ORDER_POSTING_RULES,
  DEFAULT_PAYROLL_POSTING_RULES,
  DEFAULT_POS_POSTING_RULES,
  DEFAULT_POSTING_RULES,
  type DefaultPostingRuleTemplate,
} from "./default-posting-rules"
import { validatePostingRuleLines } from "./posting-rules.service"

const postingRuleInclude = {
  lines: {
    include: {
      account: {
        select: {
          id: true,
          code: true,
          nameEn: true,
          nameFr: true,
          mappingKey: true,
          isActive: true,
          deletedAt: true,
        },
      },
    },
    orderBy: { lineNumber: "asc" },
  },
} satisfies Prisma.PostingRuleInclude

function defaultPostingRuleAudit(
  tx: Prisma.TransactionClient | typeof db,
  params: {
    organizationId: string
    actorId?: string | null
    resourceId?: string | null
    message: string
    metadata?: Prisma.InputJsonValue
  },
) {
  return tx.ledgerAuditEvent.create({
    data: {
      organizationId: params.organizationId,
      actorId: params.actorId,
      action: "DEFAULT_POSTING_RULE_ENSURE",
      resourceType: "PostingRule",
      resourceId: params.resourceId,
      message: params.message,
      metadata: params.metadata,
    },
  })
}

export function getDefaultPOSPostingRuleTemplates(): readonly DefaultPostingRuleTemplate[] {
  return DEFAULT_POS_POSTING_RULES
}

export function getDefaultAPPostingRuleTemplates(): readonly DefaultPostingRuleTemplate[] {
  return DEFAULT_AP_POSTING_RULES
}

export function getDefaultDeliveryOrderPostingRuleTemplates(): readonly DefaultPostingRuleTemplate[] {
  return DEFAULT_DELIVERY_ORDER_POSTING_RULES
}

export function getDefaultPayrollPostingRuleTemplates(): readonly DefaultPostingRuleTemplate[] {
  return DEFAULT_PAYROLL_POSTING_RULES
}

export function getDefaultPostingRuleTemplates(): readonly DefaultPostingRuleTemplate[] {
  return DEFAULT_POSTING_RULES
}

async function createDefaultPostingRule(
  organizationId: string,
  template: DefaultPostingRuleTemplate,
  actorId: string | null | undefined,
  tx: Prisma.TransactionClient | typeof db,
  effectiveFrom?: Date,
) {
  const lines = await validatePostingRuleLines(organizationId, template.lines, tx)
  const created = await tx.postingRule.create({
    data: {
      organizationId,
      code: template.code,
      nameEn: template.nameEn,
      nameFr: template.nameFr,
      descriptionEn: template.descriptionEn,
      descriptionFr: template.descriptionFr,
      sourceType: template.sourceType,
      postingPurpose: template.postingPurpose,
      priority: template.priority,
      isActive: true,
      ...(effectiveFrom ? { effectiveFrom } : {}),
      lines: {
        create: lines.map((line) => ({
          organizationId,
          ...line,
        })),
      },
    },
    include: postingRuleInclude,
  })

  await defaultPostingRuleAudit(tx, {
    organizationId,
    actorId,
    resourceId: created.id,
    message: `Default posting rule ${created.code} ensured`,
    metadata: {
      sourceType: created.sourceType,
      postingPurpose: created.postingPurpose,
      lineCount: created.lines.length,
    },
  })

  return created
}

async function findAccountingSetupPostingRuleDefaults(
  organizationId: string,
  tx: Prisma.TransactionClient | typeof db,
  now: Date,
) {
  const templates = DEFAULT_POSTING_RULES.filter(({ sourceType, postingPurpose }) =>
    (sourceType === AccountingSourceType.GOODS_RECEIPT && postingPurpose === AccountingPostingPurpose.GOODS_RECEIPT) ||
    (sourceType === AccountingSourceType.STOCK_ADJUSTMENT && postingPurpose === AccountingPostingPurpose.INVENTORY_ADJUSTMENT),
  )
  const existing = await tx.postingRule.findMany({
    where: {
      organizationId,
      OR: [
        { code: { in: templates.map(({ code }) => code) } },
        ...templates.map(({ sourceType, postingPurpose }) => ({ sourceType, postingPurpose })),
      ],
    },
    select: { code: true, sourceType: true, postingPurpose: true, effectiveTo: true },
  })

  return templates.filter((template) => !existing.some((rule) =>
    rule.code === template.code || (
      rule.sourceType === template.sourceType && rule.postingPurpose === template.postingPurpose &&
      (rule.effectiveTo === null || rule.effectiveTo >= now)
    ),
  ))
}

export async function listAccountingSetupPostingRuleDefaults(organizationId: string) {
  const templates = await findAccountingSetupPostingRuleDefaults(organizationId, db, new Date())
  return templates.map(({ code, nameEn, nameFr, descriptionEn, descriptionFr }) => ({ code, nameEn, nameFr, descriptionEn, descriptionFr }))
}

export async function installAccountingSetupPostingRuleDefaults(
  organizationId: string,
  actorId: string,
  reviewedCodes: readonly string[],
) {
  return db.$transaction(async (tx) => {
    const now = new Date()
    const templates = await findAccountingSetupPostingRuleDefaults(organizationId, tx, now)
    const codes = templates.map(({ code }) => code)
    const reviewed = new Set(reviewedCodes)
    if (codes.length === 0 || reviewed.size !== codes.length || codes.some((code) => !reviewed.has(code))) {
      throw new ConflictError("Available posting rules changed. Refresh Accounting Setup and review the defaults again.")
    }

    for (const template of templates) {
      await createDefaultPostingRule(organizationId, template, actorId, tx, now)
    }
    return codes
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
}

export async function ensureDefaultPOSPostingRules(
  organizationId: string,
  actorId?: string | null,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const ensured = []

  for (const template of DEFAULT_POS_POSTING_RULES) {
    const existing = await tx.postingRule.findFirst({
      where: {
        organizationId,
        code: template.code,
      },
      include: postingRuleInclude,
    })

    if (existing) {
      await validatePostingRuleLines(organizationId, existing.lines, tx)
      ensured.push(existing)
      continue
    }

    ensured.push(await createDefaultPostingRule(organizationId, template, actorId, tx))
  }

  return ensured
}

export async function ensureDefaultAPPostingRules(
  organizationId: string,
  actorId?: string | null,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const ensured = []

  for (const template of DEFAULT_AP_POSTING_RULES) {
    const existing = await tx.postingRule.findFirst({
      where: {
        organizationId,
        code: template.code,
      },
      include: postingRuleInclude,
    })

    if (existing) {
      await validatePostingRuleLines(organizationId, existing.lines, tx)
      ensured.push(existing)
      continue
    }

    ensured.push(await createDefaultPostingRule(organizationId, template, actorId, tx))
  }

  return ensured
}

export async function ensureDefaultDeliveryOrderPostingRules(
  organizationId: string,
  actorId?: string | null,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const ensured = []

  for (const template of DEFAULT_DELIVERY_ORDER_POSTING_RULES) {
    const existing = await tx.postingRule.findFirst({
      where: { organizationId, code: template.code },
      include: postingRuleInclude,
    })

    if (existing) {
      await validatePostingRuleLines(organizationId, existing.lines, tx)
      ensured.push(existing)
      continue
    }

    ensured.push(await createDefaultPostingRule(organizationId, template, actorId, tx))
  }

  return ensured
}

export async function ensureDefaultDeliveryOrderPostingRule(
  organizationId: string,
  input: {
    sourceType: AccountingSourceType
    postingPurpose: AccountingPostingPurpose
  },
  actorId?: string | null,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const template = DEFAULT_DELIVERY_ORDER_POSTING_RULES.find(
    (candidate) =>
      candidate.sourceType === input.sourceType &&
      candidate.postingPurpose === input.postingPurpose,
  )
  if (!template) throw new BusinessRuleError("Default delivery posting rule is not registered")

  const existing = await tx.postingRule.findFirst({
    where: { organizationId, code: template.code },
    include: postingRuleInclude,
  })
  if (existing) {
    await validatePostingRuleLines(organizationId, existing.lines, tx)
    return existing
  }
  return createDefaultPostingRule(organizationId, template, actorId, tx)
}

export async function ensureDefaultPayrollPostingRules(
  organizationId: string,
  actorId?: string | null,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const ensured = []

  for (const template of DEFAULT_PAYROLL_POSTING_RULES) {
    const existing = await tx.postingRule.findFirst({
      where: {
        organizationId,
        code: template.code,
      },
      include: postingRuleInclude,
    })

    if (existing) {
      await validatePostingRuleLines(organizationId, existing.lines, tx)
      ensured.push(existing)
      continue
    }

    ensured.push(await createDefaultPostingRule(organizationId, template, actorId, tx))
  }

  return ensured
}

export async function ensureDefaultPostingRules(
  organizationId: string,
  actorId?: string | null,
  tx: Prisma.TransactionClient | typeof db = db,
) {
  const ensured = []

  for (const template of DEFAULT_POSTING_RULES) {
    const existing = await tx.postingRule.findFirst({
      where: {
        organizationId,
        code: template.code,
      },
      include: postingRuleInclude,
    })

    if (existing) {
      await validatePostingRuleLines(organizationId, existing.lines, tx)
      ensured.push(existing)
      continue
    }

    ensured.push(await createDefaultPostingRule(organizationId, template, actorId, tx))
  }

  return ensured
}
