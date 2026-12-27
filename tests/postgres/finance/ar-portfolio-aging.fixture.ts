import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { CUSTOMER_RECEIVABLE_REFERENCE_TYPE } from "@/services/accounting/customer-receivable-document.service"

/** Call only after a runner verifies the disposable PostgreSQL target. Immutable synthetic documents and independent ledger movements. */
export async function arPortfolioFixture() {
  const key = "m11-" + randomUUID()
  const org = await db.organization.create({ data: { name: "Synthetic AR portfolio", slug: key, country: "CM", currency: "XAF", timezone: "Africa/Douala", requestedModules: [] } })
  const organizationId = org.id
  const actor = await db.user.create({ data: { organizationId, email: key + "@example.invalid", firstName: "AR", lastName: "Issuer",
    isActive: true, isVerified: true, emailVerified: true, mfaBackupCodes: [] } })
  const customers = await Promise.all(["M11 North Traders","M11 South Retail"].map(name => db.customer.create({ data: { organizationId, name }, select: { id: true, name: true } })))
  const locations = await Promise.all(["M11 North branch","M11 South branch"].map((name,i) => db.location.create({ data: { organizationId, code: "AR-" + i, name }, select: { id: true, name: true } })))
  const today = new Date()
  const day = 86_400_000, anchor = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12) - 3 * day
  const date = (offset: number) => new Date(anchor + offset * day)
  const asOf = date(0).toISOString(), earlyRecordedThrough = asOf, lateRecordedThrough = date(2).toISOString()
  const dataset = Prisma.sql`SELECT n, ${key} || '-doc-' || n AS doc, ${key} || '-sale-' || n AS sale,
    CASE WHEN n % 4 < 2 THEN ${customers[0].id} ELSE ${customers[1].id} END AS customer,
    CASE WHEN n % 4 < 2 THEN ${locations[0].id} ELSE ${locations[1].id} END AS location,
    CASE WHEN n % 4 < 2 THEN ${customers[0].name} ELSE ${customers[1].name} END AS customer_name,
    CASE WHEN n % 2 = 1 THEN 'XAF' ELSE 'USD' END AS ccy,
    CASE WHEN n % 2 = 1 THEN 100.25::numeric ELSE 40.10::numeric END AS amount,
    ARRAY[-95,-65,-35,-5,7] AS due_offsets FROM generate_series(1,1024) n`
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`
    await tx.$executeRaw`WITH src AS (${dataset}) INSERT INTO sales_orders
      (id,"orderNumber","orderDate","organizationId","customerId","locationId","createdById",status,total,"createdAt","updatedAt")
      SELECT sale,'M11-SALE-' || n,${date(-120)},${organizationId},customer,location,${actor.id},'COMPLETED',amount,${date(-120)},${date(-120)} FROM src`
    await tx.$executeRaw`WITH src AS (${dataset}) INSERT INTO customer_receivable_documents
      (id,"organizationId","customerId","sourceSalesOrderId","documentNumber","issuedAt","invoiceDate","dueDate","paymentTermsDays",currency,
       subtotal,"taxAmount","totalAmount","initialUnpaidAmount","organizationSnapshot","customerSnapshot","sourceSnapshot","documentHash",
       "sourceEvidenceHash","metadataHash","issuedById","createdAt")
      SELECT doc,${organizationId},customer,sale,'M11-INV-' || lpad(n::text,4,'0'),${date(-119)},${date(-120)},
        ${date(0)}::timestamp + due_offsets[1 + n%5] * interval '1 day',30,ccy,amount,0,amount,amount,'{}'::jsonb,
        jsonb_build_object('name',customer_name),jsonb_build_object('orderNumber','M11-SALE-' || n),
        encode(sha256(convert_to(doc,'UTF8')),'hex'),repeat('b',64),repeat('e',64),${actor.id},${date(-119)} FROM src`
    await tx.$executeRaw`WITH src AS (${dataset}) INSERT INTO customer_receivable_document_states
      (id,"organizationId","documentId",version,status,"paidAmount","unpaidAmount","effectiveAt","actorId","sourceType","sourceId","stateHash","evidenceHash","createdAt")
      SELECT doc || '-1',${organizationId},doc,1,'ISSUED',0,amount,${date(-119)},${actor.id},'CUSTOMER_RECEIVABLE_DOCUMENT',doc,
        encode(sha256(convert_to(doc||'-1','UTF8')),'hex'),repeat('e',64),${date(-119)} FROM src`
    await tx.$executeRaw`WITH src AS (${dataset}) INSERT INTO customer_ledger_entries
      (id,"organizationId","customerId","entryDate",type,debit,credit,"balanceAfter",description,"referenceType","referenceId","createdAt")
      SELECT doc || '-debit',${organizationId},customer,${date(-119)},'SALE',amount,0,amount,'AR invoice',${CUSTOMER_RECEIVABLE_REFERENCE_TYPE},doc,${date(-119)} FROM src`
    const payments = Prisma.sql`SELECT src.*, CASE WHEN n=2 THEN 10.00::numeric ELSE amount END AS credit,
      CASE WHEN n=1 THEN ${date(-1)} ELSE ${date(-20)} END AS effective_at,
      CASE WHEN n=1 THEN ${date(1)} ELSE ${date(-19)} END AS recorded_at FROM (${dataset}) src WHERE n>40 OR n IN (1,2)`
    await tx.$executeRaw`WITH pays AS (${payments}) INSERT INTO customer_ledger_entries
      (id,"organizationId","customerId","entryDate",type,debit,credit,"balanceAfter",description,"referenceType","referenceId","createdAt")
      SELECT doc || '-credit',${organizationId},customer,effective_at,'PAYMENT',0,credit,amount-credit,'Customer payment',${CUSTOMER_RECEIVABLE_REFERENCE_TYPE},doc,recorded_at FROM pays`
    await tx.$executeRaw`WITH pays AS (${payments}) INSERT INTO customer_receivable_document_states
      (id,"organizationId","documentId",version,status,"paidAmount","unpaidAmount","effectiveAt","actorId","sourceType","sourceId","previousStateHash","stateHash","evidenceHash","createdAt")
      SELECT doc || '-2',${organizationId},doc,2,(CASE WHEN n=2 THEN 'PARTIALLY_PAID' ELSE 'PAID' END)::"CustomerReceivableDocumentStatus",
        credit,amount-credit,effective_at,${actor.id},'CUSTOMER_SETTLEMENT',doc||'-credit',
        encode(sha256(convert_to(doc||'-1','UTF8')),'hex'),encode(sha256(convert_to(doc||'-2','UTF8')),'hex'),repeat('e',64),recorded_at FROM pays`
  }, { timeout: 60_000 })
  return { organizationId, actorId: actor.id, customers, locations, asOf, earlyRecordedThrough, lateRecordedThrough,
    earlyTotals: { XAF:"2005.00", USD:"792.00" }, lateTotals: { XAF:"1904.75", USD:"792.00" },
    sourceCount: 1024, earlyCount: 40, lateCount: 39, lateDocumentId: key + "-doc-1", key }
}
