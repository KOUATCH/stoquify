import "server-only"
import { Prisma } from "@prisma/client"
import type { z } from "zod"
import type { openItemsScopeSchema } from "./open-items-dashboard.contract"

export type ARPortfolioSelection = {
  organizationId: string; timezone: string; asOf: Date; recordedThrough: Date
  scope: z.output<typeof openItemsScopeSchema>
}

const utcTimestamp = (instant: Date) => Prisma.sql`(${instant}::timestamptz AT TIME ZONE 'UTC')`

function sourceSql(s: ARPortfolioSelection, page: boolean) {
  const { scope, organizationId, asOf, recordedThrough, timezone } = s
  const location = scope.locationId ? Prisma.sql`AND EXISTS (SELECT 1 FROM sales_orders sale
    WHERE sale.id = d."sourceSalesOrderId" AND sale."organizationId" = d."organizationId" AND sale."locationId" = ${scope.locationId})` : Prisma.empty
  const currency = page && scope.currency ? Prisma.sql`AND d.currency = ${scope.currency}` : Prisma.empty
  const party = page && scope.counterpartyId ? Prisma.sql`AND d."customerId" = ${scope.counterpartyId}` : Prisma.empty
  const after = page && scope.after ? Prisma.sql`AND (d."dueDate", d.id) > (${utcTimestamp(new Date(scope.after.dueDate))}, ${scope.after.id})` : Prisma.empty
  // Prisma stores these instants in UTC timestamp columns; aging uses calendar days in the tenant timezone.
  return Prisma.sql`
    documents AS (
      SELECT d.id, d."customerId" AS party_id, d."documentNumber" AS reference, d."dueDate" AS due_at,
        d.currency, d."totalAmount" AS original, d."documentHash" AS document_hash, c.id AS customer_found,
        coalesce(CASE WHEN jsonb_typeof(d."customerSnapshot"->'name') = 'string' THEN nullif(btrim(d."customerSnapshot"->>'name'),'') END,c.name) AS party,
        st."stateHash" AS state_hash, st.status::text AS lifecycle, st."paidAmount" AS paid, st.credited, st."unpaidAmount" AS outstanding,
        ((d."dueDate" AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date
          - (${asOf}::timestamptz AT TIME ZONE ${timezone})::date AS days_until
      FROM customer_receivable_documents d
      LEFT JOIN customers c ON c.id = d."customerId" AND c."organizationId" = d."organizationId"
      LEFT JOIN LATERAL (
        SELECT s.status, s."stateHash", s."paidAmount", s."unpaidAmount",
          CASE WHEN s.metadata->'deliveryCreditV1' IS NULL THEN 0::numeric
            WHEN jsonb_typeof(s.metadata #> '{deliveryCreditV1,creditedAmount}') = 'string'
              AND (s.metadata #>> '{deliveryCreditV1,creditedAmount}') ~ '^(0|[1-9][0-9]{0,11})[.][0-9]{2}$'
            THEN (s.metadata #>> '{deliveryCreditV1,creditedAmount}')::numeric ELSE NULL END AS credited
        FROM customer_receivable_document_states s WHERE s."organizationId" = d."organizationId" AND s."documentId" = d.id
          AND s."effectiveAt" <= ${utcTimestamp(asOf)} AND s."createdAt" <= ${utcTimestamp(recordedThrough)}
        ORDER BY s.version DESC LIMIT 1
      ) st ON TRUE
      WHERE d."organizationId" = ${organizationId} AND d."issuedAt" <= ${utcTimestamp(asOf)} AND d."createdAt" <= ${utcTimestamp(recordedThrough)}
        ${location} ${currency} ${party} ${after}
    ), open_items AS (
      SELECT *, CASE WHEN days_until >= 0 THEN 'current' WHEN days_until >= -30 THEN '1-30'
        WHEN days_until >= -60 THEN '31-60' WHEN days_until >= -90 THEN '61-90' ELSE '90+' END AS bucket
      FROM documents WHERE lifecycle NOT IN ('CANCELLED','VOIDED') AND outstanding > 0
    )
  `
}

function tableFilter(s: ARPortfolioSelection) {
  const { scope } = s
  const queues = { all: Prisma.sql`TRUE`, overdue: Prisma.sql`days_until < 0`, due7: Prisma.sql`days_until BETWEEN 1 AND 7`,
    due30: Prisma.sql`days_until BETWEEN 1 AND 30`, unknown: Prisma.sql`FALSE`, unverified: Prisma.sql`FALSE` }
  return Prisma.sql`${queues[scope.queue]}
    ${scope.counterpartyId ? Prisma.sql`AND party_id = ${scope.counterpartyId}` : Prisma.empty}
    ${scope.bucket === "all" ? Prisma.empty : Prisma.sql`AND bucket = ${scope.bucket}`}
    ${scope.search ? Prisma.sql`AND strpos(lower(reference || ' ' || party), lower(${scope.search})) > 0` : Prisma.empty}`
}

export function arPortfolioPageSql(s: ARPortfolioSelection) {
  return Prisma.sql`WITH ${sourceSql(s, true)}
    SELECT id, party_id AS "counterpartyId", party AS counterparty, reference, currency,
      original::text, paid::text AS allocated, NULLIF(credited,0)::text AS credits, outstanding::text,
      to_char(due_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "dueDate",
      greatest(0,-days_until) AS "daysPastDue", days_until AS "daysUntilDue", bucket,
      CASE WHEN paid = 0 AND credited = 0 THEN 'open' ELSE 'partial' END AS state, 'posted' AS evidence
    FROM open_items WHERE ${tableFilter(s)} ORDER BY due_at, id
    LIMIT ${s.scope.pageSize} OFFSET ${s.scope.after ? 0 : (s.scope.page - 1) * s.scope.pageSize}`
}

const sumWhen = (condition: Prisma.Sql) => Prisma.sql`round(coalesce(sum(outstanding) FILTER (WHERE ${condition}),0),2)::text`

export function arPortfolioTotalsSql(s: ARPortfolioSelection) {
  return Prisma.sql`WITH ${sourceSql(s, false)}, population AS (
      SELECT * FROM open_items ${s.scope.currency ? Prisma.sql`WHERE currency = ${s.scope.currency}` : Prisma.empty}
    ), party_totals AS (
      SELECT currency, party_id, (array_agg(party ORDER BY due_at,id))[1] AS name, sum(outstanding) AS amount, count(*) AS count
      FROM population GROUP BY currency, party_id
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY currency ORDER BY amount DESC,party_id) AS position FROM party_totals
    ), leaders AS (
      SELECT currency, jsonb_agg(jsonb_build_object('id',party_id,'name',name,'outstanding',round(amount,2)::text,'count',count) ORDER BY position) AS top,
        max(amount) AS largest, sum(amount) AS five FROM ranked WHERE position <= 5 GROUP BY currency
    ), currencies AS (
      SELECT p.currency, count(*) AS count, sum(outstanding) AS total, ${sumWhen(Prisma.sql`days_until < 0`)} AS overdue,
        jsonb_build_object('current',${sumWhen(Prisma.sql`bucket='current'`)},'1-30',${sumWhen(Prisma.sql`bucket='1-30'`)},
          '31-60',${sumWhen(Prisma.sql`bucket='31-60'`)},'61-90',${sumWhen(Prisma.sql`bucket='61-90'`)},
          '90+',${sumWhen(Prisma.sql`bucket='90+'`)},'unknown','0.00') AS aging,
        jsonb_build_object('today',${sumWhen(Prisma.sql`days_until=0`)},
          'next7',${sumWhen(Prisma.sql`days_until BETWEEN 1 AND 7`)},'next30',${sumWhen(Prisma.sql`days_until BETWEEN 1 AND 30`)}) AS due
      FROM population p GROUP BY p.currency
    )
    SELECT (SELECT count(*)::int FROM documents) AS "sourceDocumentCount",
      EXISTS (SELECT 1 FROM documents WHERE customer_found IS NULL OR state_hash IS NULL OR
        lifecycle NOT IN ('VOIDED','CANCELLED') AND (credited IS NULL OR paid < 0 OR credited < 0 OR outstanding < 0 OR paid + credited + outstanding <> original)) AS invalid,
      EXISTS (SELECT 1 FROM open_items WHERE currency !~ '^[A-Z]{3}$') AS "invalidCurrency",
      coalesce((SELECT jsonb_agg(v.currency ORDER BY v.currency) FROM (SELECT DISTINCT currency FROM open_items) v),'[]'::jsonb) AS "availableCurrencies",
      (SELECT jsonb_build_object('all', count(*),'overdue',count(*) FILTER (WHERE days_until < 0),
        'due7',count(*) FILTER (WHERE days_until BETWEEN 1 AND 7),'due30',count(*) FILTER (WHERE days_until BETWEEN 1 AND 30),
        'unknown',0,'unverified',0) FROM population) AS "queueCounts",
      coalesce((SELECT jsonb_agg(jsonb_build_object('currency',c.currency,'count',c.count,'unverifiedCount',0,
        'outstanding',round(c.total,2)::text,'overdue',c.overdue,'aging',c.aging,'due',c.due,'topCounterparties',l.top,
        'performance',jsonb_build_object('overdueShare',round(100*c.overdue::numeric/c.total,2)::text,
          'largestCounterpartyShare',round(100*l.largest/c.total,2)::text,'topFiveShare',round(100*l.five/c.total,2)::text))
        ORDER BY c.currency) FROM currencies c JOIN leaders l ON l.currency = c.currency),'[]'::jsonb) AS currencies,
      (SELECT count(*)::int FROM population WHERE ${tableFilter(s)}) AS filtered,
      (SELECT encode(sha256(convert_to(coalesce(string_agg(encode(sha256(convert_to(jsonb_build_array(
        id,document_hash,state_hash,party,reference,currency,original,outstanding,days_until)::text,'UTF8')),'hex'),'' ORDER BY id),''),'UTF8')),'hex') FROM population) AS digest`
}

// Sales Insights defines overdue by complete elapsed 24-hour periods and includes settled-only currencies.
export function arSalesPositionSql(s: ARPortfolioSelection) {
  return Prisma.sql`WITH ${sourceSql(s, false)}, balances AS (
    SELECT upper(btrim(currency)) AS currency,
      CASE WHEN lifecycle NOT IN ('CANCELLED','VOIDED') AND outstanding > 0 THEN outstanding ELSE 0 END AS amount,
      due_at FROM documents
  ), totals AS (
    SELECT currency, round(sum(amount),2)::text AS outstanding, count(*) FILTER (WHERE amount>0)::int AS count,
      round(coalesce(sum(amount) FILTER (WHERE due_at <= ${utcTimestamp(s.asOf)} - interval '24 hours'),0),2)::text AS overdue
    FROM balances GROUP BY currency
  )
  SELECT (SELECT count(*)::int FROM documents) AS "documentCount",
    EXISTS (SELECT 1 FROM documents WHERE customer_found IS NULL OR state_hash IS NULL OR
      lifecycle NOT IN ('VOIDED','CANCELLED') AND (credited IS NULL OR paid<0 OR credited<0 OR outstanding<0 OR paid+credited+outstanding<>original)) AS invalid,
    coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.currency) FROM totals t),'[]'::jsonb) AS currencies`
}
