import { Prisma } from "@prisma/client"

// Older fixture clients predate quarantined stock. New clients read both balances in one database snapshot.
export const quarantineValueSelection = "quarantinedValue" in Prisma.InventoryLevelScalarFieldEnum
  ? { quarantinedValue: true as const } : {}

export function siteCarryingValue(level?: {
  totalValue?: Prisma.Decimal.Value | null
  quarantinedValue?: Prisma.Decimal.Value | null
}) {
  return new Prisma.Decimal(level?.totalValue ?? 0).plus(level?.quarantinedValue ?? 0).toNumber()
}
