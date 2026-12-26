import type { CommercialAgentWorkspace } from "@/services/commercial-agents/commercial-agent.contracts"
import { decimalUnits } from "./commercial-agents-form-controls"

type Dispatch = CommercialAgentWorkspace["dispatches"][number]
type Settlement = CommercialAgentWorkspace["settlements"][number]
type Source = { dispatch: Dispatch; line: Dispatch["lines"][number]; received?: string }
type Product = {
  key: string
  parts: { id: string; sources: Source[] }[]
  available: bigint
  item: Source["line"]
  retainedSale?: Pick<Settlement["lines"][number], "soldQuantity" | "lineAmount">
}

export const quantityFields = [
  { key: "soldQuantity", label: "sold" },
  { key: "saleableQuantity", label: "saleable" },
  { key: "damagedQuantity", label: "damaged" },
  { key: "expiredQuantity", label: "expired" },
  { key: "qualityQuantity", label: "quality" },
  { key: "awaitingQuantity", label: "awaiting" },
  { key: "missingQuantity", label: "missing" },
] as const

type Outcome = typeof quantityFields[number]["key"]
type Quantities = Partial<Record<Outcome, string>>
export type ProductDraft = { quantities: Record<string, Quantities>; amount: string }
export type Allocation = Record<Outcome, string> & { dispatchLineId: string; lineAmount: string }

const zero = BigInt(0)
const thousand = BigInt(1000)

export function decimalText(units: bigint, places: 2 | 3) {
  const digits = units.toString().padStart(places + 1, "0")
  const fraction = digits.slice(-places).replace(/0+$/, "")
  return digits.slice(0, -places) + (fraction ? "." + fraction : "")
}

// Read-side damagedQuantity already includes the held subsets. Input-side
// outcomes are separate until persistence, so compare like-for-like totals.
function originalReturns(line: Settlement["lines"][number]) {
  return decimalUnits(line.saleableQuantity, 3) + decimalUnits(line.damagedQuantity, 3)
}

export function preservesPhysicalReturns(rejection: Settlement, lines: Allocation[]) {
  const expected = new Map(rejection.lines.map(line => [line.dispatchLineId, originalReturns(line)]))
  for (const line of lines) {
    const received = decimalUnits(line.saleableQuantity, 3) + decimalUnits(line.damagedQuantity, 3) +
      decimalUnits(line.expiredQuantity, 3) + decimalUnits(line.qualityQuantity, 3) + decimalUnits(line.awaitingQuantity, 3)
    if (expected.get(line.dispatchLineId) !== received) return false
    expected.delete(line.dispatchLineId)
  }
  return [...expected.values()].every(value => value === zero)
}

// A price or stock-unit change needs its own total. Within one price, only
// identical untracked units can be distributed without a physical trace choice.
export function groupForSettlement(dispatches: Dispatch[], agentId: string, businessDate: string, rejection?: Settlement, today = businessDate): Product[] {
  const products = new Map<string, Product>()
  const reserved = new Map(rejection?.lines.map(line => [line.dispatchLineId, line]))
  const ordered = dispatches.filter(dispatch => dispatch.agentId === agentId && dispatch.businessDate <= businessDate)
    .sort((a, b) => a.businessDate.localeCompare(b.businessDate) ||
      (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.reference.localeCompare(b.reference))
  for (const dispatch of ordered) {
    for (const original of dispatch.lines) {
      const held = reserved.get(original.id)
      if (rejection && !held) continue
      // Correct only the original reservation. Never borrow from other
      // unreported quantities on this slip or blend distinct physical returns.
      const available = held ? originalReturns(held) + decimalUnits(held.soldQuantity, 3) + decimalUnits(held.missingQuantity, 3)
        : decimalUnits(original.availableQuantity, 3)
      if (available <= zero) continue
      const line = held ? { ...original, availableQuantity: decimalText(available, 3) } : original
      // Keep a previously reported sale separate from editable lots at the same
      // price. The server checks the original submission time in the site's zone.
      const retainedSale = held && rejection?.businessDate === businessDate && !line.recalled && line.expiryDate &&
        businessDate <= line.expiryDate && line.expiryDate < today && decimalUnits(held.soldQuantity, 3) > zero
        ? { soldQuantity: held.soldQuantity, lineAmount: held.lineAmount } : undefined
      const id = JSON.stringify([line.itemId, line.unitLabel, line.unitPrice, line.baseUnit, line.conversionRate,
        retainedSale && [line.id, retainedSale.soldQuantity, retainedSale.lineAmount]])
      const product: Product = products.get(id) ?? { key: id, parts: [], available: zero, item: line, retainedSale }
      const traced = held || line.batchNumber || line.serialNumber || line.expiryDate
      const partId = traced ? line.id : "untracked"
      const part = !traced && product.parts.find(part => part.id === partId)
      if (part) part.sources.push({ dispatch, line })
      else product.parts.push({ id: partId, sources: [{ dispatch, line, received: held && decimalText(originalReturns(held), 3) }] })
      product.available += available
      products.set(id, product)
    }
  }
  // A refreshed availability snapshot must never redistribute a draft silently.
  for (const product of products.values()) {
    product.key = JSON.stringify([product.key, product.parts.flatMap(part => part.sources.map(({ line }) => [line.id, line.availableQuantity]))])
  }
  return [...products.values()]
}

export function allowedOutcomes(line: Source["line"], today: string) {
  if (line.expiryDate && line.expiryDate < today) {
    return quantityFields.filter(field => field.key === "expiredQuantity" || field.key === "missingQuantity")
  }
  if (line.recalled) {
    return quantityFields.filter(field => field.key === "qualityQuantity" || field.key === "damagedQuantity" || field.key === "missingQuantity")
  }
  if (!line.expiryDate) return quantityFields
  return quantityFields.filter(field => field.key !== "expiredQuantity")
}

// This is an entry preview only. The server rechecks custody under lock and
// computes the authoritative totals. Never infer a sale from unreturned stock.
export function allocateProduct(product: Product, draft: ProductDraft, today: string) {
  const allocations: { source: Source; line: Allocation; expected: bigint; sold: bigint }[] = []
  let sold = zero
  let remaining = product.available
  let expected = zero
  let returns = false
  let awaiting = false
  let quality = false
  let stockException = false
  let invalidOutcome = false
  const overdrawn = new Set<string>()
  for (const part of product.parts) {
    const quantities = draft.quantities[part.id] ?? {}
    const allowed = allowedOutcomes(part.sources[0].line, today)
    const amounts = quantityFields.map(({ key }) => {
      const entered = decimalUnits(quantities[key] ?? "", 3)
      if (entered > zero && !allowed.some(field => field.key === key)) invalidOutcome = true
      return key === "soldQuantity" && product.retainedSale ? decimalUnits(product.retainedSale.soldQuantity, 3) : entered
    })
    for (const source of part.sources) {
      let room = decimalUnits(source.line.availableQuantity, 3)
      const line: Allocation = {
        dispatchLineId: source.line.id, soldQuantity: "0", saleableQuantity: "0", damagedQuantity: "0",
        expiredQuantity: "0", qualityQuantity: "0", awaitingQuantity: "0", missingQuantity: "0", lineAmount: "0",
      }
      let used = zero
      for (const [i, { key }] of quantityFields.entries()) {
        const quantity = amounts[i] > room ? room : amounts[i]
        if (!quantity) continue
        line[key] = decimalText(quantity, 3)
        amounts[i] -= quantity
        room -= quantity
        used += quantity
        if (key === "awaitingQuantity") awaiting = true
        else if (key !== "soldQuantity" && key !== "missingQuantity") returns = true
        if (key === "qualityQuantity") quality = true
        if (key !== "soldQuantity" && key !== "saleableQuantity") stockException = true
      }
      if (!used) break
      const sourceSold = decimalUnits(line.soldQuantity, 3)
      const sourceExpected = (sourceSold * decimalUnits(source.line.unitPrice, 2) + BigInt(500)) / thousand
      remaining -= used
      sold += sourceSold
      expected += sourceExpected
      allocations.push({ source, line, expected: sourceExpected, sold: sourceSold })
    }
    if (amounts.some(value => value > zero)) overdrawn.add(part.id)
  }

  const amount = product.retainedSale?.lineAmount ?? draft.amount
  const sales = decimalUnits(amount, 2)
  // Preserve exact dispatch-price cents when the totals agree, otherwise
  // distribute the reported total in proportion to cumulative units sold.
  let cumulativeSold = zero
  let allocatedAmount = zero
  for (const allocation of allocations) {
    if (!allocation.sold) continue
    cumulativeSold += allocation.sold
    const target = sales === expected ? allocatedAmount + allocation.expected :
      (sales * cumulativeSold + sold / BigInt(2)) / sold
    allocation.line.lineAmount = decimalText(target - allocatedAmount, 2)
    allocatedAmount = target
  }
  const amountWithoutSale = !sold && sales > zero
  return {
    allocations, returns, awaiting, quality, expected, sales, remaining, sold, overdrawn, invalidOutcome, amountWithoutSale,
    exception: sales !== expected || stockException || allocations.some(({ sold, line }) => sold > zero && line.lineAmount === "0"),
    invalid: !allocations.length || Boolean(overdrawn.size) || invalidOutcome || amountWithoutSale || (sold > zero && !amount),
  }
}
