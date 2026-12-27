import { Prisma, type CommercialAgentFinanceControl as Control } from "@prisma/client"
import { ConflictError } from "@/services/_shared/action-errors"

const D = Prisma.Decimal
export const orderedControls = { orderBy: { revision: "desc" as const } }
export const fieldsOf = (c: Control) => c.fields as Record<string, string>
export const approvedControls = (rows: Control[] = []) => rows.filter(r => r.status === "APPROVED").sort((a,b) => b.revision - a.revision)

/** Apply append-only financial events to immutable posting evidence. Never change the physical settlement. */
export function currentSale<A extends { id: string; amount: Prisma.Decimal }>(sale: {
  grossAmount: Prisma.Decimal; taxAmount: Prisma.Decimal; allocations: A[]; controls?: Control[]
}) {
  const approved = approvedControls(sale.controls)
  const correction = approved.find(r => r.operation === "CORRECT_SALE" || r.operation === "REVERSE_SALE")
  const reversed = new Set(approved.filter(r => r.operation === "REVERSE_DEPOSIT").map(r => r.allocationId))
  const allocations = sale.allocations.filter(a => !reversed.has(a.id))
  const grossAmount = correction?.gross ?? sale.grossAmount
  const taxAmount = correction?.tax ?? sale.taxAmount
  const verified = allocations.reduce((sum, a) => sum.plus(a.amount), new D(0))
  if (verified.gt(grossAmount) || grossAmount.lt(taxAmount)) throw new ConflictError("Review the posted sale and verified collection balance.")
  return { grossAmount, taxAmount, netAmount: grossAmount.minus(taxAmount), verified, allocations, correction, reversed }
}

type Statement = {
  ratePercent: Prisma.Decimal; netSales: Prisma.Decimal; commissionAmount: Prisma.Decimal; sourceEvidence: Prisma.JsonValue
  controls?: Control[]
}
export function commissionBalance(row: Statement) {
  const approved = approvedControls(row.controls)
  const revision = approved.find(c => c.operation === "REVISE")
  const reversed = new Set(approved.map(c => c.previousId).filter(Boolean))
  const accrual = approved.find(c => c.operation === "ACCRUE" && !reversed.has(c.id))
  const payments = approved.filter(c => c.operation === "PAY" && !reversed.has(c.id))
  const paid = payments.reduce((sum, p) => sum.plus(p.amount!), new D(0))
  const commissionAmount = revision?.amount ?? row.commissionAmount
  const ratePercent = revision ? new D(fieldsOf(revision).ratePercent) : row.ratePercent
  const netSales = revision ? new D(fieldsOf(revision).netSales) : row.netSales
  if (paid.gt(commissionAmount) || (accrual && !accrual.amount?.eq(commissionAmount)) || (!accrual && paid.gt(0))) {
    throw new ConflictError("Review the statement, accrual and payments together.")
  }
  return { revision, accrual, payments, paid, ratePercent, netSales, commissionAmount,
    outstanding: commissionAmount.minus(paid), sourceEvidence: revision?.proof ?? row.sourceEvidence }
}
