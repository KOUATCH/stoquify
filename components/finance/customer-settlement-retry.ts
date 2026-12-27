import { z } from "zod"
import {
  collectCustomerSettlementInputSchema, reverseCustomerSettlementInputSchema,
  type CollectCustomerSettlementInput, type ReverseCustomerSettlementInput,
} from "@/services/accounting/customer-settlement.schemas"

export type PendingSettlement = { kind: "collect"; input: CollectCustomerSettlementInput } |
  { kind: "reverse"; input: ReverseCustomerSettlementInput }

const savedCommand = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("collect"), input: collectCustomerSettlementInputSchema }),
  z.object({ kind: z.literal("reverse"), input: reverseCustomerSettlementInputSchema }),
])

export function readSettlementRetry(key: string): PendingSettlement | null {
  const stored = sessionStorage.getItem(key)
  return stored === null ? null : savedCommand.parse(JSON.parse(stored))
}
