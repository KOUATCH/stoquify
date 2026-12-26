import { Prisma } from "@prisma/client"
import { BusinessRuleError } from "@/services/_shared/action-errors"

type Amount = Prisma.Decimal.Value
export type DeliveryCommercialAmounts = {
  merchandiseNet: Amount
  merchandiseTax: Amount
  discount: Amount
  freight: Amount
  freightTax: Amount
}

function review(message: string): never {
  throw new BusinessRuleError(message, "REVIEW_REQUIRED")
}

function scaled(value: Amount, precision: number, scale: number) {
  const d = new Prisma.Decimal(value)
  if (
    !d.isFinite() ||
    d.lt(0) ||
    d.decimalPlaces() > scale ||
    d.gte(new Prisma.Decimal(10).pow(precision - scale))
  )
    review("Finance must review a negative, out-of-range or over-precision delivery quantity or amount.")
  return BigInt(d.toFixed(scale).replace(".", ""))
}

/** Allocate only the increment between cumulative rounded amounts, including the last cent. */
function sliceQuantity(total: Amount, consumed: Amount, quantity: Amount) {
  const units = scaled(total, 12, 3)
  const before = scaled(consumed, 12, 3)
  const added = scaled(quantity, 12, 3)
  const after = before + added
  if (added === BigInt(0) || after > units)
    review("The delivery quantity must be positive and fit the remaining original quantity.")
  return (amount: Amount) => {
    const cents = scaled(amount, 14, 2)
    const cumulative = (q: bigint) => (BigInt(2) * cents * q + units) / (BigInt(2) * units)
    return new Prisma.Decimal((cumulative(after) - cumulative(before)).toString()).div(100)
  }
}

/** All five inputs are retained amounts for one approved line, including its explicit freight tax. */
export function allocateDeliveryCommercialSlice(
  amounts: DeliveryCommercialAmounts,
  totalQuantity: Amount,
  consumedQuantity: Amount,
  quantity: Amount,
) {
  const slice = sliceQuantity(totalQuantity, consumedQuantity, quantity)
  const merchandiseNet = slice(amounts.merchandiseNet)
  const merchandiseTax = slice(amounts.merchandiseTax)
  const discount = slice(amounts.discount)
  const freight = slice(amounts.freight)
  const freightTax = slice(amounts.freightTax)
  return {
    merchandiseNet,
    merchandiseTax,
    discount,
    freight,
    freightTax,
    total: merchandiseNet.plus(merchandiseTax).plus(freight).plus(freightTax),
  }
}

type AcceptedOrigin = {
  shipmentLineId: string
  acceptedQuantity: Amount
  acceptedCost: Amount
  serialNumber: string | null
}

/** Finance preview only. The future writer must read the prior returned quantity under a lock. */
export function quoteDeliveryReturn(input: {
  billedQuantity: Amount
  invoiceAmounts: DeliveryCommercialAmounts
  acceptedOrigins: readonly AcceptedOrigin[]
  shipmentLineId: string
  previouslyReturned: Amount
  quantity: Amount
  freightDecision: "CREDIT_ORIGINAL_SHARE" | "RETAIN_ORIGINAL_CHARGE" | null
}) {
  const ordered = [...input.acceptedOrigins].sort((a, b) =>
    a.shipmentLineId < b.shipmentLineId ? -1 : a.shipmentLineId > b.shipmentLineId ? 1 : 0,
  )
  if (new Set(ordered.map((row) => row.shipmentLineId)).size !== ordered.length)
    review("The billed delivery line contains duplicated physical evidence.")
  const serials = ordered.flatMap((row) => (row.serialNumber === null ? [] : [row.serialNumber]))
  if (new Set(serials).size !== serials.length)
    review("The same serial occurs on more than one accepted line.")
  const selected = ordered.find((row) => row.shipmentLineId === input.shipmentLineId)
  if (!selected) review("The return must identify an accepted physical line on this invoice.")
  let prior = new Prisma.Decimal(0)
  let total = new Prisma.Decimal(0)
  for (const row of ordered) {
    const quantity = new Prisma.Decimal(row.acceptedQuantity)
    if (scaled(quantity, 12, 3) === BigInt(0) || (row.serialNumber !== null && !quantity.eq(1)))
      review("The billed physical quantities or serials require review.")
    if (row.shipmentLineId < selected.shipmentLineId) prior = prior.plus(quantity)
    total = total.plus(quantity)
  }
  if (!total.eq(input.billedQuantity))
    review("The accepted physical quantities must reconcile to the posted invoice line.")
  if (selected.serialNumber && !new Prisma.Decimal(input.quantity).eq(1))
    review("Return the complete unit bearing the original serial.")
  const physicalAmounts = allocateDeliveryCommercialSlice(
    input.invoiceAmounts,
    total,
    prior,
    selected.acceptedQuantity,
  )
  const amounts = allocateDeliveryCommercialSlice(
    physicalAmounts,
    selected.acceptedQuantity,
    input.previouslyReturned,
    input.quantity,
  )
  const stockCost = sliceQuantity(
    selected.acceptedQuantity,
    input.previouslyReturned,
    input.quantity,
  )(selected.acceptedCost)
  const chargedFreight = new Prisma.Decimal(input.invoiceAmounts.freight).plus(
    input.invoiceAmounts.freightTax,
  )
  if (chargedFreight.gt(0) && input.freightDecision === null)
    review(
      "Finance must decide how to credit the original freight and its tax before issuing a customer credit.",
    )
  if (input.freightDecision === "RETAIN_ORIGINAL_CHARGE") {
    amounts.total = amounts.total.minus(amounts.freight).minus(amounts.freightTax)
    amounts.freight = new Prisma.Decimal(0)
    amounts.freightTax = new Prisma.Decimal(0)
  }
  return { shipmentLineId: selected.shipmentLineId, stockCost, ...amounts }
}
