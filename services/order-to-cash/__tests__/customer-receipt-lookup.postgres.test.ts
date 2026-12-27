import { randomUUID } from "node:crypto"
jest.mock("@/lib/security/auth-session", () => ({ SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 } }))
import { createCustomerStatementSnapshot } from "@/services/accounting/customer-statement.service"
import { remittanceFinancialState } from "@/tests/e2e/customer-remittance-fixture"
import { db } from "@/prisma/db"
import { resolveCustomerSettlementPaymentAuthority } from "@/services/payments/customer-settlement-payment-authority.service"
import { getCustomerSettlementWorkbench } from "@/services/accounting/customer-settlement-workbench.service"
import { collectCustomerSettlementWithControls } from "@/services/accounting/customer-settlement.service"
import { reverseCustomerSettlementWithControls } from "@/services/accounting/customer-settlement-reversal.service"
import { confirmDeliveryOrder, postDeliveryGoodsIssue, createDeliveryBillingOutcome } from "../delivery-order.service"
import { customerReceiptFixtureRows, splitInvoiceReceiptFixture, foreignCurrencyReceipt, historicalEuroInvoiceFixture } from "./customer-receipt-lookup.fixture"
import { deliveryCreditFixture, deliveryDraft } from "./delivery-credit.fixture"

const suite = process.env.RUN_M12_RECEIPT_LOOKUP === "1" ? describe : describe.skip

async function currencyTestCashier(f: Awaited<ReturnType<typeof deliveryCreditFixture>>) {
  const { permissions } = await db.role.update({ where: { id: f.sales.roleId }, data: { permissions: { push: "finance.receivables.collect" } } })
  const session = await db.session.findUniqueOrThrow({ where: { id: f.sales.sessionId } })
  return { organizationId: f.organizationId, actorId: f.sales.actorId, actorPermissions: permissions, lastAuthAt: session.assuranceVerifiedAt! }
}

function exactReceiptCommand(customerId: string, receipt: { id: string; reference: string },
  allocations: Array<{ customerReceivableDocumentId: string; amount: string }>) {
  return {
    customerId, amount: "90.00", method: "BANK_TRANSFER" as const, paymentTransactionId: receipt.id,
    settlementDate: new Date(), externalReference: receipt.reference, idempotencyKey: randomUUID(), correlationId: randomUUID(),
    evidenceHash: "d".repeat(64), documentHash: "e".repeat(64), allocations,
  }
}

suite("Collection receipt search in the isolated trade database", () => {
  jest.setTimeout(240000)
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect([process.env.NODE_ENV, process.env.RUN_DELIVERY_CREDIT_POSTGRES, url.hostname, url.port, url.pathname])
      .toEqual(["test", "1", "127.0.0.1", "62386", "/stoquify_delivery_test_m08a_c780f563"])
    expect(await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`)
      .toEqual([{ name: url.pathname.slice(1), port: Number(url.port), schema: "public" }])
  })
  afterAll(async () => { await db.$disconnect() })

  it("finds the older signed-source receipt after two cashiers compete to collect a newer one", async () => {
    const f = await deliveryCreditFixture()
    const { organizationId, customerId } = f
    const command = (actor: typeof f.sales, order: { id: string; version: number }) => ({
      ...actor, commandId: randomUUID(), salesOrderId: order.id, expectedVersion: order.version,
    })
    const reserved = (await confirmDeliveryOrder(command(f.sales, await deliveryDraft(f)))).order
    const issued = (await postDeliveryGoodsIssue(command(f.warehouse, reserved))).order
    const billed = (await createDeliveryBillingOutcome(command(f.billing, issued))).order
    const referenceId = billed.deliveryBillingOutcomes[0].customerReceivableDocumentId!
    const rows = await customerReceiptFixtureRows(organizationId)
    const doc = { customerId, referenceId }
    const actor = { organizationId, actorUserId: f.sales.actorId, permissions: ["finance.receivables.collect"] }
    const first = await getCustomerSettlementWorkbench(doc, actor)
    expect(first.document.openAmount).toBe("72.00")
    expect(first.providerReceipts).toHaveLength(49)
    expect(first.nextReceiptPage?.id).toBe(rows[2].id)
    expect(first.providerReceipts.map(row => row.id)).not.toContain(rows[22].id)
    const cashiers = await Promise.all([f.sales, f.billing].map(async user => {
      const role = await db.role.update({ where: { id: user.roleId }, data: { permissions: { push: "finance.receivables.collect" } } })
      const session = await db.session.findUniqueOrThrow({ where: { id: user.sessionId } })
      return { organizationId, actorId: user.actorId, actorPermissions: role.permissions, lastAuthAt: session.assuranceVerifiedAt! }
    }))
    const attempts = await Promise.allSettled(cashiers.map(cashier => collectCustomerSettlementWithControls({
      customerId, paymentTransactionId: rows[51].id, amount: "12.00", method: "BANK_TRANSFER",
      settlementDate: new Date(), externalReference: rows[51].reference, idempotencyKey: randomUUID(), correlationId: randomUUID(),
      evidenceHash: "b".repeat(64), documentHash: "c".repeat(64), allocations: [{ customerReceivableDocumentId: referenceId, amount: "12.00" }],
    }, cashier)))
    if (attempts.every(attempt => attempt.status === "rejected")) throw attempts[0].reason
    expect(attempts.filter(attempt => attempt.status === "fulfilled")).toHaveLength(1)
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: rows[51].id } })).toMatchObject({
      sourceType: "CUSTOMER_SETTLEMENT", ledgerPostingBatchId: expect.any(String),
    })
    const next = await getCustomerSettlementWorkbench({ ...doc, receiptLookup: { after: first.nextReceiptPage } }, actor)
    expect(next.providerReceipts.map(row => row.id)).toEqual([rows[1].id, rows[0].id])
    expect(next.nextReceiptPage).toBeUndefined()
    const found = await getCustomerSettlementWorkbench({ ...doc, receiptLookup: { search: "old-remittance" } }, actor)
    expect(found.providerReceipts).toEqual([expect.objectContaining({ id: rows[0].id, providerReference: "OLD-REMITTANCE-51", amount: "12.00" })])
    expect(found.document).toMatchObject({ referenceId, openAmount: "60.00", status: "PARTIALLY_PAID" })
    expect(found.settlements).toHaveLength(1)
    const reader = await getCustomerSettlementWorkbench(doc, { ...actor, permissions: ["finance.receivables.read"] })
    expect(reader.providerReceipts).toEqual([])
    expect(reader.nextReceiptPage).toBeUndefined()
    await expect(getCustomerSettlementWorkbench(doc, { ...actor, organizationId: randomUUID() })).rejects.toThrow(/not found/i)
    expect(await db.customerSettlement.count({ where: { organizationId } })).toBe(1)
  })

  it("declines a confirmed EUR 90 receipt against XAF 60 and XAF 30 originals before a separate XAF 90 posts once", async () => {
    const { f, first, second, receipt } = await splitInvoiceReceiptFixture()
    const euro = await foreignCurrencyReceipt(f.organizationId)
    const cashier = await currencyTestCashier(f)
    const documents = [first.ar, second.ar]
    expect(documents.map(d => [d.currency, d.totalAmount.toFixed(2)])).toEqual([["XAF", "60.00"], ["XAF", "30.00"]])
    const allocations = documents.map(d => ({ customerReceivableDocumentId: d.id, amount: d.totalAmount.toFixed(2) }))
    const scope = { organizationId: f.organizationId, customerId: f.customerId, receiptId: euro.id, invoiceIds: documents.map(d => d.id) }
    const before = await remittanceFinancialState(db, scope)
    expect(before.payment).toMatchObject({ state: "CONFIRMED", currencyCode: "EUR", sourceType: null, sourceId: null, ledgerPostingBatchId: null, legacyPaymentId: null })
    expect(before.payment.amount.toFixed(2)).toBe("90.00")
    expect(before.customer.currentBalance.toFixed(2)).toBe("90.00")
    const euroEvidence = await db.$transaction(tx => resolveCustomerSettlementPaymentAuthority(tx, {
      organizationId: f.organizationId, paymentTransactionId: euro.id, paymentMethod: "BANK_TRANSFER", amount: "90.00", currencyCode: "EUR",
    }))
    expect(euroEvidence).toMatchObject({ state: "CONFIRMED", currencyCode: "EUR", providerEventId: before.payment.providerAuthorityEventId, amount: "90.00" })
    const lookup = await getCustomerSettlementWorkbench({
      customerId: f.customerId, referenceId: first.ar.id, receiptLookup: { search: euro.reference, wholeReceipt: true },
    }, { organizationId: f.organizationId, actorUserId: cashier.actorId, permissions: cashier.actorPermissions })
    expect(lookup.providerReceipts).toEqual([])
    await expect(collectCustomerSettlementWithControls(exactReceiptCommand(f.customerId, euro, allocations), cashier))
      .rejects.toThrow(/electronic tender amount or currency does not match/i)
    expect(await remittanceFinancialState(db, scope)).toEqual(before)

    const command = exactReceiptCommand(f.customerId, receipt, allocations)
    const posted = await collectCustomerSettlementWithControls(command, cashier)
    expect(await collectCustomerSettlementWithControls(command, cashier)).toMatchObject({ settlementId: posted.settlementId, replayed: true })
    const after = await remittanceFinancialState(db, scope)
    expect(after.payment).toEqual(before.payment)
    expect(after.customer.currentBalance.toFixed(2)).toBe("0.00")
    expect(after.settlements).toBe(before.settlements + 1)
    expect(after.allocations).toBe(before.allocations + 2)
    const journal = await db.journalEntry.findUniqueOrThrow({ where: { id: posted.journalEntryId }, include: { lines: { include: { account: true } } } })
    expect(journal.currency).toBe("XAF")
    expect(journal.lines.map(line => [line.account.mappingKey, line.currency, line.debit.toFixed(2), line.credit.toFixed(2)]).sort()).toEqual([
      ["ACCOUNTS_RECEIVABLE", "XAF", "0.00", "90.00"], ["BANK", "XAF", "90.00", "0.00"],
    ])
    expect(after.invoiceStates.filter(state => state.status === "PAID").map(state => state.paidAmount.toFixed(2)).sort()).toEqual(["30.00", "60.00"])
  })

  it("declines a confirmed XAF 90 receipt for a retained EUR 90 trade invoice without touching either currency", async () => {
    const { f, document, journal, receipt } = await historicalEuroInvoiceFixture()
    const cashier = await currencyTestCashier(f)
    const scope = { organizationId: f.organizationId, customerId: f.customerId, receiptId: receipt.id, invoiceIds: [document.id] }
    const before = await remittanceFinancialState(db, scope)
    expect(before.payment).toMatchObject({ state: "CONFIRMED", currencyCode: "XAF", sourceType: null, sourceId: null, ledgerPostingBatchId: null, legacyPaymentId: null })
    expect(before.payment.amount.toFixed(2)).toBe("90.00")
    const command = exactReceiptCommand(f.customerId, receipt, [{ customerReceivableDocumentId: document.id, amount: "90.00" }])
    await expect(collectCustomerSettlementWithControls(command, cashier)).rejects.toThrow(/invoice currency must match the settlement currency/i)
    expect(await remittanceFinancialState(db, scope)).toEqual(before)
    expect(await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: document.id } })).toEqual(document)
    expect(await db.journalEntry.findUniqueOrThrow({ where: { id: journal.id }, include: { lines: true } })).toEqual(journal)
  })

  it("keeps a XAF 100 receipt unclaimed without a remainder policy and posts, replays and reverses a separate exact XAF 90 receipt", async () => {
    const { f, order, first, second, receipt, remainderReceipt } = await splitInvoiceReceiptFixture(90, true)
    const { organizationId, customerId } = f
    const actor = async (user: typeof f.sales, permission: string) => {
      const role = await db.role.update({ where: { id: user.roleId }, data: { permissions: { push: permission } } })
      const session = await db.session.findUniqueOrThrow({ where: { id: user.sessionId } })
      const lastAuthAt = session.assuranceVerifiedAt!
      return { organizationId, actorId: user.actorId, actorPermissions: role.permissions, lastAuthAt,
        freshAuth: { lastAuthAt, claims: { userId: user.actorId, tenantId: organizationId, assuranceOrganizationId: organizationId,
          assuranceLevel: session.assuranceLevel, lastAuthAt: lastAuthAt.getTime() } } }
    }
    const cashier = await actor(f.sales, "finance.receivables.collect")
    const reviewer = await actor(f.billing, "finance.receivables.reverse")
    const view = (referenceId: string, wholeReceipt = false) => getCustomerSettlementWorkbench(
      { referenceId, customerId, receiptLookup: { search: receipt.reference, wholeReceipt } },
      { organizationId, actorUserId: cashier.actorId, permissions: cashier.actorPermissions },
    )
    expect([first.ar.sourceSalesOrderId, second.ar.sourceSalesOrderId]).toEqual([order.id, order.id])
    expect((await view(first.ar.id)).providerReceipts).toEqual([])
    expect((await view(first.ar.id, true)).providerReceipts).toEqual([
      expect.objectContaining({ id: receipt.id, providerReference: receipt.reference, amount: "90.00" }),
    ])
    const command = {
      customerId, amount: "90.00", method: "BANK_TRANSFER" as const, paymentTransactionId: receipt.id,
      settlementDate: new Date(), externalReference: receipt.reference, idempotencyKey: randomUUID(), correlationId: randomUUID(),
      evidenceHash: "d".repeat(64), documentHash: "e".repeat(64), allocations: [
        { customerReceivableDocumentId: first.ar.id, amount: "60.00" },
        { customerReceivableDocumentId: second.ar.id, amount: "30.00" },
      ],
    }
    const scope = {
      organizationId,
      customerId,
      invoiceIds: [first.ar.id, second.ar.id],
      receiptId: remainderReceipt.id,
    }
    const before = await remittanceFinancialState(db, scope)
    expect(before.payment).toMatchObject({
      state: "CONFIRMED",
      sourceType: null,
      sourceId: null,
      ledgerPostingBatchId: null,
      legacyPaymentId: null,
    })
    expect(before.payment.amount.toFixed(2)).toBe("100.00")
    expect(before.customer.currentBalance.toFixed(2)).toBe("90.00")
    const end = new Date(),
      start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1))
    const statement = async () => {
      const current = await createCustomerStatementSnapshot({
        organizationId,
        customerId,
        periodStart: start,
        periodEnd: new Date(),
        currency: "XAF",
        generatedById: f.billing.actorId,
        idempotencyKey: randomUUID(),
        correlationId: randomUUID(),
      })
      return {
        opening: current.openingBalance,
        debits: current.periodDebits,
        credits: current.periodCredits,
        closing: current.closingBalance,
        items: current.itemCount,
        movements: current.movementCount,
      }
    }
    const originalStatement = await statement()
    expect(originalStatement).toMatchObject({ debits: "90.00", credits: "0.00", closing: "90.00", items: 2 })
    const search = {
      customerId,
      referenceId: first.ar.id,
      receiptLookup: { search: remainderReceipt.reference, wholeReceipt: true },
    }
    const searchActor = {
      organizationId,
      actorUserId: cashier.actorId,
      permissions: cashier.actorPermissions,
    }
    expect((await getCustomerSettlementWorkbench(search, searchActor)).providerReceipts).toEqual([
      expect.objectContaining({
        id: remainderReceipt.id,
        amount: "100.00",
        providerReference: remainderReceipt.reference,
      }),
    ])
    const foreign = await deliveryCreditFixture()
    await expect(
      getCustomerSettlementWorkbench(search, {
        organizationId: foreign.organizationId,
        actorUserId: foreign.sales.actorId,
        permissions: ["finance.receivables.collect"],
      }),
    ).rejects.toThrow(/not found/i)
    const foreignReceipt = (await customerReceiptFixtureRows(foreign.organizationId, 90))[0]
    await expect(
      collectCustomerSettlementWithControls(
        {
          ...command,
          paymentTransactionId: foreignReceipt.id,
          externalReference: foreignReceipt.reference,
          idempotencyKey: randomUUID(),
          correlationId: randomUUID(),
        },
        cashier,
      ),
    ).rejects.toThrow()
    expect(await db.paymentTransaction.findUniqueOrThrow({ where: { id: foreignReceipt.id } })).toMatchObject(
      {
        organizationId: foreign.organizationId,
        sourceType: null,
        sourceId: null,
        ledgerPostingBatchId: null,
      },
    )
    const incomplete = {
      ...command,
      paymentTransactionId: remainderReceipt.id,
      externalReference: remainderReceipt.reference,
      amount: "100.00",
      idempotencyKey: randomUUID(),
      correlationId: randomUUID(),
    }
    await expect(collectCustomerSettlementWithControls(incomplete, cashier)).rejects.toThrow(/exactly equal/i)
    // Changing the submitted receipt amount cannot turn a real 100 receipt into a 90 payment.
    await expect(
      collectCustomerSettlementWithControls(
        { ...incomplete, amount: "90.00", idempotencyKey: randomUUID(), correlationId: randomUUID() },
        cashier,
      ),
    ).rejects.toThrow()
    expect(await remittanceFinancialState(db, scope)).toEqual(before)
    expect(await statement()).toEqual(originalStatement)
    const posted = await collectCustomerSettlementWithControls(command, cashier)
    expect(await collectCustomerSettlementWithControls(command, cashier)).toMatchObject({ replayed: true, settlementId: posted.settlementId })
    const journal = await db.journalEntry.findUniqueOrThrow({ where: { id: posted.journalEntryId }, include: { lines: { include: { account: true } } } })
    expect(journal.lines.map(l => [l.account.mappingKey, l.debit.toFixed(2), l.credit.toFixed(2)]).sort()).toEqual([
      ["ACCOUNTS_RECEIVABLE", "0.00", "90.00"], ["BANK", "90.00", "0.00"],
    ])
    for (const [id, applied] of [[first.ar.id, "60.00"], [second.ar.id, "30.00"]]) {
      const collected = await view(id)
      expect(collected.document.openAmount).toBe("0.00")
      expect(collected.settlements).toEqual([expect.objectContaining({ id: posted.settlementId, allocatedAmount: applied })])
    }
    expect((await statement()).closing).toBe("0.00")
    expect((await remittanceFinancialState(db,scope)).payment).toEqual(before.payment)
    const reversal = { customerSettlementId: posted.settlementId, reversalDate: new Date(), reason: "Independent fixture return of the received amount",
      idempotencyKey: randomUUID(), correlationId: randomUUID(), evidenceHash: "1".repeat(64), documentHash: "2".repeat(64) }
    const reversed = await reverseCustomerSettlementWithControls(reversal, reviewer)
    expect(await reverseCustomerSettlementWithControls(reversal, reviewer)).toMatchObject({ replayed: true, reversalJournalEntryId: reversed.reversalJournalEntryId })
    expect((await view(first.ar.id)).document.openAmount).toBe("60.00")
    expect((await view(second.ar.id)).document.openAmount).toBe("30.00")
    expect((await statement()).closing).toBe("90.00")
    expect((await remittanceFinancialState(db,scope)).payment).toEqual(before.payment)
    expect(await db.customerSettlement.count({ where: { organizationId } })).toBe(1)
  })
})
