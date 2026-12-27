import { db } from "@/prisma/db"
import { createHash, randomUUID } from "node:crypto"
import { closeAccountingPeriod } from "@/services/accounting/periods.service"
import { lockCloseSourceRevisionInTx } from "@/services/accounting/close-source-revision.service"
import {
  approvedOrder,
  fixture,
  receiptCommand,
} from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { prepareTradeCustomer, type DeliveryFixture } from "./delivery-credit.fixture"

export async function grantShipmentFixtureRoles(f: DeliveryFixture) {
  await db.role.update({ where: { id: f.sales.roleId }, data: { permissions: { push: "sales.orders.cancel" } } })
  await db.role.update({
    where: { id: f.billing.roleId },
    data: { permissions: { push: ["inventory.adjust.approve", "inventory.levels.adjust"] } },
  })
}

export async function shipmentTradeFixture() {
  const base = await fixture(),
    po = await approvedOrder(base, 0, 0)
  await confirmPurchaseReceiving(await receiptCommand(base, po, 10), base.reviewer)
  const actors = await prepareTradeCustomer(base)
  await db.customer.update({ where: { id: actors.customerId }, data: { creditLimit: 2000 } })
  await grantShipmentFixtureRoles(actors)
  return actors
}

/** The input certification is fixture data. The regular period service seals the completed period. */
export async function closedShipmentFixturePeriod(f: DeliveryFixture) {
  const year = new Date().getUTCFullYear() - 1
  const startDate = new Date(Date.UTC(year, 6, 1)),
    endDate = new Date(Date.UTC(year, 6, 31, 23, 59, 59, 999))
  const fiscal = await db.fiscalYear.create({
    data: { organizationId: f.organizationId, name: "Historic fixture year", startDate, endDate },
  })
  const period = await db.accountingPeriod.create({
    data: {
      organizationId: f.organizationId,
      fiscalYearId: fiscal.id,
      periodNumber: 1,
      name: "Historic July",
      startDate,
      endDate,
    },
  })
  await certifyAndCloseShipmentPeriod(f, period)
  return { id: period.id, postingDate: new Date(Date.UTC(year, 6, 14, 12)) }
}

export async function certifyAndCloseShipmentPeriod(f: DeliveryFixture, period: { id: string }) {
  const now = new Date(),
    org = f.organizationId
  const digest = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex")
  await db.$transaction(async (tx) => {
    const sourceRevision = await lockCloseSourceRevisionInTx(tx, org)
    const run = await tx.closeRun.create({
      data: {
        organizationId: org,
        periodId: period.id,
        status: "CERTIFIED",
        runById: f.sales.actorId,
        createdAt: new Date(+now - 1000),
        completedAt: new Date(+now - 500),
        metadata: { sourceRevision },
      },
    })
    const exportId = randomUUID(),
      watermarkId = randomUUID(),
      correlationId = randomUUID()
    const input = {
      kind: "AQSTOQFLOW_CLOSE_ASSURANCE_PACK",
      version: 1,
      organization: { id: org },
      period: { id: period.id },
      closeRun: { id: run.id },
      summaries: { rowCount: 1 },
    }
    const contentHash = digest(JSON.stringify(input)),
      canonicalContent = JSON.stringify({
        ...input,
        export: {
          exportId,
          mode: "CERTIFIED",
          watermarkId,
          contentHash,
          correlationId,
          generatedAt: now.toISOString(),
          generatedById: f.denied.actorId,
          redaction: "Synthetic fixture",
          certificationLimitations: ["Synthetic close input"],
        },
      })
    const pack = await tx.closePackExport.create({
      data: {
        id: exportId,
        organizationId: org,
        periodId: period.id,
        closeRunId: run.id,
        watermarkId,
        correlationId,
        contentHash,
        canonicalContent,
        canonicalContentSha256: digest(canonicalContent),
        exportRequestHash: digest(
          JSON.stringify({ closeRunId: run.id, mode: "CERTIFIED", organizationId: org, version: 1 }),
        ),
        rowCount: 1,
        isCertified: true,
        exportedById: f.denied.actorId,
        exportedAt: now,
      },
    })
    await tx.closeRun.update({
      where: { id: run.id },
      data: {
        metadata: {
          sourceRevision,
          certifiedExportId: pack.id,
          certifiedContentHash: contentHash,
          certifiedById: f.denied.actorId,
        },
      },
    })
  })
  await closeAccountingPeriod(org, period.id, f.billing.actorId, {
    expectedVersion: 0,
    actorPermissions: ["accounting.period.close"],
    lastAuthAt: now,
  })
}
