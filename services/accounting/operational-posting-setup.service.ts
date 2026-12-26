import { Prisma, type ChartAccountType } from "@prisma/client"

import { db } from "@/prisma/db"
import { BusinessRuleError, ConflictError } from "@/services/_shared/action-errors"
import { createPostingRule, type PostingRuleLineInput } from "./posting-rules.service"

const contracts = {
  "drawer-close": {
    code: "CASH-DRAWER-VARIANCE",
    sourceType: "CASH_DRAWER_CLOSE",
    postingPurpose: "CASH_DRAWER_CLOSE",
    nameEn: "Cash drawer variance",
    nameFr: "Écart de caisse",
    firstType: "EXPENSE",
    secondType: "REVENUE",
  },
  "expense-approval": {
    code: "UNPAID-EXPENSE-APPROVAL",
    sourceType: "EXPENSE",
    postingPurpose: "EXPENSE_APPROVAL",
    nameEn: "Unpaid expense approval",
    nameFr: "Approbation de charge impayée",
    firstType: "EXPENSE",
    secondType: "LIABILITY",
  },
} as const

type OperationalPostingKind = keyof typeof contracts

function ruleWhere(kind: OperationalPostingKind, now: Date): Prisma.PostingRuleWhereInput {
  const { code, sourceType, postingPurpose } = contracts[kind]
  return {
    OR: [
      { code },
      { sourceType, postingPurpose, OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] },
    ],
  }
}

function eligibleAccount(organizationId: string): Prisma.ChartOfAccountWhereInput {
  return { organizationId, deletedAt: null, isActive: true, isControlAccount: false, children: { none: {} } }
}

function isEligibleType(account: { type: ChartAccountType; mappingKey: string | null }, type: ChartAccountType, kind: OperationalPostingKind) {
  if (account.type !== type) return false
  const key = account.mappingKey
  if (key === null) return true
  if (type === "LIABILITY") return key === "EXPENSE_ACCRUAL"
  if (type === "REVENUE") return key === "CASH_OVERAGE_INCOME"
  if (kind === "drawer-close") return key === "CASH_VARIANCE" || key === "CASH_SHORTAGE_EXPENSE"
  return !["COGS", "INVENTORY_VARIANCE", "CASH_VARIANCE", "CASH_SHORTAGE_EXPENSE"].includes(key)
}

export async function listOperationalPostingSetup(organizationId: string) {
  const now = new Date()
  const kinds: OperationalPostingKind[] = ["drawer-close", "expense-approval"]
  const [existing, accounts] = await Promise.all([
    db.postingRule.findMany({
      where: { organizationId, OR: kinds.map((kind) => ruleWhere(kind, now)) },
      select: { code: true, sourceType: true, postingPurpose: true, effectiveTo: true },
    }),
    db.chartOfAccount.findMany({
      where: { ...eligibleAccount(organizationId), type: { in: ["EXPENSE", "REVENUE", "LIABILITY"] } },
      select: { id: true, code: true, nameEn: true, nameFr: true, type: true, mappingKey: true },
      orderBy: { code: "asc" },
    }),
  ])

  return kinds.flatMap((kind) => {
    const contract = contracts[kind]
    const configured = existing.some((rule) => rule.code === contract.code || (
      rule.sourceType === contract.sourceType && rule.postingPurpose === contract.postingPurpose &&
      (rule.effectiveTo === null || rule.effectiveTo >= now)
    ))
    if (configured) return []
    return [{
      kind,
      firstAccounts: accounts.filter((account) => isEligibleType(account, contract.firstType, kind)),
      secondAccounts: accounts.filter((account) => isEligibleType(account, contract.secondType, kind)),
    }]
  })
}

export async function installOperationalPostingRule(organizationId: string, actorId: string, input: {
  kind: OperationalPostingKind
  firstAccountId: string
  secondAccountId: string
}) {
  const { nameEn, nameFr, sourceType, postingPurpose, code, firstType, secondType } = contracts[input.kind]

  return db.$transaction(async (tx) => {
    const now = new Date()
    const existing = await tx.postingRule.findFirst({ where: { organizationId, ...ruleWhere(input.kind, now) }, select: { id: true } })
    if (existing) throw new ConflictError("A rule already exists. Refresh Ledger Setup and review the current configuration.")

    const accounts = await tx.chartOfAccount.findMany({
      where: { ...eligibleAccount(organizationId), id: { in: [input.firstAccountId, input.secondAccountId] } },
      select: { id: true, type: true, mappingKey: true },
    })
    const first = accounts.find(({ id }) => id === input.firstAccountId)
    const second = accounts.find(({ id }) => id === input.secondAccountId)
    if (!first || !second || !isEligibleType(first, firstType, input.kind) || !isEligibleType(second, secondType, input.kind)) {
      throw new BusinessRuleError("Choose eligible accounts from the current organization's chart.")
    }

    const lines: PostingRuleLineInput[] = input.kind === "drawer-close" ? [
      { side: "DEBIT", accountId: first.id, amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "SHORTAGE" } },
      { side: "CREDIT", mappingKey: "CASH_ON_HAND", amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "SHORTAGE" } },
      { side: "DEBIT", mappingKey: "CASH_ON_HAND", amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "OVERAGE" } },
      { side: "CREDIT", accountId: second.id, amountSource: "SOURCE_AMOUNT", condition: { drawerVarianceDirection: "OVERAGE" } },
    ] : [
      { side: "DEBIT", accountId: first.id, amountSource: "SOURCE_AMOUNT" },
      { side: "CREDIT", accountId: second.id, amountSource: "SOURCE_AMOUNT" },
    ]
    const rule = await createPostingRule(organizationId, {
      code, nameEn, nameFr, sourceType, postingPurpose, priority: 10, effectiveFrom: now, lines,
    }, actorId, tx)
    return { code: rule.code }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
}
