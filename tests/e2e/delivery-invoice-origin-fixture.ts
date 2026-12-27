import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PrismaClient } from "@prisma/client"

type Login = { email: string; password: string }
export type HistoricInvoice = { number: string; arId: string; customerId: string; amount: string }
export type InvoiceFixture = {
  organizationId: string
  orderId: string
  orderNumber: string
  customerId: string
  siteId: string
  finance: Login
  sales: Login
  foreign: { organizationId: string; finance: Login; legacy: HistoricInvoice; economicDigest: string }
  parity: {
    organizationId: string
    finance: Login
    pos: HistoricInvoice
    opening: HistoricInvoice
    economicDigest: string
  }
  invoices: Array<{
    number: string
    amount: string
    arId: string
    fiscalId: string
    journalId: string
  }>
  economicDigest: string
}

export function invoiceFixtureManifest() {
  const file = path.resolve(process.env.TRADE_INVOICE_ORIGIN_BROWSER_MANIFEST ?? "")
  assert.equal(path.dirname(file), path.resolve(tmpdir()))
  assert.match(path.basename(file), /^stoquify-invoice-origin-[a-f0-9-]+\.json$/)
  return file
}

export async function verifyInvoiceFixtureDatabase(db: PrismaClient) {
  const url = new URL(process.env.DATABASE_URL!)
  assert.equal(process.env.NODE_ENV, "test")
  assert.deepEqual(
    [url.hostname, url.port, url.pathname, url.searchParams.get("schema") ?? "public"],
    ["127.0.0.1", "62386", "/stoquify_delivery_test_m08a_c780f563", "public"],
  )
  assert.deepEqual(
    await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`,
    [{ name: "stoquify_delivery_test_m08a_c780f563", port: 62386, schema: "public" }],
  )
}

export async function invoiceEconomicDigest(db: PrismaClient, organizationId: string) {
  const [record] = await db.$queryRaw<Array<{ snapshot: string }>>`
    SELECT jsonb_build_object(
      'bills',(SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM delivery_billing_outcomes b WHERE b."organizationId"=${organizationId}),
      'origins',(SELECT jsonb_agg(to_jsonb(o) ORDER BY o."billingOutcomeId") FROM delivery_invoice_origins o WHERE o."organizationId"=${organizationId}),
      'documents',(SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM customer_receivable_documents d WHERE d."organizationId"=${organizationId}),
      'states',(SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM customer_receivable_document_states s WHERE s."organizationId"=${organizationId}),
      'credit',(SELECT jsonb_agg(jsonb_build_array(c.id,c."currentBalance") ORDER BY c.id) FROM customers c WHERE c."organizationId"=${organizationId}),
      'ledger',(SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM customer_ledger_entries l WHERE l."organizationId"=${organizationId}),
      'fiscals',(SELECT jsonb_agg(to_jsonb(f) ORDER BY f.id) FROM fiscal_documents f WHERE f."organizationId"=${organizationId}),
      'journals',(SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM journal_entries j WHERE j."organizationId"=${organizationId}),
      'settlements',(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM customer_settlements p WHERE p."organizationId"=${organizationId})
    )::text AS snapshot`
  return createHash("sha256").update(record.snapshot).digest("hex")
}
