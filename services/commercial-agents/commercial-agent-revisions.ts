import type { Prisma } from "@prisma/client"

// Never rewrite the signed receipt or trust an amount supplied by a posting client.
// This single projection is shared by operations, the finance reader, posting and deposit validation.
export const corrections = {
  where: { operation: "CORRECT", status: "APPROVED" },
  select: { id: true, dispatchLineId: true, salesDelta: true, declaredDelta: true },
  orderBy: { id: "asc" },
} satisfies Prisma.CommercialAgentSettlement$changesArgs

type Delta = { salesDelta: Prisma.Decimal | null; declaredDelta: Prisma.Decimal | null; dispatchLineId: string }
export function effectiveTotals<T extends { salesTotal: Prisma.Decimal; declaredCash: Prisma.Decimal; changes: Delta[] }>(s: T): T {
  return { ...s, salesTotal: (s.changes ?? []).reduce((a, c) => a.plus(c.salesDelta ?? 0), s.salesTotal),
    declaredCash: (s.changes ?? []).reduce((a, c) => a.plus(c.declaredDelta ?? 0), s.declaredCash) }
}

export function effectiveSettlement<T extends { salesTotal: Prisma.Decimal; declaredCash: Prisma.Decimal; changes: Delta[]
  lines: { dispatchLineId: string; lineAmount: Prisma.Decimal }[] }>(s: T): T {
  const revised = effectiveTotals(s)
  if (!s.changes?.length) return revised
  const amounts = new Map(s.lines.map(l => [l.dispatchLineId, l.lineAmount]))
  for (const c of s.changes) amounts.set(c.dispatchLineId, amounts.get(c.dispatchLineId)!.plus(c.salesDelta ?? 0))
  return { ...revised, lines: s.lines.map(l => ({ ...l, lineAmount: amounts.get(l.dispatchLineId)! })) }
}
