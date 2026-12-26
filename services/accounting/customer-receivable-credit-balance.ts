import { Prisma } from "@prisma/client"
import { ConflictError } from "@/services/_shared/action-errors"

/** Legacy invoice states have no non-cash credit. New amounts are stored with their state version. */
export function receivableCreditedAmount(metadata: unknown): Prisma.Decimal {
  if (!metadata || typeof metadata !== "object" || !("deliveryCreditV1" in metadata))
    return new Prisma.Decimal(0)
  const basis = metadata.deliveryCreditV1
  if (
    !basis ||
    typeof basis !== "object" ||
    !("creditedAmount" in basis) ||
    typeof basis.creditedAmount !== "string" ||
    !/^(?:0|[1-9]\d{0,11})\.\d{2}$/.test(basis.creditedAmount)
  ) {
    throw new ConflictError("The retained receivable credit balance requires review.")
  }
  return new Prisma.Decimal(basis.creditedAmount)
}

export const DELIVERY_CREDIT_STATE_SOURCE = "DELIVERY_CUSTOMER_RETURN_CREDIT"
