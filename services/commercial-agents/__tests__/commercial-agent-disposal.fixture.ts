import { db } from "@/prisma/db"
import type { Fixture } from "./commercial-agent-operations.postgres.test"

/** Only used by the guarded disposable suite. Leave session assurance to each test. */
export async function setupDisposal(f: Fixture): Promise<void> {
  const organizationId = f.orgId
  await db.$transaction(async tx => {
    await tx.role.update({
      where: { organizationId_code: { organizationId, code: "REVIEWER" } },
      data: { permissions: { push: "accounting.journal.post" } },
    })
    await tx.chartOfAccount.createMany({ data: [
      { organizationId, code: "AGENT-STOCK", nameEn: "Stock", mappingKey: "INVENTORY",
        type: "ASSET", normalBalance: "DEBIT", currency: "XAF" },
      { organizationId, code: "AGENT-LOSS", nameEn: "Stock loss", mappingKey: "INVENTORY_VARIANCE",
        type: "EXPENSE", normalBalance: "DEBIT", currency: "XAF" },
    ] })
    await tx.journal.create({ data: {
      organizationId, code: "INV", nameEn: "Inventory", type: "INVENTORY", isDefault: true,
    } })
    await tx.postingRule.create({ data: {
      organizationId, code: "AGENT-LOSS", nameEn: "Inventory loss",
      sourceType: "STOCK_ADJUSTMENT", postingPurpose: "INVENTORY_ADJUSTMENT", priority: 10,
      lines: { create: [
        { organizationId, lineNumber: 1, side: "DEBIT", mappingKey: "INVENTORY_VARIANCE",
          amountSource: "SOURCE_AMOUNT", condition: { adjustmentDirection: "DECREASE" } },
        { organizationId, lineNumber: 2, side: "CREDIT", mappingKey: "INVENTORY",
          amountSource: "SOURCE_AMOUNT", condition: { adjustmentDirection: "DECREASE" } },
      ] },
    } })
  })
}
