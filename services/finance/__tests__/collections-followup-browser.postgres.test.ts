import { writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { tmpdir } from "node:os"
import type { Prisma } from "@prisma/client"
jest.mock("@/lib/security/auth-session", () => ({ SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 } }))
import { db } from "@/prisma/db"
import { collectionsFollowupFixture, collectionsPayment } from "./collections-followup.fixture"
import { sourceInvoiceInTx } from "@/services/order-to-cash/__tests__/delivery-invoice-origin.fixture"
import { createBrowserCredentials } from "@/services/order-to-cash/__tests__/delivery-browser-credential.fixture"
import { createCustomerStatementSnapshotInTx } from "@/services/accounting/customer-statement.service"
import { issueCustomerStatementAccessTokenInTx } from "@/services/accounting/customer-statement-access.service"
import { submitCustomerStatementRecipientActionInTx } from "@/services/accounting/customer-statement-recipient-action.service"
import { readCollectionsFollowup, saveCollectionsFollowup } from "../collections-followup.service"

const seed = process.env.RUN_M13_COLLECTIONS_BROWSER_SEED === "1" ? it : it.skip

/** Seed an additional historical invoice through native postings, with original recorded dates supplied
 * to CREATE for this fresh fixture tenant. Existing immutable documents are never updated. */
async function historicalCash(f: Awaited<ReturnType<typeof collectionsFollowupFixture>>) {
  const now = new Date(),
    monday = new Date(now)
  monday.setUTCHours(10, 0, 0, 0)
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7))
  if (monday >= now) monday.setUTCDate(monday.getUTCDate() - 7)
  const promised = new Date(+monday - 3 * 86400000),
    issued = new Date(+promised - 86400000)
  const deadline = new Date(+promised + 6 * 3600000),
    onTime = new Date(+promised + 3600000)
  const org = f.f.organizationId
  const order = await db.salesOrder.create({
    data: {
      organizationId: org,
      customerId: f.doc1.customerId,
      locationId: f.f.locationId,
      orderNumber: "M13-HISTORY-" + randomUUID(),
      channel: "DELIVERY",
      status: "DRAFT",
      orderDate: issued,
      createdAt: issued,
      subtotal: "83.33",
      taxAmount: "16.67",
      total: 100,
      createdById: f.manager.actorId,
    },
  })
  let recorded = issued
  const history = db.$extends({
    query: {
      $allModels: {
        async create({ model, args, query }) {
          if (
            [
              "CustomerReceivableDocument",
              "CustomerReceivableDocumentState",
              "CustomerLedgerEntry",
              "CustomerStatementSnapshot",
              "CustomerStatementRecipientAction",
              "CustomerStatementRecipientActionState",
            ].includes(model)
          ) {
            Object.assign(args.data, { createdAt: recorded })
          }
          return query(args)
        },
      },
    },
  })
  jest.useFakeTimers({
    now: issued,
    doNotFake: [
      "hrtime",
      "performance",
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "queueMicrotask",
    ],
  })
  let doc: Awaited<ReturnType<typeof sourceInvoiceInTx>>, responseId: string
  try {
    doc = await history.$transaction(
      (tx) => sourceInvoiceInTx(tx as Prisma.TransactionClient, f.f, order.id, 83.33),
      { timeout: 60000 },
    )
    recorded = promised
    jest.setSystemTime(promised)
    const { actionId } = await history.$transaction(
      async (raw) => {
        const tx = raw as Prisma.TransactionClient
        const snapshot = await createCustomerStatementSnapshotInTx(tx, {
          organizationId: org,
          customerId: f.doc1.customerId,
          generatedById: f.manager.actorId,
          currency: "XAF",
          periodStart: new Date(+issued - 86400000),
          periodEnd: promised,
          now: promised,
          idempotencyKey: randomUUID(),
          correlationId: randomUUID(),
        })
        const token = await issueCustomerStatementAccessTokenInTx(tx, {
          organizationId: org,
          issuedById: f.manager.actorId,
          statementSnapshotId: snapshot.statementId,
          allowPromiseToPay: true,
          now: promised,
        })
        return submitCustomerStatementRecipientActionInTx(tx, {
          statementSnapshotId: snapshot.statementId,
          token: token.token,
          actionType: "PROMISE_TO_PAY",
          customerReceivableDocumentId: doc.ar.id,
          requestedAmount: 100,
          promisedFor: deadline,
          note: "Customer confirms XAF 100 by the deadline.",
          idempotencyKey: randomUUID(),
          correlationId: randomUUID(),
          now: promised,
        })
      },
      { timeout: 60000 },
    )
    responseId = actionId
  } finally {
    jest.useRealTimers()
  }
  const selection = { customerId: f.doc1.customerId, documentId: doc.ar.id }
  const view = await readCollectionsFollowup(selection, f.manager)
  await saveCollectionsFollowup(
    {
      ...selection,
      ownerId: f.collectorA.actorId,
      expectedRevision: 0,
      requestId: randomUUID(),
      responseId,
      note: "Track original promise and bank receipts.",
      nextContactDate: view.businessDate,
    },
    f.manager,
  )
  await collectionsPayment(f, selection, 60, onTime)
  await collectionsPayment(f, selection, 40, monday)
  const settled = await readCollectionsFollowup(selection, f.manager)
  expect(settled.openAmount).toBe("0.00")
  expect(settled.invoicePaidByCash).toBe(true)
  expect(settled.cash).toMatchObject({ fulfilledOnTime: false, byDeadline: "60.00", afterDeadline: "40.00", entryCount: 2 })
  return {
    doc: { ...selection, documentNumber: doc.ar.documentNumber },
    promiseId: responseId,
    friday: onTime.toISOString().slice(0, 10),
    monday: monday.toISOString().slice(0, 10),
  }
}
seed(
  "prepares two unassigned customers, three protected operators and dated XAF60/40 settlement evidence",
  async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect([url.hostname, url.port, url.pathname, url.searchParams.get("schema") ?? "public"]).toEqual([
      "127.0.0.1",
      "62386",
      "/stoquify_delivery_test_m08a_c780f563",
      "public",
    ])
    expect(
      await db.$queryRaw`SELECT current_database() db,inet_server_port() port,current_schema() schema`,
    ).toEqual([{ db: "stoquify_delivery_test_m08a_c780f563", port: 62386, schema: "public" }])
    const filename = path.resolve(process.env.M13_COLLECTIONS_BROWSER_MANIFEST ?? "")
    expect(path.dirname(filename)).toBe(path.resolve(tmpdir()))
    expect(path.basename(filename)).toMatch(/^stoquify-collections-[a-f0-9-]+\.json$/)
    const f = await collectionsFollowupFixture()
    const readGrants = ["finance.receivables.read"]
    const manager = await createBrowserCredentials(f.manager, [...readGrants, "finance.receivables.update"])
    const collectorA = await createBrowserCredentials(f.collectorA, [
      ...readGrants,
      "finance.receivables.collect",
    ])
    const collectorB = await createBrowserCredentials(f.collectorB, [
      ...readGrants,
      "finance.receivables.collect",
    ])
    const reader = await createBrowserCredentials(f.other, readGrants)
    const document = async (d: typeof f.doc1) => ({
      ...d,
      documentNumber: (await db.customerReceivableDocument.findUniqueOrThrow({ where: { id: d.documentId } }))
        .documentNumber,
    })
    const cash = await historicalCash(f)
    await writeFile(
      filename,
      JSON.stringify({
        organizationId: f.f.organizationId,
        manager,
        collectorA,
        collectorB,
        reader,
        ownerAId: f.collectorA.actorId,
        ownerBId: f.collectorB.actorId,
        doc1: await document(f.doc1),
        doc2: await document(f.doc2),
        sibling: await document({ ...f.doc1, documentId: f.sibling }),
        promise1: f.promise1,
        promise2: f.promise2,
        unbound: f.unbound,
        deadline: f.deadline.toISOString(),
        businessDate: (await readCollectionsFollowup(f.doc1, f.manager)).businessDate,
        cashEvidence: { organizationId: f.f.organizationId, manager, ...cash },
      }),
      { mode: 0o600, flag: "wx" },
    )
  },
  240000,
)
