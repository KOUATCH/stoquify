import { randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"
import { getCustomerAROpenItems } from "@/services/accounting/ar-open-item.service"
import { getCustomerSettlementWorkbench } from "@/services/accounting/customer-settlement-workbench.service"
import {
  invoiceEconomicDigest,
  invoiceFixtureManifest,
  verifyInvoiceFixtureDatabase,
  type HistoricInvoice,
  type InvoiceFixture,
} from "@/tests/e2e/delivery-invoice-origin-fixture"
import { postedInvoiceHistory } from "./delivery-invoice-history-browser.fixture"
import { readTradeDeliveries } from "../delivery-workbench.service"

const seed = process.env.RUN_DELIVERY_INVOICE_ORIGIN_BROWSER_SEED === "1" ? it : it.skip

seed(
  "prepares signed-in readers for two verified invoices on one synthetic order",
  async () => {
    await verifyInvoiceFixtureDatabase(db)
    const manifest = invoiceFixtureManifest()
    const organizationId = process.env.TRADE_INVOICE_ORIGIN_ORGANIZATION_ID!
    const orderId = process.env.TRADE_INVOICE_ORIGIN_ORDER_ID!
    const foreignId = process.env.TRADE_INVOICE_ORIGIN_FOREIGN_ORGANIZATION_ID!
    expect(new Set([organizationId, foreignId]).size).toBe(2)
    for (const id of [organizationId, foreignId]) {
      const org = await db.organization.findUniqueOrThrow({
        where: { id },
        select: { slug: true, currency: true },
      })
      expect(org.slug).toMatch(/^purchase-financial-[a-f0-9-]{36}$/)
      expect(org.currency).toBe("XAF")
    }
    const order = await db.salesOrder.findFirstOrThrow({
      where: { organizationId, id: orderId },
      select: { orderNumber: true, customerId: true, locationId: true },
    })
    if (!order.customerId || !order.locationId)
      throw new Error("The fixture requires a customer and delivery site.")
    const invoices = await db.$queryRaw<InvoiceFixture["invoices"]>`
    SELECT o."invoiceNumber" AS number, b."totalAmount"::text AS amount,
      o."receivableDocumentId" AS "arId",o."fiscalDocumentId" AS "fiscalId",o."journalEntryId" AS "journalId"
    FROM delivery_invoice_origin_candidates o
    JOIN delivery_billing_outcomes b ON b."organizationId"=o."organizationId" AND b.id=o."billingOutcomeId"
    JOIN delivery_invoice_origins l ON l."organizationId"=o."organizationId" AND l."billingOutcomeId"=o."billingOutcomeId"
    JOIN fiscal_documents f ON f."organizationId"=o."organizationId" AND f.id=o."fiscalDocumentId" AND f."journalEntryId"=o."journalEntryId"
    WHERE o."organizationId"=${organizationId} AND o."salesOrderId"=${orderId} AND o."reviewReason" IS NULL
    ORDER BY b."totalAmount" DESC`
    expect(invoices.map((i) => i.amount)).toEqual(["48.00", "24.00"])
    for (const key of ["number", "arId", "fiscalId", "journalId"] as const) {
      expect(new Set(invoices.map((i) => i[key])).size).toBe(2)
    }

    const finance = [
      "dashboard.read",
      "sales.orders.read",
      "accounting.journal.read",
      "finance.receivables.read",
      "finance.receivables.collect",
    ]
    async function actor(orgId: string, name: string, permissions: string[]) {
      const id = randomUUID()
      const email = id + "@example.invalid",
        password = randomUUID() + "Aa9!"
      const passwordHash = await hashPassword(password)
      await db.$transaction(async (tx) => {
        const role = await tx.role.create({
          data: { organizationId: orgId, code: "M10A_" + id, nameEn: name, permissions },
        })
        const user = await tx.user.create({
          data: {
            organizationId: orgId,
            email,
            password: passwordHash,
            firstName: name,
            lastName: "Fixture",
            emailVerified: true,
            isVerified: true,
            isActive: true,
            mfaBackupCodes: [],
            roles: { connect: { id: role.id } },
          },
        })
        await tx.account.create({
          data: { userId: user.id, accountId: user.id, providerId: "credential", password: passwordHash },
        })
      })
      return { email, password }
    }
    const [legacy] = await db.$queryRaw<HistoricInvoice[]>`
    SELECT d."documentNumber" AS number,d.id AS "arId",d."customerId",s."unpaidAmount"::text AS amount
    FROM customer_receivable_documents d JOIN delivery_invoice_origins o ON o."receivableDocumentId"=d.id AND o."organizationId"=d."organizationId"
    JOIN LATERAL (SELECT "unpaidAmount" FROM customer_receivable_document_states s WHERE s."organizationId"=d."organizationId" AND s."documentId"=d.id ORDER BY version DESC LIMIT 1) s ON true
    WHERE d."organizationId"=${foreignId} AND d."deliveryBillingOutcomeId" IS NULL AND s."unpaidAmount">0
      AND NOT EXISTS (SELECT 1 FROM customer_receivable_documents sibling WHERE sibling."sourceSalesOrderId"=d."sourceSalesOrderId"
        AND sibling."organizationId"=d."organizationId" AND sibling.version=1 AND sibling.id<>d.id)
    ORDER BY d.id LIMIT 1`
    expect(legacy).toBeDefined()
    const parity = await postedInvoiceHistory()
    const fixture: InvoiceFixture = {
      organizationId,
      orderId,
      orderNumber: order.orderNumber,
      customerId: order.customerId,
      siteId: order.locationId,
      invoices,
      economicDigest: await invoiceEconomicDigest(db, organizationId),
      finance: await actor(organizationId, "Invoice collector", finance),
      sales: await actor(organizationId, "Sales reader", ["dashboard.read", "sales.orders.read"]),
      foreign: {
        organizationId: foreignId,
        finance: await actor(foreignId, "Other tenant collector", finance),
        legacy,
        economicDigest: await invoiceEconomicDigest(db, foreignId),
      },
      parity: {
        ...parity,
        finance: await actor(parity.organizationId, "Historic document collector", finance),
        economicDigest: await invoiceEconomicDigest(db, parity.organizationId),
      },
    }
    await writeFile(manifest, JSON.stringify(fixture), { flag: "wx", mode: 0o600 })
  },
  120_000,
)

const readback = process.env.RUN_DELIVERY_INVOICE_ORIGIN_BROWSER_READBACK === "1" ? it : it.skip
readback(
  "the two native collection drawers resolve the selected invoice and its own open balance",
  async () => {
    await verifyInvoiceFixtureDatabase(db)
    const f: InvoiceFixture = JSON.parse(await readFile(invoiceFixtureManifest(), "utf8"))
    const actor = await db.user.findFirstOrThrow({
      where: { organizationId: f.organizationId, email: f.finance.email },
      select: {
        id: true,
        roles: { where: { organizationId: f.organizationId }, select: { permissions: true } },
      },
    })
    const context = {
      organizationId: f.organizationId,
      actorUserId: actor.id,
      permissions: actor.roles.flatMap((r) => r.permissions),
    }
    const history = await getCustomerAROpenItems({
      organizationId: f.organizationId,
      customerId: f.customerId,
    })
    expect(history.items).toHaveLength(2)
    for (const i of f.invoices) {
      const row = history.items.find((row) => row.referenceId === i.arId)
      expect(row).toMatchObject({ documentNumber: i.number, currency: "XAF", orderNumber: f.orderNumber })
      expect(Number(row?.openAmount)).toEqual(Number(i.amount))
      const drawer = await getCustomerSettlementWorkbench(
        { customerId: f.customerId, referenceId: i.arId },
        context,
      )
      expect(drawer).toMatchObject({
        canCollect: true,
        document: {
          referenceId: i.arId,
          documentNumber: i.number,
          currency: "XAF",
          customerId: f.customerId,
          salesOrderId: f.orderId,
        },
      })
      expect(Number(drawer.document.openAmount)).toEqual(Number(i.amount))
    }
    expect(await invoiceEconomicDigest(db, f.organizationId)).toBe(f.economicDigest)
    for (const [org, source] of [
      [f.foreign, f.foreign.legacy],
      [f.parity, f.parity.pos],
      [f.parity, f.parity.opening],
    ] as const) {
      const history = await getCustomerAROpenItems({
        organizationId: org.organizationId,
        customerId: source.customerId,
      })
      const row = history.items.find((row) => row.referenceId === source.arId)
      expect(row?.documentNumber).toBe(source.number)
      expect(Number(row?.openAmount)).toBe(Number(source.amount))
      expect(await invoiceEconomicDigest(db, org.organizationId)).toBe(org.economicDigest)
    }
  },
  120_000,
)

readback("the sale reader's server projection omits every AR and journal identifier", async () => {
  await verifyInvoiceFixtureDatabase(db)
  const f: InvoiceFixture = JSON.parse(await readFile(invoiceFixtureManifest(), "utf8"))
  for (const role of ["sales", "finance"] as const) {
    const user = await db.user.findFirstOrThrow({
      where: { organizationId: f.organizationId, email: f[role].email, isActive: true }, select: { id: true },
    })
    const session = await db.session.create({ data: {
      userId: user.id, token: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
    } })
    const data = await readTradeDeliveries(
      { organizationId: f.organizationId, actorId: user.id, sessionId: session.id, sessionToken: session.token },
      { site: f.siteId, order: f.orderId },
    )
    expect(data.detail?.invoices).toHaveLength(2)
    for (const i of f.invoices) {
      expect(data.detail?.invoices.find(row => row.number === i.number)).toMatchObject({
        arId: role === "finance" ? i.arId : null,
        finance: role === "finance" ? { journalId: i.journalId, fiscalId: i.fiscalId } : null,
      })
    }
  }
  expect(await invoiceEconomicDigest(db, f.organizationId)).toBe(f.economicDigest)
}, 120_000)

afterAll(() => db.$disconnect())
