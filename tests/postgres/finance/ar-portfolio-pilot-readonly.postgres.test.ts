import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { getOpenItemsDashboard } from "@/services/finance/open-items-dashboard.service"
import type { OpenItemsScope } from "@/services/finance/open-items-dashboard.contract"
import { useCompleteARPortfolio } from "@/services/finance/ar-portfolio-aging.service"

// This lane reuses an already seeded pair of organizations. Every connection must be read-only.
const suite = process.env.RUN_AR_PILOT_READONLY === "1" ? describe : describe.skip
const retainedDatabase = "stoquify_transfer_test_m02c_c9812e50"
const candidateDatabase = "stoquify_ar_test_m11_f9d9fea9"
const evidenceDir = path.resolve(".codex-tmp/aging-pilot-20261122-postgres")
const warmSamples = 20
type Fixture = {
  organizationId: string
  foreignOrgId: string
  asOf: string
  earlyRecordedThrough: string
  lateRecordedThrough: string
  lateDocumentId: string
  locations: { id: string }[]
  collector: { email: string }
  foreignCollector: { email: string }
}
type LedgerRow = { id: string; currency: string; outstanding: string; dueDate: string }

function summarize(rows: LedgerRow[]) {
  return [...new Set(rows.map((r) => r.currency))].sort().map((currency) => {
    const own = rows.filter((r) => r.currency === currency)
    const sum = own.reduce((acc, r) => acc.plus(r.outstanding), new Prisma.Decimal(0))
    return { currency, count: own.length, outstanding: sum.toFixed(2) }
  })
}

function ledgerAging(rows: LedgerRow[], asOf: string, timezone: string) {
  const dates = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
  const localDay = (iso: string) => Date.parse(dates.format(new Date(iso)) + "T00:00:00Z")
  const cutoffDay = localDay(asOf)
  const balances = {
    current: "0.00",
    "1-30": "0.00",
    "31-60": "0.00",
    "61-90": "0.00",
    "90+": "0.00",
    unknown: "0.00",
  }
  for (const row of rows) {
    const overdueDays = (cutoffDay - localDay(row.dueDate)) / 86_400_000
    const bucket =
      overdueDays <= 0
        ? "current"
        : overdueDays <= 30
          ? "1-30"
          : overdueDays <= 60
            ? "31-60"
            : overdueDays <= 90
              ? "61-90"
              : "90+"
    balances[bucket] = new Prisma.Decimal(balances[bucket]).plus(row.outstanding).toFixed(2)
  }
  return balances
}

async function ledger(f: Fixture, recorded: string) {
  return db.$queryRaw<LedgerRow[]>`
    SELECT d.id,d.currency,round(sum(e.debit-e.credit),2)::text AS outstanding,
      to_char(d."dueDate",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "dueDate"
    FROM customer_ledger_entries e
    JOIN customer_receivable_documents d ON d.id=e."referenceId"
      AND d."organizationId"=e."organizationId" AND d."customerId"=e."customerId"
    WHERE e."organizationId"=${f.organizationId} AND e."referenceType"='CUSTOMER_RECEIVABLE_DOCUMENT'
      AND e."entryDate" <= (${new Date(f.asOf)}::timestamptz AT TIME ZONE 'UTC')
      AND e."createdAt" <= (${new Date(recorded)}::timestamptz AT TIME ZONE 'UTC')
    GROUP BY d.id,d.currency,d."dueDate" HAVING sum(e.debit-e.credit)>0 ORDER BY d."dueDate",d.id`
}

const roundMs = (n: number) => Math.round(n * 100) / 100
function timing(samples: number[]) {
  const ordered = [...samples].sort((a, b) => a - b)
  const rank = (p: number) => roundMs(ordered[Math.ceil(p * ordered.length) - 1])
  return {
    samples: samples.length,
    p50Ms: rank(0.5),
    p95Ms: rank(0.95),
    maxMs: rank(1),
    observationsMs: samples.map(roundMs),
  }
}

async function timedRead(input: OpenItemsScope, org: string) {
  const start = performance.now()
  const dashboard = await getOpenItemsDashboard(input, org)
  return { dashboard, elapsedMs: performance.now() - start }
}

async function verifyCandidateMigrations() {
  const directory = path.resolve("prisma/migrations")
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  expect(names).toHaveLength(166)
  const expected = await Promise.all(
    names.map(async (name) => ({
      name,
      checksum: createHash("sha256")
        .update(await readFile(path.join(directory, name, "migration.sql")))
        .digest("hex"),
    })),
  )
  const applied = await db.$queryRaw<{ name: string; checksum: string }[]>`
    SELECT migration_name AS name,checksum FROM _prisma_migrations
    WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name COLLATE "C"`
  expect(applied).toEqual(expected)
  const columns = await db.$queryRaw<{ name: string }[]>`
    SELECT attr.attname AS name FROM pg_index idx
    CROSS JOIN LATERAL unnest(idx.indkey) WITH ORDINALITY AS key(attnum,pos)
    JOIN pg_attribute attr ON attr.attrelid=idx.indrelid AND attr.attnum=key.attnum
    WHERE idx.indrelid='customer_receivable_documents'::regclass
      AND idx.indexrelid=to_regclass('customer_receivable_documents_org_due_id_idx')
      AND idx.indisready AND idx.indisvalid ORDER BY key.pos`
  expect(columns.map((c) => c.name)).toEqual(["organizationId", "dueDate", "id"])
  return {
    matched: names.length,
    manifestDigest: createHash("sha256").update(JSON.stringify(applied)).digest("hex"),
    indexColumns: columns.map((c) => c.name),
  }
}

suite("single-organization read-only aging pilot", () => {
  jest.setTimeout(180_000)
  afterAll(async () => {
    await db.$disconnect()
  })

  it("matches the ledger invoice by invoice at both cutoffs and measures repeatable reads", async () => {
    const target = process.env.AR_PILOT_READONLY_TARGET ?? "retained"
    expect(["retained", "candidate"]).toContain(target)
    const expectedDatabase = target === "candidate" ? candidateDatabase : retainedDatabase
    const url = new URL(process.env.DATABASE_URL!)
    expect([
      process.env.NODE_ENV,
      url.hostname,
      url.port,
      url.pathname,
      url.searchParams.get("schema"),
    ]).toEqual(["test", "127.0.0.1", "62386", "/" + expectedDatabase, "public"])
    expect(url.searchParams.get("connection_limit")).toBe("1")
    const manifest = path.resolve(process.env.AR_PILOT_FIXTURE_MANIFEST!)
    expect(path.dirname(manifest)).toBe(path.resolve(".codex-tmp/m11-ar-portfolio/local-temp"))
    expect(path.basename(manifest)).toMatch(/^stoquify-ar-browser-[a-f0-9-]+\.json$/)
    const f: Fixture = JSON.parse(await readFile(manifest, "utf8"))
    expect(f.organizationId).not.toBe(f.foreignOrgId)
    expect(process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS).toBe(f.organizationId)
    expect(process.env.AR_PORTFOLIO_AGING_ENABLED).toBe("true")
    expect(process.env.COLLECTIONS_FOLLOWUP_ENABLED).toBe("false")
    expect(process.env.CUSTOMER_RECEIPT_CREDIT_ENABLED).toBe("false")
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
    const [server] = await db.$queryRaw<
      {
        name: string
        port: number
        schema: string
        ro: string
        defaultRo: string
        timeout: string
        version: string
        indexReady: boolean
        migrations: number
      }[]
    >`
      SELECT current_database() name,inet_server_port() port,current_schema() schema,
        current_setting('transaction_read_only') ro,current_setting('default_transaction_read_only') AS "defaultRo",
        current_setting('statement_timeout') timeout,current_setting('server_version') version,
        EXISTS(SELECT FROM pg_index WHERE indexrelid=to_regclass('customer_receivable_documents_org_due_id_idx')
          AND indisvalid AND indisready) AS "indexReady",
        (SELECT count(*)::int FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS migrations`
    expect(server).toMatchObject({
      name: expectedDatabase,
      port: 62386,
      schema: "public",
      ro: "on",
      defaultRo: "on",
      timeout: "15s",
    })
    const candidateSchema = target === "candidate" ? await verifyCandidateMigrations() : null
    if (candidateSchema) expect(server).toMatchObject({ migrations: 166, indexReady: true })
    const readers = [
      [f.collector.email, f.organizationId],
      [f.foreignCollector.email, f.foreignOrgId],
    ]
    for (const [email, organizationId] of readers) {
      const reader = await db.user.findFirstOrThrow({
        where: { email, organizationId, isActive: true },
        select: { roles: { select: { permissions: true, organizationId: true } } },
      })
      expect(reader.roles.every((role) => role.organizationId === organizationId)).toBe(true)
      expect([...new Set(reader.roles.flatMap((role) => role.permissions))].sort()).toEqual([
        "dashboard.read",
        "finance.receivables.read",
      ])
    }
    const readStartedAt = new Date().toISOString()
    const evidence = []
    const cutoffs = [f.earlyRecordedThrough, f.lateRecordedThrough]
    for (const recordedThrough of cutoffs) {
      const early = recordedThrough === f.earlyRecordedThrough
      const scope: OpenItemsScope = { view: "receivables", asOf: f.asOf, recordedThrough, pageSize: 25 }
      const firstAttempt = await timedRead(scope, f.organizationId)
      const head = firstAttempt.dashboard
      const expectedRows = await ledger(f, recordedThrough)
      const totals = summarize(expectedRows)
      expect(totals).toEqual([
        { currency: "USD", count: 20, outstanding: "792.00" },
        { currency: "XAF", count: early ? 20 : 19, outstanding: early ? "2005.00" : "1904.75" },
      ])
      expect(head.sourceDocumentCount).toBe(1024)
      expect(head.boundary).toEqual({ asOf: f.asOf, recordedThrough })
      expect(head.records.total).toBe(expectedRows.length)
      expect(
        head.currencies.map(({ currency, count, outstanding }) => ({ currency, count, outstanding })),
      ).toEqual(totals)
      expect(head.organization.timezone).toBe("Africa/Douala")
      for (const group of head.currencies) {
        const ledgerRows = expectedRows.filter((row) => row.currency === group.currency)
        expect(group.aging).toEqual(ledgerAging(ledgerRows, f.asOf, head.organization.timezone))
      }
      const cursor = head.records.nextCursor!
      expect(cursor.page).toBe(2)
      const pageTwo = { ...scope, page: cursor.page, revision: cursor.revision, after: cursor }
      const secondAttempt = await timedRead(pageTwo, f.organizationId)
      const tail = secondAttempt.dashboard
      expect(tail.records.nextCursor).toBeUndefined()
      expect(tail.revision).toBe(head.revision)
      expect(tail.currencies).toEqual(head.currencies)
      const actual = [...head.records.rows, ...tail.records.rows].map(
        ({ id, currency, outstanding, dueDate }) => ({ id, currency, outstanding, dueDate }),
      )
      expect(actual).toEqual(expectedRows)
      expect(new Set(actual.map((r) => r.id)).size).toBe(actual.length)
      expect(actual.some((row) => row.id === f.lateDocumentId)).toBe(early)
      const warmFirst: number[] = [],
        warmSecond: number[] = []
      const timedStartedAt = new Date().toISOString()
      for (let i = 0; i < warmSamples; i++) {
        const one = await timedRead(scope, f.organizationId)
        const two = await timedRead(pageTwo, f.organizationId)
        expect(one.dashboard.records.rows).toEqual(head.records.rows)
        expect(two.dashboard.records.rows).toEqual(tail.records.rows)
        warmFirst.push(one.elapsedMs)
        warmSecond.push(two.elapsedMs)
      }
      evidence.push({
        recordedThrough,
        sourceInvoices: head.sourceDocumentCount,
        outstandingInvoices: actual.length,
        pageSizes: [head.records.rows.length, tail.records.rows.length],
        totals,
        aging: head.currencies.map(({ currency, aging }) => ({ currency, aging })),
        firstDueDate: actual[0].dueDate,
        lastDueDate: actual[actual.length - 1].dueDate,
        orderedLedgerRowsDigest: createHash("sha256").update(JSON.stringify(expectedRows)).digest("hex"),
        timedStartedAt,
        timedEndedAt: new Date().toISOString(),
        firstObservedMs: {
          pageOne: roundMs(firstAttempt.elapsedMs),
          pageTwo: roundMs(secondAttempt.elapsedMs),
        },
        warmPageOne: timing(warmFirst),
        warmPageTwo: timing(warmSecond),
      })
      const foreign = await getOpenItemsDashboard(scope, f.foreignOrgId)
      expect([foreign.organization.id, foreign.sourceDocumentCount, foreign.records.rows.length]).toEqual([
        f.foreignOrgId,
        0,
        0,
      ])
      await expect(
        getOpenItemsDashboard({ ...scope, locationId: f.locations[0].id }, f.foreignOrgId),
      ).rejects.toThrow("Dashboard location not found")
    }
    const admitted = async (org: string) =>
      db.$transaction((tx) =>
        useCompleteARPortfolio(tx, org, undefined, new Date(f.asOf), new Date(f.earlyRecordedThrough)),
      )
    expect(await admitted(f.organizationId)).toBe(true)
    expect(await admitted(f.foreignOrgId)).toBe(false)
    try {
      // A paused >1,000-invoice pilot must still have its last complete read path.
      process.env.AR_PORTFOLIO_AGING_ENABLED = "false"
      const paused = await getOpenItemsDashboard(
        {
          view: "receivables",
          asOf: f.asOf,
          recordedThrough: f.lateRecordedThrough,
          pageSize: 25,
        },
        f.organizationId,
      )
      expect([paused.sourceDocumentCount, paused.records.total, paused.coverage]).toEqual([
        1024,
        39,
        "complete-population",
      ])
      expect(await admitted(f.foreignOrgId)).toBe(false)
    } finally {
      process.env.AR_PORTFOLIO_AGING_ENABLED = "true"
    }
    const measured = new Date().toISOString()
    const sources = [
      "services/finance/ar-portfolio-aging.sql.ts",
      "services/finance/ar-portfolio-aging.service.ts",
      "services/finance/open-items-dashboard.service.ts",
      "tests/postgres/finance/ar-portfolio-pilot-readonly.postgres.test.ts",
    ]
    const sourceHashes = Object.fromEntries(
      await Promise.all(
        sources.map(async (name) => [
          name,
          createHash("sha256")
            .update(await readFile(name))
            .digest("hex"),
        ]),
      ),
    )
    await mkdir(evidenceDir, { recursive: true })
    await writeFile(
      path.join(
        evidenceDir,
        target === "candidate" ? "postgres-candidate-result.json" : "postgres-result.json",
      ),
      JSON.stringify(
        {
          status: "passed",
          measured,
          readStartedAt,
          asOf: f.asOf,
          server,
          candidateSchema,
          rolePermissions: ["dashboard.read", "finance.receivables.read"],
          pausedWithEnrollmentRetained: {
            sourceInvoices: 1024,
            openInvoices: 39,
            otherOrganizationEnrolled: false,
          },
          scope: "One enrolled synthetic tenant and a distinct non-enrolled tenant with zero invoices",
          comparison: "Exact ordered IDs, due dates, currencies and balances against customer_ledger_entries",
          timing:
            "Sequential default-size dashboard service reads including Prisma and transaction overhead, one local connection. Nearest-rank percentiles. First observed is neither an empty-cache nor a production-cold measurement.",
          sourceHashes,
          evidence,
        },
        null,
        2,
      ) + "\n",
    )
  })
})
