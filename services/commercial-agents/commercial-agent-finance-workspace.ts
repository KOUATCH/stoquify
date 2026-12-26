import "server-only"

import type { Prisma } from "@prisma/client"
import { commissionBalance, currentSale, orderedControls } from "./commercial-agent-balances"
import { corrections, effectiveTotals } from "./commercial-agent-revisions"
import { z } from "zod"
import type { RbacContext } from "@/lib/security/rbac"
import { db } from "@/prisma/db"
import { ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { hasAllRbacPermissions, hasRbacPermission } from "@/lib/security/rbac-permissions"
import { commercialAgentSettlementScope, commercialAgentSites, type CommercialAgentActor } from "./commercial-agent-access"
import { assertFinanceTarget, denied, financeAuthority, financeView } from "./commercial-agent-control-policy"
import { commercialAgentDepositReference, commercialAgentFinancePermissions as permissions, type CommercialAgentFinanceWorkspaceData, type CommercialAgentReceiptEvidence } from "./commercial-agent-finance.contracts"
import { calculateCommercialAgentCommission } from "./commercial-agent-commission"
import { prepareCommercialAgentReceiptInTx, reconcileCommercialAgentDepositInTx } from "./commercial-agent-deposit"
import { isCommercialAgentSaleAccount, postCommercialAgentSaleInTx } from "./commercial-agent-posting"
import { organizationBusinessDate } from "./commercial-agent.service"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"

const id = z.string().trim().min(1).max(100)
const taxAmount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/)
const month = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
const ratePercent = z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/)
const postSchema = z.object({
  expectedCorrectionCount: z.number().int().nonnegative().optional(),
  settlementId: id, taxAmount, taxEvidenceReference: z.string().trim().min(1).max(160),
  accounts: z.object({ agentReceivableAccountId: id, salesRevenueAccountId: id, outputTaxAccountId: id.optional(),
    costOfGoodsSoldAccountId: id, inventoryAssetAccountId: id, depositClearingAccountId: id }).strict(),
}).strict()
const depositSchema = z.object({ settlementId: id, evidenceJournalLineId: id,
  requestKey: z.string().trim().min(1).max(191), reason: z.string().trim().min(3).max(500) }).strict()
const receiptSchema = z.object({ settlementId: id }).strict()
const commissionSchema = z.object({ agentId: id, month, ratePercent }).strict()

function accountingScope(ctx: RbacContext, accessIntent: "read" | "write") {
  return { moduleSlug: "accounting" as const, surfaceType: "action" as const, surface: "commercial-agents.finance",
    accessIntent, mode: "enforce" as const, organizationId: ctx.orgId, userId: ctx.userId, actorPermissions: ctx.permissions }
}

export const receiptPermissions = ["accounting.journal.create", "accounting.journal.read", "accounting.accounts.read"] as const

async function requireAccountingRead(ctx: RbacContext) {
  if (!hasRbacPermission(ctx.permissions, permissions.read) || !(await observeModuleAccess(accountingScope(ctx, "read"))).allowed) {
    throw new ForbiddenError("Commercial agent accounting access is required.")
  }
}

function priorMonth(timezone: string) {
  const firstDay = new Date(`${organizationBusinessDate(timezone).slice(0, 7)}-01T00:00:00.000Z`)
  firstDay.setUTCMonth(firstDay.getUTCMonth() - 1)
  return firstDay.toISOString().slice(0, 7)
}

function countStatementSources(source: Prisma.JsonValue) {
  if (source && typeof source === "object" && !Array.isArray(source) && Array.isArray(source.lines)) return source.lines.length
  return 0
}

const historyPage = z.object({ kind: z.enum(["settlements", "statements", "settlement", "statement"]), id }).strict()
export type AgentFinancePage = z.infer<typeof historyPage>
const pageSize = 25

export async function readAgentFinanceWorkspace(ctx: RbacContext, input: unknown): Promise<CommercialAgentFinanceWorkspaceData> {
  await requireAccountingRead(ctx)
  const { locale, page } = z.object({ locale: z.enum(["en", "fr"]), page: historyPage.optional() }).strict().parse(input)
  const organizationId = ctx.orgId
  const siteIds = await commercialAgentSites(ctx)
  if (siteIds && (page?.kind === "statement" || page?.kind === "statements")) throw denied()
  const sites = commercialAgentSettlementScope(siteIds)
  const salesScope = { organizationId, status: "APPROVED" as const, isCancelled: false, ...sites,
    lines: { ...sites.lines, some: { soldQuantity: { gt: 0 } } } }
  // Resolve the date from an authorized row. Newer entries cannot shift a previously returned page boundary.
  const settlementAnchor = page?.kind === "settlements" ? await db.commercialAgentSettlement.findFirst({
    where: { ...salesScope, id: page.id }, select: { id: true, businessDate: true },
  }) : null
  const statementAnchor = page?.kind === "statements" ? await db.commercialAgentCommissionStatement.findFirst({
    where: { organizationId, id: page.id }, select: { id: true, month: true },
  }) : null
  if ((page?.kind === "settlements" && !settlementAnchor) || (page?.kind === "statements" && !statementAnchor)) {
    throw new NotFoundError("Finance history has changed. Refresh and try again.")
  }
  const { capabilities, scope } = financeView(organizationId, ctx.userId, siteIds, ctx.permissions)
  const prepare = !page && hasAllRbacPermissions(ctx.permissions, receiptPermissions)
  const [org, agents, accounts, approved, statements, journals] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true, currency: true, accountingSettings: { select: { baseCurrency: true } } } }),
    page || siteIds ? [] : db.commercialAgent.findMany({ where: { organizationId }, orderBy: { name: "asc" }, select: { id: true, name: true, code: true } }),
    !page && (capabilities.post || prepare) ? db.chartOfAccount.findMany({ where: { organizationId, isActive: true, deletedAt: null,
      ...(capabilities.post ? {} : { mappingKey: { in: ["CASH_ON_HAND", "BANK"] } }), children: { none: {} } },
      orderBy: { code: "asc" }, select: { id: true, code: true, nameEn: true, nameFr: true, type: true, currency: true,
        normalBalance: true, mappingKey: true, syscohadaClass: true, allowManualPost: true } }) : [],
    statementAnchor || page?.kind === "statement" ? [] : db.commercialAgentSettlement.findMany({
      where: { ...salesScope, ...(page?.kind === "settlement" ? { id: page.id } : {}),
        ...(settlementAnchor ? { OR: [{ businessDate: { lt: settlementAnchor.businessDate } },
          { businessDate: settlementAnchor.businessDate, id: { lt: settlementAnchor.id } }] } : {}) }, take: pageSize + 1,
      orderBy: [{ businessDate: "desc" }, { id: "desc" }], select: { id: true, reference: true, businessDate: true, currency: true,
        salesTotal: true, declaredCash: true, changes: corrections, countedCash: true, cashReceiptReference: true, agent: { select: { name: true } }, location: { select: { name: true } },
        salePosting: { select: { id: true, controls: orderedControls, taxAmount: true, costAmount: true, grossAmount: true, journalEntryId: true,
          depositClearingAccount: { select: { code: true } },
          journalEntry: { select: { entryNumber: true, status: true } }, postingBatch: { select: { status: true } },
          allocations: { orderBy: [{ verifiedAt: "asc" }, { id: "asc" }], select: { id: true, amount: true, verifiedAt: true,
            journalEntry: { select: { status: true, entryNumber: true } }, postingBatch: { select: { status: true } },
            evidenceJournalLine: { select: { journalEntry: { select: { status: true, entryNumber: true } } } } } } } } },
    }),
    siteIds || (page && !statementAnchor && page.kind !== "statement") ? [] : db.commercialAgentCommissionStatement.findMany({ where: { organizationId,
      ...(page?.kind === "statement" ? { id: page.id } : {}),
      ...(statementAnchor ? { OR: [{ month: { lt: statementAnchor.month } },
        { month: statementAnchor.month, id: { lt: statementAnchor.id } }] } : {}) }, take: pageSize + 1,
      orderBy: [{ month: "desc" }, { id: "desc" }], include: { controls: orderedControls, agent: { select: { name: true } } } }),
    prepare ? db.journal.findMany({ where: { organizationId, type: { in: ["CASH", "BANK"] }, isActive: true, allowManualEntries: true },
      orderBy: { code: "asc" }, select: { id: true, type: true, code: true, nameEn: true, nameFr: true } }) : [],
  ])
  const currency = org.accountingSettings?.baseCurrency ?? org.currency
  const localAccounts = accounts.filter(account => !account.currency || account.currency === currency)
  return {
    history: { scope, moreSettlements: approved.length > pageSize, moreStatements: statements.length > pageSize },
    currency, defaultMonth: priorMonth(org.timezone), capabilities, agents,
    receiptBooks: prepare ? journals.flatMap(journal => {
      const cash = localAccounts.find(account => account.mappingKey === (journal.type === "CASH" ? "CASH_ON_HAND" : "BANK")
        && account.type === "ASSET" && account.normalBalance === "DEBIT" && account.allowManualPost)
      const name = locale === "fr" ? journal.nameFr || journal.nameEn : journal.nameEn
      return cash ? [{ id: journal.id, label: [journal.code, name, cash.code].join(" · ") }] : []
    }) : undefined,
    accounts: capabilities.post ? localAccounts.filter(isCommercialAgentSaleAccount).map(({ id, code, nameEn, nameFr, type, allowManualPost }) =>
      ({ id, code, name: locale === "fr" ? nameFr || nameEn : nameEn, type, allowManualPost })) : [],
    settlements: approved.slice(0, pageSize).map((record) => {
      const sale = record.salePosting
      if (sale && (sale.journalEntry.status !== "POSTED" || sale.postingBatch.status !== "POSTED" || sale.allocations.some((allocation) =>
        allocation.journalEntry.status !== "POSTED" || allocation.postingBatch.status !== "POSTED" || allocation.evidenceJournalLine.journalEntry.status !== "POSTED"))) {
        throw new ConflictError("Posted sales or deposit evidence needs accounting review before displaying verified balances.")
      }
      const balance = sale && currentSale(sale)
      return { id: record.id, reference: record.reference, agentName: record.agent.name, locationName: record.location.name,
        businessDate: record.businessDate.toISOString().slice(0, 10), currency: record.currency,
        gross: (balance?.grossAmount ?? effectiveTotals(record).salesTotal).toFixed(2), countedCash: record.countedCash.toFixed(2),
        receiptReference: commercialAgentDepositReference(record),
        approvedCorrections: record.changes?.length ?? 0,
        posting: sale && balance ? { id: sale.id, journalEntryId: sale.journalEntryId, journalNumber: sale.journalEntry.entryNumber,
          pendingControl: sale.controls.find(c => c.status === "PENDING")?.reference, revised: !!balance.correction,
          clearingCode: sale.depositClearingAccount.code, net: balance.netAmount.toFixed(2), tax: balance.taxAmount.toFixed(2),
          cost: sale.costAmount.toFixed(2), verified: balance.verified.toFixed(2),
          outstanding: balance.grossAmount.minus(balance.verified).toFixed(2), allocations: balance.allocations.map((allocation) => ({ id: allocation.id,
            amount: allocation.amount.toFixed(2), verifiedAt: allocation.verifiedAt.toISOString(),
            proofNumber: allocation.evidenceJournalLine.journalEntry.entryNumber, journalNumber: allocation.journalEntry.entryNumber })) } : null }
    }),
    statements: statements.slice(0, pageSize).map(statement => {
      const balance = commissionBalance(statement)
      return { id: statement.id, agentName: statement.agent.name, month: statement.month.toISOString().slice(0, 7),
        currency: statement.currency, ratePercent: balance.ratePercent.toString(), netSales: balance.netSales.toFixed(2),
        commissionAmount: balance.commissionAmount.toFixed(2), eligibleSettlementCount: countStatementSources(balance.sourceEvidence),
        paid: balance.paid.toFixed(2), outstanding: balance.outstanding.toFixed(2), accrued: !!balance.accrual,
        pendingControl: statement.controls.find(c => c.status === "PENDING")?.reference }
    }),
  }
}

export async function readAgentReceiptEvidence(ctx: RbacContext, input: unknown): Promise<CommercialAgentReceiptEvidence[]> {
  await requireAccountingRead(ctx)
  const { settlementId } = receiptSchema.parse(input)
  const sites = commercialAgentSettlementScope(await commercialAgentSites(ctx))
  const sale = await db.commercialAgentSalePosting.findUnique({
    where: { organizationId_settlementId: { organizationId: ctx.orgId, settlementId },
      settlement: { organizationId: ctx.orgId, status: "APPROVED", isCancelled: false, ...sites } },
    include: { controls: orderedControls, journalEntry: { select: { status: true } }, postingBatch: { select: { status: true } },
      settlement: { select: { id: true, locationId: true, businessDate: true, cashReceiptReference: true } }, allocations: { select: { id: true, amount: true } } },
  })
  if (!sale) throw new NotFoundError("Post this settlement before matching its receipt.")
  if (sale.journalEntry.status !== "POSTED" || sale.postingBatch.status !== "POSTED" || sale.controls.some(c => c.status === "PENDING")) return []
  const balance = currentSale(sale)
  const outstanding = balance.grossAmount.minus(balance.verified)
  if (!outstanding.gt(0)) return []
  const lines = await db.journalEntryLine.findMany({ where: { organizationId: ctx.orgId, accountId: sale.depositClearingAccountId,
    locationId: sale.settlement.locationId, currency: sale.currency, debit: 0, credit: { gt: 0, lte: outstanding }, commercialAgentDepositProof: null,
    commercialAgentRepaymentProof: null,
    journalEntry: { organizationId: ctx.orgId, status: "POSTED", sourceType: "MANUAL", postingPurpose: "MANUAL_JOURNAL",
      reversalOfEntryId: null, reversedAt: null, reversedByEntries: { none: {} },
      lines: { every: { customerId: null, supplierId: null, itemId: null } },
      reference: { equals: commercialAgentDepositReference(sale.settlement), mode: "insensitive" }, entryDate: { gte: sale.settlement.businessDate },
      journal: { organizationId: ctx.orgId, type: { in: ["CASH", "BANK"] } } } },
  take: 50, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, credit: true, currency: true,
    journalEntry: { select: { entryNumber: true, reference: true, entryDate: true } } } })
  return lines.map((line) => ({ id: line.id, journalNumber: line.journalEntry.entryNumber, reference: line.journalEntry.reference,
    date: line.journalEntry.entryDate.toISOString().slice(0, 10), amount: line.credit.toFixed(2), currency: line.currency }))
}

async function authorizeWrite(
  tx: Prisma.TransactionClient, actor: CommercialAgentActor, required: readonly string[], settlementId?: string,
) {
  const { grants, siteIds } = await financeAuthority(tx, actor, true, "commercial-agents.finance")
  if (!hasAllRbacPermissions(grants, required)) throw denied()
  if (settlementId) await assertFinanceTarget(tx, actor.orgId, siteIds, { settlementId })
  else if (siteIds) throw denied()
}

export async function postAgentFinanceSale(actor: CommercialAgentActor, input: unknown) {
  const command = postSchema.parse(input)
  return db.$transaction(async tx => {
    await authorizeWrite(tx, actor, [permissions.post], command.settlementId)
    const result = await postCommercialAgentSaleInTx(tx, { ...command, organizationId: actor.orgId, actorId: actor.userId })
    return { id: result.id, journalEntryId: result.journalEntryId }
  }, { timeout: 45000 })
}

export async function prepareAgentFinanceReceipt(actor: CommercialAgentActor, input: unknown) {
  const command = z.object({ settlementId: id, journalId: id, amount: taxAmount, entryDate: z.string().date(), requestKey: z.string().uuid() }).strict().parse(input)
  return db.$transaction(async tx => {
    await authorizeWrite(tx, actor, receiptPermissions, command.settlementId)
    return prepareCommercialAgentReceiptInTx(tx, { ...command, organizationId: actor.orgId, actorId: actor.userId })
  }, { timeout: 45000 })
}

export async function reconcileAgentFinanceDeposit(actor: CommercialAgentActor, input: unknown) {
  const command = depositSchema.parse(input)
  return db.$transaction(async tx => {
    await authorizeWrite(tx, actor, [permissions.reconcile], command.settlementId)
    return reconcileCommercialAgentDepositInTx(tx, { ...command, organizationId: actor.orgId, actorId: actor.userId })
  }, { timeout: 45000 })
}

export async function calculateAgentFinanceCommission(actor: CommercialAgentActor, input: unknown) {
  return calculateCommercialAgentCommission({ ...commissionSchema.parse(input), organizationId: actor.orgId, actorId: actor.userId },
    db, tx => authorizeWrite(tx, actor, [permissions.commission]))
}
