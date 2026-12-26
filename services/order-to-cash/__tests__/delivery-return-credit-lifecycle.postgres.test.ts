// The cash service uses the actor's persisted session assurance. The HTTP auth bootstrap only exports the threshold here.
jest.mock("@/lib/security/auth-session", () => ({ SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 } }))
import { createHash, randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { collectCustomerSettlementWithControls } from "@/services/accounting/customer-settlement.service"
import { reverseCustomerSettlementWithControls } from "@/services/accounting/customer-settlement-reversal.service"
import { receivableCreditedAmount } from "@/services/accounting/customer-receivable-credit-balance"
import { recordDeliveryCreditAppliedToReceivableInTx } from "@/services/accounting/customer-receivable-delivery-credit.service"
import type { DeliveryFixture } from "./delivery-credit.fixture"
import { assertCustomerReturnFixture, customerReturnFixture } from "./delivery-customer-return.fixture"
import {
  approveBilledDeliveryReturnCredit,
  receiveBilledDeliveryReturn,
} from "../delivery-customer-return.service"

const digest = () => createHash("sha256").update(randomUUID()).digest("hex")
const suite = process.env.RUN_DELIVERY_RETURN_CASH_POSTGRES === "1" ? describe : describe.skip

async function bankCollectionFixture(f: DeliveryFixture) {
  const { organizationId } = f
  await db.chartOfAccount.create({
    data: {
      organizationId,
      code: "CREDIT_CASH_BANK",
      nameEn: "Bank collections",
      type: "ASSET",
      normalBalance: "DEBIT",
      mappingKey: "BANK",
      currency: "XAF",
    },
  })
  await db.journal.create({
    data: {
      organizationId,
      code: "CREDIT_CASH_BANK",
      nameEn: "Bank collections",
      type: "BANK",
      isDefault: true,
    },
  })
  await db.postingRule.create({
    data: {
      organizationId,
      code: "CREDIT_CASH",
      nameEn: "Bank collection",
      sourceType: "CUSTOMER_SETTLEMENT",
      postingPurpose: "CUSTOMER_SETTLEMENT",
      lines: {
        create: [
          { organizationId, mappingKey: "BANK", lineNumber: 1, side: "DEBIT", amountSource: "SOURCE_AMOUNT" },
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
  const sales = await db.session.findUniqueOrThrow({ where: { id: f.sales.sessionId } })
  const finance = await db.session.findUniqueOrThrow({ where: { id: f.billing.sessionId } })
  return {
    collect: {
      organizationId,
      actorId: sales.userId,
      actorPermissions: collector.permissions,
      lastAuthAt: sales.assuranceVerifiedAt!,
    },
    reverse: {
      organizationId,
      actorId: finance.userId,
      actorPermissions: checker.permissions,
      freshAuth: {
        lastAuthAt: finance.assuranceVerifiedAt!,
        claims: {
          userId: finance.userId,
          tenantId: organizationId,
          assuranceOrganizationId: finance.assuranceOrganizationId!,
          assuranceLevel: finance.assuranceLevel,
          lastAuthAt: finance.assuranceVerifiedAt!.getTime(),
        },
      },
    },
  }
}

const cashCommand = (customerId: string, documentId: string, amount: string) => ({
  customerId,
  method: "BANK_TRANSFER" as const,
  amount,
  settlementDate: new Date(),
  idempotencyKey: randomUUID(),
  correlationId: randomUUID(),
  externalReference: randomUUID(),
  documentHash: digest(),
  evidenceHash: digest(),
  allocations: [{ customerReceivableDocumentId: documentId, amount }],
})

async function inspectReturn(x: Awaited<ReturnType<typeof customerReturnFixture>>) {
  const f = x.f
  const returned = await receiveBilledDeliveryReturn(f.warehouse, {
    salesOrderId: x.salesOrderId,
    locationId: f.locationId,
    commandId: randomUUID(),
    proofId: x.proofId,
    shipmentLineId: x.shipmentLineId,
    billingOutcomeId: x.billingOutcomeId,
    quantity: "1",
    inspectionReference: "Serial checked " + x.serialNumber,
    disposition: "RESTOCK",
  })
  return {
    salesOrderId: x.salesOrderId,
    locationId: f.locationId,
    commandId: randomUUID(),
    returnId: returned.returnId,
    postingDate: x.postingDate,
    reason: "Credit merchandise and its original tax after physical inspection",
  }
}

async function verifyCashRecovery(f: DeliveryFixture, documentId: string, creditId: string) {
  const { organizationId, customerId } = f
  const document = await db.customerReceivableDocument.findFirstOrThrow({
    where: { organizationId, customerId, id: documentId },
  })
  const findLatest = () =>
    db.customerReceivableDocumentState.findFirstOrThrow({
      where: { organizationId, documentId },
      orderBy: { version: "desc" },
    })
  const [proof] = await db.$queryRaw<
    {
      amount: Prisma.Decimal
      actorId: string
      effectiveAt: Date
      businessEventId: string
      evidenceHash: string
    }[]
  >`
    SELECT amount,"approvedById" AS "actorId","effectiveAt","businessEventId","evidenceHash"
    FROM delivery_receivable_credit_evidence_v1 WHERE id=${creditId} AND "organizationId"=${organizationId} AND "receivableDocumentId"=${documentId}`
  expect(proof).toBeDefined()
  const credit = proof.amount
  const open = document.totalAmount.minus(credit)
  expect([document.totalAmount, credit, open].map((n) => n.toFixed(2))).toEqual(["83.47", "79.49", "3.98"])
  const balance = async (cash: Prisma.Decimal.Value, unpaid: Prisma.Decimal.Value, status: string) => {
    const state = await findLatest()
    expect([
      state.status,
      state.paidAmount.toFixed(2),
      receivableCreditedAmount(state.metadata).toFixed(2),
      state.unpaidAmount.toFixed(2),
    ]).toEqual([
      status,
      new Prisma.Decimal(cash).toFixed(2),
      credit.toFixed(2),
      new Prisma.Decimal(unpaid).toFixed(2),
    ])
    expect(
      state.paidAmount
        .plus(receivableCreditedAmount(state.metadata))
        .plus(state.unpaidAmount)
        .equals(document.totalAmount),
    ).toBe(true)
    return state
  }
  const creditedState = await balance(0, open, "ISSUED")
  // A pre-upgrade cash writer attempts to replace the new noncash balance with cash-only arithmetic.
  await expect(
    db.customerReceivableDocumentState.create({
      data: {
        organizationId,
        documentId,
        actorId: f.sales.actorId,
        status: "PARTIALLY_PAID",
        version: creditedState.version + 1,
        paidAmount: 1,
        unpaidAmount: document.totalAmount.minus(1),
        effectiveAt: new Date(),
        sourceType: "CUSTOMER_SETTLEMENT_ALLOCATION",
        sourceId: randomUUID(),
        stateHash: digest(),
        previousStateHash: creditedState.stateHash,
        evidenceHash: digest(),
      },
    }),
  ).rejects.toThrow(/preserve cumulative|conserve the original invoice/i)
  const controls = await bankCollectionFixture(f)
  const collect = cashCommand(customerId, documentId, open.toFixed(2))
  const paid = await collectCustomerSettlementWithControls(collect, controls.collect)
  expect(paid.settlement.allocations).toEqual([
    expect.objectContaining({ customerReceivableDocumentId: documentId, salesOrderId: null }),
  ])
  await balance(open, 0, "PAID")
  expect(await collectCustomerSettlementWithControls(collect, controls.collect)).toMatchObject({
    settlementId: paid.settlementId,
    replayed: true,
  })
  const replay = () =>
    db.$transaction((tx) =>
      recordDeliveryCreditAppliedToReceivableInTx(tx, { ...proof, organizationId, documentId, creditId }),
    )
  expect(await replay()).toMatchObject({ state: { id: creditedState.id }, replayed: true })
  const reverse = {
    customerSettlementId: paid.settlementId,
    reversalDate: new Date(),
    reason: "Fixture bank returned payment",
    idempotencyKey: randomUUID(),
    correlationId: randomUUID(),
    documentHash: digest(),
    evidenceHash: digest(),
  }
  const restored = await reverseCustomerSettlementWithControls(reverse, controls.reverse)
  expect(await reverseCustomerSettlementWithControls(reverse, controls.reverse)).toMatchObject({
    reversalJournalEntryId: restored.reversalJournalEntryId,
    replayed: true,
  })
  await balance(0, open, "ISSUED")
  expect(await replay()).toMatchObject({ state: { id: creditedState.id }, replayed: true })
  expect(
    await db.customerReceivableDocumentState.count({
      where: {
        organizationId,
        documentId,
        sourceType: "DELIVERY_CUSTOMER_RETURN_CREDIT",
        sourceId: creditId,
      },
    }),
  ).toBe(1)
  const originalJournal = await db.journalEntry.findUniqueOrThrow({ where: { id: paid.journalEntryId } })
  const reversal = await db.journalEntry.findUniqueOrThrow({ where: { id: restored.reversalJournalEntryId } })
  expect([originalJournal.status, reversal.status, reversal.reversalOfEntryId, reversal.postedById]).toEqual([
    "REVERSED",
    "POSTED",
    originalJournal.id,
    f.billing.actorId,
  ])
}

suite("Posted customer return credit and native settlement recovery", () => {
  jest.setTimeout(240000)
  beforeAll(assertCustomerReturnFixture)
  afterAll(async () => {
    await db.$disconnect()
  })
  it("keeps the item-only credit through cash collection, exact retries and an independent reversal", async () => {
    const x = await customerReturnFixture()
    const command = await inspectReturn(x)
    const approved = await approveBilledDeliveryReturnCredit(x.f.billing, command)
    expect(await approveBilledDeliveryReturnCredit(x.f.billing, command)).toMatchObject({
      creditId: approved.creditId,
      replayed: true,
    })
    await verifyCashRecovery(x.f, x.receivableDocumentId, approved.creditId)
  })
  it("rolls back the entire credit posting on an already cash-settled invoice", async () => {
    // The customer still owes another invoice. The settled invoice must independently reject this credit.
    const x = await customerReturnFixture("INVOICE")
    const { organizationId, customerId } = x.f,
      documentId = x.receivableDocumentId
    const command = await inspectReturn(x)
    const controls = await bankCollectionFixture(x.f)
    await collectCustomerSettlementWithControls(
      cashCommand(customerId, documentId, "83.47"),
      controls.collect,
    )
    const customer = await db.customer.findUniqueOrThrow({ where: { id: customerId } })
    expect(customer.currentBalance.gt("79.49")).toBe(true)
    const financialEffects = () =>
      Promise.all([
        db.customer.findUniqueOrThrow({ where: { id: customerId }, select: { currentBalance: true } }),
        db.customerLedgerEntry.count({ where: { organizationId, customerId } }),
        db.journalEntry.count({ where: { organizationId } }),
        db.ledgerPostingBatch.count({ where: { organizationId } }),
        db.businessEvent.count({ where: { organizationId, eventType: "delivery.return.credit_posted" } }),
        db.customerReceivableDocumentState.count({ where: { organizationId, documentId } }),
      ])
    const settledEffects = await financialEffects()
    await expect(approveBilledDeliveryReturnCredit(x.f.billing, command)).rejects.toThrow(
      /exceeds the amount still open/i,
    )
    expect(await financialEffects()).toEqual(settledEffects)
    const latest = await db.customerReceivableDocumentState.findFirstOrThrow({
      where: { organizationId, documentId },
      orderBy: { version: "desc" },
    })
    expect([
      latest.status,
      latest.paidAmount.toFixed(2),
      receivableCreditedAmount(latest.metadata).toFixed(2),
      latest.unpaidAmount.toFixed(2),
    ]).toEqual(["PAID", "83.47", "0.00", "0.00"])
  })
})
