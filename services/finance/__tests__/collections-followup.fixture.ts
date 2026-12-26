import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { createCustomerStatementSnapshot } from "@/services/accounting/customer-statement.service"
import { issueCustomerStatementAccessToken } from "@/services/accounting/customer-statement-access.service"
import { submitCustomerStatementRecipientAction } from "@/services/accounting/customer-statement-recipient-action.service"
import { collectCustomerSettlementWithControls } from "@/services/accounting/customer-settlement.service"
import { reverseCustomerSettlementWithControls } from "@/services/accounting/customer-settlement-reversal.service"
import { sourceInvoice } from "@/services/order-to-cash/__tests__/delivery-invoice-origin.fixture"
import {
  deliveryCreditFixture,
  deliveryDraft,
} from "@/services/order-to-cash/__tests__/delivery-credit.fixture"
import { customerReceiptFixtureRows } from "@/services/order-to-cash/__tests__/customer-receipt-lookup.fixture"
import type { CollectionsFollowupScope } from "../collections-followup.contract"

type User = CollectionsFollowupScope & { roleId: string }
export async function collectionsFollowupFixture() {
  const f = await deliveryCreditFixture(),
    org = f.organizationId
  for (const [user, grants] of [
    [f.sales, ["finance.receivables.read", "finance.receivables.collect"]],
    [f.warehouse, ["finance.receivables.read", "finance.receivables.collect"]],
    [f.billing, ["finance.receivables.read", "finance.receivables.update", "finance.receivables.reverse"]],
  ] as const) {
    await db.role.update({ where: { id: user.roleId }, data: { permissions: { push: [...grants] } } })
  }
  const order = await deliveryDraft(f)
  const first = await sourceInvoice(f, order.id, 83.33),
    sibling = await sourceInvoice(f, order.id, 25)
  const customer2 = await db.customer.create({
    data: { organizationId: org, name: "Second collections customer", creditLimit: 200 },
  })
  const f2 = { ...f, customerId: customer2.id },
    order2 = await deliveryDraft(f2)
  const second = await sourceInvoice(f2, order2.id, 83.33)
  const receiptRows = await customerReceiptFixtureRows(org, 100)
  const bank = await db.paymentTransaction.findUniqueOrThrow({
    where: { id: receiptRows[0].id },
    select: { providerAccountId: true },
  })
  if (!bank.providerAccountId) throw new Error("The fixture receipt requires a bank provider account.")
  const deadline = new Date(Date.now() + 10 * 60 * 1000)
  const statement = async (customerId: string) => {
    const today = new Date()
    const snapshot = await createCustomerStatementSnapshot({
      organizationId: org,
      customerId,
      generatedById: f.billing.actorId,
      currency: "XAF",
      periodStart: new Date(today.getTime() - 86400000),
      periodEnd: today,
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
    })
    const link = await issueCustomerStatementAccessToken({
      organizationId: org,
      statementSnapshotId: snapshot.statementId,
      issuedById: f.billing.actorId,
      allowDispute: true,
      allowPromiseToPay: true,
    })
    return { statementSnapshotId: snapshot.statementId, token: link.token }
  }
  const link1 = await statement(f.customerId),
    link2 = await statement(customer2.id)
  const submit = (link: typeof link1, documentId: string | null, amount: number) =>
    submitCustomerStatementRecipientAction({
      ...link,
      actionType: "PROMISE_TO_PAY",
      customerReceivableDocumentId: documentId,
      requestedAmount: amount,
      promisedFor: deadline,
      note: "Customer promises the stated amount.",
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
    })
  const promise1 = await submit(link1, first.ar.id, 100),
    promise2 = await submit(link2, second.ar.id, 100)
  const unbound = await submit(link1, null, 100),
    tooLarge = await submit(link1, sibling.ar.id, 100)
  const doc1 = { customerId: f.customerId, documentId: first.ar.id },
    doc2 = { customerId: customer2.id, documentId: second.ar.id }
  return {
    f,
    order,
    doc1,
    doc2,
    sibling: sibling.ar.id,
    promise1: promise1.actionId,
    promise2: promise2.actionId,
    unbound: unbound.actionId,
    tooLarge: tooLarge.actionId,
    manager: f.billing,
    collectorA: f.sales,
    collectorB: f.warehouse,
    other: f.denied,
    bankAccountId: bank.providerAccountId,
    deadline,
  }
}
type Fixture = Awaited<ReturnType<typeof collectionsFollowupFixture>>
async function settlementActor(user: User, date: Date) {
  const role = await db.role.findUniqueOrThrow({ where: { id: user.roleId } })
  return {
    organizationId: user.organizationId,
    actorId: user.actorId,
    actorPermissions: role.permissions,
    lastAuthAt: date,
    now: date,
    freshAuth: {
      lastAuthAt: date,
      claims: {
        userId: user.actorId,
        tenantId: user.organizationId,
        assuranceOrganizationId: user.organizationId,
        assuranceLevel: 1,
        lastAuthAt: date.getTime(),
      },
    },
  }
}
export async function collectionsPayment(f: Fixture, doc: Fixture["doc1"], amount: number, date: Date) {
  const event = randomUUID(),
    ref = "M13-" + randomUUID(),
    org = f.f.organizationId
  await db.providerEvent.create({
    data: {
      id: event,
      organizationId: org,
      providerAccountId: f.bankAccountId,
      providerEventId: event,
      providerTransactionId: ref,
      providerReference: ref,
      eventType: "PAYMENT_CONFIRMED",
      status: "PROCESSED",
      direction: "INBOUND",
      amount,
      currencyCode: "XAF",
      rawPayload: { fixture: true },
      rawPayloadHash: "a".repeat(64),
      signatureValid: true,
      occurredAt: date,
    },
  })
  const pay = await db.paymentTransaction.create({
    data: {
      organizationId: org,
      providerAccountId: f.bankAccountId,
      providerAuthorityEventId: event,
      providerTransactionId: ref,
      providerReference: ref,
      direction: "INBOUND",
      state: "CONFIRMED",
      currencyCode: "XAF",
      amount,
      occurredAt: date,
      confirmedAt: date,
    },
  })
  const command = {
    customerId: doc.customerId,
    amount: String(amount),
    method: "BANK_TRANSFER" as const,
    paymentTransactionId: pay.id,
    settlementDate: date,
    externalReference: ref,
    idempotencyKey: randomUUID(),
    correlationId: randomUUID(),
    documentHash: "a".repeat(64),
    evidenceHash: "b".repeat(64),
    allocations: [{ customerReceivableDocumentId: doc.documentId, amount: String(amount) }],
  }
  const scope = await settlementActor(f.collectorA, date),
    result = await collectCustomerSettlementWithControls(command, scope)
  return { result, replay: () => collectCustomerSettlementWithControls(command, scope) }
}
export async function reverseCollectionsPayment(f: Fixture, settlementId: string, date: Date) {
  const command = {
    customerSettlementId: settlementId,
    reversalDate: date,
    reason: "Independent bank receipt reversal",
    idempotencyKey: randomUUID(),
    correlationId: randomUUID(),
    documentHash: "c".repeat(64),
    evidenceHash: "d".repeat(64),
  }
  const scope = await settlementActor(f.manager, date)
  return reverseCustomerSettlementWithControls(command, scope)
}
