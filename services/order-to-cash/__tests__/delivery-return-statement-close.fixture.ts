import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import {
  createCustomerStatementSnapshot,
  createCustomerStatementSnapshotInTx,
} from "@/services/accounting/customer-statement.service"
import { recordBusinessEventInTx, markBusinessEventAppliedInTx } from "@/services/events/business-event.service"
import type { customerReturnFixture } from "./delivery-customer-return.fixture"

export async function verifyReturnStatementClose(
  x: Awaited<ReturnType<typeof customerReturnFixture>>, creditId: string, closeRunId: string, cutoff: Date,
) {
  const { f } = x
  const currentPeriod = await db.accountingPeriod.findUniqueOrThrow({ where: { id: x.openPeriodId } })
  const command = {
    organizationId: f.organizationId,
    customerId: f.customerId,
    currency: "XAF",
    generatedById: f.billing.actorId,
    periodStart: currentPeriod.startDate,
    periodEnd: new Date(),
    correlationId: randomUUID(),
    idempotencyKey: randomUUID(),
  }
  const revision = () => db.$queryRaw<Array<{ revision: bigint }>>`
    SELECT revision FROM close_source_revisions WHERE "organizationId"=${f.organizationId}`
  const before = await revision()
  const statement = await createCustomerStatementSnapshot(command)
  expect(statement.periodCredits).toBe("79.49")
  const stored = await db.customerStatementSnapshot.findUniqueOrThrow({ where: { id: statement.statementId } })
  const [credit] = await db.$queryRaw<Array<{ customerLedgerEntryId: string }>>`
    SELECT "customerLedgerEntryId" FROM delivery_customer_return_credits WHERE id=${creditId} AND "organizationId"=${f.organizationId}`
  expect(stored.sourceLedgerEntryIds).toContain(credit.customerLedgerEntryId)
  expect(stored.statementPayload).toMatchObject({
    lines: expect.arrayContaining([expect.objectContaining({
      customerReceivableDocumentId: x.receivableDocumentId, closingBalance: "3.98", periodCreditAmount: "79.49",
    })]),
  })
  const source = await db.businessEvent.findUniqueOrThrow({ where: { id: statement.businessEventId } })
  expect(source).toMatchObject({
    status: "APPLIED", organizationId: f.organizationId, sourceId: stored.statementNumber,
    actorId: stored.generatedById, documentHash: stored.contentHash,
  })
  expect((await createCustomerStatementSnapshot(command)).replayed).toBe(true)
  expect(await revision()).toEqual(before)
  expect((await db.closeRun.findUniqueOrThrow({ where: { id: closeRunId } })).status).toBe("CERTIFIED")

  // Force deferred publication inside each rollback so independent negative cases
  // exercise the actual invalidation, starting from the same signed cutoff.
  async function expectReview(change: (tx: Prisma.TransactionClient) => Promise<{ table: string; id: string }>) {
    const rollback = new Error("roll back verified historical close review")
    await expect(db.$transaction(async tx => {
      const sourceChanged = await change(tx)
      await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`
      const close = await tx.closeRun.findUniqueOrThrow({ where: { id: closeRunId } })
      expect(close.status).toBe("BLOCKED")
      expect(close.metadata).toMatchObject({
        staleState: { status: "EVIDENCE_STALE", sourceTable: sourceChanged.table, sourceId: sourceChanged.id },
      })
      throw rollback
    }, { timeout: 60000 })).rejects.toBe(rollback)
    expect(await revision()).toEqual(before)
  }

  // Both a genuine historical report and a genuine cross-period report require review.
  const priorDay = new Date(cutoff.getTime() - 86400000)
  for (const end of [cutoff, command.periodEnd]) {
    await expectReview(async tx => {
      const report = await createCustomerStatementSnapshotInTx(tx, {
        ...command, periodStart: priorDay, periodEnd: end, correlationId: randomUUID(), idempotencyKey: randomUUID(),
      })
      return { table: "business_events", id: report.businessEventId }
    })
  }

  // Copying the tenant's real current statement number, author, hash and payload
  // cannot qualify an unrelated event with no new immutable statement.
  await expectReview(async tx => {
    const forged = await recordBusinessEventInTx(tx, {
      organizationId: f.organizationId, eventType: "customer.statement.snapshot.created", eventSource: "INTERNAL",
      schemaVersion: 1, idempotencyKey: randomUUID(), payload: source.payload as Record<string, unknown>,
      occurredAt: stored.generatedAt, actorId: stored.generatedById, sourceType: "CUSTOMER_STATEMENT_SNAPSHOT",
      sourceId: stored.statementNumber, documentHash: stored.contentHash, outboxMessages: [],
    })
    await markBusinessEventAppliedInTx(tx, f.organizationId, forged.event.id)
    return { table: "business_events", id: forged.event.id }
  })

  // The posting boundary rejects even a draft for the historical close.
  const originalJournal = await db.journalEntry.findFirstOrThrow({
    where: { organizationId: f.organizationId, periodId: x.closedPeriodId, status: "POSTED" },
  })
  const entryNumber = "TEST-HISTORICAL-" + randomUUID()
  await expect(db.journalEntry.create({ data: {
    organizationId: f.organizationId, journalId: originalJournal.journalId, periodId: originalJournal.periodId,
    entryDate: originalJournal.entryDate, entryNumber, currency: originalJournal.currency,
    status: "DRAFT", createdById: f.billing.actorId,
  } })).rejects.toThrow(/journal period is not open/i)
  expect(await db.journalEntry.count({ where: { organizationId: f.organizationId, entryNumber } })).toBe(0)
  expect(await revision()).toEqual(before)
}
