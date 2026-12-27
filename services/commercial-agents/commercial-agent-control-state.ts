import "server-only"
import { Prisma, type CommercialAgentFinanceControl as Control } from "@prisma/client"
import { ConflictError, NotFoundError } from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import type { CommercialAgentActor as Actor } from "./commercial-agent-access"
import { commissionBalance, currentSale, fieldsOf, orderedControls } from "./commercial-agent-balances"
import { previewAgentCommission } from "./commercial-agent-commission"
import type { ControlDetails, ControlTarget, FinanceOperation } from "./commercial-agent-control.contracts"
import { financeView, mayRequest, mayReview } from "./commercial-agent-control-policy"
import { isCommercialAgentSaleAccount } from "./commercial-agent-posting"

type Tx = Prisma.TransactionClient
export const stale = () => new ConflictError("Finance evidence changed. Refresh and review the current balance before proceeding.")
const missing = () => new NotFoundError("Agent finance source unavailable.")
export const money = (value: Prisma.Decimal) => value.toFixed(2)
export const controlVersion = (rows: Control[]) => rows.filter(r => r.status !== "PENDING").map(r => r.id)

export async function lockAgent(tx: Tx, organizationId: string, target: ControlTarget) {
  const scope = "statementId" in target
    ? await tx.commercialAgentCommissionStatement.findFirst({ where: { organizationId, id: target.statementId }, select: { agentId: true } })
    : await tx.commercialAgentSettlement.findFirst({ where: { organizationId, id: target.settlementId }, select: { agentId: true } })
  if (!scope) throw missing()
  const rows = await tx.$queryRaw`SELECT id FROM commercial_agents WHERE "organizationId"=${organizationId} AND id=${scope.agentId} FOR UPDATE`
  if (!Array.isArray(rows) || rows.length !== 1) throw missing()
}

async function accountsFor(tx: Tx, organizationId: string, currency: string, sale: boolean) {
  const accounts = await tx.chartOfAccount.findMany({ where: { organizationId, isActive: true, deletedAt: null,
    children: { none: {} }, OR: [{ currency }, { currency: null }], type: { in: sale ? ["LIABILITY"] : ["ASSET", "EXPENSE", "LIABILITY"] } },
    select: { id: true, code: true, nameEn: true, type: true, mappingKey: true, allowManualPost: true, normalBalance: true, syscohadaClass: true },
    orderBy: { code: "asc" } })
  const result: ControlDetails["accounts"] = []
  for (const a of accounts) {
    const entry = { id: a.id, label: a.code + " · " + a.nameEn }
    if (sale && isCommercialAgentSaleAccount(a)) result.push({ ...entry, type: "tax" })
    if (sale || !a.allowManualPost) continue
    if (a.type === "ASSET" && a.normalBalance === "DEBIT" && ["CASH_ON_HAND","BANK"].includes(a.mappingKey ?? "")) {
      result.push({ ...entry, type: "cash" })
    }
    if (!isCommercialAgentSaleAccount(a)) continue
    if (a.type === "EXPENSE") result.push({ ...entry, type: "expense" })
    if (a.type === "LIABILITY") result.push({ ...entry, type: "payable" })
  }
  return result
}

async function saleState(tx: Tx, organizationId: string, settlementId: string) {
  const sale = await tx.commercialAgentSalePosting.findFirst({ where: { organizationId, settlementId,
    settlement: { organizationId, status: "APPROVED", isCancelled: false } }, include: {
    settlement: { select: { locationId: true, agentId: true, submittedById: true, reference: true, stockEventId: true } },
    postingBatch: true, journalEntry: { select: { status: true, postingBatchId: true, reversedAt: true } },
    controls: orderedControls,
    allocations: { orderBy: { id: "asc" }, include: { evidenceJournalLine: {
      select: { journalEntryId: true, journalEntry: { select: { entryNumber: true, createdById: true, postedById: true } } },
    } } },
  } })
  if (!sale) throw missing()
  if (sale.journalEntry.status !== "POSTED" || sale.journalEntry.reversedAt || sale.journalEntry.postingBatchId !== sale.postingBatchId ||
    sale.postingBatch.status !== "POSTED" || sale.postingBatch.organizationId !== organizationId) throw stale()
  const { agentId, reference } = sale.settlement
  const balance = currentSale(sale)
  const statements = await tx.commercialAgentCommissionStatement.findMany({
    where: { organizationId, agentId, controls: { some: { operation: "ACCRUE", status: "APPROVED" } } }, include: { controls: orderedControls },
  })
  // A correction can also make a formerly partial collection fully eligible. Guard that month's accrued basis.
  const frozen = statements.some(row => {
    const retained = commissionBalance(row)
    if (!retained.accrual) return false
    const proof = retained.sourceEvidence as Prisma.JsonObject
    const lines = proof.lines as Prisma.JsonObject[]
    return lines.some(line => line.salePostingId === sale.id) || balance.allocations.some(a =>
      a.verifiedAt >= new Date(String(proof.start)) && a.verifiedAt < new Date(String(proof.end)))
  })
  const operations: FinanceOperation[] = []
  if (!frozen) {
    operations.push("CORRECT_SALE")
    if (balance.allocations.length) operations.push("REVERSE_DEPOSIT")
    else if (balance.grossAmount.gt(0)) operations.push("REVERSE_SALE")
  }
  const version = hashBusinessPayload({ sale: sale.id, source: sale.payloadHash, decisions: controlVersion(sale.controls),
    allocations: sale.allocations.map(a => a.id), frozen })
  return { kind: "sale" as const, sale, agentId, version, operations, reference, currency: sale.currency, controls: sale.controls, balance,
    warning: frozen ? "REVERSE_ACCRUAL_FIRST" : balance.allocations.length ? "REVERSE_DEPOSITS_FIRST" : null,
    accounts: (await accountsFor(tx, organizationId, sale.currency, true)).filter(a => a.id !== sale.depositClearingAccountId) }
}

async function statementState(tx: Tx, organizationId: string, statementId: string, actorId: string) {
  const statement = await tx.commercialAgentCommissionStatement.findFirst({ where: { organizationId, id: statementId },
    include: { controls: orderedControls, agent: { select: { name: true } } } })
  if (!statement) throw missing()
  const { agentId, currency, controls } = statement
  const month = statement.month.toISOString().slice(0, 7)
  const balance = commissionBalance(statement)
  const input = { organizationId, actorId, agentId, month, ratePercent: balance.ratePercent.toFixed(4) }
  const live = await previewAgentCommission(tx, input)
  const changed = hashBusinessPayload(live.proof) !== hashBusinessPayload(balance.sourceEvidence) ||
    !balance.netSales.eq(live.calculation.netSales) || !balance.commissionAmount.eq(live.calculation.commissionAmount)
  const operations: FinanceOperation[] = []
  if (live.accounting.baseCurrency !== currency) throw stale()
  if (!balance.accrual) {
    operations.push("REVISE")
    if (!changed && balance.commissionAmount.gt(0)) operations.push("ACCRUE")
  } else {
    if (!changed && balance.outstanding.gt(0)) operations.push("PAY")
    operations.push(balance.payments.length ? "REVERSE_PAYMENT" : "REVERSE_ACCRUAL")
  }
  // A proposed correction can invalidate an open approval before it reaches the ledger.
  if (live.pendingSales.length) operations.length = 0
  const version = hashBusinessPayload({ id: statement.id, decisions: controlVersion(controls), proof: live.proof, pending: live.pendingSales })
  return { kind: "statement" as const, statement, balance, agentId, currency, controls, operations, version, input,
    changed, warning: live.pendingSales.length ? "SOURCE_PENDING" : changed ? "REVISE_REQUIRED" : null, reference: statement.agent.name + " · " + month,
    accounts: await accountsFor(tx, organizationId, currency, false) }
}

export async function controlState(tx: Tx, actor: Actor, target: ControlTarget) {
  return "settlementId" in target ? saleState(tx, actor.orgId, target.settlementId)
    : statementState(tx, actor.orgId, target.statementId, actor.userId)
}
export type State = Awaited<ReturnType<typeof controlState>>

export function independent(s: State, c: Control, userId: string) {
  if (userId === c.requestedById) return false
  if (s.kind === "statement") return s.statement.createdById !== userId && s.balance.revision?.requestedById !== userId
  if ([s.sale.settlement.submittedById, s.sale.postedById].includes(userId)) return false
  const allocation = s.sale.allocations.find(a => a.id === c.allocationId)
  const receipt = allocation?.evidenceJournalLine.journalEntry
  return ![allocation?.verifiedById, receipt?.createdById, receipt?.postedById].includes(userId)
}

export async function presentControl(tx: Tx, actor: Actor, grants: string[], siteIds: string[] | null, s: State): Promise<ControlDetails> {
  const { orgId: organizationId, userId } = actor
  const names = new Map((await tx.user.findMany({ where: { organizationId,
    id: { in: [...new Set(s.controls.flatMap(c => [c.requestedById, c.reviewedById ?? c.requestedById]))] } },
    select: { name: true, id: true } })).map(u => [u.id, u.name || u.id]))
  const ledger = new Map((await tx.journalEntry.findMany({ where: { organizationId, sourceType: "COMMERCIAL_AGENT_CONTROL",
    id: { in: s.controls.flatMap(c => [c.journalEntryId, c.secondJournalId].filter((id): id is string => !!id)) } },
    select: { entryNumber: true, id: true } })).map(e => [e.id, e.entryNumber]))
  const allowed = s.controls.some(c => c.status === "PENDING") ? [] : s.operations.filter(op => mayRequest(grants, op))
  return { scope: financeView(organizationId, userId, siteIds, grants).scope, version: s.version, allowed, warning: s.warning,
    reference: s.reference, currency: s.currency, accounts: s.accounts,
    sale: s.kind === "sale" ? { gross: money(s.balance.grossAmount), tax: money(s.balance.taxAmount), verified: money(s.balance.verified),
      originalGross: money(s.sale.grossAmount), allocations: s.balance.allocations.map(a => ({
        id: a.id, amount: money(a.amount), label: a.evidenceJournalLine.journalEntry.entryNumber,
      })) } : null,
    statement: s.kind === "statement" ? {
      ratePercent: s.balance.ratePercent.toString(), netSales: money(s.balance.netSales), commissionAmount: money(s.balance.commissionAmount),
      stale: s.changed, accrued: !!s.balance.accrual, paid: money(s.balance.paid), outstanding: money(s.balance.outstanding),
      payments: s.balance.payments.map(c => ({ id: c.id, label: c.paymentReference!, amount: money(c.amount!) })),
    } : null,
    history: s.controls.map(c => {
      const operation = c.operation as FinanceOperation
      return { id: c.id, operation, reference: c.reference, status: c.status as ControlDetails["history"][number]["status"],
        fields: fieldsOf(c), journals: [c.journalEntryId, c.secondJournalId].flatMap(id => id ? [ledger.get(id) ?? id] : []),
        requestedBy: names.get(c.requestedById) ?? c.requestedById, createdAt: c.createdAt.toISOString(), reason: c.reason,
        evidenceReference: c.evidenceReference, reviewNote: c.reviewNote, reviewEvidence: c.reviewEvidence,
        reviewedBy: c.reviewedById && (names.get(c.reviewedById) ?? c.reviewedById), reviewedAt: c.reviewedAt?.toISOString() ?? null,
        canReview: c.status === "PENDING" && independent(s, c, userId) && mayReview(grants, operation) }
    }) }
}
