import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { db } from "@/prisma/db"
import { ensurePostedCustomerReceivableDocumentInTx } from "@/services/accounting/customer-receivable-document.service"
import { createFiscalDocumentFromPostedSource } from "@/services/compliance/fiscal-document.service"
import { markBusinessEventAppliedInTx } from "@/services/events/business-event.service"
import {
  createDeliveryBillingOutcome,
  confirmDeliveryOrder,
  postDeliveryGoodsIssue,
} from "../delivery-order.service"
import {
  inspectDeliveryInvoiceOriginsInTx,
  readDeliveryInvoiceFiscalIdsInTx,
  retainDeliveryInvoiceOriginInTx,
} from "../delivery-invoice-origin.service"
import { deliveryCreditFixture, deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"

import { billHeader, fiscalInvoiceInput, sourceInvoice, sourceInvoiceInTx } from "./delivery-invoice-origin.fixture"

const suite = process.env.RUN_DELIVERY_INVOICE_ORIGIN_POSTGRES === "1" ? describe : describe.skip
const command = (actor: DeliveryFixture["billing"], order: { id: string; version: number }) => ({
  ...actor,
  salesOrderId: order.id,
  expectedVersion: order.version,
  commandId: randomUUID(),
})

suite("M10a invoice financial origins on real PostgreSQL", () => {
  jest.setTimeout(300_000)
  beforeAll(async () => {
    const uri = new URL(process.env.DATABASE_URL!)
    expect([
      process.env.NODE_ENV,
      uri.hostname,
      uri.port,
      uri.pathname,
      uri.searchParams.get("schema") ?? "public",
    ]).toEqual(["test", "127.0.0.1", "62386", "/stoquify_delivery_test_m08a_c780f563", "public"])
    expect(
      await db.$queryRaw`SELECT current_database() AS db,inet_server_port() AS port,current_schema() AS schema`,
    ).toEqual([{ db: "stoquify_delivery_test_m08a_c780f563", port: 62386, schema: "public" }])
    for (const migration of [
      "20261120160000_transfer_damage_quarantine",
      "20261121090000_guard_transfer_quarantine_outflow",
      "20261121130000_delivery_invoice_origin",
      "20261121131000_delivery_invoice_source_uniqueness",
      "20261121131500_complete_trade_invoice_origins",
      "20261121132000_trade_invoice_fiscal_lineage",
    ]) {
      const checksum = createHash("sha256")
        .update(await readFile(path.join(process.cwd(), "prisma/migrations", migration, "migration.sql")))
        .digest("hex")
      expect(
        await db.$queryRaw`SELECT checksum FROM _prisma_migrations WHERE migration_name=${migration} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`,
      ).toEqual([{ checksum }])
    }
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(() => db.$disconnect())
  it("native whole-order billing and exact retry retain one original invoice, AR and journal; a later split is fenced", async () => {
    const f = await deliveryCreditFixture(),
      organizationId = f.organizationId
    const confirmed = (await confirmDeliveryOrder(command(f.sales, await deliveryDraft(f)))).order
    const issued = (await postDeliveryGoodsIssue(command(f.warehouse, confirmed))).order
    const cmd = command(f.billing, issued)
    await createDeliveryBillingOutcome(cmd)
    expect((await createDeliveryBillingOutcome(cmd)).replayed).toBe(true)
    const bill = await db.deliveryBillingOutcome.findFirstOrThrow({
      where: { organizationId, salesOrderId: issued.id },
    })
    const retained = await db.deliveryInvoiceOrigin.findUniqueOrThrow({
      where: { billingOutcomeId: bill.id },
    })
    expect(retained).toMatchObject({
      organizationId,
      salesOrderId: issued.id,
      receivableDocumentId: bill.customerReceivableDocumentId,
      journalEntryId: bill.journalEntryId,
      fiscalDocumentId: bill.fiscalDocumentId,
    })
    expect(
      await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: retained.receivableDocumentId } }),
    ).toMatchObject({ documentNumber: bill.invoiceNumber, deliveryBillingOutcomeId: bill.id })
    await expect(db.$transaction((tx) => billHeader(tx, f, issued.id, randomUUID(), 10))).rejects.toThrow(
      /cannot be combined/i,
    )
    const totals = await db.journalEntryLine.aggregate({
      where: { journalEntryId: retained.journalEntryId },
      _sum: { debit: true, credit: true },
    })
    expect([totals._sum.debit?.toString(), totals._sum.credit?.toString()]).toEqual(["72", "72"])
    await expect(
      db.$executeRaw`UPDATE delivery_invoice_origins SET "journalEntryId"=${randomUUID()} WHERE "billingOutcomeId"=${bill.id}`,
    ).rejects.toThrow(/immutable/i)
    await expect(
      db.deliveryBillingOutcome.update({
        where: { id: bill.id },
        data: { invoiceNumber: "CHANGED-" + randomUUID() },
      }),
    ).rejects.toThrow(/immutable/i)
  })
  it("two invoice sources sharing an order retain separate numbers, amounts, journal and optional fiscal evidence; ambiguous order-only commands fail", async () => {
    const f = await deliveryCreditFixture(),
      order = await deliveryDraft(f),
      organizationId = f.organizationId
    const a = await sourceInvoice(f, order.id, 40, { fiscal: true }),
      b = await sourceInvoice(f, order.id, 20)
    expect(a.proof).toMatchObject({
      receivableDocumentId: a.ar.id,
      journalEntryId: a.journal,
      fiscalDocumentId: a.fiscal!.id,
    })
    expect(b.proof).toMatchObject({
      receivableDocumentId: b.ar.id,
      journalEntryId: b.journal,
      fiscalDocumentId: null,
    })
    expect([a.ar.totalAmount.toString(), b.ar.totalAmount.toString()]).toEqual(["48", "24"])
    expect(a.ar.documentNumber).toBe(a.bill.invoiceNumber)
    expect(b.ar.documentNumber).toBe(b.bill.invoiceNumber)
    expect(a.journal).not.toBe(b.journal)
    expect(a.ar.id).not.toBe(b.ar.id)
    const originalBilling = await db.deliveryBillingOutcome.findUniqueOrThrow({ where: { id: b.bill.id } })
    const originalOrigin = await db.deliveryInvoiceOrigin.findUniqueOrThrow({
      where: { billingOutcomeId: b.bill.id },
    })
    const source = fiscalInvoiceInput(f, b.bill)
    await expect(createFiscalDocumentFromPostedSource({ ...source, totalAmount: "999" })).rejects.toThrow(
      /original posted journal/i,
    )
    const late = await createFiscalDocumentFromPostedSource(source)
    expect((await createFiscalDocumentFromPostedSource(source)).id).toBe(late.id)
    expect(late.journalEntryId).toBe(b.journal)
    const fiscals = await db.$transaction((tx) =>
      readDeliveryInvoiceFiscalIdsInTx(tx, organizationId, [a.bill.id, b.bill.id]),
    )
    expect(fiscals).toEqual(
      new Map([
        [a.bill.id, a.fiscal!.id],
        [b.bill.id, late.id],
      ]),
    )
    expect(
      await db.$transaction((tx) => readDeliveryInvoiceFiscalIdsInTx(tx, randomUUID(), [b.bill.id])),
    ).toEqual(new Map())
    expect(await db.deliveryBillingOutcome.findUniqueOrThrow({ where: { id: b.bill.id } })).toEqual(
      originalBilling,
    )
    expect(
      await db.deliveryInvoiceOrigin.findUniqueOrThrow({ where: { billingOutcomeId: b.bill.id } }),
    ).toEqual(originalOrigin)
    expect(await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: b.ar.id } })).toEqual(b.ar)
    await expect(
      db.fiscalDocument.update({ where: { id: late.id }, data: { journalEntryId: a.journal } }),
    ).rejects.toThrow(/immutable/i)
    const { deliveryBillingOutcomeId: _ignored, ...oldInput } = a.arInput
    await expect(
      db.$transaction((tx) => ensurePostedCustomerReceivableDocumentInTx(tx, oldInput)),
    ).rejects.toThrow(/multiple invoices/i)
    const replay = await Promise.all(
      [1, 2].map(() => db.$transaction((tx) => ensurePostedCustomerReceivableDocumentInTx(tx, a.arInput))),
    )
    expect(replay.map((r) => [r.document.id, r.replayed])).toEqual([
      [a.ar.id, true],
      [a.ar.id, true],
    ])
    await expect(
      db.$transaction((tx) =>
        ensurePostedCustomerReceivableDocumentInTx(tx, {
          ...a.arInput,
          sourceEventId: b.bill.commandEventId,
        }),
      ),
    ).rejects.toThrow(/original/i)
    await expect(
      db.$transaction((tx) =>
        retainDeliveryInvoiceOriginInTx(tx, { organizationId: randomUUID(), billingOutcomeId: a.bill.id }),
      ),
    ).rejects.toThrow(/not found/i)
    await expect(db.$transaction((tx) => billHeader(tx, f, order.id, null, 60))).rejects.toThrow(
      /cannot be combined/i,
    )
    await expect(
      db.$transaction((tx) => billHeader(tx, f, order.id, a.bill.invoiceSourceKey, 40)),
    ).rejects.toThrow(/unique/i)
    expect(await db.deliveryInvoiceOrigin.count({ where: { organizationId, salesOrderId: order.id } })).toBe(
      2,
    )
  })
  it("backfills proven legacy bytes, completes an older worker at commit, and rolls back incomplete or cross-order claims", async () => {
    const f = await deliveryCreditFixture(),
      organizationId = f.organizationId
    const draft = await deliveryDraft(f),
      other = await deliveryDraft(f),
      wrong = await deliveryDraft(f)
    const fromBackfill = await db.$transaction(
      async (tx) => {
        const old = await sourceInvoiceInTx(tx, f, draft.id, 60, { legacy: true, retain: false })
        const before = await tx.customerReceivableDocument.findUniqueOrThrow({ where: { id: old.ar.id } })
        expect(await inspectDeliveryInvoiceOriginsInTx(tx, { organizationId })).toEqual([
          expect.objectContaining({ billingOutcomeId: old.bill.id, reviewReason: null, retained: false }),
        ])
        expect(
          await retainDeliveryInvoiceOriginInTx(tx, { organizationId, billingOutcomeId: old.bill.id }),
        ).toMatchObject({
          receivableDocumentId: old.ar.id,
          journalEntryId: old.journal,
          fiscalDocumentId: null,
        })
        const replay = await ensurePostedCustomerReceivableDocumentInTx(tx, {
          ...old.arInput,
          deliveryBillingOutcomeId: old.bill.id,
        })
        expect(replay.document.id).toBe(old.ar.id)
        expect(await tx.customerReceivableDocument.findUniqueOrThrow({ where: { id: old.ar.id } })).toEqual(
          before,
        )
        return old
      },
      { timeout: 60_000 },
    )
    // Simulate an older complete writer that never calls the new link service. Its native posted AR stays byte-for-byte intact.
    const automatic = await sourceInvoice(f, other.id, 60, { legacy: true, retain: false })
    expect(automatic.proof).toBeNull()
    expect(
      await db.deliveryInvoiceOrigin.findUniqueOrThrow({ where: { billingOutcomeId: automatic.bill.id } }),
    ).toMatchObject({ receivableDocumentId: automatic.ar.id, journalEntryId: automatic.journal })
    expect(await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: automatic.ar.id } })).toEqual(
      automatic.ar,
    )
    await expect(
      db.$transaction((tx) =>
        ensurePostedCustomerReceivableDocumentInTx(tx, {
          ...fromBackfill.arInput,
          salesOrderId: wrong.id,
          issuedAt: new Date(),
        }),
      ),
    ).rejects.toThrow()
    expect(
      await db.customerReceivableDocument.count({ where: { organizationId, sourceSalesOrderId: wrong.id } }),
    ).toBe(0)
    await expect(
      db.$transaction(async (tx) => {
        const missing = await billHeader(tx, f, wrong.id, null, 60)
        await markBusinessEventAppliedInTx(tx, organizationId, missing.commandEventId)
        expect(await inspectDeliveryInvoiceOriginsInTx(tx, { organizationId })).toContainEqual(
          expect.objectContaining({
            billingOutcomeId: missing.id,
            retained: false,
            reviewReason: expect.stringMatching(/receivable/i),
          }),
        )
      }),
    ).rejects.toThrow(/provable original receivable/i)
    expect(await db.deliveryBillingOutcome.count({ where: { organizationId, salesOrderId: wrong.id } })).toBe(
      0,
    )
    expect(await db.deliveryInvoiceOrigin.count({ where: { organizationId } })).toBe(2)
  })
  it("serializes competing whole-order and identified invoice workers without leaving a second debit", async () => {
    const f = await deliveryCreditFixture(),
      order = await deliveryDraft(f)
    const results = await Promise.allSettled([
      sourceInvoice(f, order.id, 60, { legacy: true, retain: false }),
      sourceInvoice(f, order.id, 60),
    ])
    expect(results.filter((row) => row.status === "fulfilled")).toHaveLength(1)
    const denied = results.find((row) => row.status === "rejected")
    expect(String(denied?.status === "rejected" ? denied.reason : "")).toMatch(/cannot be combined/i)
    expect(
      await db.deliveryInvoiceOrigin.count({
        where: { organizationId: f.organizationId, salesOrderId: order.id },
      }),
    ).toBe(1)
    expect(
      await db.customerReceivableDocument.count({
        where: { organizationId: f.organizationId, sourceSalesOrderId: order.id },
      }),
    ).toBe(1)
    expect(
      await db.journalEntry.count({
        where: { organizationId: f.organizationId, sourceType: "DELIVERY_INVOICE" },
      }),
    ).toBe(1)
  })
})
