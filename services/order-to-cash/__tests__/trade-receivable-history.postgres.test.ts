// The service receives the fixture actor's stored assurance. Only the HTTP
// auth bootstrap that exports the native password threshold is substituted.
jest.mock("@/lib/security/auth-session", () => ({
  SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 },
}))
import { createHash, randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { collectCustomerSettlementWithControls } from "@/services/accounting/customer-settlement.service"
import { reverseCustomerSettlementWithControls } from "@/services/accounting/customer-settlement-reversal.service"
import { getCustomerSettlementWorkbench } from "@/services/accounting/customer-settlement-workbench.service"
import { confirmDeliveryOrder, postDeliveryGoodsIssue, createDeliveryBillingOutcome } from "../delivery-order.service"
import { deliveryCreditFixture, deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"

const suite = process.env.RUN_M10A_DOCUMENT_HISTORY_POSTGRES === "1" ? describe : describe.skip
const hash = () => createHash("sha256").update(randomUUID()).digest("hex")

suite("Trade receivable settlement history in PostgreSQL", () => {
  jest.setTimeout(180000)
  let f: DeliveryFixture
  let salesOrderId: string
  let documentId: string
  const command = (actor: DeliveryFixture["sales"], order: { id: string; version: number }) => ({
    ...actor,
    salesOrderId: order.id,
    expectedVersion: order.version,
    commandId: randomUUID(),
  })

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect(process.env.NODE_ENV).toBe("test")
    expect(process.env.RUN_DELIVERY_CREDIT_POSTGRES).toBe("1")
    expect([url.hostname, url.port, url.pathname]).toEqual([
      "127.0.0.1",
      "62386",
      "/stoquify_delivery_test_m08a_c780f563",
    ])
    const [actual] = await db.$queryRaw<
      { name: string; port: number; schema: string }[]
    >`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`
    expect(actual).toEqual({
      name: url.pathname.slice(1),
      port: Number(url.port),
      schema: "public",
    })
    f = await deliveryCreditFixture()
    const confirmed = (await confirmDeliveryOrder(command(f.sales, await deliveryDraft(f)))).order
    const issued = (await postDeliveryGoodsIssue(command(f.warehouse, confirmed))).order
    const billed = (await createDeliveryBillingOutcome(command(f.billing, issued))).order
    expect(billed.status).toBe("COMPLETED")
    salesOrderId = billed.id
    expect(billed.deliveryBillingOutcomes).toHaveLength(1)
    const doc = await db.customerReceivableDocument.findFirstOrThrow({
      where: { id: billed.deliveryBillingOutcomes[0].customerReceivableDocumentId!, organizationId: f.organizationId, sourceSalesOrderId: salesOrderId, version: 1 },
    })
    expect(doc.totalAmount.toFixed(2)).toBe("72.00")
    documentId = doc.id
  })
  afterAll(async () => db.$disconnect())

  it("collects against the selected trade invoice and restores its open balance once on independent reversal", async () => {
    const { organizationId, customerId } = f
    await db.chartOfAccount.create({
      data: {
        organizationId,
        code: "HISTORY_BANK",
        nameEn: "Collection bank",
        type: "ASSET",
        normalBalance: "DEBIT",
        mappingKey: "BANK",
        currency: "XAF",
      },
    })
    await db.journal.create({
      data: {
        organizationId,
        code: "HISTORY_BANK",
        nameEn: "Collection bank",
        type: "BANK",
        isDefault: true,
      },
    })
    await db.postingRule.create({
      data: {
        organizationId,
        code: "HISTORY_RECEIPT",
        nameEn: "Bank collection",
        sourceType: "CUSTOMER_SETTLEMENT",
        postingPurpose: "CUSTOMER_SETTLEMENT",
        lines: {
          create: [
            {
              organizationId,
              mappingKey: "BANK",
              lineNumber: 1,
              side: "DEBIT",
              amountSource: "SOURCE_AMOUNT",
            },
            {
              organizationId,
              mappingKey: "ACCOUNTS_RECEIVABLE",
              lineNumber: 2,
              side: "CREDIT",
              amountSource: "SOURCE_AMOUNT",
            },
          ],
        },
      },
    })
    const collector = await db.role.update({
      where: { id: f.sales.roleId },
      data: { permissions: { push: "finance.receivables.collect" } },
    })
    const checker = await db.role.update({
      where: { id: f.billing.roleId },
      data: { permissions: { push: "finance.receivables.reverse" } },
    })
    const workbench = () =>
      getCustomerSettlementWorkbench(
        { referenceId: documentId, customerId },
        {
          organizationId,
          actorUserId: f.billing.actorId,
          permissions: checker.permissions,
        },
      )
    const auth = await db.session.findUniqueOrThrow({
      where: { id: f.sales.sessionId },
    })
    const collect = {
      customerId,
      method: "BANK_TRANSFER" as const,
      amount: "24.00",
      settlementDate: new Date(),
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
      externalReference: randomUUID(),
      documentHash: hash(),
      evidenceHash: hash(),
      allocations: [{ customerReceivableDocumentId: documentId, amount: "24.00" }],
    }
    const controls = {
      organizationId,
      actorId: f.sales.actorId,
      actorPermissions: collector.permissions,
      lastAuthAt: auth.assuranceVerifiedAt!,
    }
    expect(await workbench()).toMatchObject({
      document: { openAmount: "72.00" },
      settlements: [],
    })
    const receipt = await collectCustomerSettlementWithControls(collect, controls)
    expect(receipt.settlement.allocations).toEqual([
      expect.objectContaining({
        customerReceivableDocumentId: documentId,
        salesOrderId: null,
      }),
    ])
    expect(
      await db.customerSettlementAllocation.findUniqueOrThrow({
        where: { id: receipt.settlement.allocations[0].id },
        select: {
          customerReceivableDocument: {
            select: { sourceSalesOrder: { select: { id: true, status: true, customerId: true } } },
          },
        },
      }),
    ).toEqual({
      customerReceivableDocument: { sourceSalesOrder: { id: salesOrderId, status: "COMPLETED", customerId } },
    })
    expect(
      await db.businessEvent.findFirstOrThrow({
        where: { organizationId, sourceId: receipt.settlementId, eventType: "customer.settlement.posted" },
      }),
    ).toMatchObject({
      payload: { salesOrderIds: [salesOrderId], customerReceivableDocumentIds: [documentId], amount: "24.00" },
    })
    expect(await collectCustomerSettlementWithControls(collect, controls)).toMatchObject({
      settlementId: receipt.settlementId,
      replayed: true,
    })
    expect(await workbench()).toMatchObject({
      document: { status: "PARTIALLY_PAID", openAmount: "48.00" },
      settlements: [
        {
          id: receipt.settlementId,
          allocatedAmount: "24.00",
          status: "POSTED",
          canReverse: true,
        },
      ],
    })
    const session = await db.session.findUniqueOrThrow({
      where: { id: f.billing.sessionId },
    })
    const lastAuthAt = session.assuranceVerifiedAt!
    const reverseControls = {
      organizationId,
      actorId: session.userId,
      actorPermissions: checker.permissions,
      freshAuth: {
        lastAuthAt,
        claims: {
          userId: session.userId,
          tenantId: organizationId,
          assuranceOrganizationId: session.assuranceOrganizationId!,
          assuranceLevel: session.assuranceLevel,
          lastAuthAt: lastAuthAt.getTime(),
        },
      },
    }
    const reverse = {
      customerSettlementId: receipt.settlementId,
      reversalDate: new Date(),
      reason: "Fixture bank receipt was returned",
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
      documentHash: hash(),
      evidenceHash: hash(),
    }
    const originalJournal = await db.journalEntry.findUniqueOrThrow({
      where: { id: receipt.journalEntryId },
    })
    expect(originalJournal.status).toBe("POSTED")
    const reversed = await reverseCustomerSettlementWithControls(reverse, reverseControls)
    expect(await reverseCustomerSettlementWithControls(reverse, reverseControls)).toMatchObject({
      reversalJournalEntryId: reversed.reversalJournalEntryId,
      replayed: true,
    })
    expect(
      await db.journalEntry.findUniqueOrThrow({
        where: { id: reversed.reversalJournalEntryId },
      }),
    ).toMatchObject({
      reversalOfEntryId: originalJournal.id,
      postedById: f.billing.actorId,
    })
    expect(await workbench()).toMatchObject({
      document: { openAmount: "72.00" },
      settlements: [
        {
          id: receipt.settlementId,
          allocatedAmount: "24.00",
          status: "REVERSED",
          canReverse: false,
        },
      ],
    })
  })

  it("attributes an order-only legacy receipt to version one and an explicit sibling receipt only to its own revision", async () => {
    const { organizationId, customerId } = f
    const original = await db.customerReceivableDocument.findUniqueOrThrow({
      where: { id: documentId },
    })
    const document = {
      ...original,
      organizationSnapshot: original.organizationSnapshot as Prisma.InputJsonObject,
      customerSnapshot: original.customerSnapshot as Prisma.InputJsonObject,
      sourceSnapshot: original.sourceSnapshot as Prisma.InputJsonObject,
      metadata: original.metadata == null ? Prisma.DbNull : (original.metadata as Prisma.InputJsonValue),
    }
    await expect(
      db.customerReceivableDocument.create({
        data: { ...document, id: randomUUID(), documentNumber: randomUUID() },
      }),
    ).rejects.toThrow(/Receivable does not match its specific billing outcome/)
    await expect(db.customerReceivableDocument.create({
      data: { ...document, id: randomUUID() },
    })).rejects.toMatchObject({ code: "P2002" })
    const rollback = new Error("Roll back synthetic historical reader fixtures")
    const siblingId = randomUUID()
    await expect(
      db.$transaction(
        async (tx) => {
          await tx.customerReceivableDocument.create({
            data: {
              ...document,
              id: siblingId,
              version: 2,
              documentHash: hash(),
              supersedesDocumentId: documentId,
              correctionReason: "Synthetic historical revision for reader verification",
            },
          })
          await tx.customerReceivableDocumentState.create({
            data: {
              organizationId,
              documentId: siblingId,
              version: 1,
              status: "ISSUED",
              paidAmount: 0,
              unpaidAmount: original.totalAmount,
              effectiveAt: new Date(),
              actorId: f.billing.actorId,
              sourceType: "HISTORICAL_FIXTURE",
              sourceId: siblingId,
              stateHash: hash(),
              evidenceHash: hash(),
            },
          })
          async function historicalReceipt(targetDocumentId: string | null) {
            const settlement = await tx.customerSettlement.create({
              data: {
                organizationId,
                customerId,
                amount: 7,
                currency: "XAF",
                method: "BANK_TRANSFER",
                settlementDate: new Date(),
                settlementNumber: randomUUID(),
                receivedById: f.sales.actorId,
                correlationId: randomUUID(),
                idempotencyKey: randomUUID(),
                idempotencyPayloadHash: hash(),
                documentHash: hash(),
                evidenceHash: hash(),
              },
            })
            const ledger = await tx.customerLedgerEntry.create({
              data: {
                organizationId,
                customerId,
                type: "PAYMENT",
                credit: 7,
                balanceAfter: 65,
                description: "Rollback-only reader fixture",
                referenceType: "CUSTOMER_SETTLEMENT",
                referenceId: settlement.id,
              },
            })
            await tx.customerSettlementAllocation.create({
              data: {
                organizationId,
                customerSettlementId: settlement.id,
                customerLedgerEntryId: ledger.id,
                salesOrderId,
                customerReceivableDocumentId: targetDocumentId,
                amount: 7,
              },
            })
            return settlement.id
          }
          const legacy = await historicalReceipt(null)
          const sibling = await historicalReceipt(siblingId)
          const read = (referenceId: string) =>
            getCustomerSettlementWorkbench(
              { customerId, referenceId },
              {
                organizationId,
                actorUserId: f.billing.actorId,
                permissions: [],
              },
              tx as typeof db,
            )
          const originalReceipts = (await read(documentId)).settlements.map((row) => row.id)
          expect(originalReceipts).toContain(legacy)
          expect(originalReceipts).not.toContain(sibling)
          expect((await read(siblingId)).settlements.map((row) => row.id)).toEqual([sibling])
          throw rollback
        },
        { timeout: 30000 },
      ),
    ).rejects.toBe(rollback)
    expect(
      await db.customerReceivableDocument.findUnique({
        where: { id: siblingId },
      }),
    ).toBeNull()
  })
})
